const test = require('node:test');
const assert = require('node:assert/strict');

const { createNanoHandler, splitMessages } = require('../../src/nano/offscreen.js');

const notAllowed = () => Object.assign(new Error('Requires a user gesture'), { name: 'NotAllowedError' });

const fakeModel = ({ availability = 'available', chunks = ['Hel', 'lo'], createImpl, params } = {}) => {
  const calls = { create: [], prompt: [], destroyed: 0 };
  const model = {
    availability: async () => availability,
    create: async (options) => {
      calls.create.push(options);
      if (createImpl) return createImpl(options);
      return {
        inputUsage: 21,
        inputQuota: 6144,
        prompt: async (input, promptOptions) => {
          calls.prompt.push({ input, promptOptions });
          return chunks.join('');
        },
        promptStreaming: (input, promptOptions) => {
          calls.prompt.push({ input, promptOptions, streaming: true });
          return (async function* stream() {
            for (const chunk of chunks) {
              promptOptions.signal.throwIfAborted();
              yield chunk;
            }
          })();
        },
        destroy: () => {
          calls.destroyed += 1;
        },
      };
    },
  };
  if (params) model.params = async () => params;
  return { model, calls };
};

const handlerFor = (model, overrides = {}) => {
  const events = [];
  const states = [];
  const handler = createNanoHandler({
    getLanguageModel: () => model,
    emit: (commandId, event) => events.push({ commandId, event }),
    sendState: (state) => states.push(state),
    probeMs: 20,
    ...overrides,
  });
  return { handler, events, states };
};

test('availability reports unsupported without the Prompt API', async () => {
  const { handler } = handlerFor(undefined);
  assert.deepEqual(await handler.handle({ action: 'availability' }), { availability: 'unsupported' });
});

test('availability forwards LanguageModel.availability()', async () => {
  const { handler } = handlerFor(fakeModel({ availability: 'downloadable' }).model);
  assert.deepEqual(await handler.handle({ action: 'availability' }), { availability: 'downloadable' });
});

test('prompt creates a session with history and returns usage', async () => {
  const { model, calls } = fakeModel({ params: { maxTemperature: 2, defaultTopK: 3 } });
  const { handler, events } = handlerFor(model);
  const result = await handler.handle({
    action: 'prompt',
    command_id: 'c1',
    params: {
      messages: [{ role: 'system', content: 'Title it' }, { role: 'user', content: 'Fix login' }],
      temperature: 0.4,
      response_constraint: { type: 'string' },
    },
  });
  assert.deepEqual(result, { text: 'Hello', input_usage: 21, input_quota: 6144 });
  assert.deepEqual(calls.create[0].initialPrompts, [{ role: 'system', content: 'Title it' }]);
  assert.equal(calls.create[0].temperature, 0.4);
  assert.equal(calls.create[0].topK, 3);
  assert.equal(calls.prompt[0].input, 'Fix login');
  assert.deepEqual(calls.prompt[0].promptOptions.responseConstraint, { type: 'string' });
  assert.equal(calls.destroyed, 1);
  assert.equal(events.length, 0);
});

test('streaming prompt emits deltas and returns the full text', async () => {
  const { model } = fakeModel({ chunks: ['Log', 'in ', 'fix'] });
  const { handler, events } = handlerFor(model);
  const result = await handler.handle({ action: 'prompt', command_id: 'c2', params: { stream: true, messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(result.text, 'Login fix');
  assert.deepEqual(events.map((entry) => entry.event.text), ['Log', 'in ', 'fix']);
  assert.ok(events.every((entry) => entry.commandId === 'c2' && entry.event.type === 'delta'));
});

test('abort cancels a running prompt', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { model } = fakeModel({
    createImpl: (options) => ({
      prompt: () => new Promise((_, reject) => {
        options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        release();
      }),
      destroy() {},
    }),
  });
  const { handler } = handlerFor(model);
  const running = handler.handle({ action: 'prompt', command_id: 'c3', params: { messages: [{ role: 'user', content: 'hi' }] } });
  await gate;
  assert.deepEqual(await handler.handle({ action: 'abort', command_id: 'c3' }), { aborted: true });
  await assert.rejects(running, /aborted/);
  assert.deepEqual(await handler.handle({ action: 'abort', command_id: 'c3' }), { aborted: false });
});

test('prompt rejects transcripts that do not end with a user message', () => {
  assert.throws(() => splitMessages({ messages: [{ role: 'assistant', content: 'x' }] }), /end with a user message/);
});

test('download reports progress and completion', async () => {
  const { model } = fakeModel({
    availability: 'downloadable',
    createImpl: (options) => new Promise((resolve) => {
      const listeners = [];
      options.monitor({ addEventListener: (_name, listener) => listeners.push(listener) });
      setTimeout(() => {
        listeners.forEach((listener) => listener({ loaded: 0.5 }));
        resolve({ destroy() {} });
      }, 40);
    }),
  });
  const { handler, states } = handlerFor(model);
  const result = await handler.handle({ action: 'download' });
  assert.deepEqual(result, { started: true, via: 'offscreen', availability: 'downloading' });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(states, [
    { availability: 'downloading' },
    { availability: 'downloading', download_progress: 0.5 },
    { availability: 'available' },
  ]);
});

test('download without user activation asks for the setup tab', async () => {
  const { model } = fakeModel({ availability: 'downloadable', createImpl: async () => { throw notAllowed(); } });
  const { handler, states } = handlerFor(model);
  await assert.rejects(handler.handle({ action: 'download' }), (error) => error.code === 'user_activation_required');
  assert.deepEqual(states, []);
});

test('download is a no-op when the model is available and fails when unavailable', async () => {
  assert.deepEqual(await handlerFor(fakeModel().model).handler.handle({ action: 'download' }), { started: false, availability: 'available' });
  await assert.rejects(handlerFor(fakeModel({ availability: 'unavailable' }).model).handler.handle({ action: 'download' }), /cannot run/);
});

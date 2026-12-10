const test = require('node:test');
const assert = require('node:assert/strict');

const { install } = require('../../src/nano/background.js');

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const setup = ({ offscreen = async () => ({ ok: true, result: { availability: 'available' } }), hasDocument = true } = {}) => {
  const sent = [];
  const offscreenCalls = [];
  const createdTabs = [];
  const createdDocuments = [];
  const listeners = [];
  const chrome = {
    runtime: {
      id: 'ext',
      getURL: (path) => `chrome-extension://ext/${path}`,
      getManifest: () => ({ version: '0.1.0' }),
      sendMessage: async (message) => {
        offscreenCalls.push(message);
        return offscreen(message);
      },
      onMessage: { addListener: (listener) => listeners.push(listener) },
    },
    offscreen: {
      hasDocument: async () => hasDocument || createdDocuments.length > 0,
      createDocument: async (details) => { createdDocuments.push(details); },
    },
    tabs: { create: async (details) => { createdTabs.push(details); return { id: 9 }; } },
  };
  const nano = install({
    chrome,
    sendControl: (message) => { sent.push(message); return true; },
    errorMessage: (error) => error.message,
    pageId: 'nano-test',
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });
  const dispatch = (message, sender = { id: 'ext' }) => listeners.map((listener) => listener(message, sender, () => {}));
  return { nano, sent, offscreenCalls, createdTabs, createdDocuments, dispatch };
};

test('socket open refreshes availability and registers the nano page', async () => {
  const { nano, sent, createdDocuments } = setup({ hasDocument: false });
  nano.onSocketOpen();
  await flush();
  await flush();
  assert.equal(createdDocuments[0].url, 'chrome-extension://ext/hearhear/offscreen.html');
  assert.deepEqual(sent, [{ type: 'register', page_id: 'nano-test', kind: 'nano', extension_version: '0.1.0', nano: { availability: 'available' } }]);
});

test('missing offscreen handler registers as unsupported with an error', async () => {
  const { nano, sent } = setup({ offscreen: async () => undefined });
  await nano.refresh();
  assert.equal(sent[0].nano.availability, 'unsupported');
  assert.match(sent[0].nano.error, /did not respond/);
});

test('prompt commands are forwarded to the offscreen document and answered over the socket', async () => {
  const { nano, sent, offscreenCalls } = setup({ offscreen: async () => ({ ok: true, result: { text: 'Title' } }) });
  await nano.handleCommand({ type: 'command', page_id: 'nano-test', command: { id: 'cmd-1', action: 'nano_prompt', params: { messages: [] } } });
  assert.deepEqual(offscreenCalls[0], { target: 'a2gent-nano', action: 'prompt', command_id: 'cmd-1', params: { messages: [] } });
  assert.deepEqual(sent, [{ type: 'result', command_id: 'cmd-1', page_id: 'nano-test', ok: true, result: { text: 'Title' } }]);
});

test('offscreen errors become failed results', async () => {
  const { nano, sent } = setup({ offscreen: async () => ({ ok: false, error: 'QuotaExceededError' }) });
  await nano.handleCommand({ command: { id: 'cmd-2', action: 'nano_prompt' } });
  assert.deepEqual(sent, [{ type: 'result', command_id: 'cmd-2', page_id: 'nano-test', ok: false, error: 'QuotaExceededError' }]);
});

test('unknown actions are rejected', async () => {
  const { nano, sent } = setup();
  await nano.handleCommand({ command: { id: 'cmd-3', action: 'eval' } });
  assert.equal(sent[0].ok, false);
  assert.match(sent[0].error, /Unsupported Gemini Nano action/);
});

test('download without user activation opens the setup tab', async () => {
  const { nano, sent, createdTabs } = setup({ offscreen: async () => ({ ok: false, error: 'click needed', code: 'user_activation_required' }) });
  await nano.handleCommand({ command: { id: 'cmd-4', action: 'nano_download' } });
  assert.deepEqual(createdTabs, [{ url: 'chrome-extension://ext/src/nano/setup.html', active: true }]);
  assert.equal(sent[0].ok, true);
  assert.equal(sent[0].result.via, 'setup_tab');
});

test('abort forwards the target command id', async () => {
  const { nano, offscreenCalls } = setup({ offscreen: async () => ({ ok: true, result: { aborted: true } }) });
  await nano.handleCommand({ command: { id: 'cmd-5', action: 'nano_abort', params: { command_id: 'cmd-1' } } });
  assert.deepEqual(offscreenCalls[0], { target: 'a2gent-nano', action: 'abort', command_id: 'cmd-1' });
});

test('stream events and state updates from extension pages are relayed to Brute', () => {
  const { sent, dispatch } = setup();
  dispatch({ type: 'A2GENT_NANO_EVENT', command_id: 'cmd-1', event: { type: 'delta', text: 'Hi' } });
  dispatch({ type: 'A2GENT_NANO_STATE', state: { availability: 'downloading', download_progress: 0.25 } });
  assert.deepEqual(sent, [
    { type: 'event', command_id: 'cmd-1', page_id: 'nano-test', event: { type: 'delta', text: 'Hi' } },
    { type: 'register', page_id: 'nano-test', kind: 'nano', extension_version: '0.1.0', nano: { availability: 'downloading', download_progress: 0.25 } },
  ]);
});

test('messages from web page tabs are ignored', () => {
  const { sent, dispatch } = setup();
  dispatch({ type: 'A2GENT_NANO_STATE', state: { availability: 'available' } }, { id: 'ext', tab: { id: 1 } });
  dispatch({ type: 'A2GENT_NANO_EVENT', command_id: 'x', event: {} }, { id: 'other' });
  assert.deepEqual(sent, []);
});

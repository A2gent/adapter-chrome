const test = require('node:test');
const assert = require('node:assert/strict');

const { createSetup, statusText } = require('../../src/nano/setup.js');

const fakeUi = () => {
  const ui = { status: '', enabled: false, progress: null, error: '' };
  return {
    ui,
    api: {
      setStatus: (text) => { ui.status = text; },
      setDownloadEnabled: (enabled) => { ui.enabled = enabled; },
      setProgress: (value) => { ui.progress = value; },
      setError: (text) => { ui.error = text; },
    },
  };
};

test('check enables download only when the model is downloadable', async () => {
  const { ui, api } = fakeUi();
  const setup = createSetup({ LanguageModel: { availability: async () => 'downloadable' }, sendState: () => {}, ui: api });
  assert.equal(await setup.check(), 'downloadable');
  assert.equal(ui.enabled, true);
  assert.equal(ui.status, statusText('downloadable'));
});

test('check without the Prompt API reports unsupported', async () => {
  const { ui, api } = fakeUi();
  const setup = createSetup({ LanguageModel: undefined, sendState: () => {}, ui: api });
  assert.equal(await setup.check(), 'unsupported');
  assert.equal(ui.enabled, false);
});

test('download relays progress and completion to the service worker', async () => {
  const { ui, api } = fakeUi();
  const states = [];
  const LanguageModel = {
    availability: async () => 'downloadable',
    create: async ({ monitor }) => {
      monitor({ addEventListener: (_name, listener) => listener({ loaded: 0.75 }) });
      return { destroy() {} };
    },
  };
  await createSetup({ LanguageModel, sendState: (state) => states.push(state), ui: api }).download();
  assert.deepEqual(states, [
    { availability: 'downloading', download_progress: 0 },
    { availability: 'downloading', download_progress: 0.75 },
    { availability: 'available' },
  ]);
  assert.equal(ui.status, statusText('available'));
});

test('download failure shows the error and reports the current availability', async () => {
  const { ui, api } = fakeUi();
  const states = [];
  const LanguageModel = {
    availability: async () => 'downloadable',
    create: async () => { throw new Error('Not enough disk space'); },
  };
  await createSetup({ LanguageModel, sendState: (state) => states.push(state), ui: api }).download();
  assert.equal(ui.error, 'Not enough disk space');
  assert.deepEqual(states.at(-1), { availability: 'downloadable', error: 'Not enough disk space' });
});

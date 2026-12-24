const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const read = (name) => fs.readFileSync(path.resolve(__dirname, '../src', name), 'utf8');

const boot = () => {
  const { window } = new JSDOM(
    '<body><main><section><h2>Plan</h2><p>Text</p></section><button>One</button><button id="pay">Two</button></main></body>',
    { runScripts: 'outside-only', pretendToBeVisual: true },
  );
  const place = (selector, left, top, width, height) => {
    window.document.querySelector(selector).getBoundingClientRect = () => ({ left, top, width, height });
  };
  place('main', 0, 0, 600, 600);
  place('section', 20, 20, 200, 100);
  place('h2', 30, 30, 100, 20);
  place('p', 30, 60, 100, 20);
  place('button', 20, 200, 80, 30);
  place('#pay', 120, 200, 80, 30);
  window.document.elementFromPoint = () => window.document.querySelector('button');
  window.eval(read('drawingAnnotation.js'));
  window.eval(read('contentDrawing.js'));
  const overlay = window.__A2GENT_DRAWING_OVERLAY__;
  overlay.setEnabled(true);
  const host = window.document.getElementById(overlay.rootId);
  const surface = host.shadowRoot.querySelector('[data-role="surface"]');
  const pointer = (type, clientX, clientY) =>
    surface.dispatchEvent(new window.MouseEvent(type, { clientX, clientY, button: 0, bubbles: true, composed: true }));
  const drag = (from, to) => {
    pointer('pointerdown', ...from);
    pointer('pointermove', ...to);
    pointer('pointerup', ...to);
  };
  const references = () => JSON.parse(JSON.stringify(overlay.getSummary().references));
  return { window, overlay, host, pointer, drag, references };
};

test('a rectangle names the outermost blocks it covers', () => {
  const { drag, references } = boot();
  drag([10, 10], [320, 240]);
  const [reference] = references();
  assert.deepEqual(reference.elements.map((element) => element.selector), [
    'main > section',
    'main > button:nth-of-type(1)',
    '#pay',
  ]);
});

test('marks survive the page getting shorter', () => {
  const { window, drag, references } = boot();
  const body = window.document.body;
  Object.defineProperty(body, 'scrollHeight', { value: 4000, configurable: true });
  window.scrollY = 3000;
  drag([10, 10], [320, 240]);
  Object.defineProperty(body, 'scrollHeight', { value: 600, configurable: true });
  assert.equal(references().length, 1);
});

test('several elements can be marked, removed by number and numbering continues', () => {
  const { overlay, host, pointer, references } = boot();
  overlay.startNumberingFrom(4);
  overlay.setTool('element');
  pointer('pointerdown', 30, 210);
  pointer('pointerdown', 30, 210);
  assert.deepEqual(references().map(({ number, element }) => [number, element.selector]), [
    [4, 'main > button:nth-of-type(1)'],
    [5, 'main > button:nth-of-type(1)'],
  ]);
  overlay.remove([4]);
  assert.deepEqual(references().map(({ number }) => number), [5]);
  overlay.setEnabled(false);
  assert.equal(overlay.hasAnnotations(), true);
  assert.equal(host.style.pointerEvents, 'none');
});

test('a long note is committed in full while page text stays bounded', () => {
  const { window, overlay, host, pointer, references } = boot();
  window.document.querySelector('button').textContent = 'x'.repeat(2000);
  const note = `${'long note '.repeat(300)}\nsecond line END`;
  const committed = [];
  window.addEventListener(overlay.changeEvent, (event) => {
    if (event.detail?.committedReference) committed.push(event.detail.committedReference.text);
  });
  overlay.setTool('element');
  pointer('pointerdown', 30, 210);
  host.shadowRoot.querySelector('[data-role="annotation-text"]').value = note;
  host.shadowRoot.querySelector('[data-role="annotation-done"]').click();
  assert.deepEqual(committed, [note]);
  assert.equal(references()[0].text, note);
  assert.equal(references()[0].element.text.length, 500);
});

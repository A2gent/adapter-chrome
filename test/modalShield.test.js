const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const pageHook = fs.readFileSync(path.join(__dirname, '..', 'src/pageHook.js'), 'utf8');
const sharedSource = fs.readFileSync(path.join(__dirname, '..', 'src/contentScript/shared.js'), 'utf8');

const openPage = (t, hostId = 'a2gent-browser-adapter-root', { withPageHook = true } = {}) => {
  const dom = new JSDOM('<div id="modal" role="dialog"><input id="field"></div><input id="outside">', {
    url: 'https://shop.example.test/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  t.after(() => dom.window.close());
  const { window } = dom;
  if (withPageHook) window.eval(pageHook);
  window.eval(sharedSource);
  const { document } = window;
  const host = document.createElement('div');
  host.id = hostId;
  document.documentElement.appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = '<textarea data-role="prompt"></textarea><button data-role="close"></button>';
  return {
    window,
    document,
    host,
    shadow,
    shared: window.__A2GENT_CONTENT_SCRIPT_SHARED__,
    modal: document.getElementById('modal'),
    field: document.getElementById('field'),
    prompt: shadow.querySelector('textarea'),
    button: shadow.querySelector('button'),
  };
};

for (const hostId of ['a2gent-browser-adapter-root', 'a2gent-browser-adapter-drawing-root']) {
  for (const eventType of ['focusin', 'focus']) {
    test(`page ${eventType} trap cannot take focus back from ${hostId}`, (t) => {
      const { document, modal, field, shadow, prompt, host } = openPage(t, hostId);
      document.addEventListener(eventType, (event) => {
        if (!modal.contains(event.target)) field.focus();
      }, true);

      field.focus();
      prompt.focus();

      assert.equal(document.activeElement, host);
      assert.equal(shadow.activeElement, prompt);
    });
  }
}

test('modal focusout trap cannot see focus moving into the overlay', (t) => {
  const { document, modal, field, host, prompt } = openPage(t);
  document.addEventListener('focusout', (event) => {
    if (event.relatedTarget && !modal.contains(event.relatedTarget)) field.focus();
  });

  field.focus();
  prompt.focus();

  assert.equal(document.activeElement, host);
});

test('page focus traps keep working for page elements', (t) => {
  const { document, modal, field } = openPage(t);
  document.addEventListener('focusin', (event) => {
    if (!modal.contains(event.target)) field.focus();
  });

  field.focus();
  document.getElementById('outside').focus();

  assert.equal(document.activeElement, field);
});

test('page capture listeners cannot cancel overlay clicks but can cancel page clicks', (t) => {
  const { window, document, button } = openPage(t);
  document.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  }, true);
  let clicks = 0;
  button.addEventListener('click', () => { clicks += 1; });

  const overlayClick = new window.MouseEvent('click', { bubbles: true, cancelable: true, composed: true });
  button.dispatchEvent(overlayClick);
  assert.equal(clicks, 1);
  assert.equal(overlayClick.defaultPrevented, false);

  const pageClick = new window.MouseEvent('click', { bubbles: true, cancelable: true });
  document.getElementById('outside').dispatchEvent(pageClick);
  assert.equal(pageClick.defaultPrevented, true);
});

test('overlay clicks do not reach outside-click handlers of the page', (t) => {
  const { window, document, host, button, shared } = openPage(t, undefined, { withPageHook: false });
  shared.protectOverlayHost(host);
  let outsideClicks = 0;
  document.addEventListener('mousedown', () => { outsideClicks += 1; });

  button.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, composed: true }));

  assert.equal(outsideClicks, 0);
});

test('open overlay follows a native modal dialog and survives its removal', async (t) => {
  const { window, document, host, shared } = openPage(t);
  const dialog = document.createElement('dialog');
  document.body.appendChild(dialog);
  const querySelectorAll = document.querySelectorAll.bind(document);
  document.querySelectorAll = (selector) => querySelectorAll(selector === 'dialog:modal' ? 'dialog[open]' : selector);
  const settle = () => new Promise((resolve) => window.setTimeout(resolve, 0));

  shared.protectOverlayHost(host);
  shared.setOverlayHostTopLayer(host, true);
  assert.equal(host.parentNode, document.documentElement);

  dialog.setAttribute('open', '');
  await settle();
  assert.equal(host.parentNode, dialog);

  dialog.removeAttribute('open');
  await settle();
  assert.equal(host.parentNode, document.documentElement);

  dialog.setAttribute('open', '');
  await settle();
  dialog.remove();
  await settle();
  assert.equal(host.parentNode, document.documentElement);
});

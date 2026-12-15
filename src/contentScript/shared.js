((root, factory) => {
  const exported = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = exported;
  }
  if (root) {
    root.__A2GENT_CONTENT_SCRIPT_SHARED__ = exported;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  const DEFAULT_BRUTE_BASE_URL = 'http://localhost:5445';
  const DEFAULT_CAESAR_BASE_URL = 'https://my.a2gent.net';
  const STORAGE_BASE_URL_KEY = 'a2gent.adapterChrome.baseUrl';
  const STORAGE_SELECTED_PROJECT_KEY = 'a2gent.adapterChrome.selectedProject';
  const STORAGE_SESSION_LAUNCH_KEY = 'a2gent.adapterChrome.sessionLaunch';
  const SOURCE = 'adapter-chrome';
  const EXTENSION_VERSION = '0.1.0';
  const OVERLAY_SUBMIT_EVENT = 'a2gent-overlay-submit';
  const DRAWING_CHANGE_EVENT = 'A2GENT_DRAWING_CHANGED';
  const DRAWING_ROOT_ID = 'a2gent-browser-adapter-drawing-root';
  const MAX_SELECTED_TEXT_LIGHT = 4000;
  const MAX_SELECTED_TEXT_FULL = 12000;
  const MAX_DOM_HTML = 180000;
  const MAX_DOM_TEXT = 60000;
  const MAX_NETWORK_ENTRIES = 20;
  // WHY: after a session starts the overlay becomes a right-side chat sidebar; before that it stays a bottom bar.
  // WHAT: default sidebar width to about 30% of the viewport and allow drag-resize.
  const SIDEBAR_OVERLAY_WIDTH_RATIO = 0.3;
  const SIDEBAR_OVERLAY_MIN_WIDTH = 320;
  const SIDEBAR_OVERLAY_MAX_WIDTH_RATIO = 0.8;
  const COMPACT_OVERLAY_HEIGHT = 280;
  const COMPACT_OVERLAY_MIN_HEIGHT = 240;
  const EXPANDED_OVERLAY_MIN_HEIGHT = 240;

  const clip = (value, max) => {
    const text = String(value || '');
    return text.length > max ? `${text.slice(0, max)}…[truncated]` : text;
  };

  const nowIso = () => new Date().toISOString();

  // WHY: sessions are persisted in Brute, but users inspect them in Caesar's browser UI.
  // WHAT: build the hosted Caesar chat/session-detail URL opened by the Open Session button.
  const buildSessionDetailUrl = (sessionId) => `${DEFAULT_CAESAR_BASE_URL}/#/chat/${encodeURIComponent(sessionId)}`;

  const storageGet = (key) => new Promise((resolve) => {
    chrome.storage.local.get([key], (result) => resolve(result[key]));
  });

  const storageSet = (key, value) => new Promise((resolve) => {
    chrome.storage.local.set({ [key]: value }, resolve);
  });

  const validateLoopbackBaseUrl = (raw) => {
    try {
      const parsed = new URL(String(raw || '').trim() || DEFAULT_BRUTE_BASE_URL);
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw new Error('Use http:// or https:// loopback URLs only.');
      }
      const hostName = parsed.hostname.toLowerCase();
      const isLoopback = hostName === 'localhost' || hostName === '127.0.0.1' || hostName === '[::1]' || hostName === '::1';
      if (!isLoopback) {
        throw new Error('Brute base URL must be localhost, 127.0.0.1, or ::1.');
      }
      parsed.hash = '';
      parsed.search = '';
      return parsed.toString().replace(/\/$/, '');
    } catch (error) {
      if (error instanceof Error) throw error;
      throw new Error('Invalid Brute base URL.');
    }
  };

  const serializeApiOptions = (options = {}) => {
    const serialized = { method: options.method || 'GET' };
    if (options.headers) serialized.headers = options.headers;
    if (Object.prototype.hasOwnProperty.call(options, 'body')) serialized.body = options.body;
    return serialized;
  };

  const sendRuntimeMessage = (message) => new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(response);
      });
    } catch (error) {
      reject(error);
    }
  });

  const upsertAnnotationReferenceText = (currentText, reference) => {
    const number = Math.max(1, Math.round(Number(reference?.number) || 0));
    const text = String(reference?.text || '').trim();
    if (!number || !text) return String(currentText || '');

    const referenceLine = `${number}: ${text}`;
    const lines = String(currentText || '').split('\n');
    const linePattern = new RegExp(`^\\s*${number}\\s*:`);
    const existingIndex = lines.findIndex((line) => linePattern.test(line));
    if (existingIndex >= 0) {
      lines[existingIndex] = referenceLine;
      return lines.join('\n');
    }

    const prefix = String(currentText || '').trimEnd();
    if (!prefix) return referenceLine;
    return `${prefix}\n${referenceLine}`;
  };

  // WHY: message history can be absent during the first annotated-session submit
  // or malformed from a stream event; spreading non-arrays breaks submission.
  // WHAT: normalize to the small role/content/timestamp shape used by the overlay.
  const normalizeMessages = (messages) => (Array.isArray(messages) ? messages : [])
    .filter((message) => message && (message.role === 'user' || message.role === 'assistant'))
    .map((message) => ({
      role: message.role,
      content: message.content || '',
      timestamp: message.timestamp || nowIso(),
    }));

  const OVERLAY_TOP_LAYER_Z_INDEX = 2147483647;
  const DRAWING_TOP_LAYER_Z_INDEX = OVERLAY_TOP_LAYER_Z_INDEX;

  const isPopoverOpen = (host) => {
    try {
      return Boolean(host?.matches?.(':popover-open'));
    } catch {
      return false;
    }
  };

  const openModalDialog = (doc) => {
    try {
      return Array.from(doc?.querySelectorAll?.('dialog:modal') || []).at(-1) || null;
    } catch {
      return null;
    }
  };

  const overlayHosts = new Set();

  const moveOpenHostsToActiveDialog = (doc) => {
    const root = openModalDialog(doc) || doc.documentElement;
    const openHosts = [...overlayHosts]
      .filter((host) => host.style.display !== 'none')
      .sort((left, right) => Number(right.id === DRAWING_ROOT_ID) - Number(left.id === DRAWING_ROOT_ID));
    if (openHosts.every((host) => host.isConnected && host.parentNode === root)) return;
    for (const host of openHosts) {
      setOverlayHostTopLayer(host, true, {
        zIndex: host.style.zIndex,
        pointerEvents: host.style.pointerEvents,
        raise: true,
      });
    }
  };

  const protectOverlayHost = (host) => {
    for (const eventType of ['pointerdown', 'mousedown', 'mouseup', 'click', 'touchstart', 'touchend']) {
      host.addEventListener(eventType, (event) => event.stopPropagation(), { passive: true });
    }
    overlayHosts.add(host);
    if (overlayHosts.size > 1) return;
    const doc = host.ownerDocument;
    new MutationObserver((records) => {
      const dialogToggled = records.some((record) => record.type === 'attributes' && record.target.localName === 'dialog');
      if (dialogToggled || [...overlayHosts].some((overlayHost) => !overlayHost.isConnected)) {
        moveOpenHostsToActiveDialog(doc);
      }
    }).observe(doc, { attributes: true, attributeFilter: ['open'], childList: true, subtree: true });
  };

  // WHY: page UI with max z-index / stacking contexts can sit above a shadow panel and steal clicks/focus.
  // WHAT: prefer Popover top layer (beats any document z-index); fall back to fixed max z-index hosts.
  const setOverlayHostTopLayer = (host, open, {
    zIndex = OVERLAY_TOP_LAYER_Z_INDEX,
    pointerEvents = 'none',
    raise = false,
  } = {}) => {
    if (!host) return;

    const root = openModalDialog(host.ownerDocument) || host.ownerDocument?.documentElement;
    if (open && root && (host.parentNode !== root || root.lastElementChild !== host)) {
      // WHY: fallback stacking at equal/max z-index follows DOM order.
      // WHAT: keep injected extension chrome as the last direct child of the page root.
      root.appendChild(host);
    }

    host.style.position = 'fixed';
    host.style.inset = '0';
    host.style.width = '100vw';
    host.style.height = '100vh';
    host.style.margin = '0';
    host.style.padding = '0';
    host.style.border = 'none';
    host.style.background = 'transparent';
    host.style.overflow = 'visible';
    host.style.zIndex = String(zIndex);
    host.style.pointerEvents = open ? pointerEvents : 'none';

    const canPopover = typeof host.showPopover === 'function' && typeof host.hidePopover === 'function';
    if (canPopover) {
      if (!host.hasAttribute('popover')) {
        host.setAttribute('popover', 'manual');
      }
      try {
        if (open) {
          if (isPopoverOpen(host)) {
            // WHY: later showPopover calls stay under earlier top-layer entries; hide+show re-stacks above them.
            if (raise) {
              const shadowActive = host.shadowRoot?.activeElement || null;
              let selection = null;
              if (shadowActive && typeof shadowActive.selectionStart === 'number') {
                selection = {
                  start: shadowActive.selectionStart,
                  end: shadowActive.selectionEnd,
                  direction: shadowActive.selectionDirection || 'none',
                };
              }
              host.hidePopover();
              host.showPopover();
              if (shadowActive && typeof shadowActive.focus === 'function') {
                shadowActive.focus({ preventScroll: true });
                if (selection && typeof shadowActive.setSelectionRange === 'function') {
                  const valueLength = String(shadowActive.value || '').length;
                  shadowActive.setSelectionRange(
                    Math.min(selection.start, valueLength),
                    Math.min(selection.end, valueLength),
                    selection.direction,
                  );
                }
              }
            }
          } else {
            host.showPopover();
          }
          host.style.display = '';
        } else if (isPopoverOpen(host)) {
          host.hidePopover();
        }
      } catch {
        // Ignore InvalidStateError when the host is not connected yet.
      }
      if (!open) host.style.display = 'none';
      return;
    }

    host.style.display = open ? 'block' : 'none';
  };

  return {
    DEFAULT_BRUTE_BASE_URL,
    DEFAULT_CAESAR_BASE_URL,
    STORAGE_BASE_URL_KEY,
    STORAGE_SELECTED_PROJECT_KEY,
    STORAGE_SESSION_LAUNCH_KEY,
    SOURCE,
    EXTENSION_VERSION,
    OVERLAY_SUBMIT_EVENT,
    DRAWING_CHANGE_EVENT,
    DRAWING_ROOT_ID,
    MAX_SELECTED_TEXT_LIGHT,
    MAX_SELECTED_TEXT_FULL,
    MAX_DOM_HTML,
    MAX_DOM_TEXT,
    MAX_NETWORK_ENTRIES,
    SIDEBAR_OVERLAY_WIDTH_RATIO,
    SIDEBAR_OVERLAY_MIN_WIDTH,
    SIDEBAR_OVERLAY_MAX_WIDTH_RATIO,
    COMPACT_OVERLAY_HEIGHT,
    COMPACT_OVERLAY_MIN_HEIGHT,
    EXPANDED_OVERLAY_MIN_HEIGHT,
    OVERLAY_TOP_LAYER_Z_INDEX,
    DRAWING_TOP_LAYER_Z_INDEX,
    clip,
    nowIso,
    buildSessionDetailUrl,
    storageGet,
    storageSet,
    validateLoopbackBaseUrl,
    serializeApiOptions,
    sendRuntimeMessage,
    upsertAnnotationReferenceText,
    normalizeMessages,
    setOverlayHostTopLayer,
    protectOverlayHost,
  };
});

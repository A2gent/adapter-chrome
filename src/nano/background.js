(function (root, factory) {
  const exported = factory();
  if (typeof module === 'object' && module.exports) module.exports = exported;
  else root.A2gentNanoBackground = exported;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  const TARGET = 'a2gent-nano';
  const OFFSCREEN_URL = 'hearhear/offscreen.html';
  const SETUP_PAGE = 'src/nano/setup.html';
  const REFRESH_MS = 5 * 60 * 1000;
  const PAGE_KIND = 'nano';

  const install = ({ chrome, sendControl, errorMessage, pageId = `nano-${crypto.randomUUID()}`, setIntervalFn = setInterval, clearIntervalFn = clearInterval }) => {
    let state = null;
    let refreshTimer = null;
    let creating = null;

    const isExtensionSender = (sender) => sender?.id === chrome.runtime.id && !sender.tab;

    const register = () => {
      if (!state) return false;
      return sendControl({
        type: 'register',
        page_id: pageId,
        kind: PAGE_KIND,
        extension_version: chrome.runtime.getManifest?.().version || '',
        nano: state,
      });
    };

    const setState = (next) => {
      state = { availability: String(next?.availability || 'unsupported') };
      if (Number.isFinite(next?.download_progress)) state.download_progress = next.download_progress;
      if (next?.error) state.error = String(next.error);
      register();
      return state;
    };

    const ensureOffscreen = async () => {
      if (await chrome.offscreen.hasDocument()) return;
      if (!creating) {
        creating = chrome.offscreen.createDocument({
          url: chrome.runtime.getURL(OFFSCREEN_URL),
          reasons: ['BLOBS'],
          justification: 'Host HearHear audio blobs and the Chrome built-in AI (Gemini Nano) Prompt API session for A2gent.',
        }).catch(async (error) => {
          if (!(await chrome.offscreen.hasDocument())) throw error;
        }).finally(() => {
          creating = null;
        });
      }
      await creating;
    };

    const callOffscreen = async (action, payload = {}) => {
      await ensureOffscreen();
      const response = await chrome.runtime.sendMessage({ target: TARGET, action, ...payload });
      if (!response) throw new Error('Gemini Nano offscreen handler did not respond.');
      if (!response.ok) throw Object.assign(new Error(response.error || 'Gemini Nano request failed.'), { code: response.code || '' });
      return response.result;
    };

    const refresh = async () => {
      try {
        const result = await callOffscreen('availability');
        return setState({ availability: result?.availability });
      } catch (error) {
        return setState({ availability: 'unsupported', error: errorMessage(error) });
      }
    };

    const startDownload = async () => {
      try {
        return await callOffscreen('download');
      } catch (error) {
        if (error.code !== 'user_activation_required') throw error;
        await chrome.tabs.create({ url: chrome.runtime.getURL(SETUP_PAGE), active: true });
        return { started: false, via: 'setup_tab', reason: 'Chrome needs a click inside the extension to start the download; a setup tab was opened.' };
      }
    };

    const runCommand = async (command) => {
      switch (command?.action) {
        case 'nano_availability':
          return refresh();
        case 'nano_download':
          return startDownload();
        case 'nano_prompt':
          return callOffscreen('prompt', { command_id: command.id, params: command.params || {} });
        case 'nano_abort':
          return callOffscreen('abort', { command_id: String(command.params?.command_id || '') });
        default:
          throw new Error(`Unsupported Gemini Nano action: ${command?.action}`);
      }
    };

    const handleCommand = async (message) => {
      const command = message?.command;
      const reply = { type: 'result', command_id: command?.id, page_id: pageId, ok: false };
      try {
        reply.result = await runCommand(command);
        reply.ok = true;
      } catch (error) {
        reply.error = errorMessage(error);
      }
      sendControl(reply);
    };

    const onSocketOpen = () => {
      register();
      void refresh();
      clearIntervalFn(refreshTimer);
      refreshTimer = setIntervalFn(() => void refresh(), REFRESH_MS);
    };

    const onSocketClose = () => {
      clearIntervalFn(refreshTimer);
      refreshTimer = null;
    };

    chrome.runtime.onMessage.addListener((message, sender, reply) => {
      if (message?.type === 'A2GENT_NANO_EVENT' && isExtensionSender(sender)) {
        sendControl({ type: 'event', command_id: String(message.command_id || ''), page_id: pageId, event: message.event });
        return false;
      }
      if (message?.type === 'A2GENT_NANO_STATE' && isExtensionSender(sender)) {
        setState(message.state);
        return false;
      }
      if (message?.type === 'A2GENT_NANO_GET_STATE' && isExtensionSender(sender)) {
        void refresh().then((current) => reply({ ok: true, state: current }));
        return true;
      }
      return false;
    });

    return { pageId, handleCommand, onSocketOpen, onSocketClose, refresh, getState: () => state };
  };

  return { install, PAGE_KIND, TARGET };
});

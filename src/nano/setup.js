(function (root, factory) {
  const exported = factory();
  if (typeof module === 'object' && module.exports) module.exports = exported;
  else root.A2gentNanoSetup = exported;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  const STATUS_TEXT = {
    available: 'Gemini Nano is ready. You can close this tab.',
    downloadable: 'Gemini Nano can be downloaded on this device.',
    downloading: 'Chrome is downloading Gemini Nano...',
    unavailable: 'This device or Chrome build cannot run Gemini Nano.',
    unsupported: 'This Chrome has no Prompt API (LanguageModel). Update to Chrome 138+.',
  };

  const statusText = (availability) => STATUS_TEXT[availability] || STATUS_TEXT.unsupported;

  const createSetup = ({ LanguageModel, sendState, ui }) => {
    const render = (availability, progress) => {
      ui.setStatus(statusText(availability));
      ui.setDownloadEnabled(availability === 'downloadable' || availability === 'downloading');
      ui.setProgress(availability === 'downloading' ? progress : null);
    };

    const check = async () => {
      const availability = LanguageModel ? String(await LanguageModel.availability()) : 'unsupported';
      render(availability, 0);
      return availability;
    };

    const download = async () => {
      ui.setError('');
      ui.setDownloadEnabled(false);
      render('downloading', 0);
      sendState({ availability: 'downloading', download_progress: 0 });
      try {
        const session = await LanguageModel.create({
          monitor(target) {
            target.addEventListener('downloadprogress', (event) => {
              const loaded = Number(event.loaded) || 0;
              render('downloading', loaded);
              sendState({ availability: 'downloading', download_progress: loaded });
            });
          },
        });
        session.destroy?.();
        render('available', 1);
        sendState({ availability: 'available' });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ui.setError(message);
        const availability = await check();
        sendState({ availability, error: message });
      }
    };

    return { check, download, render };
  };

  if (typeof document === 'object' && typeof module === 'undefined') {
    const byId = (id) => document.getElementById(id);
    const setup = createSetup({
      LanguageModel: globalThis.LanguageModel,
      sendState: (state) => {
        void chrome.runtime.sendMessage({ type: 'A2GENT_NANO_STATE', state }).catch(() => {});
      },
      ui: {
        setStatus: (text) => { byId('status').textContent = text; },
        setDownloadEnabled: (enabled) => { byId('download').disabled = !enabled; },
        setProgress: (value) => {
          byId('progress').hidden = value === null;
          if (value !== null) byId('progress').value = value;
        },
        setError: (text) => {
          byId('error').hidden = !text;
          byId('error').textContent = text;
        },
      },
    });
    byId('download').addEventListener('click', () => void setup.download());
    void setup.check();
  }

  return { createSetup, statusText };
});

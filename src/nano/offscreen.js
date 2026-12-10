(function (root, factory) {
  const exported = factory();
  if (typeof module === 'object' && module.exports) module.exports = exported;
  else root.A2gentNanoOffscreen = exported;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
  const TARGET = 'a2gent-nano';
  const ACTIVATION_PROBE_MS = 1500;

  const errorMessage = (error) => (error instanceof Error ? error.message : String(error));

  const codedError = (message, code) => Object.assign(new Error(message), { code });

  const splitMessages = (params) => {
    const messages = Array.isArray(params?.messages) ? params.messages : [];
    const last = messages[messages.length - 1];
    if (!last || last.role !== 'user') throw new Error('Gemini Nano prompt must end with a user message.');
    const initialPrompts = messages.slice(0, -1).map(({ role, content }) => ({ role, content: String(content || '') }));
    return { initialPrompts, input: String(last.content || '') };
  };

  const createNanoHandler = ({ getLanguageModel, emit, sendState, probeMs = ACTIVATION_PROBE_MS }) => {
    const controllers = new Map();
    let downloading = null;

    const api = () => {
      const model = getLanguageModel();
      if (!model) throw codedError('This Chrome has no Prompt API (LanguageModel). Update to Chrome 138+.', 'unsupported');
      return model;
    };

    const availability = async () => {
      const model = getLanguageModel();
      if (!model) return { availability: 'unsupported' };
      return { availability: String(await model.availability()) };
    };

    const download = async () => {
      const model = api();
      const current = String(await model.availability());
      if (current === 'available') return { started: false, availability: current };
      if (current === 'unavailable') throw codedError('This device cannot run Gemini Nano.', 'unavailable');
      if (downloading) return { started: true, via: 'offscreen', availability: 'downloading' };

      const monitor = (target) => {
        target.addEventListener('downloadprogress', (event) => {
          sendState({ availability: 'downloading', download_progress: Number(event.loaded) || 0 });
        });
      };
      const creating = model.create({ monitor });
      downloading = creating
        .then((session) => {
          session.destroy?.();
          sendState({ availability: 'available' });
        })
        .catch((error) => {
          if (error?.name !== 'NotAllowedError') sendState({ availability: current, error: errorMessage(error) });
        })
        .finally(() => {
          downloading = null;
        });

      const probe = await Promise.race([
        creating.then(() => 'done', (error) => error),
        new Promise((resolve) => setTimeout(() => resolve('pending'), probeMs)),
      ]);
      if (probe instanceof Error || probe?.name) {
        if (probe.name === 'NotAllowedError') {
          throw codedError('Chrome requires a user click to start the Gemini Nano download.', 'user_activation_required');
        }
        throw probe;
      }
      sendState({ availability: probe === 'done' ? 'available' : 'downloading' });
      return { started: true, via: 'offscreen', availability: probe === 'done' ? 'available' : 'downloading' };
    };

    const sessionOptions = async (model, params, initialPrompts, signal) => {
      const options = { initialPrompts, signal };
      const temperature = Number(params?.temperature);
      if (Number.isFinite(temperature) && temperature > 0 && typeof model.params === 'function') {
        const limits = await model.params();
        options.temperature = Math.min(temperature, Number(limits?.maxTemperature) || temperature);
        options.topK = Number(limits?.defaultTopK) || 3;
      }
      return options;
    };

    const prompt = async (commandId, params) => {
      const model = api();
      const { initialPrompts, input } = splitMessages(params);
      const controller = new AbortController();
      if (commandId) controllers.set(commandId, controller);
      let session;
      try {
        session = await model.create(await sessionOptions(model, params, initialPrompts, controller.signal));
        const promptOptions = { signal: controller.signal };
        if (params?.response_constraint) promptOptions.responseConstraint = params.response_constraint;
        let text = '';
        if (params?.stream) {
          for await (const chunk of session.promptStreaming(input, promptOptions)) {
            const piece = String(chunk);
            text += piece;
            if (piece) emit(commandId, { type: 'delta', text: piece });
          }
        } else {
          text = String(await session.prompt(input, promptOptions));
        }
        return { text, input_usage: Number(session.inputUsage) || 0, input_quota: Number(session.inputQuota) || 0 };
      } finally {
        controllers.delete(commandId);
        session?.destroy?.();
      }
    };

    const abort = (commandId) => {
      const controller = controllers.get(commandId);
      controller?.abort();
      return { aborted: Boolean(controller) };
    };

    const handle = async (message) => {
      switch (message?.action) {
        case 'availability':
          return availability();
        case 'download':
          return download();
        case 'prompt':
          return prompt(String(message.command_id || ''), message.params || {});
        case 'abort':
          return abort(String(message.command_id || ''));
        default:
          throw new Error(`Unsupported Gemini Nano action: ${message?.action}`);
      }
    };

    return { handle };
  };

  const installOffscreen = (chrome, globalScope) => {
    const handler = createNanoHandler({
      getLanguageModel: () => globalScope.LanguageModel,
      emit: (commandId, event) => {
        void chrome.runtime.sendMessage({ type: 'A2GENT_NANO_EVENT', command_id: commandId, event }).catch(() => {});
      },
      sendState: (state) => {
        void chrome.runtime.sendMessage({ type: 'A2GENT_NANO_STATE', state }).catch(() => {});
      },
    });
    chrome.runtime.onMessage.addListener((message, sender, reply) => {
      if (message?.target !== TARGET || sender.id !== chrome.runtime.id || sender.tab) return false;
      handler.handle(message)
        .then((result) => reply({ ok: true, result }))
        .catch((error) => reply({ ok: false, error: errorMessage(error), code: error?.code || '' }));
      return true;
    });
    return handler;
  };

  if (typeof chrome === 'object' && chrome?.runtime?.onMessage && typeof module === 'undefined') {
    installOffscreen(chrome, globalThis);
  }

  return { TARGET, createNanoHandler, installOffscreen, splitMessages };
});

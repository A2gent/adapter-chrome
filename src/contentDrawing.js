(() => {
  if (window.__A2GENT_DRAWING_OVERLAY__) {
    return;
  }

  const { createAnnotation, summarizeAnnotations, MAX_REGION_ELEMENTS } = window.__A2GENT_DRAWING_ANNOTATION__ || {};
  const ROOT_ID = 'a2gent-browser-adapter-drawing-root';
  // WHY: element-mode uses window capture listeners that would otherwise steal clicks
  // from the main task composer (higher z-index panel) while annotation tools stay active.
  const OVERLAY_ROOT_ID = 'a2gent-browser-adapter-root';
  const CHANGE_EVENT = 'A2GENT_DRAWING_CHANGED';
  const DEFAULT_TOOL = 'region';
  const TOOLS = ['region', 'element'];

  let host = null;
  let shadow = null;
  let surface = null;
  let enabled = false;
  let activeTool = DEFAULT_TOOL;
  let drag = null;
  let annotations = [];
  let elementPreview = null;
  let nextNumber = 1;
  let scrollRedrawFrame = null;

  const scrollPosition = () => ({
    x: window.scrollX || window.pageXOffset || document.documentElement?.scrollLeft || document.body?.scrollLeft || 0,
    y: window.scrollY || window.pageYOffset || document.documentElement?.scrollTop || document.body?.scrollTop || 0,
  });

  const pageSize = () => {
    const body = document.body;
    const doc = document.documentElement;
    return {
      width: Math.max(
        window.innerWidth,
        body?.scrollWidth || 0,
        body?.offsetWidth || 0,
        doc?.scrollWidth || 0,
        doc?.offsetWidth || 0,
        doc?.clientWidth || 0,
      ),
      height: Math.max(
        window.innerHeight,
        body?.scrollHeight || 0,
        body?.offsetHeight || 0,
        doc?.scrollHeight || 0,
        doc?.offsetHeight || 0,
        doc?.clientHeight || 0,
      ),
    };
  };

  const viewport = () => {
    const size = pageSize();
    const scroll = scrollPosition();
    return {
      width: window.innerWidth,
      height: window.innerHeight,
      devicePixelRatio: window.devicePixelRatio || 1,
      pageWidth: size.width,
      pageHeight: size.height,
      scrollX: scroll.x,
      scrollY: scroll.y,
    };
  };

  // WHY: annotations must stay attached to page content, not the viewport.
  // WHAT: store geometry in document/page CSS pixels and translate for rendering.
  const pointFromEvent = (event) => {
    const scroll = scrollPosition();
    return { x: event.clientX + scroll.x, y: event.clientY + scroll.y };
  };

  const pointToViewport = (point) => {
    const scroll = scrollPosition();
    return { x: point.x - scroll.x, y: point.y - scroll.y };
  };

  const escapeHtml = (value) => String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');

  // WHY: the note is the user's own request, so it must never be cut; only text scraped from the page is bounded.
  const noteText = (value) => String(value || '').trim();
  const elementText = (value) => noteText(value).slice(0, 500);

  const escapeCss = (value) => (window.CSS?.escape ? window.CSS.escape(value) : String(value).replace(/[^\w-]/g, '\\$&'));

  const selectorFor = (element) => {
    const parts = [];
    for (let node = element; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      if (node.id) {
        parts.unshift(`#${escapeCss(node.id)}`);
        break;
      }
      const tag = node.localName;
      const twins = Array.from(node.parentElement?.children || []).filter((child) => child.localName === tag);
      parts.unshift(twins.length > 1 ? `${escapeCss(tag)}:nth-of-type(${twins.indexOf(node) + 1})` : escapeCss(tag));
    }
    return parts.join(' > ');
  };

  const elementSummary = (element) => {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return null;
    return {
      tag: String(element.tagName || '').toLowerCase(),
      id: element.id || '',
      className: typeof element.className === 'string' ? element.className : '',
      text: elementText(element.innerText || element.textContent || ''),
      selector: selectorFor(element),
    };
  };

  const elementFromViewportPoint = (clientX, clientY) => {
    if (!host) return null;
    // WHY: the host carries pointer-events:auto while drawing, and the inner surface
    // sets pointer-events:auto inline — a descendant override re-enables hit-testing even
    // when the host is set to none, so document.elementFromPoint would just hit our own
    // overlay (retargeted to host) and we'd never see the page element beneath the cursor.
    // WHAT: suppress pointer-events on both the host and the surface for the hit-test.
    const previousHostPointerEvents = host.style.pointerEvents;
    const previousSurfacePointerEvents = surface ? surface.style.pointerEvents : '';
    host.style.pointerEvents = 'none';
    if (surface) surface.style.pointerEvents = 'none';
    try {
      const element = document.elementFromPoint(clientX, clientY);
      if (!element || element === document.documentElement || element === document.body) return null;
      if (element === host || host.contains(element)) return null;
      // Never treat the main adapter panel as a page target for Element tool picks.
      if (element.id === OVERLAY_ROOT_ID || (typeof element.closest === 'function' && element.closest(`#${OVERLAY_ROOT_ID}`))) {
        return null;
      }
      return element;
    } finally {
      host.style.pointerEvents = previousHostPointerEvents;
      if (surface) surface.style.pointerEvents = previousSurfacePointerEvents;
    }
  };

  const boxFromElement = (element) => {
    const rect = element?.getBoundingClientRect?.();
    if (!rect || rect.width < 1 || rect.height < 1) return null;
    const scroll = scrollPosition();
    return {
      x: rect.left + scroll.x,
      y: rect.top + scroll.y,
      width: rect.width,
      height: rect.height,
    };
  };

  // WHY: a rectangle alone says nothing without a screenshot, so it also names the page blocks it covers.
  // WHAT: outermost elements whose box or content fits inside (a heading's box is often far wider than its text);
  // a rectangle drawn inside one block falls back to that block.
  const elementsInRegion = ({ x, y, width, height }) => {
    const tolerance = 4;
    const range = document.createRange();
    const contentBox = (element) => {
      range.selectNodeContents(element);
      return boxFromElement(range);
    };
    const fits = (box) => Boolean(box)
      && box.x >= x - tolerance
      && box.y >= y - tolerance
      && box.x + box.width <= x + width + tolerance
      && box.y + box.height <= y + height + tolerance;
    const covered = new Set();
    const outermost = [];
    for (const element of document.body?.querySelectorAll('*') || []) {
      if (covered.has(element.parentElement)) {
        covered.add(element);
        continue;
      }
      if (element.id === OVERLAY_ROOT_ID || element === host) continue;
      const box = boxFromElement(element);
      const overlaps = box && box.x < x + width && box.x + box.width > x && box.y < y + height && box.y + box.height > y;
      if (overlaps && (fits(box) || fits(contentBox(element)))) {
        covered.add(element);
        outermost.push(element);
      }
    }
    if (outermost.length === 0) {
      const center = pointToViewport({ x: x + width / 2, y: y + height / 2 });
      const element = elementFromViewportPoint(center.x, center.y);
      if (element) outermost.push(element);
    }
    return outermost.slice(0, MAX_REGION_ELEMENTS).map((element) => {
      const summary = elementSummary(element);
      return { ...summary, text: summary.text.slice(0, 160) };
    });
  };

  const isDrawingUiEvent = (event) => {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    return path.some((node) => {
      if (!node) return false;
      // Keep the main prompt/follow-up textarea focusable while Element tool is active.
      if (node.id === OVERLAY_ROOT_ID) return true;
      return typeof node.closest === 'function'
        && Boolean(node.closest('[data-role="annotation-editor"], [data-role="annotation-marker"]'));
    });
  };

  const updateElementPreviewFromPoint = (clientX, clientY) => {
    elementPreview = boxFromElement(elementFromViewportPoint(clientX, clientY));
    redraw();
  };

  const commitElementFromPoint = (clientX, clientY) => {
    const element = elementFromViewportPoint(clientX, clientY);
    const geometry = boxFromElement(element);
    const finished = geometry
      ? createDraftAnnotation({ type: 'element', number: nextNumber, text: '', geometry, element: elementSummary(element) })
      : null;
    elementPreview = geometry;
    if (finished) {
      annotations = [...annotations, finished];
      nextNumber += 1;
      redraw();
      applyVisibility();
      emitChange();
      openEditor(finished);
    } else {
      redraw();
      applyVisibility();
      emitChange();
    }
  };

  const markerAnchor = (annotation) => pointToViewport({ x: annotation.geometry.x, y: annotation.geometry.y });

  const markerText = (annotation) => `[${annotation.number}]`;

  const svgRegion = (annotation) => {
    const topLeft = pointToViewport({ x: annotation.geometry.x, y: annotation.geometry.y });
    return `
      <rect
        class="region-rect"
        x="${topLeft.x}"
        y="${topLeft.y}"
        width="${annotation.geometry.width}"
        height="${annotation.geometry.height}"
        rx="8"
        ry="8"
      ></rect>
    `;
  };

  const svgElement = (annotation) => {
    const topLeft = pointToViewport({ x: annotation.geometry.x, y: annotation.geometry.y });
    const previewClass = annotation.preview ? ' element-preview-rect' : '';
    return `
      <rect
        class="element-rect${previewClass}"
        x="${topLeft.x}"
        y="${topLeft.y}"
        width="${annotation.geometry.width}"
        height="${annotation.geometry.height}"
        rx="4"
        ry="4"
      ></rect>
    `;
  };

  const svgAnnotation = (annotation) => {
    if (annotation.type === 'element') return svgElement(annotation);
    return svgRegion(annotation);
  };

  const previewMarkup = () => {
    if (activeTool === 'element' && elementPreview) {
      return svgElement({ number: nextNumber, type: 'element', text: '', geometry: elementPreview, preview: true });
    }
    if (!drag) return '';
    const draft = createDraftAnnotation({ number: nextNumber, text: '', ...drag });
    if (!draft) return '';
    return svgAnnotation(draft);
  };

  const createDraftAnnotation = ({ type, number, text, start, end, geometry, element, elements }) => {
    if (typeof createAnnotation === 'function') {
      return createAnnotation({ type, number, text, start, end, geometry, element, elements }, viewport());
    }
    return null;
  };

  const emitChange = (extra = {}) => {
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT, {
      detail: {
        enabled,
        activeTool,
        hasAnnotations: annotations.length > 0,
        hasStrokes: annotations.length > 0,
        annotationCount: annotations.length,
        strokeCount: annotations.length,
        annotations: annotations.map((annotation) => ({
          number: annotation.number,
          type: annotation.type,
          text: annotation.text,
        })),
        ...extra,
      },
    }));
  };

  const renderMarkers = () => {
    const markerLayer = shadow?.querySelector('[data-role="marker-layer"]');
    if (!markerLayer) return;
    markerLayer.innerHTML = annotations.map((annotation) => {
      const anchor = markerAnchor(annotation);
      return `
        <button
          type="button"
          class="marker"
          data-role="annotation-marker"
          data-number="${annotation.number}"
          style="left:${Math.round(anchor.x)}px; top:${Math.round(anchor.y)}px;"
          aria-label="Annotation ${annotation.number}: ${escapeHtml(annotation.text || 'no note yet')}"
        >${markerText(annotation)}</button>
      `;
    }).join('');

    markerLayer.querySelectorAll('[data-role="annotation-marker"]').forEach((marker) => {
      const currentAnnotation = () => annotations.find((item) => item.number === Number(marker.getAttribute('data-number')));
      marker.addEventListener('mouseenter', () => {
        const annotation = currentAnnotation();
        if (annotation) showTooltip(annotation);
      });
      marker.addEventListener('focus', () => {
        const annotation = currentAnnotation();
        if (annotation) showTooltip(annotation);
      });
      marker.addEventListener('mouseleave', closeTooltip);
      marker.addEventListener('blur', closeTooltip);
      marker.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        closeTooltip();
        const annotation = currentAnnotation();
        if (annotation) openEditor(annotation);
      });
    });
  };

  const renderShapes = () => {
    const shapeLayer = shadow?.querySelector('[data-role="shape-layer"]');
    if (!shapeLayer) return;
    shapeLayer.innerHTML = `
      <svg class="shape-svg" width="100%" height="100%" aria-hidden="true">
        ${annotations.map((annotation) => svgAnnotation(annotation)).join('')}
        ${previewMarkup()}
      </svg>
    `;
  };

  const redraw = () => {
    renderShapes();
    renderMarkers();
  };

  const scheduleRedraw = () => {
    if (scrollRedrawFrame) return;
    scrollRedrawFrame = window.requestAnimationFrame(() => {
      scrollRedrawFrame = null;
      redraw();
    });
  };

  const editorRole = '[data-role="annotation-editor"]';
  const tooltipRole = '[data-role="annotation-tooltip"]';

  const closeTooltip = () => {
    const tooltip = shadow?.querySelector(tooltipRole);
    if (tooltip) tooltip.remove();
  };

  const closeEditor = () => {
    const editor = shadow?.querySelector(editorRole);
    if (editor) editor.remove();
  };

  const floatingPanelPosition = (annotation, { width = 290, height = 180 } = {}) => {
    const anchor = markerAnchor(annotation);
    const left = Math.min(Math.max(anchor.x + 14, 10), Math.max(10, window.innerWidth - width));
    const top = Math.min(Math.max(anchor.y + 14, 10), Math.max(10, window.innerHeight - height));
    return { left, top };
  };

  const keepFloatingPanelInViewport = (panel) => {
    const bounds = panel.getBoundingClientRect();
    const padding = 10;
    const left = Math.min(Math.max(bounds.left, padding), Math.max(padding, window.innerWidth - bounds.width - padding));
    const top = Math.min(Math.max(bounds.top, padding), Math.max(padding, window.innerHeight - bounds.height - padding));
    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
  };

  const keepOpenPanelsInViewport = () => {
    [editorRole, tooltipRole].forEach((role) => {
      const panel = shadow?.querySelector(role);
      if (panel) keepFloatingPanelInViewport(panel);
    });
  };

  const showTooltip = (annotation) => {
    closeTooltip();
    if (!shadow) return;
    const tooltip = document.createElement('div');
    tooltip.className = 'annotation-tooltip';
    tooltip.setAttribute('data-role', 'annotation-tooltip');
    tooltip.textContent = annotation.text || 'Add note for this reference';
    const position = floatingPanelPosition(annotation, { width: 280, height: 90 });
    tooltip.style.left = `${Math.round(position.left)}px`;
    tooltip.style.top = `${Math.round(position.top)}px`;
    shadow.querySelector('.wrap')?.appendChild(tooltip);
    keepFloatingPanelInViewport(tooltip);
  };

  const annotationTypeLabel = (type) => (type === 'element' ? 'Element' : 'Rectangle');

  const updateAnnotationText = (number, text, { emit = true } = {}) => {
    const nextText = noteText(text);
    annotations = annotations.map((annotation) => (
      annotation.number === number ? { ...annotation, text: nextText } : annotation
    ));
    redraw();
    const annotation = annotations.find((item) => item.number === number);
    if (emit && annotation) {
      emitChange({ committedReference: { number: annotation.number, type: annotation.type, text: annotation.text } });
    }
    return annotation || null;
  };

  const openEditor = (annotation) => {
    closeTooltip();
    closeEditor();
    if (!shadow) return;
    const position = floatingPanelPosition(annotation);
    const editor = document.createElement('div');
    editor.className = 'annotation-editor';
    editor.setAttribute('data-role', 'annotation-editor');
    editor.style.left = `${Math.round(position.left)}px`;
    editor.style.top = `${Math.round(position.top)}px`;
    editor.innerHTML = `
      <label>
        <span>${markerText(annotation)} ${annotationTypeLabel(annotation.type)} note</span>
        <textarea data-role="annotation-text" rows="4" placeholder="Example: resize this button">${escapeHtml(annotation.text)}</textarea>
      </label>
      <div class="editor-actions">
        <button type="button" data-role="annotation-delete" class="danger">Delete</button>
        <button type="button" data-role="annotation-done" class="primary">Done</button>
      </div>
    `;
    shadow.querySelector('.wrap')?.appendChild(editor);
    // Use the rendered dimensions so the full Done/Delete row stays visible even when the note grows.
    keepFloatingPanelInViewport(editor);
    const textarea = editor.querySelector('[data-role="annotation-text"]');
    textarea?.addEventListener('input', (event) => updateAnnotationText(annotation.number, event.target.value, { emit: false }));
    editor.querySelector('[data-role="annotation-delete"]')?.addEventListener('click', (event) => {
      event.preventDefault();
      annotations = annotations.filter((item) => item.number !== annotation.number);
      closeTooltip();
      closeEditor();
      redraw();
      emitChange({ removedReference: { number: annotation.number } });
      emitChange();
    });
    editor.querySelector('[data-role="annotation-done"]')?.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const committed = updateAnnotationText(annotation.number, textarea?.value || '', { emit: false });
      if (committed) {
        emitChange({ committedReference: { number: committed.number, type: committed.type, text: committed.text } });
      }
      closeEditor();
    });
    textarea?.focus({ preventScroll: true });
    textarea?.setSelectionRange(String(textarea.value || '').length, String(textarea.value || '').length);
  };

  // WHY: pages that set CSS zoom on <html> (Caesar desktop UI scaling) render this fixed host zoomed,
  // while pointer coordinates stay in client space, so annotations drew offset from the cursor.
  // WHAT: measure how many client px a 100px box occupies and counter-zoom the host to 1:1.
  // Measured, not read from computed zoom, because browsers differ on what zoom does to client coords.
  const syncHostZoom = () => {
    if (!host) return;
    host.style.zoom = '1';
    const probe = document.createElement('div');
    probe.style.cssText = 'position:fixed;left:0;top:0;width:100px;height:1px;visibility:hidden;pointer-events:none';
    host.appendChild(probe);
    const ratio = probe.getBoundingClientRect().width / 100;
    probe.remove();
    if (ratio > 0 && Math.abs(ratio - 1) > 0.001) host.style.zoom = String(1 / ratio);
  };

  const applyVisibility = () => {
    if (!host) return;
    const visible = enabled || annotations.length > 0 || Boolean(drag);
    const sharedApi = window.__A2GENT_CONTENT_SCRIPT_SHARED__;
    // WHY: annotation chrome must stay above page max-z-index UI while remaining under the chat panel.
    // WHAT: promote via shared top-layer helper (popover / max z-index), keep below the chat host.
    if (typeof sharedApi?.setOverlayHostTopLayer === 'function') {
      sharedApi.setOverlayHostTopLayer(host, visible, {
        zIndex: sharedApi.DRAWING_TOP_LAYER_Z_INDEX || 2147483647,
        pointerEvents: enabled ? 'auto' : 'none',
      });
      // Keep the chat panel above the drawing surface in the shared top-layer stack.
      const chatHost = document.getElementById('a2gent-browser-adapter-root');
      if (visible && chatHost) {
        try {
          sharedApi.setOverlayHostTopLayer(chatHost, true, {
            zIndex: sharedApi.OVERLAY_TOP_LAYER_Z_INDEX || 2147483647,
            pointerEvents: 'none',
            raise: true,
          });
        } catch {
          // Ignore when chat host cannot be re-stacked.
        }
      }
    } else {
      host.style.display = visible ? 'block' : 'none';
      host.style.pointerEvents = enabled ? 'auto' : 'none';
    }
    if (visible) syncHostZoom();
    if (surface) surface.style.pointerEvents = enabled ? 'auto' : 'none';
    if (surface) surface.classList.toggle('is-element-tool', enabled && activeTool === 'element');
  };

  const setTool = (tool) => {
    if (!TOOLS.includes(tool)) return;
    activeTool = tool;
    redraw();
    applyVisibility();
    emitChange();
  };

  const ensureOverlay = () => {
    if (host && shadow && surface) return;

    host = document.createElement('div');
    host.id = ROOT_ID;
    host.setAttribute('dir', 'ltr');
    host.style.display = 'none';
    host.style.position = 'fixed';
    host.style.inset = '0';
    host.style.zIndex = '2147483646';
    host.style.pointerEvents = 'none';
    document.documentElement.appendChild(host);
    window.__A2GENT_CONTENT_SCRIPT_SHARED__?.protectOverlayHost?.(host);
    // Typing a note must not trigger the page's own keyboard shortcuts.
    for (const type of ['keydown', 'keypress', 'keyup']) host.addEventListener(type, (event) => event.stopPropagation());

    shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        :host {
          all: initial;
          /* WHY: popover UA styles center a bordered dialog; keep a transparent full-viewport stacking host. */
          position: fixed;
          inset: 0;
          width: 100vw;
          height: 100vh;
          margin: 0;
          padding: 0;
          border: none;
          background: transparent;
          overflow: visible;
        }
        .wrap { position: fixed; inset: 0; direction: ltr; unicode-bidi: isolate; text-align: left; font: 13px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
        .surface { position: absolute; inset: 0; z-index: 1; cursor: crosshair; touch-action: none; }
        .surface.is-element-tool { cursor: cell; }
        .shape-layer, .marker-layer { position: absolute; inset: 0; pointer-events: none; }
        .shape-layer { z-index: 2; }
        .shape-svg { position: absolute; inset: 0; overflow: visible; pointer-events: none; }
        .region-rect {
          fill: none;
          stroke: #ff3b30;
          stroke-width: 8;
          stroke-linejoin: round;
          vector-effect: non-scaling-stroke;
          filter: drop-shadow(0 2px 5px rgba(0,0,0,.62));
        }
        .element-rect {
          fill: rgba(255, 59, 48, 0.10);
          stroke: #ff3b30;
          stroke-width: 2;
          stroke-linejoin: round;
          vector-effect: non-scaling-stroke;
          filter: drop-shadow(0 1px 3px rgba(0,0,0,.45));
        }
        .element-preview-rect {
          fill: rgba(255, 59, 48, 0.16);
          stroke: #ff3b30;
          stroke-dasharray: 6 4;
        }
        .marker-layer { z-index: 3; }
        .marker {
          position: absolute;
          transform: translate(-50%, -50%);
          min-width: 30px;
          height: 30px;
          padding: 0 7px;
          border: 2px solid #fff;
          border-radius: 999px;
          background: #ff3b30;
          color: #fff;
          box-shadow: 0 4px 14px rgba(0,0,0,.42);
          font: 800 13px/26px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          pointer-events: auto;
          user-select: none;
        }
        .annotation-tooltip {
          position: fixed;
          z-index: 5;
          max-width: 280px;
          max-height: 40vh;
          overflow: hidden;
          padding: 7px 9px;
          border-radius: 8px;
          background: rgba(17, 24, 39, .96);
          color: #f9fafb;
          box-shadow: 0 8px 28px rgba(0,0,0,.34);
          font: 12px/1.35 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          white-space: normal;
          overflow-wrap: anywhere;
          pointer-events: none;
        }
        .editor-actions button {
          border: 0;
          border-radius: 999px;
          padding: 7px 11px;
          color: #f7fbff;
          background: rgba(255,255,255,.12);
          cursor: pointer;
          font: inherit;
        }
        .editor-actions button.primary { background: #ffd166; color: #111827; font-weight: 800; }
        .editor-actions button.danger { background: rgba(255, 95, 86, .22); color: #ffb4b4; }
        .annotation-editor {
          position: fixed;
          z-index: 5;
          box-sizing: border-box;
          width: 280px;
          height: 200px;
          max-width: calc(100vw - 20px);
          max-height: calc(100vh - 20px);
          display: grid;
          gap: 8px;
          padding: 10px;
          border: 1px solid rgba(255,255,255,.14);
          border-radius: 12px;
          background: rgba(17, 24, 39, .96);
          color: #f9fafb;
          box-shadow: 0 14px 42px rgba(0,0,0,.38);
          overflow: auto;
          pointer-events: auto;
        }
        .annotation-editor label { display: grid; gap: 6px; }
        .annotation-editor span { color: #cbd5e1; font-size: 12px; font-weight: 700; }
        .annotation-editor textarea {
          min-height: 96px;
          resize: vertical;
          border: 1px solid rgba(155, 181, 220, .35);
          border-radius: 9px;
          background: rgba(255,255,255,.08);
          color: #fff;
          padding: 8px;
          font: inherit;
          outline: none;
        }
        .annotation-editor textarea:focus { border-color: rgba(255, 209, 102, .95); }
        .editor-actions { position: sticky; bottom: 0; display: flex; justify-content: flex-end; gap: 7px; padding-top: 4px; background: rgba(17, 24, 39, .96); }
      </style>
      <div class="wrap">
        <div class="surface" data-role="surface" aria-label="A2gent numbered annotation surface"></div>
        <div class="shape-layer" data-role="shape-layer"></div>
        <div class="marker-layer" data-role="marker-layer"></div>
      </div>
    `;
    surface = shadow.querySelector('[data-role="surface"]');

    surface.addEventListener('pointerdown', (event) => {
      if (!enabled || event.button !== 0) return;
      if (event.target?.closest?.('[data-role="annotation-editor"], [data-role="annotation-marker"]')) return;
      event.preventDefault();
      event.stopPropagation();
      closeEditor();
      if (activeTool === 'element') {
        commitElementFromPoint(event.clientX, event.clientY);
        return;
      }
      elementPreview = null;
      drag = {
        type: activeTool,
        pointerId: event.pointerId,
        start: pointFromEvent(event),
        end: pointFromEvent(event),
      };
      try {
        surface.setPointerCapture(event.pointerId);
      } catch {
        // Pointer capture is best-effort; annotation dragging still works through normal pointer events.
      }
      redraw();
      emitChange();
    });

    surface.addEventListener('pointermove', (event) => {
      if (!enabled) return;
      if (activeTool === 'element' && !drag) {
        updateElementPreviewFromPoint(event.clientX, event.clientY);
        return;
      }
      if (!drag || event.pointerId !== drag.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      drag = { ...drag, end: pointFromEvent(event) };
      redraw();
    });

    const finishDrag = (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      event.preventDefault();
      event.stopPropagation();
      const draft = createDraftAnnotation({ ...drag, number: nextNumber, text: '' });
      const finished = draft && createDraftAnnotation({ ...draft, elements: elementsInRegion(draft.geometry) });
      drag = null;
      try {
        surface.releasePointerCapture(event.pointerId);
      } catch {
        // Ignore release failures when the browser has already dropped capture.
      }
      if (finished) {
        annotations = [...annotations, finished];
        nextNumber += 1;
        redraw();
        applyVisibility();
        emitChange();
        openEditor(finished);
      } else {
        redraw();
        applyVisibility();
        emitChange();
      }
    };

    surface.addEventListener('pointerup', finishDrag);
    surface.addEventListener('pointercancel', finishDrag);

    // WHY: the visual shape layer can sit above the input surface, and pages can have
    // unusual stacking contexts. WHAT: capture element-mode pointer activity at window
    // level so hover highlighting and click selection keep working regardless of layer hit-testing.
    window.addEventListener('pointermove', (event) => {
      if (!enabled || activeTool !== 'element' || drag || isDrawingUiEvent(event)) return;
      updateElementPreviewFromPoint(event.clientX, event.clientY);
    }, { capture: true });
    window.addEventListener('pointerdown', (event) => {
      if (!enabled || activeTool !== 'element' || event.button !== 0 || isDrawingUiEvent(event)) return;
      event.preventDefault();
      event.stopPropagation();
      closeEditor();
      commitElementFromPoint(event.clientX, event.clientY);
    }, { capture: true });

    window.addEventListener('resize', () => {
      scheduleRedraw();
      keepOpenPanelsInViewport();
    });
    window.addEventListener('scroll', scheduleRedraw, { passive: true });
    redraw();
    applyVisibility();
  };

  const setEnabled = (nextEnabled) => {
    ensureOverlay();
    enabled = Boolean(nextEnabled);
    if (enabled) {
      activeTool = DEFAULT_TOOL;
    } else {
      drag = null;
      elementPreview = null;
      closeTooltip();
      closeEditor();
    }
    redraw();
    applyVisibility();
    emitChange();
  };

  const clear = ({ exit = true } = {}) => {
    annotations = [];
    drag = null;
    elementPreview = null;
    nextNumber = 1;
    closeTooltip();
    closeEditor();
    if (exit) {
      enabled = false;
    }
    redraw();
    applyVisibility();
    emitChange();
  };

  const remove = (numbers) => {
    annotations = annotations.filter((annotation) => !numbers.includes(annotation.number));
    closeTooltip();
    closeEditor();
    redraw();
    applyVisibility();
    emitChange();
  };

  window.__A2GENT_DRAWING_OVERLAY__ = {
    changeEvent: CHANGE_EVENT,
    rootId: ROOT_ID,
    remove,
    startNumberingFrom(number) {
      nextNumber = Math.max(nextNumber, number);
    },
    setEnabled,
    toggle() {
      setEnabled(!enabled);
    },
    clear,
    setTool,
    getActiveTool() {
      return activeTool;
    },
    isEnabled() {
      return enabled;
    },
    hasStrokes() {
      return annotations.length > 0;
    },
    hasAnnotations() {
      return annotations.length > 0;
    },
    getSummary() {
      if (typeof summarizeAnnotations !== 'function' || annotations.length === 0) return null;
      // WHY: marks must survive the page getting shorter (another screen of a design), so stored geometry is not clamped again.
      return summarizeAnnotations(annotations, {
        ...viewport(),
        pageWidth: Number.MAX_SAFE_INTEGER,
        pageHeight: Number.MAX_SAFE_INTEGER,
      });
    },
  };
})();

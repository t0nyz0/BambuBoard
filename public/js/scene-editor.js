// OBS scene-collection editor.
//   Loads a template, saved draft, or uploaded JSON and renders the selected scene
//   as a scaled 1920×1080 canvas with live widget iframes positioned at their
//   real OBS coordinates. Drag to move, drag the bottom-right handle to
//   resize. Click a widget tile to open the inspector for theme/accent/font
//   plus exact position and size. Save the draft independently of Live.
//
// Round-trip safety: we keep the original parsed JSON in `state.original`
// and only mutate the *items* inside the active scene's `settings.items[]`
// (and the corresponding browser_source URLs when widget customizations are
// applied). All other top-level fields, sources, transitions, hotkeys etc.
// are passed through verbatim.

// Default canvas dimensions; overridden when a loaded scene specifies its own
// `resolution` field (e.g. ultra-wide or 4K scenes). Keeping these as `let`
// so loadCollection() can update them.
let CANVAS_W = 1920;
let CANVAS_H = 1080;

const state = {
  original: null,        // the loaded scene-collection JSON
  sceneName: null,       // currently-selected OBS scene name *inside* the collection
  savedSlug: null,       // stable storage ID of this collection
  savedRevision: null,
  savedName: '',
  draftName: '',
  draftConflict: false,
  liveSceneName: null,   // scene in this collection chosen for live output
  live: null,            // current output metadata from the server
  sources: {},           // name → source object (lookup)
  items: [],             // scene items, in render order
  renderedScene: null,   // scene owning the mounted preview items
  selectedIndex: -1,
  customizations: {},    // source UUID/name → { theme, accent, fontSize, bindings }
  zoom: 1,
  zoomSelected: false,
  // Scene edits and whole-draft edits have separate scope in the undo history.
  history: [],
  future: [],
  pendingEdit: null,
  savedCollection: null,
  savedFingerprint: null,
  loaderValue: null,
  loading: false,
  saving: false,
};

const SNAP_GRID = 10;       // px when shift held during drag
const SNAP_PROXIMITY = 8;   // px — snap to widget edges when within this distance
const compactEditor = window.matchMedia('(max-width: 700px)');

const els = {
  canvas:    () => document.getElementById('canvas'),
  wrap:      () => document.getElementById('canvas-wrap'),
  shell:     () => document.getElementById('canvas-shell'),
  loader:    () => document.getElementById('loader'),
  scenes:    () => document.getElementById('scene-picker'),
  liveScenes: () => document.getElementById('live-scene-picker'),
  draftName: () => document.getElementById('draft-name'),
  fileIn:    () => document.getElementById('file-input'),
  inspector: () => document.getElementById('inspector'),
  diff:      () => document.getElementById('diff'),
  zoomLbl:   () => document.getElementById('zoom-label'),
  layersPanel: () => document.getElementById('layers-panel'),
  layersList:  () => document.getElementById('layers-panel-list'),
};

const widgetSlugRe = /\/widgets\/([a-zA-Z0-9_\-]+)\//;
const isWidgetSrc = (src) =>
  src?.id === 'browser_source'
  && widgetSlugRe.test(parseBrowserSourceUrl(src.settings?.url)?.pathname || '');
const widgetSlugOf = (src) => {
  const m = parseBrowserSourceUrl(src.settings?.url)?.pathname.match(widgetSlugRe);
  return m ? m[1] : null;
};

// Build an iframe styled to OBS's browser-source rendering pipeline: paint
// at the source's natural viewport (settings.{width,height}) then visually
// scale to the rendered on-canvas size. Used by both the widget and the
// generic browser_source branches so the styling stays consistent.
function mkIframe (url, title, sz) {
  const iframe = document.createElement('iframe');
  iframe.src = url;
  iframe.title = title;
  iframe.loading = 'lazy';
  iframe.tabIndex = -1;
  iframe.setAttribute('aria-hidden', 'true');
  iframe.inert = true;
  iframe.style.width  = sz.naturalW + 'px';
  iframe.style.height = sz.naturalH + 'px';
  iframe.style.transformOrigin = 'top left';
  iframe.style.transform = `scale(${sz.scaleX}, ${sz.scaleY})`;
  return iframe;
}

// OBS browser-source `settings.css` is injected by OBS into the body of the
// loaded page when it renders. We replicate that for our same-origin widgets
// by waiting for the iframe to load and appending a <style> tag to its head.
// Critical for visual fidelity — the H2D scene relies on this CSS to give the
// logo a rounded dark backdrop and the notes widget a translucent black bar.
function injectObsCss (iframe, css) {
  if (!css) return;
  iframe.addEventListener('load', () => {
    try {
      const doc = iframe.contentDocument;
      if (!doc) return;
      const style = doc.createElement('style');
      style.setAttribute('data-obs-source-css', '');
      style.textContent = css;
      doc.head.appendChild(style);
    } catch (_) { /* cross-origin or detached; nothing we can do */ }
  });
}

// For cross-origin iframes (e.g. the trademark image hosted on AWS) we can't
// touch contentDocument. Approximate the OBS-applied CSS by parsing the most
// common body-level rules (background, border-radius, padding, margin) out of
// the settings.css string and applying them to a wrapper element instead.
// Imperfect but covers ~95% of real-world OBS settings.css usage.
function applyObsCssApprox (wrapper, css) {
  if (!css) return;
  // Strip any selector wrapping; consider only the rules inside `body { ... }`
  // (the conventional OBS pattern) plus loose top-level rules.
  const bodyMatch = css.match(/body\s*\{([^}]*)\}/);
  const rules = (bodyMatch ? bodyMatch[1] : css).trim();
  if (!rules) return;
  // Allowlist of properties that map cleanly onto a wrapper div.
  const ALLOW = ['background', 'background-color', 'border-radius', 'padding', 'margin', 'box-shadow', 'border'];
  rules.split(';').forEach(decl => {
    const ix = decl.indexOf(':');
    if (ix < 0) return;
    const prop = decl.slice(0, ix).trim().toLowerCase();
    const val  = decl.slice(ix + 1).trim();
    if (ALLOW.includes(prop) && val) {
      wrapper.style.setProperty(prop, val);
    }
  });
  wrapper.style.boxSizing = 'border-box';
  wrapper.style.overflow = 'hidden';
}

// OBS color_source.color is a packed 32-bit ABGR int.
// Bits: 31-24 alpha, 23-16 blue, 15-8 green, 7-0 red.
function obsColorToCss (n) {
  if (typeof n !== 'number') return '#000';
  const a = ((n >>> 24) & 0xFF) / 255;
  const b = (n >>> 16) & 0xFF;
  const g = (n >>> 8) & 0xFF;
  const r = n & 0xFF;
  return `rgba(${r},${g},${b},${a})`;
}

// A scene's history records only the fields its own edit changed. An undo in
// one scene must not restore earlier copies of other scenes or shared sources.
function captureDraft () {
  const { sources, ...collection } = structuredClone(state.original);
  const byKey = Object.create(null);
  const counts = new Map();
  for (const source of sources) {
    const name = source?.name;
    const occurrence = (counts.get(name) || 0) + 1;
    counts.set(name, occurrence);
    const key = JSON.stringify([name, occurrence]);
    if (source?.id === 'scene' && name === state.sceneName) source.settings.items = structuredClone(state.items);
    byKey[key] = source;
  }
  return { collection, sources: byKey, customizations: structuredClone(state.customizations), draftName: state.draftName, liveSceneName: state.liveSceneName };
}

function sameEditValue (a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function collectEditChanges (before, after, path, changes) {
  if (sameEditValue(before, after)) return;
  if (before && after && typeof before === 'object' && typeof after === 'object' && !Array.isArray(before) && !Array.isArray(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      collectEditChanges(Object.hasOwn(before, key) ? before[key] : undefined, Object.hasOwn(after, key) ? after[key] : undefined, [...path, key], changes);
    }
  } else {
    changes.push({ path, before, after });
  }
}

function finishEdit (selection) {
  const pending = state.pendingEdit;
  if (!pending) return;
  state.pendingEdit = null;
  const changes = [];
  collectEditChanges(pending.before, captureDraft(), [], changes);
  if (!changes.length) return;
  state.history.push({ scope: pending.scope, changes, selection });
  if (state.history.length > 100) state.history.shift();
  state.future = state.future.filter(entry => pending.scope !== null && entry.scope !== null && entry.scope !== pending.scope);
}

function snapshot (scope = state.sceneName) {
  if (!state.original) return;
  finishEdit();
  state.pendingEdit = { scope, before: captureDraft() };
  updateUndoButtons();
}

function historyIndex (stack) {
  return stack.findLastIndex(entry => entry.scope === null || entry.scope === state.sceneName);
}

function selectedLayerRef () {
  const item = state.items[state.selectedIndex];
  return item ? {
    id: item.id,
    name: item.name,
    occurrence: state.items.slice(0, state.selectedIndex).filter(other => other.name === item.name).length,
  } : null;
}

function replayEdit (from, to, expected, replacement) {
  const index = historyIndex(state[from]);
  if (index < 0) return updateUndoButtons();
  const entry = state[from][index];
  const edit = captureDraft();
  for (const change of entry.changes) {
    const path = change.path;
    const parent = path.slice(0, -1).reduce((obj, key) => obj && Object.hasOwn(obj, key) ? obj[key] : undefined, edit);
    const key = path.at(-1);
    const value = parent && Object.hasOwn(parent, key) ? parent[key] : undefined;
    if (!parent || !sameEditValue(value, change[expected])) {
      window.toast('A later edit changed one of the same settings. Undo that edit first.', 'error');
      return updateUndoButtons();
    }
    if (change[replacement] === undefined) delete parent[key];
    else Object.defineProperty(parent, key, { value: structuredClone(change[replacement]), writable: true, enumerable: true, configurable: true });
  }
  const selection = entry.selection ? entry.selection[replacement] : selectedLayerRef();
  const active = document.activeElement;
  const restoreLayerFocus = entry.selection && els.layersList().contains(active);
  const inspectorFocused = els.inspector().contains(active);
  state[from].splice(index, 1);
  state[to].push(entry);
  hydrateCollection({ ...edit.collection, sources: Object.values(edit.sources) }, { draftName: edit.draftName, liveSceneName: edit.liveSceneName, sceneName: state.sceneName, customizations: edit.customizations, selection });
  if (entry.selection && state.selectedIndex < 0) {
    deselectItem();
    if (inspectorFocused) focusLayersButton();
  } else if (restoreLayerFocus) {
    els.layersList().querySelector('.layer-row.selected .lr-name')?.focus({ preventScroll: true });
  }
  updateUndoButtons();
}

function undo () {
  finishEdit();
  replayEdit('history', 'future', 'after', 'before');
}

function redo () {
  finishEdit();
  replayEdit('future', 'history', 'before', 'after');
}

function updateUndoButtons () {
  const pending = state.pendingEdit?.scope;
  const currentEdit = pending === null || pending === state.sceneName;
  document.getElementById('undo-btn').disabled = !state.original || (!currentEdit && historyIndex(state.history) < 0);
  document.getElementById('redo-btn').disabled = !state.original || currentEdit || historyIndex(state.future) < 0;
}

let loadRequest = 0;

// ---- bootstrap ----
(async function init () {
  els.loader().addEventListener('change', onLoaderChange);
  document.getElementById('retry-layouts-btn').addEventListener('click', populateLoader);
  populateLoader();
  fitZoom();
  // Re-fit on window resize, and also when the shell itself changes size
  // (e.g. nav collapses, toast pushes content). ResizeObserver fires on the
  // shell directly so we don't depend on layout side-effects to bubble up.
  window.addEventListener('resize', fitZoom);
  if (window.ResizeObserver) {
    new ResizeObserver(fitZoom).observe(els.shell());
    document.addEventListener('DOMContentLoaded', () => {
      const nav = document.querySelector('.nav');
      if (!nav) return;
      const setNavHeight = () => document.documentElement.style.setProperty('--editor-nav-height', `${nav.getBoundingClientRect().height}px`);
      setNavHeight();
      new ResizeObserver(setNavHeight).observe(nav);
    }, { once: true });
  }

  // Keyboard shortcuts:
  //   Arrow keys: nudge selected item 1px (10px with Shift)
  //   Cmd/Ctrl+Z: undo, Cmd/Ctrl+Shift+Z (or +Y): redo
  //   Delete or Backspace: remove the selected unlocked layer
  //   Esc: deselect
  document.addEventListener('keydown', (e) => {
    const target = e.target;
    if (e.defaultPrevented || !(target instanceof Element) ||
        target.closest('input, textarea, select, [contenteditable], [role="textbox"], dialog[open]')) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (e.isComposing || e.keyCode === 229 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey ||
          document.designMode === 'on' || document.querySelector('dialog[open], [aria-modal="true"]:not([hidden])') ||
          target.closest('[role="dialog"], [role="alertdialog"]') ||
          !target.closest('.editor-workspace')) return;
      // Block native Backspace navigation even after removal moves focus.
      if (e.key === 'Backspace') e.preventDefault();
      if (e.repeat || !target.closest('#canvas, .layer-row.selected, #inspector')) return;
      e.preventDefault();
      removeLayer(state.selectedIndex);
      return;
    }
    const meta = e.metaKey || e.ctrlKey;
    if (meta && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
      return;
    }
    if (meta && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
    if (e.key === 'Escape' && e.target.closest('.editor-workspace')) {
      const fromInspector = Boolean(e.target.closest('#inspector'));
      deselectItem();
      if (fromInspector) focusLayersButton();
      return;
    }
    if (state.selectedIndex < 0 || !e.target.closest('#canvas, .layer-row.selected .lr-name')) return;
    if (e.altKey || meta || e.isComposing || e.keyCode === 229) return;
    const step = e.shiftKey ? 10 : 1;
    let dx = 0, dy = 0;
    if (e.key === 'ArrowLeft')  dx = -step;
    if (e.key === 'ArrowRight') dx =  step;
    if (e.key === 'ArrowUp')    dy = -step;
    if (e.key === 'ArrowDown')  dy =  step;
    if (dx === 0 && dy === 0) return;
    e.preventDefault();
    if (state.items[state.selectedIndex]?.locked) return;
    snapshot();
    const item = state.items[state.selectedIndex];
    item.pos = { x: (item.pos?.x || 0) + dx, y: (item.pos?.y || 0) + dy };
    applyToDom(state.selectedIndex);
    refreshInspector();
    updateDiff();
  });

  els.fileIn().addEventListener('change', onFileUpload);
  document.getElementById('save-btn').addEventListener('click', onSave);
  document.getElementById('save-copy-btn').addEventListener('click', onSaveCopy);
  document.getElementById('preview-btn').addEventListener('click', onPreview);
  document.getElementById('draft-preview-btn').addEventListener('click', () => setPreviewMode(false));
  document.getElementById('live-preview-btn').addEventListener('click', () => setPreviewMode(true));
  document.getElementById('zoom-selected-btn').addEventListener('click', () => {
    state.zoomSelected = !state.zoomSelected;
    fitZoom();
  });
  document.getElementById('golive-btn').addEventListener('click', onGoLive);
  document.getElementById('restore-live-btn').addEventListener('click', restoreLive);
  document.getElementById('reset-btn').addEventListener('click', resetDraft);
  els.draftName().addEventListener('input', event => {
    if (!state.nameEditing) { snapshot(null); state.nameEditing = true; }
    state.draftName = event.target.value;
    updateDiff();
  });
  els.draftName().addEventListener('blur', () => {
    if (!state.nameEditing) return;
    state.nameEditing = false;
    finishEdit();
    updateUndoButtons();
  });
  els.liveScenes().addEventListener('change', event => {
    snapshot(null);
    state.liveSceneName = event.target.value;
    finishEdit();
    updateUndoButtons();
    updateDiff();
  });
  document.getElementById('undo-btn').addEventListener('click', undo);
  document.getElementById('redo-btn').addEventListener('click', redo);
  document.getElementById('autolayout-btn').addEventListener('click', autoLayout);
  document.getElementById('canvas-res-btn').addEventListener('click', pickCanvasResolution);
  updateCanvasInfoBtn();

  // Keep each iframe’s measurements separate, including repeated widget types.
  state.measuredFrames = new WeakSet();
  window.addEventListener('message', (event) => {
    const message = event.data;
    if (event.origin !== location.origin || !['bambuboard:size', 'bambuboard:gcode-view-ready'].includes(message?.type)) return;
    const frame = Array.from(els.canvas().querySelectorAll('.scene-item iframe')).find(iframe => iframe.contentWindow === event.source);
    if (!frame) return;
    if (message.type === 'bambuboard:gcode-view-ready') {
      const source = state.sources[frame._widgetSourceName];
      if (isWidgetSrc(source) && widgetSlugOf(source) === 'gcode-viz') sendGcodeView(frame, source);
      return;
    }
    const { slug, w, h } = message;
    if (!slug || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return;
    if (!frame.getAttribute('src')?.startsWith(`/widgets/${slug}/`)) return;
    state.measuredFrames.add(frame);
    const item = state.items[state.selectedIndex];
    const source = state.sources[item?.name];
    if (frame === selectedWidgetFrame()) refreshAutoSizeButton(item, source);
  });
  document.getElementById('inspector-close').addEventListener('click', () => {
    deselectItem();
    focusLayersButton();
  });
  document.addEventListener('click', (e) => {
    if (e.target.closest('.canvas-shell') && !e.target.closest('.scene-item')) deselectItem();
  });

  for (const panel of ['layers', 'widgets', 'inspector']) {
    const toggle = panelControl(panel);
    toggle.addEventListener('click', () => {
      const open = toggle.getAttribute('aria-expanded') === 'true';
      showPanel(open ? (panel === 'layers' ? 'none' : 'layers') : panel);
    });
  }
  document.getElementById('widget-drawer-close').addEventListener('click', () => {
    showPanel('layers');
    panelControl('widgets').focus();
  });
  document.getElementById('layers-panel-close').addEventListener('click', () => {
    showPanel('none');
    focusLayersButton();
  });
  document.getElementById('layer-front').addEventListener('click', () => moveItemFromTo(state.selectedIndex, state.items.length - 1));
  document.getElementById('layer-back').addEventListener('click', () => moveItemFromTo(state.selectedIndex, 0));
  compactEditor.addEventListener('change', updatePanelButtons);
  updatePanelButtons();
  populateWidgetDrawer();

  // Canvas drop target — accept widgets dragged from the drawer
  setupCanvasDrop();
})();

async function loadLayoutJson(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(url, { cache: 'no-store', signal: controller.signal });
    return response.ok ? await response.json() : null;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function loadLayoutOptions(url) {
  const options = await loadLayoutJson(url);
  return Array.isArray(options) ? options.filter(item => typeof item?.slug === 'string') : null;
}

async function populateLoader () {
  const startingRequest = loadRequest;
  const retry = document.getElementById('retry-layouts-btn');
  const retryFocused = document.activeElement === retry;
  retry.disabled = true;
  const [templates, drafts, status] = await Promise.all([
    loadLayoutOptions('/api/obs/templates'),
    loadLayoutOptions('/api/obs/scenes'),
    loadLayoutJson('/api/status'),
  ]);
  if (templates) state.layoutTemplates = templates;
  if (drafts) state.layoutDrafts = drafts;
  const tplR = state.layoutTemplates || [];
  const scnR = state.layoutDrafts || [];
  const sel = els.loader();
  const statusLabel = document.getElementById('layout-load-status');
  statusLabel.hidden = Boolean(templates && drafts);
  statusLabel.textContent = !templates || !drafts ? 'Some layouts could not be loaded.' : '';
  retry.hidden = Boolean(templates && drafts);
  retry.disabled = false;
  const selected = sel.value || state.loaderValue || '';
  function group(label, items, prefix) {
    const group = document.createElement('optgroup');
    group.label = label;
    for (const item of items) {
      const value = prefix + item.slug;
      group.appendChild(new Option(item.label || item.name || item.slug, value, false, value === selected));
    }
    return group;
  }
  sel.replaceChildren(new Option('— pick a starting point —', ''));
  if (tplR.length) sel.appendChild(group('Templates', tplR, 'tpl:'));
  if (scnR.length) sel.appendChild(group('Saved scenes', scnR, 'scn:'));
  sel.appendChild(group('From file', [{ slug: 'upload', label: 'Upload a .json file…' }], ''));
  if (retryFocused && retry.hidden && !sel.disabled) sel.focus({ preventScroll: true });

  // Auto-select the template that matches the connected printer's type so
  // users don't have to pick from the dropdown on every page load. Looks at
  // each template's `recommendedTypes` field — a template with the printer's
  // type in that list wins. If no exact match exists, fall back to default-x1
  // (covers X1/P1/A1 — the largest printer family). Show a brief loading
  // indicator while the template fetches, and dispatch a window event when
  // the scene is loaded so the stepper UI can mark Step 3 as in-progress.
  if (startingRequest !== loadRequest || state.original) return;
  const active = await refreshPublicationState();
  if (startingRequest !== loadRequest || state.original) return;
  const saved = scnR.find(scene => scene.slug === active?.slug) || scnR[0];
  if (saved) {
    sel.value = `scn:${saved.slug}`;
    sel.dispatchEvent(new Event('change'));
    return;
  }
  const printerType = status?.printer?.type;
  if (tplR.length) {
    let pick = null;
    if (printerType) {
      pick = tplR.find(t => Array.isArray(t.recommendedTypes) && t.recommendedTypes.includes(printerType));
    }
    if (!pick) pick = tplR.find(t => t.slug === 'default-x1');
    if (!pick) pick = tplR[0];

    if (pick) {
      // Show a loading hint in the diff badge until the scene populates.
      const diff = document.getElementById('diff');
      if (diff) diff.textContent = `Loading layout for ${printerType || 'your printer'}…`;

      sel.value = `tpl:${pick.slug}`;
      // Auto-load it. Fire the change handler so the rest of the editor
      // initializes as if the user had picked it themselves.
      sel.dispatchEvent(new Event('change'));
      // Notify any listeners (the workflow stepper) that Step 3 has begun.
      try {
        window.dispatchEvent(new CustomEvent('bambuboard:scene-loaded', {
          detail: { template: pick.slug, printerType },
        }));
      } catch (_) {}
    }
  }
}

async function onLoaderChange (e) {
  const select = e.target;
  const v = select.value;
  if (!v) return;
  if (state.saving || (hasUnsavedChanges() && !confirm('Discard unsaved draft changes and load another layout?'))) {
    select.value = state.loaderValue || '';
    return;
  }
  if (v === 'upload') { els.fileIn().value = ''; els.fileIn().click(); select.value = state.loaderValue || ''; return; }
  const requestId = ++loadRequest;
  const divider = v.indexOf(':');
  const kind = v.slice(0, divider), slug = v.slice(divider + 1);
  const label = select.selectedOptions[0]?.textContent || slug;
  const beforeLoad = draftFingerprint();
  state.loading = true;
  updateDiff();
  try {
    const url = kind === 'tpl' ? `/api/obs/templates/${encodeURIComponent(slug)}/raw` : `/api/obs/scenes/${encodeURIComponent(slug)}`;
    const r = await fetch(url);
    if (!r.ok) throw new Error(`Request returned ${r.status}`);
    const json = await r.json();
    if (requestId !== loadRequest) return;
    if (beforeLoad !== draftFingerprint() && !confirm('Discard edits made while this layout was loading?')) {
      select.value = state.loaderValue || '';
      return;
    }
    loadCollection(json, {
      savedSlug: kind === 'scn' ? slug : null,
      savedRevision: r.headers.get('X-Draft-Revision'),
      name: kind === 'scn' ? r.headers.get('X-Draft-Name') || label : label,
    });
    state.loaderValue = v;
  } catch (error) {
    if (requestId !== loadRequest) return;
    select.value = state.loaderValue || '';
    window.toast('Load failed: ' + error.message, 'error');
  } finally {
    if (requestId === loadRequest) { state.loading = false; updateDiff(); }
  }
}

function onFileUpload (e) {
  const f = e.target.files[0];
  if (!f || state.saving) return;
  const beforeLoad = draftFingerprint();
  const requestId = ++loadRequest;
  state.loading = true;
  updateDiff();
  const fr = new FileReader();
  fr.onload = () => {
    if (requestId !== loadRequest) return;
    try {
      if (beforeLoad !== draftFingerprint() && !confirm('Discard edits made while this file was loading?')) return;
      loadCollection(JSON.parse(fr.result), { name: (f.name || '').replace(/\.[^.]+$/, '') });
      state.loaderValue = '';
      els.loader().value = '';
    } catch (err) {
      const reason = err instanceof SyntaxError ? 'This file does not contain valid JSON.' : err.message;
      window.toast('Could not import the layout. ' + reason, 'error');
    }
    finally { state.loading = false; updateDiff(); }
  };
  fr.onerror = () => {
    if (requestId !== loadRequest) return;
    state.loading = false;
    updateDiff();
    window.toast('Could not read that file.', 'error');
  };
  fr.readAsText(f);
}

function loadCollection (json, identity = {}) {
  const sources = Array.isArray(json?.sources) ? json.sources : [];
  const scenes = sources.filter(source => source?.id === 'scene');
  const containers = [...scenes, ...sources.filter(source => source?.id === 'group'),
    ...(Array.isArray(json?.groups) ? json.groups : [])];
  if (!scenes.length || containers.some(source => typeof source?.name !== 'string' || !source.name.trim() || !Array.isArray(source.settings?.items))) {
    throw new Error('Choose an OBS scene collection with named scenes and layer lists.');
  }
  for (const source of containers) {
    const invalid = source.settings.items.findIndex(item => typeof item?.name !== 'string' || !item.name.trim());
    if (invalid >= 0) throw new Error(`Layer ${invalid + 1} in “${source.name}” is missing its source name.`);
  }
  state.history = [];
  state.future = [];
  state.pendingEdit = null;
  state.nameEditing = false;
  state.zoomSelected = false;
  state.savedSlug = identity.savedSlug || null;
  state.savedRevision = identity.savedRevision || null;
  state.savedName = (state.savedSlug ? identity.name : sanitizeSceneName(identity.name)) || sanitizeSceneName(scenes[0].name);
  state.draftConflict = false;
  state.renderedScene = null;
  hydrateCollection(json, { draftName: state.savedName });
  state.savedCollection = applyChangesToCollection();
  state.savedFingerprint = draftFingerprint();
  updateDiff();
  refreshPublicationState();
}

function hydrateCollection (json, { draftName, liveSceneName, sceneName, customizations, selection } = {}) {
  const scenes = json.sources.filter(source => source?.id === 'scene');
  const pickScene = names => names.find(name => scenes.some(scene => scene.name === name)) || scenes[0].name;
  state.original = json;
  state.draftName = draftName;
  state.liveSceneName = pickScene([liveSceneName, json.current_program_scene, json.current_scene]);
  state.sceneName = pickScene([sceneName, json.current_scene, state.liveSceneName]);
  state.sources = Object.fromEntries(BBSceneContent.collectionSources(json));
  state.items = structuredClone(state.sources[state.sceneName].settings.items);
  state.selectedIndex = -1;
  if (selection) {
    let remaining = selection.occurrence;
    state.selectedIndex = state.items.findIndex(item => item.name === selection.name
      && (selection.id == null ? remaining-- === 0 : item.id === selection.id));
  }
  if (state.selectedIndex < 0) closeInspector();
  CANVAS_W = json.resolution?.x || 1920;
  CANVAS_H = json.resolution?.y || 1080;
  updateCanvasInfoBtn();
  state.customizations = customizations || customizationsFrom(json);
  els.draftName().value = state.draftName;
  populateScenePicker(scenes);
  fitZoom();
  render();
  if (state.selectedIndex >= 0) openInspector();
  updateUndoButtons();
}

function customizationsFrom (json) {
  const customizations = Object.create(null);
  for (const src of json.sources) {
    if (!isWidgetSrc(src)) continue;
    const key = customizationKeyOf(src);
    const url = (src.settings && src.settings.url) || '';
    if (!url.includes('?')) continue;
    const params = new URLSearchParams(queryOf(url));
    const keys = customizationParams(widgetSlugOf(src));
    const cust = customizations[key] = customizations[key] || {};
    params.forEach((val, key) => {
      if (keys.includes(key)) {
        cust[key] = val;
      } else if (key.indexOf('bind.') === 0) {
        const id = key.slice(5);
        if (id) {
          cust.bindings = cust.bindings || {};
          cust.bindings[id] = val;
        }
      }
    });
  }
  return customizations;
}

function populateScenePicker (scenes) {
  for (const [picker, value] of [[els.scenes(), state.sceneName], [els.liveScenes(), state.liveSceneName]]) {
    picker.replaceChildren(...scenes.map(scene => new Option(scene.name, scene.name, false, scene.name === value)));
  }
  document.getElementById('edit-scene-field').hidden = scenes.length < 2;
  document.getElementById('live-scene-field').hidden = scenes.length < 2;
  els.scenes().onchange = event => selectScene(event.target.value);
}

function selectScene (name) {
  if (name === state.sceneName || state.sources[name]?.id !== 'scene') return;
  finishEdit();
  const previous = state.sources[state.sceneName];
  if (previous?.settings) previous.settings.items = structuredClone(state.items);
  state.sceneName = name;
  state.selectedIndex = -1;
  state.zoomSelected = false;
  closeInspector();
  fitZoom();
  els.scenes().value = name;
  const scene = state.sources[name];
  if (!scene) return;
  // Deep-clone — state.items mutations (drag, resize, auto-layout) must NOT
  // mutate state.original. A shallow slice keeps each item's `pos`/`scale`/
  // `bounds` objects shared with the original, which silently breaks the
  // modified-vs-original diff counter and the Reset button.
  state.items = structuredClone(scene.settings?.items || []);
  updateUndoButtons();
  render();
}

// ---- render ----
function fitZoom () {
  const shell = els.shell();
  const wrap = els.wrap();
  const c = els.canvas();
  if (!shell || !wrap || !c || shell.closest('[hidden]')) return;
  const avail = shell.getBoundingClientRect();
  const maxW = Math.max(40, avail.width - (compactEditor.matches ? 18 : 26));
  const maxH = Math.max(40, compactEditor.matches ? Math.min(window.innerHeight * 0.28, 240) : avail.height - 26);
  const selected = state.items[state.selectedIndex];
  const wholeZoom = Math.min(maxW / CANVAS_W, maxH / CANVAS_H, 1);
  let focusX = 0, focusY = 0;
  state.zoom = wholeZoom;
  const focus = selected && state.zoomSelected ? layerRect(selected) : null;
  if (focus?.w > 0 && focus.h > 0) {
    state.zoom = Math.max(wholeZoom, Math.min(maxW / (focus.w + 48), maxH / (focus.h + 48), 2));
    focusX = Math.max(0, Math.min((focus.x + focus.w / 2) * state.zoom - maxW / 2, CANVAS_W * state.zoom - maxW));
    focusY = Math.max(0, Math.min((focus.y + focus.h / 2) * state.zoom - maxH / 2, CANVAS_H * state.zoom - maxH));
  }

  // The inner canvas keeps its 1920×1080 coordinate box; transform: scale()
  // shrinks the visual rendering. The wrapper is sized to the *visual* extent
  // so flex centering in the shell works on what the user sees, not on the
  // pre-scale layout box (which would force horizontal scrolling).
  c.style.width  = CANVAS_W + 'px';
  c.style.height = CANVAS_H + 'px';
  c.style.transform = `translate(${-focusX}px, ${-focusY}px) scale(${state.zoom})`;
  wrap.style.width  = Math.min(maxW, CANVAS_W * state.zoom) + 'px';
  wrap.style.height = Math.min(maxH, CANVAS_H * state.zoom) + 'px';

  if (els.zoomLbl()) els.zoomLbl().textContent = `${Math.round(state.zoom * 100)}%`;
  const button = document.getElementById('zoom-selected-btn');
  button.disabled = !selected;
  button.textContent = focus ? 'Fit whole canvas' : 'Zoom to selected';
}

// OBS source-id-specific defaults. color_source and image_source default to
// the canvas size when no explicit dimensions are given (matches OBS behavior).
function naturalDimsFor (src) {
  const settings = (src && src.settings) || {};
  const id = src && src.id;
  if (BBSceneContent.isScene(src)) return BBSceneContent.customSceneSize(src) || { w: CANVAS_W, h: CANVAS_H };
  if (settings.width && settings.height) return { w: settings.width, h: settings.height };
  if (id === 'color_source')   return { w: settings.width || CANVAS_W, h: settings.height || CANVAS_H };
  if (id === 'image_source' || id === 'image_source_v2') return { w: settings.width || 600, h: settings.height || 400 };
  if (id === 'text_ft2_source') return { w: 400, h: 80 };
  if (id === 'ffmpeg_source' || id === 'vlc_source' || id === 'rtsp_source') return { w: settings.width || 1920, h: settings.height || 1080 };
  return { w: settings.width || 400, h: settings.height || 200 };
}

// Returns { naturalW, naturalH, w, h, scaleX, scaleY } where:
//   naturalW/H = the source's design viewport (what OBS renders the browser at internally)
//   w/h = the rendered (on-canvas) size
//   scaleX/Y = the visual scale to apply (rendered = natural * scale)
//
// OBS semantics: a browser source paints into its settings.width × settings.height
// viewport, and *then* the scene transform scales/positions it. Reproducing that
// is critical for visual fidelity — sizing the iframe directly to the rendered
// dimensions makes the widget's CSS think it has less room than it was designed for.
function hasSizeBounds(item) {
  return !!item.bounds_type && item.bounds?.x > 0 && item.bounds?.y > 0;
}

function setLayerRenderSize(item, size, width, height) {
  if (hasSizeBounds(item)) item.bounds = { ...item.bounds, x: width, y: height };
  else item.scale = { ...item.scale, x: width / size.naturalW, y: height / size.naturalH };
}

function itemSize (item, src) {
  const nat = naturalDimsFor(src);
  const naturalW = nat.w, naturalH = nat.h;

  if (hasSizeBounds(item)) {
    // Bounds modes 1–6: bounds.x × bounds.y is the rendered size on-canvas.
    // (Variants differ in how they preserve aspect, but rendered box is the same.)
    const w = item.bounds.x, h = item.bounds.y;
    return { naturalW, naturalH, w, h, scaleX: w / naturalW, scaleY: h / naturalH };
  }
  const scaleX = item.scale?.x ?? 1;
  const scaleY = item.scale?.y ?? 1;
  return { naturalW, naturalH, w: naturalW * scaleX, h: naturalH * scaleY, scaleX, scaleY };
}

// OBS alignment enum (libobs/graphics/math-defs.h):
//   0 = center, 1 = left, 2 = right, 4 = top, 8 = bottom
// Combined: 5 = top-left (1|4), 6 = top-right (2|4), 9 = bottom-left,
// 10 = bottom-right. Returns the normalized anchor offset as a fraction
// of width/height: {ox, oy} where 0 = leading edge, 0.5 = center, 1 = trailing.
function alignOffsets (align) {
  const a = align || 0;
  let ox = 0.5, oy = 0.5;
  if (a & 1) ox = 0;       // left
  else if (a & 2) ox = 1;  // right
  if (a & 4) oy = 0;       // top
  else if (a & 8) oy = 1;  // bottom
  return { ox, oy };
}

function layerRect(item, source = state.sources[item.name]) {
  const size = itemSize(item, source);
  const { ox, oy } = alignOffsets(item.align);
  const x = item.pos?.x || 0;
  const y = item.pos?.y || 0;
  const angle = (item.rot || 0) * Math.PI / 180;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const corners = [[0, 0], [size.w, 0], [0, size.h], [size.w, size.h]].map(([u, v]) => {
    const dx = u - size.w * ox, dy = v - size.h * oy;
    return [x + dx * cos - dy * sin, y + dx * sin + dy * cos];
  });
  const xs = corners.map(([u]) => u), ys = corners.map(([, v]) => v);
  const left = Math.min(...xs), top = Math.min(...ys);
  return { x: left, y: top, w: Math.max(...xs) - left, h: Math.max(...ys) - top };
}

function isBackdrop(item, rect) {
  const source = state.sources[item.name];
  const backgroundType = ['color_source', 'ffmpeg_source', 'vlc_source', 'rtsp_source'].includes(source?.id)
    || (isWidgetSrc(source) && widgetSlugOf(source) === 'camera');
  return backgroundType && rect.w > CANVAS_W * 0.8 && rect.h > CANVAS_H * 0.8;
}

// A closest open row starts at the preferred Y or at an obstacle's edge.
// Scan only the occupied horizontal intervals crossing those candidate rows.
function openSpot(width, height, preferred, obstacles, gap = 8) {
  // OBS stores transform ratios at single precision. A full-width layer can
  // come back a small fraction of a pixel wider even though it fits visually.
  const tolerance = 0.01;
  if (width > CANVAS_W + tolerance || height > CANVAS_H + tolerance) return null;
  const maxX = Math.max(0, CANVAS_W - width), maxY = Math.max(0, CANVAS_H - height);
  const clamp = (value, low, high) => Math.min(Math.max(low, value), high);
  const rows = new Set([0, maxY, preferred.y, ...obstacles.flatMap(rect => [rect.y - height - gap, rect.y + rect.h + gap])]
    .map(y => clamp(y, 0, maxY)));
  const byX = obstacles.slice().sort((a, b) => a.x - b.x);
  let best = null, bestDistance = Infinity;
  for (const y of rows) {
    let left = 0;
    const consider = right => {
      if (right < left) return;
      const x = clamp(preferred.x, left, right);
      const distance = (preferred.x - x) ** 2 + (preferred.y - y) ** 2;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = { x, y };
      }
    };
    for (const rect of byX) {
      if (rect.y + rect.h + gap <= y || rect.y - gap >= y + height) continue;
      consider(Math.min(maxX, rect.x - width - gap));
      left = Math.max(left, rect.x + rect.w + gap);
      if (left > maxX) break;
    }
    consider(maxX);
  }
  return best;
}

// Snap-to-widget: given a proposed position (px, py) and the item being moved
// (by index), compute the closest snap position by checking edges/centers of
// all other items. Returns {x, y, guides} where guides is an array of
// {axis, pos} for drawing snap guides if desired.
function snapToWidgets (px, py, movingIdx, movingW, movingH) {
  const PROX = SNAP_PROXIMITY;
  let bestX = px, bestDx = Infinity;
  let bestY = py, bestDy = Infinity;
  const guides = [];

  // Edges and center of the moving item.
  const mEdges = {
    left: px, right: px + movingW, cx: px + movingW / 2,
    top: py, bottom: py + movingH, cy: py + movingH / 2,
  };

  state.items.forEach((other, idx) => {
    if (idx === movingIdx) return;
    const src = state.sources[other.name];
    if (!src) return;
    const sz = itemSize(other, src);
    const ox = other.pos?.x || 0;
    const oy = other.pos?.y || 0;
    const oRight = ox + sz.w;
    const oBottom = oy + sz.h;
    const oCx = ox + sz.w / 2;
    const oCy = oy + sz.h / 2;

    // Check X snap: left-to-left, right-to-right, left-to-right, right-to-left, center-to-center
    const xChecks = [
      { from: mEdges.left, to: ox, adj: 0 },            // left edge → left edge
      { from: mEdges.right, to: oRight, adj: -movingW }, // right → right
      { from: mEdges.left, to: oRight, adj: 0 },         // left → other's right (gap=0 abut)
      { from: mEdges.right, to: ox, adj: -movingW },     // right → other's left
      { from: mEdges.cx, to: oCx, adj: -movingW / 2 },   // center → center
    ];
    for (const { from, to, adj } of xChecks) {
      const d = Math.abs(from - to);
      if (d < PROX && d < bestDx) {
        bestDx = d;
        bestX = to + adj;
      }
    }

    // Check Y snap: top-to-top, bottom-to-bottom, top-to-bottom, bottom-to-top, center-to-center
    const yChecks = [
      { from: mEdges.top, to: oy, adj: 0 },
      { from: mEdges.bottom, to: oBottom, adj: -movingH },
      { from: mEdges.top, to: oBottom, adj: 0 },          // abut below
      { from: mEdges.bottom, to: oy, adj: -movingH },     // abut above
      { from: mEdges.cy, to: oCy, adj: -movingH / 2 },
    ];
    for (const { from, to, adj } of yChecks) {
      const d = Math.abs(from - to);
      if (d < PROX && d < bestDy) {
        bestDy = d;
        bestY = to + adj;
      }
    }
  });

  // Also snap to canvas edges (0, CANVAS_W, CANVAS_H).
  const canvasXEdges = [0, CANVAS_W];
  const canvasYEdges = [0, CANVAS_H];
  for (const cx of canvasXEdges) {
    for (const { from, adj } of [
      { from: mEdges.left, adj: 0 },
      { from: mEdges.right, adj: -movingW },
      { from: mEdges.cx, adj: -movingW / 2 },
    ]) {
      const d = Math.abs(from - cx);
      if (d < PROX && d < bestDx) { bestDx = d; bestX = cx + adj; }
    }
  }
  for (const cy of canvasYEdges) {
    for (const { from, adj } of [
      { from: mEdges.top, adj: 0 },
      { from: mEdges.bottom, adj: -movingH },
      { from: mEdges.cy, adj: -movingH / 2 },
    ]) {
      const d = Math.abs(from - cy);
      if (d < PROX && d < bestDy) { bestDy = d; bestY = cy + adj; }
    }
  }

  return { x: bestX, y: bestY };
}

function previewLayerKey(item) {
  return JSON.stringify([item.name, item.id]);
}

function previewSourceKey(source) {
  if (BBSceneContent.isScene(source)) return JSON.stringify([source.id, source.name]);
  if (isWidgetSrc(source)) {
    const slug = widgetSlugOf(source);
    const params = widgetParams(slug, source);
    if (slug === 'gcode-viz') {
      // Camera controls update the mounted renderer by message.
      params.delete('view');
      params.delete('zoom');
    }
    return JSON.stringify([slug, params.toString(), source.settings?.css]);
  }
  const { width, height, ...content } = source.settings || {};
  return JSON.stringify([source.id, content]);
}

function removePreviewItem(node) {
  node.remove();
}

function render () {
  const c = els.canvas();
  // Update canvas dimensions in case CANVAS_W/H changed (resolution from JSON).
  c.style.width = CANVAS_W + 'px';
  c.style.height = CANVAS_H + 'px';
  const previous = new Set([...c.querySelectorAll(':scope > .scene-item')]
    .sort((a, b) => Number(a.dataset.idx) - Number(b.dataset.idx)));
  const byItem = new Map();
  const byKey = new Map();
  if (state.renderedScene === state.sceneName) {
    for (const node of previous) {
      byItem.set(node._previewItem, node);
      const key = previewLayerKey(node._previewItem);
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(node);
    }
  }
  state.renderedScene = state.sceneName;
  const available = new Set(previous);
  const matched = new Map();
  for (const item of state.items) {
    const node = byItem.get(item);
    if (node) {
      matched.set(item, node);
      available.delete(node);
    }
  }
  // Undo reconstructs items. Reserve unchanged copies before matching by
  // source alone so an earlier restored copy cannot take a survivor's frame.
  for (const item of state.items) {
    if (matched.has(item)) continue;
    const node = byKey.get(previewLayerKey(item))?.find(old => available.has(old) && sameEditValue(old._previewItem, item));
    if (node) {
      matched.set(item, node);
      available.delete(node);
    }
  }
  state.items.forEach((item, idx) => {
    // Defensive: if rendering ONE item throws (an unexpected source type, a
    // missing helper, etc.), don't black-hole the rest of the canvas. Log the
    // failure and keep going. Saved us from the looksLikeImageUrl-undefined
    // bug where a single source threw and 10 left-rail widgets vanished.
    try {
      const source = state.sources[item.name];
      if (!source || source.enabled === false) return;
      const candidates = byKey.get(previewLayerKey(item));
      const node = matched.get(item) || candidates?.find(old => available.has(old));
      available.delete(node);
      if (node?._previewSourceKey === previewSourceKey(source)) {
        updatePreviewLayout(node, item, source, idx);
        if (isWidgetSrc(source) && widgetSlugOf(source) === 'gcode-viz') sendGcodeView(node.querySelector('iframe'), source);
        previous.delete(node);
      } else {
        renderItem(item, idx);
      }
    } catch (err) {
      console.error('scene-editor: error rendering item', item.name, err);
    }
  });
  for (const node of previous) removePreviewItem(node);
  updateDiff();
  renderLayersPanel();
}

function renderItem (item, idx, replacing) {
    const src = state.sources[item.name];
    if (!src) return;
    if (src.enabled === false) return; // OBS source disabled
    const c = els.canvas();

    const node = document.createElement('div');
    node.className = 'scene-item';
    node._previewSourceKey = previewSourceKey(src);

    const body = document.createElement('div');
    body.className = 'body';

    renderSourceContent(node, body, item, src, new Set([state.sources[state.sceneName]]));

    const label = document.createElement('div');
    label.className = 'label';

    const move = document.createElement('div');
    move.className = 'move-handle';
    attachDrag(move, node, /*resize*/ false);

    const handle = document.createElement('div');
    handle.className = 'resize-handle';
    handle.title = 'Drag to change visual scale';
    attachDrag(handle, node, /*resize*/ true);

    node.appendChild(body);
    node.appendChild(label);
    if (isWidgetSrc(src)) { node.appendChild(move); node.appendChild(handle); }
    updatePreviewLayout(node, item, src, idx);
    node.addEventListener('click', (e) => {
      e.stopPropagation();
      c.focus({ preventScroll: true });
      selectItem(Number(node.dataset.idx));
    });
    if (replacing) removePreviewItem(replacing);
    c.appendChild(node);
}

function renderSourceContent(node, body, item, src, ancestors) {
  const sz = itemSize(item, src);
  if (BBSceneContent.isScene(src)) {
    if (BBSceneContent.canNest(src, ancestors)) {
      const contents = document.createElement('div');
      contents.className = 'nested-scene-content';
      body.appendChild(contents);
    }
  } else if (isWidgetSrc(src)) {
    // Render iframe at the source's natural design viewport, then visually
    // scale it to the rendered size. This matches OBS's browser-source pipeline
    // (browser paints at settings.{width,height}, scene transform scales output).
    const slug = widgetSlugOf(src);
    const iframe = mkIframe(widgetUrlForPreview(slug, src), item.name, sz);
    iframe._widgetSourceName = src.name;
    injectObsCss(iframe, src.settings?.css);
    body.appendChild(iframe);
  } else if (src.id === 'browser_source' && src.settings?.url) {
    // Non-widget browser sources. URLs that point at an image (the H2D
    // trademark logo, custom badge images, etc.) need to be rendered as
    // <img> so the wrapper's CSS-derived background (rounded dark backdrop)
    // shows through the image's transparent pixels. URLs that point at HTML
    // need an <iframe> so the page actually executes. Customize panel is
    // suppressed downstream since these aren't ours to theme.
    const parsed = parseBrowserSourceUrl(src.settings.url);
    const url = parsed?.href;
    if (!url) {
      node.classList.add('placeholder');
      body.textContent = 'Unsupported browser source URL';
    } else if (BBSceneContent.looksLikeImageUrl(url)) {
      applyObsCssApprox(body, src.settings?.css);
      const img = document.createElement('img');
      img.src = url;
      img.alt = item.name;
      img.style.width = '100%';
      img.style.height = '100%';
      img.style.display = 'block';
      // If the image fails to load (e.g. it was actually HTML), gracefully
      // fall back to an iframe so we still show *something*.
      img.onerror = () => {
        img.remove();
        const iframe = mkIframe(url, item.name, sz);
        body.appendChild(iframe);
      };
      body.appendChild(img);
    } else {
      const iframe = mkIframe(url, item.name, sz);
      if (parsed.origin === location.origin) injectObsCss(iframe, src.settings?.css);
      else applyObsCssApprox(body, src.settings?.css);
      body.appendChild(iframe);
    }
  } else if (src.id === 'color_source') {
    // OBS color source: solid filled rectangle. The H2D template uses this as
    // a full-canvas dark background; rendering it correctly is what makes the
    // editor's visual layout match what OBS would actually composite.
    body.style.background = obsColorToCss(src.settings?.color);
  } else if (src.id === 'image_source' || src.id === 'image_source_v2') {
    const img = document.createElement('img');
    img.src = src.settings?.file || src.settings?.url || '';
    img.style.width = '100%';
    img.style.height = '100%';
    img.style.display = 'block';
    body.appendChild(img);
  } else if (BBSceneContent.isText(src)) {
    body.appendChild(BBSceneContent.renderText(src.settings || {}, obsColorToCss));
  } else if (src.id === 'ffmpeg_source' || src.id === 'vlc_source' || src.id === 'rtsp_source') {
    // Match Live's printer camera unless this editor has a preview override.
    const overrideKey = `bb-media-override:${src.uuid || src.name}`;
    const overrideUrl = localStorage.getItem(overrideKey);
    if (overrideUrl) {
      const isImg = /\.(jpe?g|png|gif|webp)$|\/video$|mjpeg/i.test(overrideUrl);
      const tag = isImg ? document.createElement('img') : document.createElement('video');
      tag.src = overrideUrl;
      if (!isImg) { tag.autoplay = true; tag.muted = true; tag.loop = true; tag.playsInline = true; }
      tag.style.width = '100%';
      tag.style.height = '100%';
      tag.style.objectFit = 'contain';
      tag.style.background = '#000';
      body.appendChild(tag);
    } else {
      body.appendChild(mkIframe('/widgets/camera/index.html', item.name, sz));
    }
  } else {
    // Unknown source type — fall back to a labeled placeholder.
    node.classList.add('placeholder');
    body.innerHTML = `<div class="pname">${escape(item.name)}</div><div class="ptype">${escape(src.id || 'source')}</div>`;
  }

}

function updateNestedPreview(contents, source, ancestors) {
  if (!contents) return;
  const next = new Set(ancestors).add(source);
  const previous = contents._previewLayers ?? new Map();
  const mounted = new Map();
  const occurrences = new Map();
  source.settings.items.forEach((item, index) => {
    const identity = previewLayerKey(item);
    const occurrence = occurrences.get(identity) || 0;
    occurrences.set(identity, occurrence + 1);
    const key = JSON.stringify([identity, occurrence]);
    const child = state.sources[item.name];
    if (item.visible === false || !child || child.enabled === false || (BBSceneContent.isScene(child) && !BBSceneContent.canNest(child, next))) return;
    const signature = previewSourceKey(child);
    let node = previous.get(key);
    if (node?._previewSourceKey !== signature) {
      node = document.createElement('div');
      node.className = 'nested-scene-layer';
      node._previewSourceKey = signature;
      const body = document.createElement('div');
      body.className = 'body';
      renderSourceContent(node, body, item, child, next);
      node.appendChild(body);
      contents.appendChild(node);
    }
    const body = node.firstElementChild;
    positionPreviewItem(node, body, item, child, index);
    if (BBSceneContent.isScene(child)) updateNestedPreview(body.firstElementChild, child, next);
    if (isWidgetSrc(child) && widgetSlugOf(child) === 'gcode-viz') sendGcodeView(body.firstElementChild, child);
    mounted.set(key, node);
  });
  // Update order through z-index, leaving surviving iframe documents attached.
  for (const [key, node] of previous) {
    if (mounted.get(key) !== node) node.remove();
  }
  contents._previewLayers = mounted;
}

function redrawPreviewItem(idx) {
  const node = els.canvas().querySelector(`.scene-item[data-idx="${idx}"]`);
  if (node) renderItem(state.items[idx], idx, node);
}

const CUST_KEYS = ['theme', 'accent', 'fontSize', 'title', 'pad'];
const GCODE_CUST_KEYS = [...CUST_KEYS, 'view', 'zoom'];
function customizationParams(slug) { return slug === 'gcode-viz' ? GCODE_CUST_KEYS : CUST_KEYS; }
function customizationKeyOf(source) { return source?.uuid || source?.name || widgetSlugOf(source); }

function queryOf(url) {
  const beforeFragment = url.split('#', 1)[0];
  const start = beforeFragment.indexOf('?');
  return start < 0 ? '' : beforeFragment.slice(start + 1);
}

function widgetParams(slug, source) {
  const url = source?.settings?.url || '';
  const params = new URLSearchParams(queryOf(url));
  if (slug === 'gcode-viz') {
    params.delete('mode');
    params.delete('layers');
  }
  const cust = state.customizations[customizationKeyOf(source)];
  if (cust) {
    for (const key of customizationParams(slug)) {
      if (cust[key] != null && cust[key] !== '') params.set(key, cust[key]); else params.delete(key);
    }
    for (const key of [...params.keys()]) if (key.startsWith('bind.')) params.delete(key);
    for (const [id, value] of Object.entries(cust.bindings || {})) if (value) params.set('bind.' + id, value);
  }
  return params;
}
function widgetUrlForPreview(slug, source = state.sources[state.items[state.selectedIndex]?.name]) {
  const qs = widgetParams(slug, source).toString();
  return `/widgets/${slug}/` + (qs ? '?' + qs : '');
}

function widgetLayers(source) {
  return [...BBSceneContent.collectionSources(state.original).values()].flatMap(scene => {
    if (!BBSceneContent.isScene(scene)) return [];
    const items = scene.name === state.sceneName ? state.items : scene.settings?.items;
    return (items || []).filter(layer => layer.name === source.name);
  });
}

function resizeWidgetContent(source, layers, width, height) {
  snapshot(layers.length === 1 ? state.sceneName : null);
  for (const layer of layers) {
    if (hasSizeBounds(layer)) {
      const { scaleX, scaleY } = itemSize(layer, source);
      layer.bounds = { ...layer.bounds, x: width * scaleX, y: height * scaleY };
    }
  }
  source.settings.width = width;
  source.settings.height = height;
  state.items.forEach((layer, index) => {
    if (layer.name === source.name) applyToDom(index);
  });
  finishEdit();
  refreshNestedPreviews();
  refreshInspector();
  updateUndoButtons();
  updateDiff();
}

function selectedWidgetFrame() {
  return els.canvas().querySelector(`.scene-item[data-idx="${state.selectedIndex}"] > .body > iframe`);
}

async function measureWidgetFit(frame, size) {
  const doc = frame.contentDocument;
  let width = size.naturalW;
  let height = size.naturalH;
  const detectOverflow = () => ({
    right: Math.max(doc.documentElement.scrollWidth, doc.body.scrollWidth) - width,
    bottom: Math.max(doc.documentElement.scrollHeight, doc.body.scrollHeight) - height,
  });
  const originalWidth = frame.style.width;
  const originalHeight = frame.style.height;
  let probeWidth = originalWidth, probeHeight = originalHeight;
  try {
    let overflow = detectOverflow();
    // Responsive widget rows can reflow after gaining room. Recheck the
    // viewport a few times before accepting the size as a single undoable edit.
    for (let pass = 0; pass < 4 && (overflow.right > 0 || overflow.bottom > 0); pass++) {
      if (overflow.right > 0) width += Math.max(overflow.right, Math.ceil(width / 8));
      if (overflow.bottom > 0) height += Math.max(overflow.bottom, Math.ceil(height / 8));
      frame.style.width = probeWidth = `${width}px`;
      frame.style.height = probeHeight = `${height}px`;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (!frame.isConnected || frame.contentDocument !== doc) return null;
      if (frame.style.width !== probeWidth || frame.style.height !== probeHeight) return null;
      overflow = detectOverflow();
    }
    return { width, height, stillClipped: overflow.right > 0 || overflow.bottom > 0 };
  } finally {
    if (frame.style.width === probeWidth) frame.style.width = originalWidth;
    if (frame.style.height === probeHeight) frame.style.height = originalHeight;
  }
}

function refreshAutoSizeButton(item, source, layers = widgetLayers(source)) {
  const button = document.getElementById('autosize-btn');
  const frame = selectedWidgetFrame();
  const locked = item.locked || layers.some(layer => layer.locked);
  const measuring = frame && state.fittingFrame === frame;
  const measurable = state.measuredFrames.has(frame);
  button.disabled = locked || !measurable || measuring;
  const help = document.getElementById('fit-help');
  help.hidden = locked || (measurable && !measuring);
  help.textContent = measuring ? 'Measuring the widget…' : 'If this preview can’t measure its content, adjust the width and height above.';
}

function refreshWidgetPreview(source) {
  const slug = widgetSlugOf(source);
  const key = previewSourceKey(source);
  for (const item of els.canvas().querySelectorAll('.scene-item')) {
    if (state.sources[state.items[Number(item.dataset.idx)]?.name] !== source) continue;
    const frame = item.querySelector('iframe');
    if (frame && item._previewSourceKey !== key) {
      item._previewSourceKey = key;
      state.measuredFrames.delete(frame);
      frame.src = widgetUrlForPreview(slug, source);
    }
  }
  refreshNestedPreviews();
  refreshAutoSizeButton(state.items[state.selectedIndex], source);
}

function refreshNestedPreviews() {
  const ancestors = new Set([state.sources[state.sceneName]]);
  for (const node of els.canvas().querySelectorAll(':scope > .scene-item')) {
    const index = Number(node.dataset.idx);
    const source = state.sources[state.items[index]?.name];
    if (BBSceneContent.isScene(source)) updateNestedPreview(node.querySelector(':scope > .body > .nested-scene-content'), source, ancestors);
  }
}

function sendGcodeView(frame, source) {
  const { view, zoom } = state.customizations[customizationKeyOf(source)] || {};
  frame.contentWindow?.postMessage({ type: 'bambuboard:gcode-view', view, zoom }, location.origin);
}

function updateGcodeZoomLabel() {
  const zoom = document.getElementById('gcode-zoom');
  const text = zoom.value + '%';
  document.getElementById('gcode-zoom-value').textContent = text;
  zoom.setAttribute('aria-valuetext', text);
}

function changeGcodeView(view, zoom) {
  const item = state.items[state.selectedIndex];
  const source = item && state.sources[item.name];
  if (!item || item.locked || !isWidgetSrc(source) || widgetSlugOf(source) !== 'gcode-viz') return;
  const layers = widgetLayers(source);
  if (layers.some(layer => layer.locked)) return;
  const settings = BBGcodeView.normalize(view, zoom);
  const nextView = settings.view === BBGcodeView.defaultView ? '' : settings.view;
  const nextZoom = settings.zoom === BBGcodeView.defaultZoom ? '' : String(settings.zoom);
  const key = customizationKeyOf(source);
  const previous = state.customizations[key];
  if ((previous?.view || '') === nextView && (previous?.zoom || '') === nextZoom) return;
  snapshot(layers.length === 1 ? state.sceneName : null);
  const cust = state.customizations[key] ||= {};
  if (nextView) cust.view = nextView; else delete cust.view;
  if (nextZoom) cust.zoom = nextZoom; else delete cust.zoom;
  for (const frame of els.canvas().querySelectorAll('.scene-item iframe')) {
    if (frame._widgetSourceName === source.name) sendGcodeView(frame, source);
  }
  updateDiff();
  refreshInspector();
}

// ---- drag / resize ----
function attachDrag (handle, node, resize) {
  handle.addEventListener('pointerdown', (e) => {
    const idx = Number(node.dataset.idx);
    if (state.items[idx]?.locked) return;
    e.stopPropagation();
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    snapshot(); // record state once at drag start; ignore intra-drag deltas
    const startX = e.clientX, startY = e.clientY;
    const item = state.items[idx];
    const start = { px: item.pos?.x || 0, py: item.pos?.y || 0 };
    const src = state.sources[item.name];
    const baseSize = itemSize(item, src);

    function onMove (ev) {
      let dx = (ev.clientX - startX) / state.zoom;
      let dy = (ev.clientY - startY) / state.zoom;
      // Hold Shift during drag to snap to a 10px grid (matches the canvas
      // grid background). Snap on the resulting absolute coordinate, not on
      // the delta, so the snap point is consistent regardless of where the
      // drag started.
      if (resize) {
        // Project the drag onto the existing diagonal to scale both axes together.
        if (baseSize.w <= 0 || baseSize.h <= 0) return;
        const minimum = Math.max(40 / baseSize.w, 20 / baseSize.h);
        const delta = (dx * baseSize.w + dy * baseSize.h) / (baseSize.w ** 2 + baseSize.h ** 2);
        let factor = 1 + delta;
        if (ev.shiftKey) factor = Math.round(baseSize.w * factor / SNAP_GRID) * SNAP_GRID / baseSize.w;
        factor = Math.max(minimum, factor);
        setLayerRenderSize(item, baseSize, baseSize.w * factor, baseSize.h * factor);
      } else {
        let nx = start.px + dx;
        let ny = start.py + dy;
        if (ev.shiftKey) {
          nx = Math.round(nx / SNAP_GRID) * SNAP_GRID;
          ny = Math.round(ny / SNAP_GRID) * SNAP_GRID;
        }
        // Snap to nearest widget edges/centers.
        const snapped = snapToWidgets(nx, ny, idx, baseSize.w, baseSize.h);
        nx = snapped.x;
        ny = snapped.y;
        item.pos = { x: nx, y: ny };
      }
      applyToDom(idx);
      updateDiff();
    }
    function onUp () {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      if (idx === state.selectedIndex) refreshInspector();
    }
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
  });
}

const previewBlendModes = new Set(['lighten', 'multiply', 'screen', 'darken', 'color-dodge', 'color-burn', 'hard-light', 'soft-light', 'difference', 'exclusion', 'overlay']);

function positionPreviewItem(node, body, item, src, index) {
  const sz = itemSize(item, src);
  const align = alignOffsets(item.align);
  // Keep the elements attached and change stacking order without reloading the iframes.
  node.style.zIndex = index + 1;
  node.style.left = ((item.pos?.x || 0) - sz.w * align.ox) + 'px';
  node.style.top = ((item.pos?.y || 0) - sz.h * align.oy) + 'px';
  node.style.width = sz.w + 'px';
  node.style.height = sz.h + 'px';
  node.style.transformOrigin = item.rot ? `${(align.ox * 100).toFixed(2)}% ${(align.oy * 100).toFixed(2)}%` : '';
  node.style.transform = item.rot ? `rotate(${item.rot}deg)` : '';
  node.style.mixBlendMode = previewBlendModes.has(item.blend_type) ? item.blend_type : '';
  const content = body.firstElementChild;
  if (content?.tagName === 'IFRAME' || content?.classList.contains('nested-scene-content')) {
    content.style.width = sz.naturalW + 'px';
    content.style.height = sz.naturalH + 'px';
    content.style.transform = `scale(${sz.scaleX}, ${sz.scaleY})`;
  }
  const crop = [item.crop_top, item.crop_right, item.crop_bottom, item.crop_left];
  body.style.clipPath = crop.some(Boolean)
    ? `inset(${crop.map((value, i) => `${(value || 0) * (i % 2 === 0 ? sz.scaleY : sz.scaleX)}px`).join(' ')})`
    : '';
  if (content?.tagName === 'IMG' && BBSceneContent.isImage(src)) BBSceneContent.renderImage(content, item, src);
  return sz;
}

function updatePreviewLayout(node, item, src, idx, showNaturalSize = false) {
  node._previewItem = item;
  node.dataset.idx = idx;
  node.classList.toggle('selected', idx === state.selectedIndex);
  node.classList.toggle('item-hidden', item.visible === false);
  node.classList.toggle('locked', item.locked === true);
  const body = node.querySelector(':scope > .body');
  const sz = positionPreviewItem(node, body, item, src, idx);
  if (BBSceneContent.isScene(src)) updateNestedPreview(body.firstElementChild, src, new Set([state.sources[state.sceneName]]));
  const lbl = node.querySelector(':scope > .label');
  if (lbl) {
    const natural = showNaturalSize ? ` (natural ${Math.round(sz.naturalW)}×${Math.round(sz.naturalH)})` : '';
    lbl.textContent = `${item.name} · ${Math.round(sz.w)}×${Math.round(sz.h)}${natural}`;
  }
}

function applyToDom (idx) {
  const node = els.canvas().querySelector(`.scene-item[data-idx="${idx}"]`);
  if (!node) return;
  const item = state.items[idx];
  updatePreviewLayout(node, item, state.sources[item.name], idx, true);
}

// ---- layers panel (OBS Sources-style dock) ----
// Move a layer by dragging or using its Up and Down buttons.
function moveItemFromTo (from, to) {
  const items = state.items;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from === to) return;
  if (!items[from] || !items[to] || items[from].locked) return;
  snapshot();
  const [item] = items.splice(from, 1);
  items.splice(to, 0, item);
  // Keep the selection pinned to the same item if it was the one moving;
  // otherwise adjust the index so the previously-selected item stays
  // selected after the splice shifts everything around it.
  if (state.selectedIndex === from) {
    state.selectedIndex = to;
  } else if (from < state.selectedIndex && to >= state.selectedIndex) {
    state.selectedIndex--;
  } else if (from > state.selectedIndex && to <= state.selectedIndex) {
    state.selectedIndex++;
  }
  render();
  refreshInspector();
  updateDiff();
}

function removeLayer (index) {
  const item = state.items[index];
  if (!item || item.locked) return;

  const before = selectedLayerRef();
  const inspectorFocused = els.inspector().contains(document.activeElement);
  snapshot();
  // Drop only this scene item. Other scenes and groups can share its source.
  state.items.splice(index, 1);
  if (state.selectedIndex === index) {
    deselectItem();
    if (inspectorFocused) focusLayersButton();
  } else if (state.selectedIndex > index) {
    state.selectedIndex--;
  }
  finishEdit({ before, after: selectedLayerRef() });
  render();
  refreshInspector();
  updateUndoButtons();
  window.toast(`Removed “${item.name || 'Unnamed layer'}”. Use Undo to restore it.`);
}

// Render the rows whenever the scene changes. One row per item, displayed
// top-to-bottom in REVERSE array order so top-of-list = top-of-stack
// (matches OBS Sources convention). Called from render().
function renderLayersPanel () {
  const list = els.layersList();
  if (!list) return;
  updateLayerStackActions();
  const active = document.activeElement;
  const oldRow = list.contains(active) ? active.closest('.layer-row') : null;
  const oldItem = oldRow?._layerItem;
  const oldIndex = Number(oldRow?.dataset.idx);
  const action = oldRow && active.dataset.action;
  list.innerHTML = '';
  if (!state.items.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-hint';
    empty.textContent = state.original ? 'No widgets in this scene. Open Widgets to add one.' : 'No scene loaded.';
    list.appendChild(empty);
    if (oldRow) focusLayersButton();
    return;
  }
  const total = state.items.length;
  for (let i = total - 1; i >= 0; i--) {
    const item = state.items[i];
    const row = document.createElement('div');
    row.className = 'layer-row';
    row.dataset.idx = i;
    row._layerItem = item;
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', `${item.name || 'Unnamed'} layer`);
    if (i === state.selectedIndex) row.classList.add('selected');
    if (item.visible === false) row.classList.add('lr-hidden');
    row.draggable = !item.locked;
    const label = item.name || 'Unnamed layer';
    const addButton = (action, text, description, handler, disabled = false) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.action = action;
      button.textContent = text;
      button.title = description;
      button.setAttribute('aria-label', description);
      button.disabled = disabled;
      button.addEventListener('click', handler);
      row.appendChild(button);
      return button;
    };
    const name = addButton('select', label, `Select ${label}`, event => {
      event.currentTarget.focus({ preventScroll: true });
      selectItem(i);
    });
    name.className = 'lr-name';
    name.setAttribute('aria-pressed', String(i === state.selectedIndex));
    const visible = item.visible !== false;
    const eye = addButton('visibility', visible ? 'Hide' : 'Show', `${visible ? 'Hide' : 'Show'} ${label}`,
      () => setLayerVisibility(i, !visible), item.locked === true);
    eye.className = 'lr-toggle';
    const lock = addButton('lock', item.locked ? 'Unlock' : 'Lock', `${item.locked ? 'Unlock' : 'Lock'} ${label}`,
      () => setLayerLock(i, !item.locked));
    lock.className = 'lr-toggle';
    addButton('up', 'Up', `Move ${label} up`, () => moveItemFromTo(i, i + 1), item.locked === true || i === total - 1);
    addButton('down', 'Down', `Move ${label} down`, () => moveItemFromTo(i, i - 1), item.locked === true || i === 0);
    const remove = addButton('remove', 'Remove widget', `Remove widget: ${label}`, event => {
      event.currentTarget.focus({ preventScroll: true });
      removeLayer(state.items.indexOf(item));
    }, Boolean(item.locked));
    remove.className = 'lr-remove';

    // Drag-to-reorder using native HTML5 Drag API with a custom mime type
    // so the canvas's drop handler (which accepts widget tiles from the
    // drawer) doesn't accidentally consume our row drags.
    row.addEventListener('dragstart', (e) => {
      if (item.locked || e.target !== row) { e.preventDefault(); return; }
      e.dataTransfer.setData('application/x-bambuboard-layer', String(i));
      e.dataTransfer.effectAllowed = 'move';
      row.classList.add('dragging');
    });
    row.addEventListener('dragend', () => {
      row.classList.remove('dragging');
      list.querySelectorAll('.drop-above, .drop-below').forEach(n => {
        n.classList.remove('drop-above', 'drop-below');
      });
    });
    row.addEventListener('dragover', (e) => {
      if (!e.dataTransfer.types.includes('application/x-bambuboard-layer')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const rect = row.getBoundingClientRect();
      const above = (e.clientY - rect.top) < rect.height / 2;
      list.querySelectorAll('.drop-above, .drop-below').forEach(n => {
        if (n !== row) n.classList.remove('drop-above', 'drop-below');
      });
      row.classList.toggle('drop-above', above);
      row.classList.toggle('drop-below', !above);
    });
    row.addEventListener('dragleave', () => {
      row.classList.remove('drop-above', 'drop-below');
    });
    row.addEventListener('drop', (e) => {
      const raw = e.dataTransfer.getData('application/x-bambuboard-layer');
      if (raw === '') return;
      e.preventDefault();
      const from = parseInt(raw, 10);
      const rect = row.getBoundingClientRect();
      const above = (e.clientY - rect.top) < rect.height / 2;
      // List is reversed (top-of-list = highest array index). Dropping ABOVE
      // this row means inserting at i + 1 (just after this slot in the
      // array); BELOW means inserting at i. Adjust for the splice shift
      // when the source comes from a lower index than the target.
      let target = above ? (i + 1) : i;
      if (from < target) target -= 1;
      moveItemFromTo(from, target);
    });

    list.appendChild(row);
  }
  if (action) {
    const itemIndex = state.items.indexOf(oldItem);
    const fallbackIndex = Math.min(oldIndex, state.items.length - 1);
    const row = list.querySelector(`.layer-row[data-idx="${itemIndex < 0 ? fallbackIndex : itemIndex}"]`);
    const exact = itemIndex < 0 && action === 'remove' ? null
      : row?.querySelector(`button[data-action="${action}"]:not(:disabled)`);
    (exact || row?.querySelector('.lr-name') || panelControl('layers')).focus({ preventScroll: true });
    if (exact && itemIndex !== oldIndex) exact.scrollIntoView({ block: 'nearest' });
  }
}

// ---- selection / inspector ----
function updateLayerStackActions () {
  const index = state.selectedIndex;
  const item = state.items[index];
  const actions = document.getElementById('layer-stack-actions');
  const front = document.getElementById('layer-front');
  const back = document.getElementById('layer-back');
  actions.hidden = !item;
  front.disabled = !item || item.locked || index === state.items.length - 1;
  back.disabled = !item || item.locked || index === 0;
  if (actions.contains(document.activeElement) && document.activeElement.disabled) {
    const alternative = document.activeElement === front ? back : front;
    if (!alternative.disabled) alternative.focus({ preventScroll: true });
    else els.layersList().querySelector(`.layer-row[data-idx="${index}"] .lr-name`)?.focus({ preventScroll: true });
  }
}

function redrawLayerFlags(idx) {
  const item = state.items[idx];
  const node = els.canvas().querySelector(`.scene-item[data-idx="${idx}"]`);
  node?.classList.toggle('item-hidden', item.visible === false);
  node?.classList.toggle('locked', item.locked === true);
  renderLayersPanel();
  if (idx === state.selectedIndex) refreshInspector();
  updateDiff();
}
function setLayerVisibility(idx, visible) {
  const item = state.items[idx];
  if (!item || item.locked || (item.visible !== false) === visible) return;
  snapshot();
  item.visible = visible;
  redrawLayerFlags(idx);
}
function setLayerLock(idx, locked) {
  const item = state.items[idx];
  if (!item || Boolean(item.locked) === locked) return;
  snapshot();
  item.locked = locked;
  redrawLayerFlags(idx);
}
function updateSelection () {
  document.querySelectorAll('.scene-item, .layer-row').forEach(node => {
    const selected = Number(node.dataset.idx) === state.selectedIndex;
    node.classList.toggle('selected', selected);
    node.querySelector('.lr-name')?.setAttribute('aria-pressed', String(selected));
  });
  updateLayerStackActions();
  fitZoom();
}
function deselectItem () {
  state.selectedIndex = -1;
  state.zoomSelected = false;
  updateSelection();
  closeInspector();
  if (compactEditor.matches && els.shell().parentElement.dataset.panel === 'inspector') showPanel('layers');
}
function selectItem (idx) {
  state.selectedIndex = idx;
  updateSelection();
  openInspector();
  if (compactEditor.matches) {
    showPanel('inspector');
    document.getElementById('inspector-heading').focus({ preventScroll: true });
    els.inspector().scrollIntoView({ block: 'start' });
  }
}

function openInspector () {
  const idx = state.selectedIndex;
  if (!state.items[idx]) return closeInspector();
  els.inspector().classList.add('open');
  const frame = selectedWidgetFrame();
  if (frame) frame.loading = 'eager';
  document.getElementById('inspector-empty').hidden = true;
  document.getElementById('inspector-fields').hidden = false;
  refreshInspector();
}

function refreshInspector () {
  const idx = state.selectedIndex;
  if (idx < 0) return;
  const item = state.items[idx];
  if (!item) return closeInspector();
  const src = state.sources[item.name];
  const sz = itemSize(item, src);
  const inspector = els.inspector();
  const sameLayer = inspector._sceneItem === item;
  inspector._sceneItem = item;
  const setValue = (id, value) => {
    const input = document.getElementById(id);
    if (!sameLayer || document.activeElement !== input) input.value = value;
  };
  for (const input of inspector.querySelectorAll('#inspector-fields input, #inspector-fields select, #media-clear')) {
    input.disabled = item.locked === true && input.id !== 'insp-locked';
  }
  document.getElementById('locked-help').hidden = !item.locked;
  document.getElementById('insp-name').textContent = item.name;
  setValue('insp-x', Math.round(item.pos?.x || 0));
  setValue('insp-y', Math.round(item.pos?.y || 0));
  const widget = isWidgetSrc(src);
  const layers = widget ? widgetLayers(src) : [];
  const viewportLocked = layers.some(layer => layer.locked);
  const sharedHelp = document.getElementById('shared-size-help');
  document.getElementById('size-legend').textContent = widget ? 'Widget size' : 'Layer size';
  document.getElementById('size-help').hidden = !widget;
  document.getElementById('width-label').textContent = widget ? 'Content width (px)' : 'Width (px)';
  document.getElementById('height-label').textContent = widget ? 'Content height (px)' : 'Height (px)';
  document.getElementById('autosize-btn').hidden = !widget;
  document.getElementById('fit-help').hidden = true;
  for (const axis of ['w', 'h']) {
    const input = document.getElementById('insp-' + axis);
    const natural = axis === 'w' ? sz.naturalW : sz.naturalH;
    setValue(input.id, Math.round(widget ? natural : sz[axis]));
    input.disabled = item.locked || viewportLocked;
  }
  sharedHelp.hidden = layers.length < 2;
  if (!sharedHelp.hidden) sharedHelp.textContent = viewportLocked
    ? 'Unlock all layers using this widget to change its content size.'
    : 'Content size changes apply wherever this widget is used.';
  document.getElementById('widget-scale-block').hidden = !widget;
  const stretched = Math.abs(sz.scaleX - sz.scaleY) > 0.005;
  setValue('widget-scale', stretched ? '' : Math.round(sz.scaleX * 1000) / 10);
  document.getElementById('widget-scale').placeholder = stretched ? 'Stretched' : '';
  const resetStretch = document.getElementById('reset-stretch');
  resetStretch.hidden = !widget || !stretched;
  resetStretch.disabled = item.locked;
  const cust = widget ? (state.customizations[customizationKeyOf(src)] || {}) : null;
  const slug = widget ? widgetSlugOf(src) : null;
  const gcodeView = document.getElementById('gcode-view-block');
  gcodeView.hidden = slug !== 'gcode-viz';
  gcodeView.disabled = viewportLocked;
  if (!gcodeView.hidden) {
    const previewUrl = new URL(widgetUrlForPreview(slug, src), location.origin);
    previewUrl.searchParams.set('mode', 'preview');
    document.getElementById('gcode-preview-link').href = previewUrl.href;
    const view = BBGcodeView.normalize(cust.view, cust.zoom);
    setValue('gcode-view', view.view);
    setValue('gcode-zoom', view.zoom);
    updateGcodeZoomLabel();
    document.getElementById('gcode-view-lock-help').hidden = !viewportLocked || item.locked;
    document.getElementById('gcode-view-reset').disabled = !cust.view && !cust.zoom;
  }
  document.getElementById('cust-block').style.display = cust ? '' : 'none';
  document.getElementById('widget-title-field').hidden = slug === 'gcode-viz';
  document.getElementById('widget-theme-field').hidden = slug === 'gcode-viz';
  document.getElementById('accent-field').hidden = slug !== 'ams';
  const appearanceHelp = document.getElementById('shared-appearance-help');
  appearanceHelp.hidden = layers.length < 2;
  appearanceHelp.textContent = viewportLocked
    ? 'Unlock all layers using this widget to change its appearance.'
    : 'Appearance changes apply wherever this widget is used.';
  if (cust !== null) {
    for (const input of document.querySelectorAll('#cust-block input, #cust-block select')) input.disabled = viewportLocked;
    setValue('cust-title', cust.title || '');
    setValue('cust-theme', cust.theme || '');
    setValue('cust-accent', cust.accent ? '#' + cust.accent : '#51a34f');
    setValue('cust-font', cust.fontSize || '');
    setValue('cust-pad', cust.pad || '');
    refreshAutoSizeButton(item, src, layers);
  }

  document.getElementById('insp-visible').checked = item.visible !== false;
  document.getElementById('insp-locked').checked  = item.locked === true;
  setValue('insp-bounds-align', String(item.bounds_align ?? 0));
  const image = BBSceneContent.isImage(src);
  const filter = document.getElementById('insp-scale-filter');
  const explicitFilter = item.scale_filter && Array.from(filter.options).some(option => option.value === item.scale_filter);
  setValue(filter.id, explicitFilter ? item.scale_filter : '');
  // Existing OBS settings still round-trip when the browser cannot preview them.
  filter.options[1].textContent = image ? 'Point (pixelated)' : 'Point · OBS only';
  document.getElementById('filter-field').hidden = !image && !explicitFilter;
  const filterHelp = document.getElementById('filter-help');
  filterHelp.hidden = image || !explicitFilter;
  filterHelp.textContent = 'This source uses image filtering only with an OBS scene collection.';
  const anchor = BBSceneContent.imageAnchorSupported(item, src);
  document.getElementById('anchor-field').hidden = !anchor && !hasSizeBounds(item) && !item.bounds_align;
  const anchorHelp = document.getElementById('anchor-help');
  anchorHelp.hidden = document.getElementById('anchor-field').hidden;
  anchorHelp.textContent = anchor ? 'Positions the image in the available space inside its bounds.' : 'This source’s content anchor is only applied by OBS when importing the collection.';
  setValue('insp-crop-l', item.crop_left || 0);
  setValue('insp-crop-t', item.crop_top || 0);
  setValue('insp-crop-r', item.crop_right || 0);
  setValue('insp-crop-b', item.crop_bottom || 0);

  // Media-source override block: only shown for ffmpeg / vlc / rtsp sources.
  // Stored in localStorage so the preview URL persists per source UUID.
  const mediaBlock = document.getElementById('media-block');
  const isMedia = src && (src.id === 'ffmpeg_source' || src.id === 'vlc_source' || src.id === 'rtsp_source');
  mediaBlock.style.display = isMedia ? '' : 'none';
  if (isMedia) {
    const overrideKey = `bb-media-override:${src.uuid || src.name}`;
    setValue('media-url', localStorage.getItem(overrideKey) || '');
  }
}

function closeInspector () {
  const inspector = els.inspector();
  inspector.classList.remove('open');
  inspector._sceneItem = null;
  document.getElementById('inspector-empty').hidden = false;
  document.getElementById('inspector-fields').hidden = true;
}

// Wire inspector inputs
document.addEventListener('DOMContentLoaded', () => {
  ['x','y','w','h'].forEach(k => {
    document.getElementById('insp-' + k).addEventListener('change', (e) => {
      const idx = state.selectedIndex;
      const item = state.items[idx];
      if (!item || item.locked) return;
      const src = state.sources[item.name];
      const cur = itemSize(item, src);
      const isDimension = k === 'w' || k === 'h';
      const widgetDimension = isDimension && isWidgetSrc(src);
      const width = widgetDimension ? cur.naturalW : cur.w;
      const height = widgetDimension ? cur.naturalH : cur.h;
      const current = Math.round({ x: item.pos?.x || 0, y: item.pos?.y || 0, w: width, h: height }[k]);
      const v = e.target.valueAsNumber;
      if (!Number.isFinite(v) || (isDimension && v < 1) || (widgetDimension && !Number.isSafeInteger(v))) {
        e.target.value = current;
        return;
      }
      if (v === current) return;
      if (widgetDimension) {
        const layers = widgetLayers(src);
        if (layers.some(layer => layer.locked)) return;
        resizeWidgetContent(src, layers, k === 'w' ? v : width, k === 'h' ? v : height);
        return;
      }
      snapshot();
      if (isDimension) setLayerRenderSize(item, cur, k === 'w' ? v : width, k === 'h' ? v : height);
      else item.pos = { ...item.pos, [k]: v };
      applyToDom(idx);
      updateDiff();
    });
  });
  ['title','theme','accent','font','pad'].forEach(k => {
    const input = document.getElementById('cust-' + k);
    if (input.type === 'number' || input.type === 'text') {
      input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
    }
    input.addEventListener('change', (e) => {
      const item = state.items[state.selectedIndex];
      if (!item || item.locked) return;
      const src = state.sources[item.name];
      if (!isWidgetSrc(src)) return;
      if (widgetSlugOf(src) === 'gcode-viz' && (k === 'title' || k === 'theme')) return;
      const layers = widgetLayers(src);
      if (layers.some(layer => layer.locked)) return;
      const keyOfSource = customizationKeyOf(src);
      const key = k === 'font' ? 'fontSize' : k;
      let val = e.target.value;
      if (k === 'accent') val = val.replace(/^#/, '');
      if ((state.customizations[keyOfSource]?.[key] || '') === (val || '')) return;
      snapshot(layers.length === 1 ? state.sceneName : null);
      const cust = state.customizations[keyOfSource] ||= {};
      if (val === '' || val == null) delete cust[key]; else cust[key] = val;
      refreshWidgetPreview(src);
      updateDiff();
    });
  });
  const gcodeView = document.getElementById('gcode-view');
  const gcodeZoom = document.getElementById('gcode-zoom');
  const updateGcodeView = () => changeGcodeView(gcodeView.value, gcodeZoom.value);
  gcodeView.addEventListener('change', updateGcodeView);
  gcodeZoom.addEventListener('input', updateGcodeZoomLabel);
  gcodeZoom.addEventListener('change', updateGcodeView);
  document.getElementById('gcode-view-reset').addEventListener('click', () => changeGcodeView(BBGcodeView.defaultView, BBGcodeView.defaultZoom));

  // Visible / locked toggles.
  document.getElementById('insp-visible').addEventListener('change', (e) => {
    setLayerVisibility(state.selectedIndex, e.target.checked);
  });
  document.getElementById('insp-locked').addEventListener('change', (e) => {
    setLayerLock(state.selectedIndex, e.target.checked);
  });

  // Scale filter.
  document.getElementById('insp-scale-filter').addEventListener('change', (e) => {
    const idx = state.selectedIndex;
    const item = state.items[idx];
    if (!item || item.locked) return;
    const v = e.target.value;
    if ((item.scale_filter || '') === v) return;
    snapshot();
    if (v) item.scale_filter = v; else delete item.scale_filter;
    applyToDom(idx);
    updateDiff();
  });

  // Bounds align.
  document.getElementById('insp-bounds-align').addEventListener('change', (e) => {
    const idx = state.selectedIndex;
    const item = state.items[idx];
    const value = Number(e.target.value);
    if (!item || item.locked || (item.bounds_align ?? 0) === value) return;
    snapshot();
    item.bounds_align = value;
    applyToDom(idx);
    updateDiff();
  });

  // Crop fields.
  [['l','crop_left'],['t','crop_top'],['r','crop_right'],['b','crop_bottom']].forEach(([k, field]) => {
    document.getElementById('insp-crop-' + k).addEventListener('change', (e) => {
      const idx = state.selectedIndex;
      const item = state.items[idx];
      if (!item || item.locked) return;
      const v = Math.max(0, parseInt(e.target.value, 10) || 0);
      e.target.value = v;
      if ((item[field] || 0) === v) return;
      snapshot();
      if (v) item[field] = v; else delete item[field];
      applyToDom(idx);
      updateDiff();
    });
  });

  document.getElementById('autosize-btn').addEventListener('click', async () => {
    const item = state.items[state.selectedIndex];
    const src = state.sources[item?.name];
    const frame = selectedWidgetFrame();
    if (!item || item.locked || !isWidgetSrc(src) || !state.measuredFrames.has(frame) || state.fittingFrame) return;
    if (!frame.contentDocument?.body) return;
    const layers = widgetLayers(src);
    if (layers.some(layer => layer.locked)) return;
    const size = itemSize(item, src);
    state.fittingFrame = frame;
    refreshAutoSizeButton(item, src, layers);
    let fit;
    try { fit = await measureWidgetFit(frame, size); }
    finally {
      state.fittingFrame = null;
      if (selectedWidgetFrame() === frame) refreshAutoSizeButton(item, src);
    }
    if (!fit || selectedWidgetFrame() !== frame || widgetLayers(src).some(layer => layer.locked)) return;
    const current = naturalDimsFor(src);
    if (current.w !== size.naturalW || current.h !== size.naturalH) return;
    const { width, height, stillClipped } = fit;
    if (width === size.naturalW && height === size.naturalH) {
      window.toast('The preview found no content outside the widget’s current size.');
      return;
    }
    resizeWidgetContent(src, layers, width, height);
    window.toast(stillClipped ? `Expanded ${src.name}. Check the preview for any remaining clipping.` : `Expanded ${src.name} to fit its content`);
  });

  const scaleInput = document.getElementById('widget-scale');
  function setWidgetScale(reset) {
    const index = state.selectedIndex;
    const item = state.items[index];
    const src = state.sources[item?.name];
    if (!item || item.locked || !isWidgetSrc(src)) return;
    const size = itemSize(item, src);
    const scale = reset ? Math.min(size.scaleX, size.scaleY) : scaleInput.valueAsNumber / 100;
    if (!Number.isFinite(scale) || scale <= 0 || (scale === size.scaleX && scale === size.scaleY)) return;
    snapshot();
    setLayerRenderSize(item, size, size.naturalW * scale, size.naturalH * scale);
    applyToDom(index);
    finishEdit();
    refreshInspector();
    updateUndoButtons();
    updateDiff();
  }
  scaleInput.addEventListener('change', () => setWidgetScale(false));
  document.getElementById('reset-stretch').addEventListener('click', () => setWidgetScale(true));

  // Media source override input — saves to localStorage, re-renders the item.
  document.getElementById('media-url').addEventListener('change', (e) => {
    const idx = state.selectedIndex;
    const item = state.items[idx];
    if (!item || item.locked) return;
    const src = state.sources[item.name];
    if (!src) return;
    const overrideKey = `bb-media-override:${src.uuid || src.name}`;
    if (e.target.value) localStorage.setItem(overrideKey, e.target.value);
    else localStorage.removeItem(overrideKey);
    state.items.forEach((layer, i) => { if (layer.name === item.name) redrawPreviewItem(i); });
  });
  document.getElementById('media-clear').addEventListener('click', () => {
    const idx = state.selectedIndex;
    const item = state.items[idx];
    if (!item || item.locked) return;
    const src = state.sources[item.name];
    if (!src) return;
    const overrideKey = `bb-media-override:${src.uuid || src.name}`;
    localStorage.removeItem(overrideKey);
    document.getElementById('media-url').value = '';
    state.items.forEach((layer, i) => { if (layer.name === item.name) redrawPreviewItem(i); });
  });
});

// ---- draft and Live actions ----
function draftFingerprint (collection = state.original && applyChangesToCollection(), name = state.draftName) {
  return collection && JSON.stringify([name, collection]);
}

function hasUnsavedChanges () {
  return !!state.original && state.savedFingerprint !== draftFingerprint();
}

let liveRequest = 0;
async function refreshPublicationState () {
  const request = ++liveRequest;
  try {
    const active = await editorRequest('/api/obs/active');
    if (request === liveRequest) state.live = active;
    return active;
  } catch (_) {
    if (request === liveRequest) state.live = null;
    return null;
  } finally {
    if (request === liveRequest) updateDiff();
  }
}

function updateDiff () {
  const loaded = !!state.original;
  const busy = state.saving || state.loading;
  const changed = loaded && hasUnsavedChanges();
  const nameValid = !!sanitizeSceneName(state.draftName);
  const live = state.live;
  const current = !!live?.revision && live.slug === state.savedSlug && live.revision === state.savedRevision;
  const sceneCount = els.scenes().options.length;
  const badge = document.getElementById('draft-state');
  const summary = document.getElementById('live-state');
  const hint = document.getElementById('apply-live-hint');
  const restore = document.getElementById('restore-live-btn');

  if (loaded) els.diff().textContent = `${state.items.length} ${state.items.length === 1 ? 'layer' : 'layers'}`;
  const draftStatus = state.loading ? 'Loading draft…' : state.draftConflict ? 'Draft changed elsewhere' : !loaded ? 'No draft loaded' : changed ? 'Unsaved changes' : current ? 'Draft saved · Live' : state.savedSlug ? 'Draft saved' : 'New draft';
  if (badge.textContent !== draftStatus) badge.textContent = draftStatus;
  badge.className = 'pill ' + (changed || state.draftConflict ? 'pill-warn' : current ? 'pill-ok' : '');
  const liveName = live?.name || live?.label || live?.slug || 'Built-in layout';
  const liveScene = live?.sceneName ? ` / ${live.sceneName}` : '';
  const outputStatus = live ? `Now live: ${liveName}${liveScene}` : 'Live status unavailable';
  if (summary.textContent !== outputStatus) summary.textContent = outputStatus;
  restore.hidden = !live?.canRollback;
  restore.disabled = busy || !live?.canRollback;
  const revisions = document.getElementById('revision-details');
  revisions.hidden = !live?.revision && !state.savedRevision;
  revisions.textContent = [state.savedRevision && `Draft revision ${state.savedRevision}`, live?.revision && `Live revision ${live.revision}`].filter(Boolean).join('\n');

  const target = loaded && state.liveSceneName ? `“${state.liveSceneName}”` : 'this layout';
  const hintText = !loaded ? 'Load a layout to get started.'
    : state.draftConflict ? 'Refresh the editor to reload this draft, or save your edits as a copy.'
      : changed || !state.savedRevision ? 'Save your draft to apply it to Live.'
        : !live ? 'Reload the editor to check Live before applying this draft.'
          : current ? 'This saved draft is already Live.'
            : `Apply to Live will show ${target}.`;
  hint.textContent = hintText;

  document.getElementById('save-btn').disabled = busy || !loaded || !nameValid || state.draftConflict;
  document.getElementById('save-copy-btn').disabled = busy || !loaded;
  document.getElementById('golive-btn').disabled = busy || !loaded || changed || !state.savedRevision || !live || current || state.draftConflict;
  document.getElementById('reset-btn').disabled = busy || !loaded || !changed;
  els.draftName().disabled = busy || !loaded;
  els.scenes().disabled = busy || sceneCount < 2;
  els.liveScenes().disabled = busy || sceneCount < 2;
  els.loader().disabled = state.saving;
}
window.addEventListener('beforeunload', event => { if (hasUnsavedChanges()) { event.preventDefault(); event.returnValue = ''; } });

function applyChangesToCollection () {
  const clone = structuredClone(state.original);
  // Editing scene selection is local to the workspace. Only the deliberate
  // live-scene choice controls the OBS program scene in the saved draft.
  clone.current_program_scene = state.liveSceneName;
  const scene = clone.sources.find(source => source?.id === 'scene' && source.name === state.sceneName);
  if (scene) scene.settings.items = structuredClone(state.items);
  clone.sources.forEach(source => {
    if (!isWidgetSrc(source)) return;
    const slug = widgetSlugOf(source);
    const cust = state.customizations[customizationKeyOf(source)];
    if (!cust && slug !== 'gcode-viz') return;
    const params = widgetParams(slug, source);
    const [base] = source.settings.url.split(/[?#]/, 1);
    const hashAt = source.settings.url.indexOf('#');
    source.settings.url = base + (params.size ? `?${params}` : '') + (hashAt < 0 ? '' : source.settings.url.slice(hashAt));
  });
  return clone;
}

function sanitizeSceneName (raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/[^a-zA-Z0-9_\-. ]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_\s]+|[_\s]+$/g, '')
    .slice(0, 64);
}

async function editorRequest (endpoint, payload) {
  const options = payload === undefined ? { cache: 'no-store' } : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  };
  const response = await fetch(endpoint, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok || (payload !== undefined && data.ok !== true)) {
    throw Object.assign(new Error(data.error || `Request returned ${response.status}`), { code: data.code });
  }
  return data;
}

async function persistDraft (name, copy = false) {
  if (!state.original || state.loading || state.saving || (!copy && state.draftConflict)) return;
  if (!name) return window.toast('Give your draft a name first.', 'error');
  finishEdit();
  const json = applyChangesToCollection();
  const prior = !copy && state.savedSlug ? { slug: state.savedSlug, revision: state.savedRevision } : {};
  state.saving = true;
  updateDiff();
  try {
    const saved = await editorRequest('/api/obs/scenes', { name, json, ...prior });
    state.savedSlug = saved.slug;
    state.savedRevision = saved.revision;
    state.savedName = saved.name;
    state.savedCollection = json;
    state.savedFingerprint = draftFingerprint(json, saved.name);
    state.draftConflict = false;
    state.draftName = saved.name;
    els.draftName().value = saved.name;
    await refreshSavedScenes(saved.slug);
    window.toast(copy ? `Saved a copy as “${saved.name}”` : `Draft “${saved.name}” saved`);
  } catch (error) {
    if (['DRAFT_CONFLICT', 'DRAFT_NOT_FOUND'].includes(error.code)) state.draftConflict = true;
    window.toast(`Save failed: ${error.message}`, 'error');
  } finally {
    state.saving = false;
    updateDiff();
  }
}

function onSave () {
  return persistDraft(sanitizeSceneName(state.draftName));
}

function onSaveCopy () {
  if (state.saving || state.loading || !state.original) return;
  const value = prompt('Name the new draft copy', `${(sanitizeSceneName(state.draftName) || 'Draft').slice(0, 59)} copy`);
  if (value !== null) return persistDraft(sanitizeSceneName(value), true);
}

function resetDraft () {
  if (state.saving || state.loading || !state.savedCollection || !hasUnsavedChanges()) return;
  const baseline = state.savedSlug ? 'its last saved state' : 'the starting layout';
  if (!confirm(`Reset this draft to ${baseline}? You can undo the reset.`)) return;
  snapshot(null);
  hydrateCollection(structuredClone(state.savedCollection), { draftName: state.savedName, sceneName: state.sceneName });
  finishEdit();
  updateUndoButtons();
  updateDiff();
}

function onPreview () {
  window.open('/live', '_blank', 'noopener');
}

function setPreviewMode(showLive) {
  const draftButton = document.getElementById('draft-preview-btn');
  const liveButton = document.getElementById('live-preview-btn');
  if ((liveButton.getAttribute('aria-pressed') === 'true') === showLive) return;
  draftButton.setAttribute('aria-pressed', String(!showLive));
  liveButton.setAttribute('aria-pressed', String(showLive));
  for (const selector of ['.draft-controls', '.editor-toolbar', '.editor-workspace']) {
    document.querySelector(selector).hidden = showLive;
  }
  const liveShell = document.getElementById('live-preview-shell');
  liveShell.hidden = !showLive;
  document.getElementById('preview-btn').hidden = !showLive;
  if (showLive) {
    refreshPublicationState();
    const frame = document.createElement('iframe');
    frame.title = 'Published live output';
    frame.src = '/live';
    liveShell.appendChild(frame);
  } else {
    liveShell.replaceChildren();
    fitZoom();
  }
}

async function changeLive (endpoint, payload, success, failure) {
  state.saving = true;
  ++liveRequest;
  updateDiff();
  try {
    state.live = await editorRequest(endpoint, payload);
    window.dispatchEvent(new Event('bambuboard:published'));
    window.toast(success);
  } catch (error) {
    if (['DRAFT_CONFLICT', 'DRAFT_NOT_FOUND'].includes(error.code)) state.draftConflict = true;
    if (['LIVE_CONFLICT', 'NO_PREVIOUS_LIVE'].includes(error.code)) await refreshPublicationState();
    window.toast(`${failure}: ${error.message}`, 'error');
  } finally {
    state.saving = false;
    updateDiff();
  }
}

function onGoLive () {
  if (state.saving || state.loading || !state.savedSlug || !state.savedRevision || !state.live || state.draftConflict || hasUnsavedChanges()) return;
  return changeLive('/api/obs/active', { slug: state.savedSlug, revision: state.savedRevision, expectedUpdatedAt: state.live.updatedAt ?? null },
    `Applied “${state.liveSceneName}” to Live`, 'Apply to Live failed');
}

function restoreLive () {
  if (state.saving || state.loading || !state.live?.canRollback) return;
  if (!confirm('Restore the previous Live output? This will change what viewers see.')) return;
  return changeLive('/api/obs/active/rollback', { expectedUpdatedAt: state.live.updatedAt ?? null }, 'Previous Live output restored', 'Restore failed');
}

// Re-fetch /api/obs/scenes and rebuild just the "Saved scenes" optgroup in
// the loader dropdown. Preserves the current selection unless `selectSlug`
// is supplied — in which case the newly-saved scene is selected (without
// re-triggering the loader's onChange, which would re-load the scene we
// already have in memory).
async function refreshSavedScenes (selectSlug) {
  const sel = els.loader();
  if (!sel) return;
  const scnR = await loadLayoutOptions('/api/obs/scenes');
  if (!scnR) return;
  state.layoutDrafts = scnR;
  const prev = sel.value;
  // Replace the existing Saved-scenes optgroup, leaving Templates / Upload alone.
  const oldGroup = Array.from(sel.querySelectorAll('optgroup'))
    .find(g => g.label === 'Saved scenes');
  const newGroupHTML = scnR.length
    ? '<optgroup label="Saved scenes">' + scnR.map(s =>
        `<option value="scn:${s.slug}">${escape(s.name)}</option>`).join('') + '</optgroup>'
    : '';
  if (oldGroup) {
    if (newGroupHTML) {
      const tmp = document.createElement('div');
      tmp.innerHTML = newGroupHTML;
      sel.replaceChild(tmp.firstChild, oldGroup);
    } else {
      oldGroup.remove();
    }
  } else if (newGroupHTML) {
    // Insert before the "From file" group so order stays consistent.
    const fromFile = Array.from(sel.querySelectorAll('optgroup'))
      .find(g => g.label === 'From file');
    const tmp = document.createElement('div');
    tmp.innerHTML = newGroupHTML;
    sel.insertBefore(tmp.firstChild, fromFile || null);
  }
  // Restore selection (suppress the loader change handler so it doesn't
  // re-fetch a scene we already have in state).
  const target = selectSlug ? `scn:${selectSlug}` : prev;
  if (target && Array.from(sel.options).some(o => o.value === target)) {
    sel.value = target;
    state.loaderValue = target;
  }
}


function escape (s) { const d = document.createElement('div'); d.textContent = String(s ?? ''); return d.innerHTML; }

// Canvas size belongs to the whole draft. The browser source reads the applied
// size from Live.
function updateCanvasInfoBtn () {
  const btn = document.getElementById('canvas-res-btn');
  const size = `${CANVAS_W}×${CANVAS_H}`;
  btn.textContent = size;
  btn.setAttribute('aria-label', `${size}, change draft canvas size`);
}

function resizeNestedSceneItem(item, size, width, height, ratio) {
  // Its children have already been scaled in scene coordinates. Keep the old
  // source-to-layer scale and adjust the anchor for any extra canvas padding.
  const renderedW = width * size.scaleX;
  const renderedH = height * size.scaleY;
  if (hasSizeBounds(item)) setLayerRenderSize(item, size, renderedW, renderedH);
  const { ox, oy } = alignOffsets(item.align);
  const dx = ox * (renderedW - size.w * ratio);
  const dy = oy * (renderedH - size.h * ratio);
  const angle = (item.rot || 0) * Math.PI / 180;
  if (dx || dy) {
    item.pos = { ...item.pos,
      x: (item.pos?.x ?? 0) + dx * Math.cos(angle) - dy * Math.sin(angle),
      y: (item.pos?.y ?? 0) + dx * Math.sin(angle) + dy * Math.cos(angle),
    };
  }
  for (const crop of ['crop_top', 'crop_right', 'crop_bottom', 'crop_left']) {
    if (Number.isFinite(item[crop])) item[crop] = Math.round(item[crop] * ratio);
  }
}

function pickCanvasResolution () {
  if (!state.original) return;

  const presets = [
    '1920×1080 (Full HD)',
    '2560×1440 (2K / QHD)',
    '3840×2160 (4K / UHD)',
    '1280×720 (HD)',
    '1280×800 (16:10)',
    'Custom…',
  ];
  const labels = presets.map((p, i) => `${i + 1}. ${p}`).join('\n');
  const cur = `${CANVAS_W}×${CANVAS_H}`;
  const choice = prompt(`Draft canvas size\nCurrent: ${cur}\n\n${labels}\n\nUnlocked layers scale to fit. Locked layer transforms stay in place. After applying to Live, match your OBS Browser Source dimensions to this size.`, '1');
  if (!choice) return;
  const idx = parseInt(choice, 10) - 1;
  let w = CANVAS_W, h = CANVAS_H;
  if (idx === 0)      { w = 1920; h = 1080; }
  else if (idx === 1) { w = 2560; h = 1440; }
  else if (idx === 2) { w = 3840; h = 2160; }
  else if (idx === 3) { w = 1280; h = 720;  }
  else if (idx === 4) { w = 1280; h = 800;  }
  else if (idx === 5) {
    const custom = prompt(`Enter custom resolution (e.g. "1920x1080")`, cur.replace('×', 'x'));
    if (!custom) return;
    const m = custom.match(/^(\d+)\s*[x×]\s*(\d+)$/i);
    if (!m) { window.toast && window.toast('Invalid format. Use WIDTHxHEIGHT.', 'error'); return; }
    w = parseInt(m[1], 10);
    h = parseInt(m[2], 10);
    if (!w || !h || w < 320 || h < 240 || w > 8000 || h > 8000) {
      window.toast && window.toast('Resolution out of range (320×240 to 8000×8000)', 'error');
      return;
    }
  }
  if (w === CANVAS_W && h === CANVAS_H) return;
  snapshot(null);

  // Fit the old canvas into the new one from its top-left corner. A single
  // ratio preserves shapes and keeps all scenes in the collection aligned.
  const ratio = Math.min(w / CANVAS_W, h / CANVAS_H);
  for (const scene of Object.values(state.sources)) {
    if (scene.id !== 'scene' || BBSceneContent.customSceneSize(scene)) continue;
    const items = scene.name === state.sceneName ? state.items : scene.settings.items;
    for (const item of items) {
      if (item.locked) continue;
      if (item.pos) item.pos = { ...item.pos, x: (item.pos.x ?? 0) * ratio, y: (item.pos.y ?? 0) * ratio };
      const source = state.sources[item.name];
      const size = itemSize(item, source);
      if (source?.id === 'scene' && !BBSceneContent.customSceneSize(source)) {
        resizeNestedSceneItem(item, size, w, h, ratio);
      } else if (source?.id === 'color_source' && !hasSizeBounds(item)) {
        // The inferred native dimension follows the canvas for color sources.
        const nativeW = source.settings?.width || w;
        const nativeH = source.settings?.height || h;
        item.scale = { ...item.scale, x: size.w * ratio / nativeW, y: size.h * ratio / nativeH };
      } else {
        setLayerRenderSize(item, size, size.w * ratio, size.h * ratio);
      }
    }
  }

  CANVAS_W = w;
  CANVAS_H = h;
  // Reflect the change in the saved OBS collection.
  state.original.resolution = { x: w, y: h };
  state.original.migration_resolution = { x: w, y: h };
  updateCanvasInfoBtn();
  fitZoom();
  render();
  const lockedOutside = Object.values(state.sources).some(scene => scene.id === 'scene' && !BBSceneContent.customSceneSize(scene)
    && (scene.name === state.sceneName ? state.items : scene.settings.items).some(item => {
      if (!item.locked || item.visible === false) return false;
      const { x, y, w: width, h: height } = layerRect(item);
      return x < 0 || y < 0 || x + width > w || y + height > h;
    }));
  window.toast(lockedOutside
    ? `Canvas changed to ${w}×${h}. Review locked layers that extend past the canvas.`
    : `Canvas changed to ${w}×${h}. Unlocked layers were scaled to fit.`, lockedOutside ? 'warn' : undefined);
}

// Keep broad widget roles while finding open space at actual rendered size.
function autoLayout () {
  const obstacles = [];
  const movable = [];
  for (const item of state.items) {
    const source = state.sources[item.name];
    if (item.visible === false || !source || source.enabled === false) continue;
    const rect = layerRect(item, source);
    if (isBackdrop(item, rect)) continue;
    const slug = isWidgetSrc(source) ? widgetSlugOf(source) : null;
    if (item.locked || !slug || slug === 'camera') obstacles.push(rect);
    else movable.push({ item, rect, slug });
  }
  // Larger widgets are harder to fit. Reserve their space first.
  movable.sort((a, b) => b.rect.w * b.rect.h - a.rect.w * a.rect.h);
  const positions = [];
  for (const { item, rect, slug } of movable) {
    const x = slug === 'model-image' || slug === 'version' ? CANVAS_W - rect.w
      : ['printer-info', 'profile-info', 'gcode-viz'].includes(slug) ? CANVAS_W * 0.22 : 0;
    const y = slug === 'progress-info' ? 0
      : slug === 'notes' || slug === 'version' ? CANVAS_H - rect.h : CANVAS_H * 0.09;
    const preferred = { x, y };
    const position = openSpot(rect.w, rect.h, preferred, obstacles) || openSpot(rect.w, rect.h, preferred, obstacles, 0);
    if (!position) {
      return window.toast('Could not fit every widget. Move or resize a layer, then try again.', 'warn');
    }
    obstacles.push({ ...rect, ...position });
    const current = item.pos || { x: 0, y: 0 };
    if (rect.x !== position.x || rect.y !== position.y) {
      positions.push({ item, pos: { x: current.x + position.x - rect.x, y: current.y + position.y - rect.y } });
    }
  }
  if (!positions.length) return;
  snapshot();
  for (const { item, pos } of positions) item.pos = pos;
  finishEdit();
  render();
  fitZoom();
  refreshInspector();
  updateUndoButtons();
  window.toast(`Arranged ${positions.length} ${positions.length === 1 ? 'widget' : 'widgets'}.`);
}

// ---- Widget library (shares the left dock with Layers) ----
// Lists all available widgets. Users drag tiles from the drawer onto the canvas
// to add new browser sources to their scene.

function panelControl(panel) {
  return document.getElementById({ layers: 'layers-panel-btn', widgets: 'widget-drawer-btn', inspector: 'inspector-panel-btn' }[panel]);
}
function focusLayersButton () {
  panelControl('layers').focus({ preventScroll: true });
}
function showPanel(panel) {
  els.shell().parentElement.dataset.panel = panel;
  if (panel !== 'inspector') {
    els.layersPanel().classList.toggle('open', panel === 'layers');
    document.getElementById('widget-drawer').classList.toggle('open', panel === 'widgets');
  }
  updatePanelButtons();
}
function updatePanelButtons () {
  const selected = els.shell().parentElement.dataset.panel;
  const narrow = compactEditor.matches;
  panelControl('layers').setAttribute('aria-expanded', String(narrow ? selected === 'layers' : els.layersPanel().classList.contains('open')));
  panelControl('widgets').setAttribute('aria-expanded', String(narrow ? selected === 'widgets' : document.getElementById('widget-drawer').classList.contains('open')));
  panelControl('inspector').setAttribute('aria-expanded', String(narrow && selected === 'inspector'));
}

const widgetGroups = [
  { name: 'Print and camera', icon: 'videocam', widgets: {
    camera: 'Show the printer’s live camera.',
    'gcode-viz': 'Show the print’s toolpath in 3D.',
    'progress-info': 'Show progress and print status.',
    'print-info': 'Show the model name, layers and time left.',
  } },
  { name: 'Filament and temperatures', icon: 'thermostat', widgets: {
    ams: 'Show filament trays and AMS readings.',
    'nozzle-temp': 'Show the nozzle’s current and target temperatures.',
    'bed-temp': 'Show the bed’s current and target temperatures.',
    'chamber-temp': 'Show the temperature inside the printer.',
    fans: 'Show available fan speeds.',
  } },
  { name: 'Printer and layout', icon: 'dashboard', widgets: {
    'printer-info': 'Show the printer model and settings.',
    'nozzle-info': 'Show nozzle type, size and print speed.',
    notes: 'Show the current print name or a note.',
    wifi: 'Show the printer’s Wi-Fi signal.',
    version: 'Show the installed BambuBoard version.',
  } },
  { name: 'MakerWorld', icon: 'public', widgets: {
    'model-image': 'Show the model image for a MakerWorld print.',
    'profile-info': 'Show MakerWorld profile stats.',
  } },
  { name: 'Older layouts', icon: 'history', widgets: {
    ams2: 'Show the companion AMS in an older layout.',
    'ams-temp': 'Show AMS temperature and humidity.',
    'ams-temp-2': 'Show the companion AMS temperature and humidity.',
    'nozzle-temp-2': 'Show the left nozzle in an older dual-nozzle layout.',
  } },
];

const widgetDragType = 'application/x-bambuboard-widget';

async function populateWidgetDrawer () {
  const list = document.getElementById('widget-drawer-list');
  const search = document.getElementById('widget-search');
  search.disabled = true;
  const statusLine = document.createElement('p');
  statusLine.className = 'empty-hint';
  statusLine.setAttribute('role', 'status');
  statusLine.textContent = 'Loading widgets…';
  list.replaceChildren(statusLine);
  let widgets, status;
  try {
    const [response, printerStatus] = await Promise.all([
      fetch('/api/widgets'),
      fetch('/api/status').then(r => r.json()).catch(() => null),
    ]);
    if (!response.ok) throw new Error('Widget catalog unavailable');
    widgets = await response.json();
    if (!Array.isArray(widgets) || !widgets.length) throw new Error('Widget catalog is empty');
    status = printerStatus;
  } catch (_) {
    statusLine.textContent = 'Could not load the widget catalog.';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'btn';
    retry.textContent = 'Retry loading widgets';
    retry.addEventListener('click', async () => {
      await populateWidgetDrawer();
      if (!search.disabled) search.focus();
      else list.querySelector('button')?.focus();
    });
    list.appendChild(retry);
    return;
  }
  // Stash the full manifest list so the inspector can look up `bindings`
  // declarations without re-fetching. Keyed by slug.
  state.widgetManifests = Object.fromEntries(widgets.map(widget => [widget.slug, widget]));
  state.widgetCaps = status?.caps || {};
  const grouped = new Map(widgetGroups.map(group => [group, []]));
  const other = { name: 'Other widgets', icon: 'widgets', widgets: {} };
  grouped.set(other, []);
  for (const widget of widgets) {
    const group = widgetGroups.find(({ widgets }) => Object.hasOwn(widgets, widget.slug)) || other;
    grouped.get(group).push(widget);
  }

  function filterCatalog() {
    const query = search.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const sections = [];
    for (const [group, widgets] of grouped) {
      const matches = widgets.filter(widget => {
        const terms = [widget.name, widget.slug, group.name, group.widgets[widget.slug], ...(widget.tags || [])].join(' ').toLowerCase();
        return query.every(word => terms.includes(word));
      });
      if (!matches.length) continue;
      const section = document.createElement('section');
      section.className = 'drawer-group';
      const heading = document.createElement('h3');
      heading.textContent = group.name;
      section.append(heading, ...matches.map(widget => widgetTile(widget, group)));
      sections.push(section);
    }
    statusLine.textContent = sections.length ? '' : 'No widgets match your search.';
    statusLine.hidden = Boolean(sections.length);
    list.replaceChildren(statusLine, ...sections);
    list.scrollTop = 0;
  }
  search.disabled = false;
  search.oninput = filterCatalog;
  filterCatalog();
}

function incompatibleWidget(widget) {
  return Boolean(widget.requiresCap && state.widgetCaps?.[widget.requiresCap] === false);
}

function widgetTile(widget, group) {
  const card = document.createElement('div');
  card.className = 'drawer-card';
  const tile = document.createElement('button');
  const label = widget.name || widget.slug;
  const incompatible = incompatibleWidget(widget);
  tile.type = 'button';
  tile.className = 'drawer-widget';
  tile.dataset.widget = widget.slug;
  tile.draggable = !incompatible;
  card.classList.toggle('is-disabled', incompatible);
  tile.setAttribute('aria-label', `Add ${label}`);
  tile.setAttribute('aria-disabled', String(incompatible));
  const icon = document.createElement('span');
  icon.className = 'dw-preview nav-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = group.icon;
  const info = document.createElement('div');
  info.className = 'dw-info';
  const name = document.createElement('span');
  name.className = 'dw-name';
  name.textContent = label;
  const description = document.createElement('span');
  description.className = 'dw-description';
  description.id = `widget-description-${widget.slug}`;
  description.textContent = group.widgets[widget.slug] || widget.description;
  if (incompatible) description.textContent += ' Unavailable for this printer.';
  else if (widget.tags?.includes('cloud')) description.textContent += ' Requires optional cloud sign-in.';
  tile.setAttribute('aria-describedby', description.id);
  tile.appendChild(name);
  info.append(tile, description);
  card.append(icon, info);
  tile.addEventListener('click', () => addCatalogWidget(widget));
  tile.addEventListener('dragstart', event => {
    if (incompatible) return event.preventDefault();
    event.dataTransfer.setData(widgetDragType, widget.slug);
    event.dataTransfer.effectAllowed = 'copy';
  });
  return card;
}

function addCatalogWidget(widget, drop) {
  if (!widget || incompatibleWidget(widget)) return;
  if (!state.original) return window.toast('Load a layout before adding widgets.', 'warn');
  const width = widget.recommendedSize?.w || 400;
  const height = widget.recommendedSize?.h || 200;
  const scale = Math.min(1, CANVAS_W / width, CANVAS_H / height);
  const renderedW = width * scale, renderedH = height * scale;
  const center = { x: (CANVAS_W - renderedW) / 2, y: (CANVAS_H - renderedH) / 2 };
  const obstacles = state.items.flatMap(item => {
    if (item.visible === false || state.sources[item.name]?.enabled === false) return [];
    const rect = layerRect(item);
    return isBackdrop(item, rect) ? [] : [rect];
  });
  const position = drop ? {
    x: Math.max(0, Math.min(drop.x, CANVAS_W - renderedW)),
    y: Math.max(0, Math.min(drop.y, CANVAS_H - renderedH)),
  } : openSpot(renderedW, renderedH, center, obstacles) || openSpot(renderedW, renderedH, center, obstacles, 0);
  if (!position) return window.toast('No open space. Drag the widget onto the canvas to place it.', 'warn');
  addWidgetToScene(widget.slug, widget.name || widget.slug, width, height, position, scale);
}

function setupCanvasDrop () {
  const canvas = els.canvas();
  canvas.addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes(widgetDragType)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    canvas.classList.add('drag-over');
  });
  canvas.addEventListener('dragleave', () => {
    canvas.classList.remove('drag-over');
  });
  canvas.addEventListener('drop', (e) => {
    canvas.classList.remove('drag-over');
    const slug = e.dataTransfer.getData(widgetDragType);
    if (!slug || !Object.hasOwn(state.widgetManifests || {}, slug)) return;
    e.preventDefault();

    // Compute canvas-space coordinates from the drop point. The canvas is
    // scaled by state.zoom, so we need to un-scale the offset.
    const rect = canvas.getBoundingClientRect();
    const posX = Math.round((e.clientX - rect.left) / state.zoom);
    const posY = Math.round((e.clientY - rect.top) / state.zoom);

    addCatalogWidget(state.widgetManifests[slug], { x: posX, y: posY });
  });
}

// Add a new widget browser source to the current scene.
// Creates both a source entry (in state.sources) and a scene item (in state.items).
function sourceUuid () {
  if (crypto.randomUUID) return crypto.randomUUID();
  // randomUUID requires a secure context, but ordinary LAN HTTP also uses this editor.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function addWidgetToScene (slug, name, width, height, position, scale) {
  snapshot();

  // Generate a unique source name — avoid collisions with existing sources.
  let srcName = name;
  let suffix = 1;
  while (state.sources[srcName]) {
    suffix++;
    srcName = `${name} ${suffix}`;
  }

  // Build the OBS-compatible source object
  const source = {
    id: 'browser_source',
    name: srcName,
    uuid: sourceUuid(),
    enabled: true,
    settings: {
      url: `${location.origin}/widgets/${slug}/`,
      width: width,
      height: height,
      css: '',
      fps: 30,
      fps_custom: false,
      reroute_audio: false,
      shutdown: false,
    },
    volume: 1,
    balance: 0.5,
    muted: false,
    mixers: 255,
    monitoring_type: 0,
  };

  // Register the source
  state.sources[srcName] = source;

  // Also add the source to the original's sources array so it round-trips
  // on Save/Download.
  if (state.original && Array.isArray(state.original.sources)) {
    state.original.sources.push(source);
  }

  // Build the scene item (transform properties)
  const item = {
    name: srcName,
    pos: position,
    scale: { x: scale, y: scale },
    bounds: { x: 0, y: 0 },
    bounds_type: 0,
    align: 5, // top-left anchor — most intuitive for drag-and-drop
    visible: true,
    locked: false,
    crop_left: 0,
    crop_top: 0,
    crop_right: 0,
    crop_bottom: 0,
    rot: 0,
    blend_type: 'normal',
  };

  state.items.push(item);
  render();
  updateDiff();

  // Select the new item and open the inspector
  const newIdx = state.items.length - 1;
  selectItem(newIdx);

  window.toast(`Added ${srcName}`);
}

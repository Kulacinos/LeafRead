import {
  loadSettings,
  saveSettings,
  makeBookKey,
  loadProgress,
  saveProgress,
  listRecentBooks,
  removeRecentBook,
  saveFileHandle,
  loadFileHandle,
} from './state.js';
import { createFixedRenderer } from './renderers/fixed-renderer.js';
import { createReflowRenderer } from './renderers/reflow-renderer.js';
import { isImageFilename } from './parsers/image-adapter.js';

const $ = (id) => document.getElementById(id);

const stage = $('viewerStage');
const fileInput = $('fileInput');
const folderInput = $('folderInput');
const libraryOverlay = $('libraryOverlay');
const loadingOverlay = $('loadingOverlay');
const loadingText = $('loadingText');
const toastEl = $('toast');
const tapHint = $('tapHint');

const bookTitleEl = $('bookTitle');
const modeQuickBtn = $('modeQuickBtn');
const modeQuickLabel = $('modeQuickLabel');
const splitQuickBtn = $('splitQuickBtn');
const splitQuickLabel = $('splitQuickLabel');
const tocBtn = $('tocBtn');
const zoomLabel = $('zoomLabel');
const pageSlider = $('pageSlider');
const pageJumpBtn = $('pageJumpBtn');
const pageJumpInput = $('pageJumpInput');
const pageSubLabel = $('pageSubLabel');

const drawerBackdrop = $('drawerBackdrop');
const settingsDrawer = $('settingsDrawer');
const tocDrawer = $('tocDrawer');
const tocList = $('tocList');
const recentSection = $('recentSection');
const recentList = $('recentList');
const resumeBtn = $('resumeBtn');
const installBtn = $('installBtn');
const offlineBadge = $('offlineBadge');
const coverSoloToggle = $('coverSoloToggle');
const webtoonGapGroup = $('webtoonGapGroup');
const splitOptionsGroup = $('splitOptionsGroup');
const fontSizeVal = $('fontSizeVal');

const MODE_LABELS = {
  single: '1-Page',
  double: '2-Page',
  webtoon: 'Webtoon',
  'fit-width': 'Fit-Width',
};

const SPLIT_LABELS = {
  half: 'Split: Half',
  'auto-multi': 'Split: Multi',
  off: 'Split: Off',
};

const isNativeApp = Boolean(window.Capacitor?.isNativePlatform?.());
const isAndroid = isNativeApp || /Android/i.test(navigator.userAgent || '');

let settings = loadSettings();
let activeAdapter = null;
let activeRenderer = null;
let activeBookKey = null;
let activeBookName = '';
let activeBookSize = 0;
let activeFormat = '';
let activeCloudUrl = null;
let lastRenderState = { index: 0, total: 1, zoom: 1, labelSuffix: '', anchor: null };
let toastTimer = 0;
let deferredInstallPrompt = null;
let tapHintTimer = 0;
let hasReaderHistoryEntry = false;

// --- Helpers ---
function showToast(msg, ms = 2600) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, ms);
}

function setLoading(show, text = 'Opening book...') {
  loadingText.textContent = text;
  loadingOverlay.hidden = !show;
}

function showTapHintBriefly() {
  tapHint.classList.add('visible');
  clearTimeout(tapHintTimer);
  tapHintTimer = setTimeout(() => {
    tapHint.classList.remove('visible');
  }, 1500);
}

function applyThemeAndAttrs() {
  document.documentElement.dataset.theme = settings.theme;
  document.documentElement.dataset.pageFilter = settings.pageFilter;
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    const colors = { paper: '#ffffff', sepia: '#f4ecd8', night: '#0f172a', amoled: '#000000' };
    metaTheme.setAttribute('content', colors[settings.theme] || '#0f172a');
  }
}

function syncSettingsUi() {
  applyThemeAndAttrs();
  modeQuickLabel.textContent = MODE_LABELS[settings.mode] || '1-Page';
  splitQuickLabel.textContent = SPLIT_LABELS[settings.splitMode] || 'Split: Half';
  coverSoloToggle.checked = Boolean(settings.coverSolo);
  webtoonGapGroup.hidden = settings.mode !== 'webtoon';
  splitOptionsGroup.hidden = settings.splitMode === 'off';
  fontSizeVal.textContent = `${settings.fontSize}px`;

  document.querySelectorAll('.seg-btn[data-set]').forEach((btn) => {
    const key = btn.dataset.set;
    const val = btn.dataset.val;
    const current = String(settings[key]);
    btn.classList.toggle('active', current === val);
  });
}

function updateSetting(patch) {
  settings = { ...settings, ...patch };
  saveSettings(settings);
  syncSettingsUi();
  if (activeRenderer) {
    activeRenderer.updateSettings(settings);
  }
}

let pendingProgressPayload = null;
let progressSaveTimer = 0;
let lastSavedProgressSig = '';

function flushProgressSave() {
  if (progressSaveTimer) {
    clearTimeout(progressSaveTimer);
    progressSaveTimer = 0;
  }
  if (pendingProgressPayload) {
    saveProgress(pendingProgressPayload.key, pendingProgressPayload.data);
    pendingProgressPayload = null;
  }
}

function scheduleProgressSave(key, data) {
  const sig = `${key}|${data.displayPage}|${data.totalPages}|${data.sourceIndex}|${data.part}|${Math.round((data.ratio || 0) * 1000)}`;
  if (sig === lastSavedProgressSig) return;
  lastSavedProgressSig = sig;
  pendingProgressPayload = { key, data };
  if (progressSaveTimer) clearTimeout(progressSaveTimer);
  progressSaveTimer = setTimeout(flushProgressSave, 800);
}

function updateHud(state) {
  lastRenderState = state;
  const total = Math.max(1, state.total || 1);
  const displayPage = Math.min(total, Math.max(1, (state.index || 0) + 1));

  pageSlider.max = String(total);
  pageSlider.value = String(displayPage);
  pageJumpInput.max = String(total);
  pageJumpBtn.textContent = `Page ${displayPage} / ${total}`;
  pageSubLabel.textContent = state.labelSuffix || '';
  zoomLabel.textContent = `${Math.round((state.zoom || 1) * 100)}%`;

  if (activeBookKey) {
    scheduleProgressSave(activeBookKey, {
      name: activeBookName,
      size: activeBookSize,
      format: activeFormat,
      cloudUrl: activeCloudUrl || null,
      displayPage,
      totalPages: total,
      sourceIndex: state.anchor?.sourceIndex ?? 0,
      part: state.anchor?.part ?? 0,
      ratio: state.anchor?.ratio ?? 0,
    });
  }
}

// --- Drawers & Library ---
function closeDrawers() {
  settingsDrawer.hidden = true;
  tocDrawer.hidden = true;
  drawerBackdrop.hidden = true;
}

function openSettingsDrawer() {
  tocDrawer.hidden = true;
  settingsDrawer.hidden = false;
  drawerBackdrop.hidden = false;
}

function openTocDrawer() {
  settingsDrawer.hidden = true;
  tocDrawer.hidden = false;
  drawerBackdrop.hidden = false;
}

function showLibrary() {
  closeDrawers();
  renderRecentList();
  resumeBtn.hidden = !activeRenderer;
  document.body.classList.add('in-library');
  document.body.classList.remove('hud-hidden');
  libraryOverlay.hidden = false;
}

function hideLibrary() {
  libraryOverlay.hidden = true;
  document.body.classList.remove('in-library');
  document.body.classList.remove('hud-hidden');
  if (!hasReaderHistoryEntry) {
    try {
      history.pushState({ leafread: 'reader' }, '');
      hasReaderHistoryEntry = true;
    } catch {
      // Ignore history API restrictions
    }
  }
}

function renderToc(toc = []) {
  tocList.innerHTML = '';
  if (!toc.length) {
    tocBtn.hidden = true;
    return;
  }
  tocBtn.hidden = false;
  for (const entry of toc) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.className = 'toc-item-btn';
    btn.style.paddingLeft = `${10 + Math.min(4, entry.level || 0) * 14}px`;
    btn.textContent = entry.title;
    btn.addEventListener('click', () => {
      closeDrawers();
      if (!activeRenderer) return;
      if (entry.anchorId && activeRenderer.goToAnchorId) {
        activeRenderer.goToAnchorId(entry.anchorId);
      } else if (typeof entry.sourceIndex === 'number' && activeRenderer.goToSourceIndex) {
        activeRenderer.goToSourceIndex(entry.sourceIndex);
      }
    });
    li.appendChild(btn);
    tocList.appendChild(li);
  }
}

function renderRecentList() {
  const items = listRecentBooks();
  recentList.innerHTML = '';
  if (!items.length) {
    recentSection.hidden = true;
    return;
  }
  recentSection.hidden = false;
  for (const item of items.slice(0, 6)) {
    const li = document.createElement('li');
    li.className = 'recent-item';

    const meta = document.createElement('div');
    meta.className = 'recent-meta';
    const nameEl = document.createElement('div');
    nameEl.className = 'recent-name';
    nameEl.textContent = item.name;
    const subEl = document.createElement('div');
    subEl.className = 'recent-sub';
    const cloudTag = item.cloudUrl ? '[CLOUD] ' : '';
    subEl.textContent = `${cloudTag}${(item.format || '').toUpperCase()} - Page ${item.displayPage || 1} / ${item.totalPages || '?'}`;
    meta.append(nameEl, subEl);

    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.gap = '6px';

    const reopenBtn = document.createElement('button');
    reopenBtn.className = 'btn-secondary btn-sm';
    reopenBtn.textContent = 'Open';
    reopenBtn.addEventListener('click', async () => {
      if (item.cloudUrl) {
        await handleOpenCloudUrl(item.cloudUrl);
        return;
      }
      const handle = await loadFileHandle(item.key);
      if (handle) {
        try {
          if (handle.queryPermission && (await handle.queryPermission({ mode: 'read' })) !== 'granted') {
            const res = await handle.requestPermission({ mode: 'read' });
            if (res !== 'granted') {
              showToast('Permission denied. Select the file again to resume.');
              fileInput.click();
              return;
            }
          }
          const file = await handle.getFile();
          await openFiles([file], handle);
          return;
        } catch {
          showToast('Saved file handle expired. Pick the file again to resume.');
        }
      } else {
        showToast(`Re-open "${item.name}" to jump straight to page ${item.displayPage || 1}.`);
      }
      fileInput.click();
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'icon-btn icon-sm';
    delBtn.title = 'Remove from recent';
    delBtn.textContent = 'x';
    delBtn.addEventListener('click', () => {
      removeRecentBook(item.key);
      renderRecentList();
    });

    actions.append(reopenBtn, delBtn);
    li.append(meta, actions);
    recentList.appendChild(li);
  }
}

// --- Lazy-Loaded Document Opening ---
function destroyActive() {
  if (activeRenderer) {
    activeRenderer.destroy();
    activeRenderer = null;
  }
  if (activeAdapter) {
    activeAdapter.destroy();
    activeAdapter = null;
  }
}

function mountAdapter({ adapter, bookName, bookSize, format, cloudUrl = null, fileHandle = null }) {
  destroyActive();
  activeAdapter = adapter;
  activeBookName = bookName;
  activeBookSize = bookSize;
  activeFormat = format;
  activeCloudUrl = cloudUrl || null;
  activeBookKey = makeBookKey(cloudUrl ? `cloud:${cloudUrl}` : bookName, bookSize);

  if (fileHandle) {
    void saveFileHandle(activeBookKey, fileHandle);
  }

  bookTitleEl.textContent = adapter.title || bookName;
  renderToc(adapter.toc || []);
  hideLibrary();

  if (adapter.type === 'fixed') {
    activeRenderer = createFixedRenderer({
      stage,
      adapter,
      settings,
      onStateChange: updateHud,
    });
  } else {
    activeRenderer = createReflowRenderer({
      stage,
      adapter,
      settings,
      onStateChange: updateHud,
    });
  }

  const saved = loadProgress(activeBookKey);
  const initialAnchor = saved
    ? { sourceIndex: saved.sourceIndex || 0, part: saved.part || 0, ratio: saved.ratio || 0 }
    : { sourceIndex: 0, part: 0, ratio: 0 };

  // Wait a frame so #viewerStage has measured dimensions
  requestAnimationFrame(() => {
    if (activeRenderer) {
      activeRenderer.goToAnchor(initialAnchor);
      if (saved && (saved.displayPage || 1) > 1) {
        showToast(`Resumed at Page ${saved.displayPage}`);
      } else {
        showTapHintBriefly();
      }
    }
  });
}

async function openFiles(rawFiles, fileHandle = null, options = {}) {
  const files = Array.from(rawFiles || []).filter(Boolean);
  if (!files.length) return;

  setLoading(true, options.cloudUrl ? 'Opening streamed document...' : 'Opening document...');
  try {
    let adapter = null;
    let bookName = files[0].name;
    let bookSize = files[0].size || 0;
    let format = '';

    const onDimensionsUpdated = (_sourcePages, changedIndices) => {
      if (activeRenderer && activeRenderer.onDimensionsUpdated) {
        activeRenderer.onDimensionsUpdated(changedIndices);
      }
    };

    const allImages = files.every(
      (f) => isImageFilename(f.name) || (f.type && f.type.startsWith('image/')),
    );

    if (allImages) {
      format = 'images';
      const { createImageBookAdapter } = await import('./parsers/image-adapter.js');
      adapter = await createImageBookAdapter(files, { onDimensionsUpdated });
      bookName = adapter.title;
      bookSize = files.reduce((sum, f) => sum + (f.size || 0), 0);
    } else {
      const file = files[0];
      const ext = (file.name.split('.').pop() || '').toLowerCase();
      format = ext;
      bookName = file.name;
      bookSize = file.size || 0;

      if (ext === 'pdf' || file.type === 'application/pdf') {
        format = 'pdf';
        const { createPdfAdapter } = await import('./parsers/pdf-adapter.js');
        adapter = await createPdfAdapter(file, { onDimensionsUpdated });
      } else if (ext === 'cbz' || ext === 'zip') {
        format = 'cbz';
        const { createCbzAdapter } = await import('./parsers/cbz-adapter.js');
        adapter = await createCbzAdapter(file, { onDimensionsUpdated });
      } else if (ext === 'docx') {
        const { parseDocx } = await import('./parsers/docx-parser.js');
        adapter = await parseDocx(file);
      } else if (ext === 'doc') {
        throw new Error(
          'Legacy Word 97-2003 (.doc) binary format detected. Please re-save as modern Word (.docx) or PDF and try again.',
        );
      } else if (ext === 'epub') {
        const { parseEpub } = await import('./parsers/epub-parser.js');
        adapter = await parseEpub(file);
      } else if (ext === 'txt' || ext === 'md' || ext === 'markdown') {
        const { parseTextFile } = await import('./parsers/text-parser.js');
        adapter = await parseTextFile(file);
      } else {
        throw new Error(`Unsupported file format ".${ext || 'unknown'}".`);
      }
    }

    mountAdapter({
      adapter,
      bookName,
      bookSize,
      format,
      cloudUrl: options.cloudUrl || null,
      fileHandle,
    });
  } catch (err) {
    console.error(err);
    showToast(err?.message || 'Failed to open file.', 4500);
  } finally {
    setLoading(false);
  }
}

async function openStreamResult(result) {
  const onDimensionsUpdated = (_sourcePages, changedIndices) => {
    if (activeRenderer && activeRenderer.onDimensionsUpdated) {
      activeRenderer.onDimensionsUpdated(changedIndices);
    }
  };

  if (result.kind === 'pdf-stream') {
    const { createPdfAdapter } = await import('./parsers/pdf-adapter.js');
    const adapter = await createPdfAdapter(
      { url: result.url, name: result.name, size: result.size },
      { onDimensionsUpdated },
    );
    mountAdapter({
      adapter,
      bookName: result.name,
      bookSize: result.size || 0,
      format: 'pdf',
      cloudUrl: result.cloudUrl || null,
    });
    return;
  }

  if (result.kind === 'pdf-bytes') {
    const { createPdfAdapter } = await import('./parsers/pdf-adapter.js');
    const adapter = await createPdfAdapter(
      { data: result.bytes, name: result.name },
      { onDimensionsUpdated },
    );
    mountAdapter({
      adapter,
      bookName: result.name,
      bookSize: result.size || result.bytes.byteLength,
      format: 'pdf',
      cloudUrl: result.cloudUrl || null,
    });
    return;
  }

  await openFiles([result.file], null, { cloudUrl: result.cloudUrl || null });
}

async function handleOpenCloudUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    showToast('Paste a Google Drive link or document URL first.');
    return;
  }

  setLoading(true, 'Streaming from cloud (no local storage used)...');
  try {
    const { openCloudUrl } = await import('./cloud-loader.js');
    const result = await openCloudUrl(trimmed, {
      onProgress: (msg) => setLoading(true, msg),
    });
    await openStreamResult(result);
    if ($('cloudUrlInput')) $('cloudUrlInput').value = '';
  } catch (err) {
    console.error(err);
    showToast(err?.message || 'Failed to stream cloud link.', 5200);
  } finally {
    setLoading(false);
  }
}

async function handleAndroidIntentIfPresent() {
  if (!isNativeApp) return;
  try {
    const { checkAndroidIntentStream } = await import('./cloud-loader.js');
    const result = await checkAndroidIntentStream();
    if (!result) return;
    setLoading(true, `Opening shared file "${result.name}"...`);
    await openStreamResult(result);
  } catch (err) {
    console.error(err);
    showToast(err?.message || 'Could not open shared file.', 4500);
  } finally {
    setLoading(false);
  }
}

// --- Picker & Drag-and-Drop (supports folders!) ---
async function triggerOpenFilePicker() {
  if (typeof window.showOpenFilePicker === 'function') {
    try {
      const handles = await window.showOpenFilePicker({
        multiple: true,
        types: [
          {
            description: 'Books, Documents & Images',
            accept: {
              'application/pdf': ['.pdf'],
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
              'application/epub+zip': ['.epub'],
              'application/vnd.comicbook+zip': ['.cbz', '.zip'],
              'text/plain': ['.txt', '.md', '.markdown'],
              'image/*': ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp', '.svg'],
            },
          },
        ],
      });
      const files = await Promise.all(handles.map((h) => h.getFile()));
      await openFiles(files, handles.length === 1 ? handles[0] : null);
      return;
    } catch (err) {
      if (err?.name === 'AbortError') return;
      // Fallback to hidden input
    }
  }
  fileInput.value = '';
  fileInput.click();
}

async function readAllDirectoryEntries(entry) {
  if (entry.isFile) {
    return new Promise((resolve) => {
      entry.file((file) => resolve([file]), () => resolve([]));
    });
  }
  if (entry.isDirectory) {
    const reader = entry.createReader();
    const entries = [];
    while (true) {
      const batch = await new Promise((resolve) => reader.readEntries(resolve, () => resolve([])));
      if (!batch.length) break;
      entries.push(...batch);
    }
    const nested = await Promise.all(entries.map(readAllDirectoryEntries));
    return nested.flat();
  }
  return [];
}

function wireDragAndDrop() {
  const targets = [document.body];
  let dragDepth = 0;

  targets.forEach((el) => {
    el.addEventListener('dragenter', (e) => {
      e.preventDefault();
      dragDepth++;
      $('dropZone').classList.add('drag-over');
    });
    el.addEventListener('dragover', (e) => {
      e.preventDefault();
    });
    el.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) $('dropZone').classList.remove('drag-over');
    });
    el.addEventListener('drop', async (e) => {
      e.preventDefault();
      dragDepth = 0;
      $('dropZone').classList.remove('drag-over');

      const items = Array.from(e.dataTransfer?.items || []);
      const entries = items
        .map((it) => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null))
        .filter(Boolean);

      if (entries.length) {
        const nested = await Promise.all(entries.map(readAllDirectoryEntries));
        const files = nested.flat();
        if (files.length) {
          await openFiles(files);
          return;
        }
      }
      if (e.dataTransfer?.files?.length) {
        await openFiles(e.dataTransfer.files);
      }
    });
  });
}

// --- Stage Gestures (Tap Left/Right/Center, Swipe, Pinch Zoom, Pan) ---
function wireStageGestures() {
  let pointerDown = false;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastY = 0;
  let moved = 0;
  let lastTapTime = 0;
  let lastTapX = 0;
  let lastTapY = 0;
  let pendingTapTimer = 0;

  // Touch pinch tracking (passive + rAF-throttled so hardware scrolling stays low-power)
  let pinchStartDist = 0;
  let pinchStartZoom = 1;
  let pinchRaf = 0;
  let pendingPinchZoom = 1;

  stage.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length === 2 && activeRenderer) {
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        pinchStartDist = Math.hypot(dx, dy);
        pinchStartZoom = activeRenderer.getZoom();
      }
    },
    { passive: true },
  );

  stage.addEventListener(
    'touchmove',
    (e) => {
      if (e.touches.length === 2 && pinchStartDist > 10 && activeRenderer) {
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const dist = Math.hypot(dx, dy);
        pendingPinchZoom = pinchStartZoom * (dist / pinchStartDist);
        if (!pinchRaf) {
          pinchRaf = requestAnimationFrame(() => {
            pinchRaf = 0;
            if (activeRenderer) activeRenderer.setZoom(pendingPinchZoom);
          });
        }
      }
    },
    { passive: true },
  );

  stage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if (e.target.closest('a, button, input, select, label')) return;
    pointerDown = true;
    startX = lastX = e.clientX;
    startY = lastY = e.clientY;
    moved = 0;
  });

  stage.addEventListener('pointermove', (e) => {
    if (!pointerDown || !activeRenderer) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    moved += Math.hypot(dx, dy);
    lastX = e.clientX;
    lastY = e.clientY;
    if (activeRenderer.getZoom() > 1.02 && activeAdapter?.type === 'fixed') {
      activeRenderer.panBy(dx, dy);
    }
  });

  stage.addEventListener('pointerup', (e) => {
    if (!pointerDown) return;
    pointerDown = false;
    if (!activeRenderer || !libraryOverlay.hidden) return;
    if (e.target.closest('a, button, input, select, label')) return;

    const totalDx = e.clientX - startX;
    const totalDy = e.clientY - startY;

    // Ignore drags while user selected text
    const sel = window.getSelection()?.toString().trim();
    if (sel) return;

    // Horizontal swipe to turn pages when unzoomed
    if (
      activeRenderer.getZoom() <= 1.05 &&
      settings.mode !== 'webtoon' &&
      Math.abs(totalDx) > 48 &&
      Math.abs(totalDx) > Math.abs(totalDy) * 1.35
    ) {
      const goNext = settings.direction === 'rtl' ? totalDx > 0 : totalDx < 0;
      if (goNext) activeRenderer.next();
      else activeRenderer.prev();
      return;
    }

    // Ignore pans
    if (moved > 12) return;

    // Detect double-tap to zoom
    const now = Date.now();
    const isDoubleTap =
      now - lastTapTime < 260 && Math.hypot(e.clientX - lastTapX, e.clientY - lastTapY) < 28;
    if (isDoubleTap) {
      clearTimeout(pendingTapTimer);
      lastTapTime = 0;
      activeRenderer.toggleDoubleTapZoom();
      return;
    }
    lastTapTime = now;
    lastTapX = e.clientX;
    lastTapY = e.clientY;

    const rect = stage.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / Math.max(1, rect.width);

    const runTapAction = () => {
      if (!activeRenderer) return;
      if (settings.mode === 'webtoon') {
        if (relX < 0.25) activeRenderer.prev();
        else if (relX > 0.75) activeRenderer.next();
        else document.body.classList.toggle('hud-hidden');
        return;
      }

      if (relX < 0.32) {
        if (settings.direction === 'rtl') activeRenderer.next();
        else activeRenderer.prev();
      } else if (relX > 0.68) {
        if (settings.direction === 'rtl') activeRenderer.prev();
        else activeRenderer.next();
      } else {
        document.body.classList.toggle('hud-hidden');
      }
    };

    // Keep mouse clicks crisp (instant turn); brief debounce only on touch for double-tap zoom
    if (e.pointerType === 'mouse') {
      runTapAction();
    } else {
      pendingTapTimer = setTimeout(runTapAction, 200);
    }
  });

  // Ctrl + Wheel zoom on desktop
  stage.addEventListener(
    'wheel',
    (e) => {
      if (!e.ctrlKey || !activeRenderer) return;
      e.preventDefault();
      const delta = e.deltaY < 0 ? 0.15 : -0.15;
      activeRenderer.setZoom(activeRenderer.getZoom() + delta);
    },
    { passive: false },
  );
}

// --- Keyboard Shortcuts ---
function wireKeyboard() {
  window.addEventListener('keydown', (e) => {
    if (e.target.closest('input, textarea, select')) return;

    if (e.key === 'Escape') {
      if (!settingsDrawer.hidden || !tocDrawer.hidden) closeDrawers();
      else if (libraryOverlay.hidden && activeRenderer) showLibrary();
      return;
    }

    if (!libraryOverlay.hidden || !activeRenderer) return;

    const isRtl = settings.direction === 'rtl';
    switch (e.key) {
      case 'ArrowRight':
      case 'PageDown':
        e.preventDefault();
        isRtl && e.key === 'ArrowRight' ? activeRenderer.prev() : activeRenderer.next();
        break;
      case 'ArrowLeft':
      case 'PageUp':
        e.preventDefault();
        isRtl && e.key === 'ArrowLeft' ? activeRenderer.next() : activeRenderer.prev();
        break;
      case ' ':
        e.preventDefault();
        e.shiftKey ? activeRenderer.prev() : activeRenderer.next();
        break;
      case 'Home':
        e.preventDefault();
        activeRenderer.goToIndex(0);
        break;
      case 'End':
        e.preventDefault();
        activeRenderer.goToIndex(lastRenderState.total - 1);
        break;
      case '1':
        updateSetting({ mode: 'single' });
        showToast('Mode: 1-Page Book');
        break;
      case '2':
        updateSetting({ mode: 'double' });
        showToast('Mode: 2-Page Spread');
        break;
      case '3':
        updateSetting({ mode: 'webtoon' });
        showToast('Mode: Webtoon Strip');
        break;
      case '4':
        updateSetting({ mode: 'fit-width' });
        showToast('Mode: Fit-Width Page');
        break;
      case 's':
      case 'S':
        cycleSplitMode();
        break;
      case 'f':
      case 'F':
        toggleFullscreen();
        break;
      case 'h':
      case 'H':
        document.body.classList.toggle('hud-hidden');
        break;
      default:
        break;
    }
  });
}

function cycleReadingMode() {
  const order = ['single', 'double', 'webtoon', 'fit-width'];
  const nextMode = order[(order.indexOf(settings.mode) + 1) % order.length];
  updateSetting({ mode: nextMode });
  showToast(`Reading format: ${MODE_LABELS[nextMode]}`);
}

function cycleSplitMode() {
  const order = ['half', 'auto-multi', 'off'];
  const nextSplit = order[(order.indexOf(settings.splitMode) + 1) % order.length];
  updateSetting({ splitMode: nextSplit });
  showToast(`Landscape split: ${SPLIT_LABELS[nextSplit]}`);
}

function toggleFullscreen() {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.().catch(() => {});
  } else {
    document.exitFullscreen?.().catch(() => {});
  }
}

// --- Event Wiring ---
function init() {
  syncSettingsUi();
  renderRecentList();

  $('openFileBtn').addEventListener('click', triggerOpenFilePicker);
  $('openFolderBtn').addEventListener('click', () => {
    folderInput.value = '';
    folderInput.click();
  });
  fileInput.addEventListener('change', () => {
    if (fileInput.files?.length) void openFiles(fileInput.files);
  });
  folderInput.addEventListener('change', () => {
    if (folderInput.files?.length) void openFiles(folderInput.files);
  });

  const cloudForm = $('cloudForm');
  if (cloudForm) {
    cloudForm.addEventListener('submit', (e) => {
      e.preventDefault();
      void handleOpenCloudUrl($('cloudUrlInput').value);
    });
  }

  resumeBtn.addEventListener('click', hideLibrary);
  $('homeBtn').addEventListener('click', () => {
    if (hasReaderHistoryEntry) {
      hasReaderHistoryEntry = false;
      history.back();
    } else {
      showLibrary();
    }
  });
  modeQuickBtn.addEventListener('click', cycleReadingMode);
  splitQuickBtn.addEventListener('click', cycleSplitMode);
  tocBtn.addEventListener('click', openTocDrawer);
  $('settingsBtn').addEventListener('click', openSettingsDrawer);
  $('closeSettingsBtn').addEventListener('click', closeDrawers);
  $('closeTocBtn').addEventListener('click', closeDrawers);
  drawerBackdrop.addEventListener('click', closeDrawers);
  $('fullscreenBtn').addEventListener('click', toggleFullscreen);

  $('zoomOutBtn').addEventListener('click', () => {
    if (activeRenderer) activeRenderer.setZoom(activeRenderer.getZoom() - 0.25);
  });
  $('zoomInBtn').addEventListener('click', () => {
    if (activeRenderer) activeRenderer.setZoom(activeRenderer.getZoom() + 0.25);
  });

  $('prevBtn').addEventListener('click', () => {
    if (activeRenderer) activeRenderer.prev();
  });
  $('nextBtn').addEventListener('click', () => {
    if (activeRenderer) activeRenderer.next();
  });

  pageSlider.addEventListener('input', () => {
    if (!activeRenderer) return;
    pageJumpBtn.textContent = `Page ${pageSlider.value} / ${pageSlider.max}`;
  });
  pageSlider.addEventListener('change', () => {
    if (activeRenderer) activeRenderer.goToIndex(Number(pageSlider.value) - 1);
  });

  pageJumpBtn.addEventListener('click', () => {
    pageJumpBtn.hidden = true;
    pageJumpInput.hidden = false;
    pageJumpInput.value = String((lastRenderState.index || 0) + 1);
    pageJumpInput.focus();
    pageJumpInput.select();
  });
  function commitJump() {
    const val = Number(pageJumpInput.value);
    pageJumpInput.hidden = true;
    pageJumpBtn.hidden = false;
    if (activeRenderer && Number.isFinite(val) && val >= 1) {
      activeRenderer.goToIndex(val - 1);
    }
  }
  pageJumpInput.addEventListener('blur', commitJump);
  pageJumpInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') commitJump();
    else if (e.key === 'Escape') {
      pageJumpInput.hidden = true;
      pageJumpBtn.hidden = false;
    }
  });

  // Settings controls
  document.querySelectorAll('.seg-btn[data-set]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.set;
      let val = btn.dataset.val;
      if (['splitThreshold', 'splitOverlap', 'webtoonGap', 'lineHeight', 'dprCap'].includes(key)) {
        val = Number(val);
      }
      updateSetting({ [key]: val });
    });
  });

  coverSoloToggle.addEventListener('change', () => {
    updateSetting({ coverSolo: coverSoloToggle.checked });
  });

  $('fontDecBtn').addEventListener('click', () => {
    updateSetting({ fontSize: Math.max(14, settings.fontSize - 1) });
  });
  $('fontIncBtn').addEventListener('click', () => {
    updateSetting({ fontSize: Math.min(28, settings.fontSize + 1) });
  });

  wireDragAndDrop();
  wireStageGestures();
  wireKeyboard();

  // Flush debounced reading progress before backgrounding or closing
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) flushProgressSave();
  });
  window.addEventListener('pagehide', flushProgressSave);

  // Android WebView / SAF picker compatibility
  if (isAndroid) {
    fileInput.removeAttribute('accept');
  }
  if (isAndroid || !('webkitdirectory' in HTMLInputElement.prototype)) {
    folderInput.removeAttribute('webkitdirectory');
    folderInput.removeAttribute('directory');
    folderInput.setAttribute('accept', 'image/*');
    folderInput.multiple = true;
    const openFolderBtn = $('openFolderBtn');
    if (openFolderBtn) {
      for (const node of openFolderBtn.childNodes) {
        if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) {
          node.textContent = ' Multiple Images';
          break;
        }
      }
    }
  }

  // Android hardware Back gesture / button support
  window.addEventListener('popstate', () => {
    if (!settingsDrawer.hidden || !tocDrawer.hidden) {
      closeDrawers();
      try {
        history.pushState({ leafread: 'reader' }, '');
        hasReaderHistoryEntry = true;
      } catch {
        // Ignore
      }
      return;
    }
    if (libraryOverlay.hidden) {
      hasReaderHistoryEntry = false;
      showLibrary();
    }
  });

  // PWA Install Prompt
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    installBtn.hidden = false;
  });
  installBtn.addEventListener('click', async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
    installBtn.hidden = true;
  });

  // OS "Open with LeafRead" Launch Queue (installed Desktop/Android PWA)
  if ('launchQueue' in window && window.launchQueue?.setConsumer) {
    window.launchQueue.setConsumer(async (launchParams) => {
      if (!launchParams?.files?.length) return;
      const files = await Promise.all(launchParams.files.map((h) => h.getFile()));
      await openFiles(files, launchParams.files.length === 1 ? launchParams.files[0] : null);
    });
  }

  // Skip Service Worker inside native Capacitor APK (assets are already bundled locally)
  if (isNativeApp) {
    offlineBadge.textContent = 'Offline';
    offlineBadge.hidden = false;
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker
        .getRegistrations()
        .then((regs) => regs.forEach((r) => r.unregister()))
        .catch(() => {});
    }
    window.addEventListener('leafreadIntentReady', () => void handleAndroidIntentIfPresent());
    void handleAndroidIntentIfPresent();
  } else if ('serviceWorker' in navigator) {
    navigator.serviceWorker
      .register('./sw.js', { scope: './' })
      .then(() => navigator.serviceWorker.ready)
      .then(() => {
        offlineBadge.hidden = false;
      })
      .catch(() => {
        // Silent in environments blocking SW
      });
  }

  // Optional ?url=... auto-stream query parameter
  const initialCloudUrl = new URLSearchParams(window.location.search).get('url');
  if (initialCloudUrl) {
    void handleOpenCloudUrl(initialCloudUrl);
  }
}

init();

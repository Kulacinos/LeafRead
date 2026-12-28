const SETTINGS_KEY = 'leafread_settings_v1';
const PROGRESS_KEY = 'leafread_progress_v1';
const HANDLE_DB_NAME = 'leafread_handles_v1';
const HANDLE_STORE = 'handles';
const MAX_RECENT = 20;

export const DEFAULT_SETTINGS = {
  settingsVersion: 3,
  mode: 'single',          // 'single' | 'double' | 'webtoon' | 'fit-width'
  splitMode: 'half',       // 'half' | 'auto-multi' | 'off'
  splitThreshold: 1.2,     // 1.15 | 1.2 | 1.35 | 1.5
  splitOverlap: 0.02,      // 0 | 0.02 | 0.04
  direction: 'ltr',        // 'ltr' | 'rtl'
  coverSolo: true,
  webtoonGap: 0,           // 0 | 8 | 16
  theme: 'night',          // 'paper' | 'sepia' | 'night' | 'amoled'
  pageFilter: 'none',      // 'none' | 'sepia' | 'invert'
  fontFamily: 'serif',     // 'serif' | 'sans' | 'mono'
  fontSize: 18,            // 14..28
  lineHeight: 1.65,        // 1.4..2.0
  dprCap: 2,               // 1.5 | 2 | 2.5
};

export function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    const merged = { ...DEFAULT_SETTINGS, ...parsed };
    if (!parsed.settingsVersion || parsed.settingsVersion < 3) {
      if (parsed.dprCap === 2.5 || parsed.dprCap === 1.75) {
        merged.dprCap = 2;
      }
      merged.settingsVersion = 3;
      saveSettings(merged);
    }
    return merged;
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

/**
 * Compute horizontal crop slices for an image or page with given aspect ratio.
 * Returns array of { cropX, cropW, labelSuffix }.
 */
export function computeSlices(width, height, settings) {
  const safeW = Math.max(1, Number(width) || 1);
  const safeH = Math.max(1, Number(height) || 1);
  const aspect = safeW / safeH;

  if (settings.splitMode === 'off' || aspect < settings.splitThreshold) {
    return [{ cropX: 0, cropW: 1, labelSuffix: '', isNaturalSpread: aspect >= settings.splitThreshold }];
  }

  const overlapHalf = Math.max(0, Math.min(0.1, Number(settings.splitOverlap) || 0)) / 2;

  if (settings.splitMode === 'half') {
    const halfW = Math.min(1, 0.5 + overlapHalf);
    const leftSlice = { cropX: 0, cropW: halfW, labelSuffix: 'L', isNaturalSpread: false };
    const rightSlice = { cropX: 1 - halfW, cropW: halfW, labelSuffix: 'R', isNaturalSpread: false };
    return settings.direction === 'rtl' ? [rightSlice, leftSlice] : [leftSlice, rightSlice];
  }

  // 'auto-multi'
  const count = aspect >= 2.2 ? Math.min(8, Math.max(2, Math.round(aspect / 0.72))) : 2;
  const rawStep = 1 / count;
  const slices = [];
  for (let i = 0; i < count; i++) {
    const start = Math.max(0, i * rawStep - (i > 0 ? overlapHalf : 0));
    const end = Math.min(1, (i + 1) * rawStep + (i < count - 1 ? overlapHalf : 0));
    const labelSuffix = count === 2 ? (i === 0 ? 'L' : 'R') : `${i + 1}/${count}`;
    slices.push({
      cropX: start,
      cropW: Math.max(0.05, end - start),
      labelSuffix,
      isNaturalSpread: false,
    });
  }

  if (settings.direction === 'rtl') {
    slices.reverse();
    if (count === 2) {
      // Preserve physical side labels L/R even when read right-to-left
      slices[0].labelSuffix = 'R';
      slices[1].labelSuffix = 'L';
    } else {
      slices.forEach((s, idx) => {
        s.labelSuffix = `${idx + 1}/${count}`;
      });
    }
  }
  return slices;
}

/**
 * Expand source pages into virtual pages according to split settings.
 */
export function buildVirtualPages(sourcePages, settings) {
  const virtualPages = [];
  let vIndex = 0;

  for (let i = 0; i < sourcePages.length; i++) {
    const sp = sourcePages[i];
    const width = Math.max(1, Number(sp.width) || 600);
    const height = Math.max(1, Number(sp.height) || 840);
    const slices = computeSlices(width, height, settings);

    for (let part = 0; part < slices.length; part++) {
      const slice = slices[part];
      virtualPages.push({
        vIndex: vIndex++,
        sourceIndex: sp.index ?? i,
        part,
        totalParts: slices.length,
        labelSuffix: slice.labelSuffix,
        cropX: slice.cropX,
        cropW: slice.cropW,
        width: width * slice.cropW,
        height,
        sourceWidth: width,
        sourceHeight: height,
        isNaturalSpread: slice.isNaturalSpread,
      });
    }
  }

  return virtualPages;
}

/**
 * Group virtual pages into display steps based on mode ('single'|'double'|'webtoon'|'fit-width').
 */
export function buildDisplaySteps(virtualPages, settings) {
  if (!virtualPages.length) return [];

  if (settings.mode !== 'double') {
    return virtualPages.map((vp) => [vp]);
  }

  const steps = [];
  let i = 0;
  while (i < virtualPages.length) {
    const curr = virtualPages[i];
    if (i === 0 && settings.coverSolo) {
      steps.push([curr]);
      i += 1;
    } else if (curr.isNaturalSpread) {
      steps.push([curr]);
      i += 1;
    } else if (i + 1 < virtualPages.length && !virtualPages[i + 1].isNaturalSpread) {
      steps.push([curr, virtualPages[i + 1]]);
      i += 2;
    } else {
      steps.push([curr]);
      i += 1;
    }
  }
  return steps;
}

export function getAnchorFromVirtual(vPage, ratio = 0) {
  if (!vPage) return { sourceIndex: 0, part: 0, ratio };
  return {
    sourceIndex: vPage.sourceIndex,
    part: vPage.part,
    ratio,
  };
}

export function findVirtualIndexForAnchor(virtualPages, anchor) {
  if (!virtualPages.length || !anchor) return 0;
  const targetSource = Math.max(0, anchor.sourceIndex ?? 0);
  const targetPart = Math.max(0, anchor.part ?? 0);

  let exact = -1;
  let sameSource = -1;
  for (let i = 0; i < virtualPages.length; i++) {
    const vp = virtualPages[i];
    if (vp.sourceIndex === targetSource) {
      if (sameSource === -1) sameSource = i;
      if (vp.part === targetPart) {
        exact = i;
        break;
      }
      sameSource = i; // clamp to last part if part count shrunk
    }
  }
  if (exact !== -1) return exact;
  if (sameSource !== -1) return sameSource;
  return 0;
}

export function findStepIndexForVirtual(steps, vIndex) {
  if (!steps.length) return 0;
  for (let s = 0; s < steps.length; s++) {
    if (steps[s].some((vp) => vp.vIndex === vIndex)) {
      return s;
    }
  }
  return 0;
}

export function makeBookKey(name, size) {
  return `${name}::${size || 0}`;
}

function readAllProgress() {
  try {
    const raw = localStorage.getItem(PROGRESS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeAllProgress(map) {
  try {
    localStorage.setItem(PROGRESS_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

export function loadProgress(bookKey) {
  const map = readAllProgress();
  return map[bookKey] || null;
}

export function saveProgress(bookKey, data) {
  if (!bookKey) return;
  const map = readAllProgress();
  map[bookKey] = {
    ...(map[bookKey] || {}),
    ...data,
    key: bookKey,
    updatedAt: Date.now(),
  };

  const entries = Object.entries(map).sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
  const trimmed = {};
  for (let i = 0; i < Math.min(entries.length, MAX_RECENT); i++) {
    trimmed[entries[i][0]] = entries[i][1];
  }
  writeAllProgress(trimmed);
}

export function listRecentBooks() {
  const map = readAllProgress();
  return Object.values(map).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export function removeRecentBook(bookKey) {
  const map = readAllProgress();
  delete map[bookKey];
  writeAllProgress(map);
  deleteFileHandle(bookKey).catch(() => {});
}

// --- Optional Chromium IndexedDB FileSystemFileHandle cache ---
function openHandleDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(HANDLE_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(HANDLE_STORE)) {
        db.createObjectStore(HANDLE_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveFileHandle(bookKey, handle) {
  if (!bookKey || !handle) return;
  try {
    const db = await openHandleDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(HANDLE_STORE, 'readwrite');
      tx.objectStore(HANDLE_STORE).put(handle, bookKey);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Silent fallback when handles aren't supported
  }
}

export async function loadFileHandle(bookKey) {
  if (!bookKey) return null;
  try {
    const db = await openHandleDb();
    const handle = await new Promise((resolve, reject) => {
      const tx = db.transaction(HANDLE_STORE, 'readonly');
      const req = tx.objectStore(HANDLE_STORE).get(bookKey);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return handle;
  } catch {
    return null;
  }
}

export async function deleteFileHandle(bookKey) {
  if (!bookKey) return;
  try {
    const db = await openHandleDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(HANDLE_STORE, 'readwrite');
      tx.objectStore(HANDLE_STORE).delete(bookKey);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore
  }
}

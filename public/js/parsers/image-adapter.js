/**
 * Fast binary image dimension probing + natural sort + LRU blob URL book adapter
 * for multi-image files and image folders.
 */

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|avif|bmp|svg)$/i;

export function naturalCompare(a, b) {
  return collator.compare(a, b);
}

export function isImageFilename(name) {
  return IMAGE_EXT_RE.test(String(name || ''));
}

function parseWebpDimensions(bytes) {
  if (bytes.length < 30) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riff = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  const webp = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (riff !== 'RIFF' || webp !== 'WEBP') return null;

  const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (chunk === 'VP8X' && bytes.length >= 30) {
    const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
    const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
    return { width: w, height: h };
  }
  if (chunk === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
    const b1 = bytes[21];
    const b2 = bytes[22];
    const b3 = bytes[23];
    const b4 = bytes[24];
    const w = 1 + (((b2 & 0x3f) << 8) | b1);
    const h = 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6));
    return { width: w, height: h };
  }
  if (chunk === 'VP8 ' && bytes.length >= 30) {
    if (bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const w = view.getUint16(26, true) & 0x3fff;
      const h = view.getUint16(28, true) & 0x3fff;
      return { width: w, height: h };
    }
  }
  return null;
}

function parseJpegDimensions(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let i = 2;
  while (i < bytes.length - 1) {
    if (bytes[i] !== 0xff) {
      i++;
      continue;
    }
    // Skip fill bytes
    while (i < bytes.length && bytes[i] === 0xff) i++;
    if (i >= bytes.length) break;
    const marker = bytes[i++];

    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      continue;
    }
    if (i + 2 > bytes.length) break;
    const segLen = view.getUint16(i, false);
    if (segLen < 2 || i + segLen > bytes.length) break;

    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);

    if (isSof && segLen >= 7 && i + 7 <= bytes.length) {
      const height = view.getUint16(i + 3, false);
      const width = view.getUint16(i + 5, false);
      if (width > 0 && height > 0) return { width, height };
    }
    i += segLen;
  }
  return null;
}

/**
 * Probe image dimensions reading only the first 64 KB header bytes.
 * Falls back to createImageBitmap only when header parsing is inconclusive.
 */
export async function probeImageDimensions(blob) {
  try {
    const headLen = Math.min(blob.size, 65536);
    const bytes = new Uint8Array(await blob.slice(0, headLen).arrayBuffer());
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    // PNG
    if (
      bytes.length >= 24 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47
    ) {
      const width = view.getUint32(16, false);
      const height = view.getUint32(20, false);
      if (width > 0 && height > 0) return { width, height };
    }

    // GIF
    if (
      bytes.length >= 10 &&
      bytes[0] === 0x47 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x38
    ) {
      const width = view.getUint16(6, true);
      const height = view.getUint16(8, true);
      if (width > 0 && height > 0) return { width, height };
    }

    // WebP
    const webp = parseWebpDimensions(bytes);
    if (webp && webp.width > 0 && webp.height > 0) return webp;

    // JPEG
    const jpg = parseJpegDimensions(bytes);
    if (jpg) return jpg;

    // BMP
    if (bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
      const width = Math.abs(view.getInt32(18, true));
      const height = Math.abs(view.getInt32(22, true));
      if (width > 0 && height > 0) return { width, height };
    }
  } catch {
    // Fall through to createImageBitmap fallback
  }

  // Fallback for AVIF / SVG / unusual JPEG EXIF > 64KB
  if (typeof createImageBitmap !== 'undefined') {
    try {
      const bmp = await createImageBitmap(blob);
      const dims = { width: bmp.width || 800, height: bmp.height || 1200 };
      bmp.close();
      return dims;
    } catch {
      // Ignore
    }
  }

  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve({ width: img.naturalWidth || 800, height: img.naturalHeight || 1200 });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve({ width: 800, height: 1200 });
    };
    img.src = url;
  });
}

export function createLruUrlCache(maxEntries = 8) {
  const cache = new Map();

  return {
    get(key) {
      if (!cache.has(key)) return null;
      const val = cache.get(key);
      cache.delete(key);
      cache.set(key, val);
      return val;
    },
    set(key, url) {
      if (cache.has(key)) {
        const old = cache.get(key);
        if (old !== url) URL.revokeObjectURL(old);
        cache.delete(key);
      }
      cache.set(key, url);
      while (cache.size > maxEntries) {
        const firstKey = cache.keys().next().value;
        const oldUrl = cache.get(firstKey);
        URL.revokeObjectURL(oldUrl);
        cache.delete(firstKey);
      }
    },
    clear() {
      for (const url of cache.values()) {
        URL.revokeObjectURL(url);
      }
      cache.clear();
    },
  };
}

export async function createImageBookAdapter(files, { onDimensionsUpdated } = {}) {
  const imageFiles = Array.from(files)
    .filter((f) => isImageFilename(f.name) || (f.type && f.type.startsWith('image/')))
    .sort((a, b) => naturalCompare(a.webkitRelativePath || a.name, b.webkitRelativePath || b.name));

  if (!imageFiles.length) {
    throw new Error('No supported image files found.');
  }

  const abortCtrl = new AbortController();
  const urlCache = createLruUrlCache(5);

  const firstDims = await probeImageDimensions(imageFiles[0]);
  const sourcePages = imageFiles.map((file, index) => ({
    index,
    width: firstDims.width,
    height: firstDims.height,
    probed: index === 0,
    name: file.name,
  }));

  let probing = false;
  async function probeWindow(startIdx, endIdx) {
    if (probing || abortCtrl.signal.aborted) return;
    probing = true;
    try {
      const clampedEnd = Math.min(imageFiles.length, endIdx);
      let changed = false;
      for (let j = Math.max(0, startIdx); j < clampedEnd; j++) {
        if (abortCtrl.signal.aborted) return;
        if (sourcePages[j].probed) continue;
        const d = await probeImageDimensions(imageFiles[j]);
        if (d.width !== sourcePages[j].width || d.height !== sourcePages[j].height) {
          sourcePages[j].width = d.width;
          sourcePages[j].height = d.height;
          changed = true;
        }
        sourcePages[j].probed = true;
      }
      if (changed && onDimensionsUpdated && !abortCtrl.signal.aborted) {
        onDimensionsUpdated(sourcePages);
      }
    } finally {
      probing = false;
    }
  }

  function ensureProbed(sourceIndex) {
    const start = Math.max(0, sourceIndex);
    const end = Math.min(imageFiles.length, start + 3);
    for (let j = start; j < end; j++) {
      if (!sourcePages[j].probed) {
        void probeWindow(start, end);
        return;
      }
    }
  }

  const title = imageFiles.length === 1
    ? imageFiles[0].name
    : `${imageFiles[0].webkitRelativePath?.split('/')[0] || 'Image Book'} (${imageFiles.length} pages)`;

  return {
    type: 'fixed',
    kind: 'image',
    title,
    sourcePages,
    toc: [],
    ensureProbed,
    async getPageImageUrl(sourceIndex) {
      const cached = urlCache.get(sourceIndex);
      if (cached) return cached;
      const file = imageFiles[sourceIndex];
      if (!file) throw new Error(`Image page ${sourceIndex + 1} out of range`);
      if (!sourcePages[sourceIndex].probed) {
        const d = await probeImageDimensions(file);
        if (d.width !== sourcePages[sourceIndex].width || d.height !== sourcePages[sourceIndex].height) {
          sourcePages[sourceIndex].width = d.width;
          sourcePages[sourceIndex].height = d.height;
          onDimensionsUpdated?.(sourcePages);
        }
        sourcePages[sourceIndex].probed = true;
      }
      const url = URL.createObjectURL(file);
      urlCache.set(sourceIndex, url);
      return url;
    },
    destroy() {
      abortCtrl.abort();
      urlCache.clear();
    },
  };
}

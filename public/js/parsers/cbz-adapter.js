import { openZip, guessMimeType } from './zip-reader.js';
import {
  isImageFilename,
  naturalCompare,
  probeImageDimensions,
  createLruUrlCache,
} from './image-adapter.js';

export async function createCbzAdapter(file, { onDimensionsUpdated } = {}) {
  const zip = await openZip(file);
  const imageEntries = zip.entries
    .filter((e) => !e.isDir && !e.name.startsWith('__MACOSX/') && isImageFilename(e.name))
    .sort((a, b) => naturalCompare(a.name, b.name));

  if (!imageEntries.length) {
    throw new Error('No comic/image pages found inside this archive.');
  }

  const abortCtrl = new AbortController();
  const urlCache = createLruUrlCache(5);

  async function extractEntryBlob(entry) {
    return zip.extractBlob(entry, guessMimeType(entry.name));
  }

  // Probe page 0 immediately so the first frame renders with exact aspect ratio
  const firstBlob = await extractEntryBlob(imageEntries[0]);
  const firstDims = await probeImageDimensions(firstBlob);
  const firstUrl = URL.createObjectURL(firstBlob);
  urlCache.set(0, firstUrl);

  const sourcePages = imageEntries.map((entry, index) => ({
    index,
    width: firstDims.width,
    height: firstDims.height,
    probed: index === 0,
    name: entry.name,
  }));

  let probing = false;
  async function probeWindow(startIdx, endIdx) {
    if (probing || abortCtrl.signal.aborted) return;
    probing = true;
    try {
      const clampedEnd = Math.min(imageEntries.length, endIdx);
      let changed = false;
      for (let j = Math.max(0, startIdx); j < clampedEnd; j++) {
        if (abortCtrl.signal.aborted) return;
        if (sourcePages[j].probed) continue;
        try {
          const blob = await extractEntryBlob(imageEntries[j]);
          const d = await probeImageDimensions(blob);
          if (d.width !== sourcePages[j].width || d.height !== sourcePages[j].height) {
            sourcePages[j].width = d.width;
            sourcePages[j].height = d.height;
            changed = true;
          }
        } catch {
          // Keep default dimensions if one page fails header probe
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
    const end = Math.min(imageEntries.length, start + 3);
    for (let j = start; j < end; j++) {
      if (!sourcePages[j].probed) {
        void probeWindow(start, end);
        return;
      }
    }
  }

  return {
    type: 'fixed',
    kind: 'cbz',
    title: file.name,
    sourcePages,
    toc: [],
    ensureProbed,
    async getPageImageUrl(sourceIndex) {
      const cached = urlCache.get(sourceIndex);
      if (cached) return cached;
      const entry = imageEntries[sourceIndex];
      if (!entry) throw new Error(`Comic page ${sourceIndex + 1} out of range`);
      const blob = await extractEntryBlob(entry);
      if (!sourcePages[sourceIndex].probed) {
        try {
          const d = await probeImageDimensions(blob);
          if (d.width !== sourcePages[sourceIndex].width || d.height !== sourcePages[sourceIndex].height) {
            sourcePages[sourceIndex].width = d.width;
            sourcePages[sourceIndex].height = d.height;
            onDimensionsUpdated?.(sourcePages);
          }
        } catch {}
        sourcePages[sourceIndex].probed = true;
      }
      const url = URL.createObjectURL(blob);
      urlCache.set(sourceIndex, url);
      return url;
    },
    destroy() {
      abortCtrl.abort();
      urlCache.clear();
    },
  };
}

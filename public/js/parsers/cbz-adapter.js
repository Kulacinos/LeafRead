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
  const urlCache = createLruUrlCache(8);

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

  const probePromise = (async () => {
    const batchSize = 8;
    for (let i = 1; i < imageEntries.length; i += batchSize) {
      if (abortCtrl.signal.aborted) return;
      const sliceEnd = Math.min(imageEntries.length, i + batchSize);
      let changed = false;
      for (let j = i; j < sliceEnd; j++) {
        if (abortCtrl.signal.aborted) return;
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
      await new Promise((r) => setTimeout(r, 0));
    }
  })();

  return {
    type: 'fixed',
    kind: 'cbz',
    title: file.name,
    sourcePages,
    toc: [],
    async getPageImageUrl(sourceIndex) {
      const cached = urlCache.get(sourceIndex);
      if (cached) return cached;
      const entry = imageEntries[sourceIndex];
      if (!entry) throw new Error(`Comic page ${sourceIndex + 1} out of range`);
      const blob = await extractEntryBlob(entry);
      const url = URL.createObjectURL(blob);
      urlCache.set(sourceIndex, url);
      return url;
    },
    destroy() {
      abortCtrl.abort();
      urlCache.clear();
      void probePromise;
    },
  };
}

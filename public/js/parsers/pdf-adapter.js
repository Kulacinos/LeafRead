let pdfjsLibPromise = null;

async function loadPdfJs() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import('../../vendor/pdf.min.js').then((mod) => {
      mod.GlobalWorkerOptions.workerSrc = new URL(
        '../../vendor/pdf.worker.min.js',
        import.meta.url,
      ).href;
      return mod;
    });
  }
  return pdfjsLibPromise;
}

async function resolveOutline(doc, items, depth = 0, out = []) {
  if (!Array.isArray(items) || depth > 5) return out;
  for (const item of items) {
    let sourceIndex = -1;
    try {
      let dest = item.dest;
      if (typeof dest === 'string') {
        dest = await doc.getDestination(dest);
      }
      if (Array.isArray(dest) && dest[0]) {
        sourceIndex = await doc.getPageIndex(dest[0]);
      }
    } catch {
      sourceIndex = -1;
    }
    if (item.title && sourceIndex >= 0) {
      out.push({ title: String(item.title).trim(), sourceIndex, level: depth });
    }
    if (Array.isArray(item.items) && item.items.length) {
      await resolveOutline(doc, item.items, depth + 1, out);
    }
  }
  return out;
}

export async function createPdfAdapter(input, { onDimensionsUpdated } = {}) {
  const pdfjsLib = await loadPdfJs();
  const isStreamUrl = Boolean(input && typeof input === 'object' && typeof input.url === 'string');
  const title = isStreamUrl
    ? input.name || 'Cloud PDF'
    : input instanceof Uint8Array
      ? 'Cloud PDF'
      : input?.name || 'Document.pdf';

  let doc;
  if (isStreamUrl) {
    try {
      const loadingTask = pdfjsLib.getDocument({
        url: input.url,
        rangeChunkSize: 65536,
        disableAutoFetch: true,
        disableStream: false,
        useSystemFonts: true,
        isEvalSupported: false,
      });
      doc = await loadingTask.promise;
    } catch {
      // Fallback: stream full bytes into RAM (no disk storage) if Range fails
      const r = await fetch(input.url, { cache: 'no-store' });
      if (!r.ok) {
        throw new Error(`Could not stream PDF (HTTP ${r.status}).`);
      }
      const bytes = new Uint8Array(await r.arrayBuffer());
      const fallbackTask = pdfjsLib.getDocument({
        data: bytes,
        useSystemFonts: true,
        isEvalSupported: false,
      });
      doc = await fallbackTask.promise;
    }
  } else {
    const data = input?.data instanceof Uint8Array
      ? input.data
      : input instanceof Uint8Array
        ? input
        : new Uint8Array(await input.arrayBuffer());
    const loadingTask = pdfjsLib.getDocument({
      data,
      useSystemFonts: true,
      isEvalSupported: false,
    });
    doc = await loadingTask.promise;
  }

  const numPages = doc.numPages;
  const abortCtrl = new AbortController();

  // Always read dimensions via getViewport({ scale: 1 }) so page rotation is respected
  const firstPage = await doc.getPage(1);
  const firstVp = firstPage.getViewport({ scale: 1 });
  const firstW = Math.max(1, firstVp.width);
  const firstH = Math.max(1, firstVp.height);
  firstPage.cleanup();

  const sourcePages = Array.from({ length: numPages }, (_, index) => ({
    index,
    width: firstW,
    height: firstH,
    probed: index === 0,
  }));

  let toc = [];
  try {
    const outline = await doc.getOutline();
    if (outline) toc = await resolveOutline(doc, outline);
  } catch {
    toc = [];
  }

  async function probePageRange(startIdx, endIdx) {
    let changed = false;
    const clampedEnd = Math.min(numPages, endIdx);
    for (let j = Math.max(0, startIdx); j < clampedEnd; j++) {
      if (abortCtrl.signal.aborted) return false;
      if (sourcePages[j].probed) continue;
      try {
        const p = await doc.getPage(j + 1);
        const vp = p.getViewport({ scale: 1 });
        if (
          Math.abs(vp.width - sourcePages[j].width) > 0.5 ||
          Math.abs(vp.height - sourcePages[j].height) > 0.5
        ) {
          sourcePages[j].width = Math.max(1, vp.width);
          sourcePages[j].height = Math.max(1, vp.height);
          changed = true;
        }
        p.cleanup();
      } catch {
        // Keep fallback dims
      }
      sourcePages[j].probed = true;
    }
    return changed;
  }

  // For large streamed cloud PDFs, only probe pages 1..20 up front to avoid hundreds of range requests
  const initialProbeLimit = isStreamUrl && numPages > 40 ? 20 : numPages;
  const probePromise = (async () => {
    const batchSize = isStreamUrl ? 8 : 15;
    for (let i = 1; i < initialProbeLimit; i += batchSize) {
      if (abortCtrl.signal.aborted) return;
      const changed = await probePageRange(i, Math.min(initialProbeLimit, i + batchSize));
      if (changed && onDimensionsUpdated && !abortCtrl.signal.aborted) {
        onDimensionsUpdated(sourcePages);
      }
      await new Promise((r) => setTimeout(r, 0));
    }
  })();

  async function renderVirtualPageToCanvas(vPage, canvas, targetCssWidth, targetCssHeight, dprCap = 2.5) {
    if (abortCtrl.signal.aborted) return;

    // Lazily probe nearby pages for streamed large PDFs
    if (isStreamUrl && numPages > 40) {
      const lookAheadStart = vPage.sourceIndex;
      if (!sourcePages[lookAheadStart]?.probed) {
        probePageRange(lookAheadStart, lookAheadStart + 6).then((changed) => {
          if (changed && onDimensionsUpdated && !abortCtrl.signal.aborted) {
            onDimensionsUpdated(sourcePages);
          }
        });
      }
    }

    // Cancel any previous in-flight render on this canvas
    if (canvas._renderTask) {
      try {
        canvas._renderTask.cancel();
      } catch {
        // Ignore cancel race
      }
      canvas._renderTask = null;
    }

    const page = await doc.getPage(vPage.sourceIndex + 1);
    if (abortCtrl.signal.aborted) return;

    const baseVp = page.getViewport({ scale: 1 });
    const sliceW = baseVp.width * vPage.cropW;
    const scaleX = targetCssWidth / Math.max(1, sliceW);
    const scaleY = targetCssHeight / Math.max(1, baseVp.height);
    const scale = Math.max(0.1, Math.min(scaleX, scaleY));

    const vp = page.getViewport({ scale });
    const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, dprCap));

    const cssW = Math.max(1, Math.round(targetCssWidth));
    const cssH = Math.max(1, Math.round(vp.height));
    const pxW = Math.max(1, Math.round(cssW * dpr));
    const pxH = Math.max(1, Math.round(cssH * dpr));

    canvas.width = pxW;
    canvas.height = pxH;
    canvas.style.width = `${cssW}px`;
    canvas.style.height = `${cssH}px`;

    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, pxW, pxH);

    const offsetX = -Math.round(vp.width * vPage.cropX * dpr);
    const task = page.render({
      canvasContext: ctx,
      viewport: vp,
      transform: [dpr, 0, 0, dpr, offsetX, 0],
    });
    canvas._renderTask = task;

    try {
      await task.promise;
    } catch (err) {
      if (err?.name !== 'RenderingCancelledException') {
        throw err;
      }
    } finally {
      if (canvas._renderTask === task) {
        canvas._renderTask = null;
      }
    }
  }

  return {
    type: 'fixed',
    kind: 'pdf',
    title,
    sourcePages,
    toc,
    renderVirtualPageToCanvas,
    destroy() {
      abortCtrl.abort();
      void probePromise;
      try {
        doc.cleanup();
      } catch {
        // Ignore
      }
      doc.destroy().catch(() => {});
    },
  };
}

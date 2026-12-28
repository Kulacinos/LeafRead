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
  const isBlobFile = Boolean(input && typeof input.slice === 'function' && typeof input.size === 'number');
  const title = isStreamUrl
    ? input.name || 'Cloud PDF'
    : input instanceof Uint8Array
      ? 'Cloud PDF'
      : input?.name || 'Document.pdf';

  let doc;
  let blobTransport = null;

  if (isStreamUrl) {
    try {
      const loadingTask = pdfjsLib.getDocument({
        url: input.url,
        rangeChunkSize: 131072,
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
  } else if (isBlobFile && typeof pdfjsLib.PDFDataRangeTransport === 'function' && input.size > 0) {
    // Random-access disk streaming via Blob.slice(): opening a 1 GB PDF uses only ~10-20 MB RAM!
    class BlobRangeTransport extends pdfjsLib.PDFDataRangeTransport {
      constructor(blob) {
        super(blob.size, null, false, blob.name || null);
        this.blob = blob;
        this.aborted = false;
      }
      requestDataRange(begin, end) {
        if (this.aborted) return;
        this.blob
          .slice(begin, end)
          .arrayBuffer()
          .then((buf) => {
            if (!this.aborted) this.onDataRange(begin, new Uint8Array(buf));
          })
          .catch(() => {});
      }
      abort() {
        this.aborted = true;
      }
    }

    try {
      blobTransport = new BlobRangeTransport(input);
      const loadingTask = pdfjsLib.getDocument({
        range: blobTransport,
        length: input.size,
        rangeChunkSize: 262144,
        disableAutoFetch: true,
        disableStream: true,
        useSystemFonts: true,
        isEvalSupported: false,
      });
      doc = await loadingTask.promise;
    } catch {
      if (blobTransport) {
        blobTransport.abort();
        blobTransport = null;
      }
      const data = new Uint8Array(await input.arrayBuffer());
      const loadingTask = pdfjsLib.getDocument({
        data,
        useSystemFonts: true,
        isEvalSupported: false,
      });
      doc = await loadingTask.promise;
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

  // Keep 1 last-used decoded source page alive so Split L -> Split R never re-decodes a huge image
  let lastRenderedPage = null;
  let lastRenderedSourceIndex = -1;

  async function acquireSourcePage(sourceIndex) {
    if (lastRenderedPage && lastRenderedSourceIndex === sourceIndex) {
      return lastRenderedPage;
    }
    const page = await doc.getPage(sourceIndex + 1);
    if (lastRenderedPage && lastRenderedSourceIndex !== sourceIndex) {
      try { lastRenderedPage.cleanup(); } catch {}
    }
    lastRenderedPage = page;
    lastRenderedSourceIndex = sourceIndex;
    return page;
  }

  async function probePageRange(startIdx, endIdx) {
    const changedIndices = [];
    const clampedEnd = Math.min(numPages, endIdx);
    for (let j = Math.max(0, startIdx); j < clampedEnd; j++) {
      if (abortCtrl.signal.aborted) return changedIndices;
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
          changedIndices.push(j);
        }
        // Do not clean up the currently cached split-spread page
        if (j !== lastRenderedSourceIndex) {
          p.cleanup();
        }
      } catch {
        // Keep fallback dims
      }
      sourcePages[j].probed = true;
    }
    return changedIndices;
  }

  // Shared in-flight probe promise chain so concurrent callers don't duplicate disk/range reads
  let probeChain = Promise.resolve();

  function ensureProbedAsync(sourceIndex) {
    if (abortCtrl.signal.aborted) return Promise.resolve([]);
    const start = Math.max(0, sourceIndex);
    const end = Math.min(numPages, start + 5);
    let needsWork = false;
    for (let j = start; j < end; j++) {
      if (!sourcePages[j].probed) {
        needsWork = true;
        break;
      }
    }
    if (!needsWork) return Promise.resolve([]);

    const job = probeChain.then(async () => {
      if (abortCtrl.signal.aborted) return [];
      const changed = await probePageRange(start, end);
      if (changed.length && onDimensionsUpdated && !abortCtrl.signal.aborted) {
        onDimensionsUpdated(sourcePages, changed);
      }
      return changed;
    });
    probeChain = job.catch(() => []);
    return job;
  }

  function ensureProbed(sourceIndex) {
    void ensureProbedAsync(sourceIndex);
  }

  // Probe only the first small window on open to avoid CPU/battery spikes on large PDFs
  const initialProbeLimit = Math.min(numPages, 8);
  const probePromise = ensureProbedAsync(1);
  if (initialProbeLimit > 6) {
    void ensureProbedAsync(5);
  }

  // Lightweight 1-at-a-time render queue so Webtoon and prerenders never run parallel PDF rasterizers
  let renderChain = Promise.resolve();
  let activeBgTask = null;
  let scratchCanvas = null;

  function cancelBackgroundRender() {
    if (activeBgTask) {
      try {
        activeBgTask.cancel();
      } catch {
        // Ignore cancel race
      }
      activeBgTask = null;
    }
  }

  function computeRenderGeometry(baseVp, vPage, targetCssWidth, targetCssHeight, dprCap) {
    const sliceW = baseVp.width * vPage.cropW;
    const scaleX = targetCssWidth / Math.max(1, sliceW);
    const scaleY = targetCssHeight / Math.max(1, baseVp.height);
    const scale = Math.max(0.1, Math.min(scaleX, scaleY));

    const vp = pageViewport(baseVp, scale);
    const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, dprCap));
    const cssW = Math.max(1, Math.round(targetCssWidth));
    const cssH = Math.max(1, Math.round(vp.height));
    const pxW = Math.max(1, Math.round(cssW * dpr));
    const pxH = Math.max(1, Math.round(cssH * dpr));
    const offsetX = -Math.round(vp.width * vPage.cropX * dpr);
    return { scale, dpr, cssW, cssH, pxW, pxH, offsetX };
  }

  function pageViewport(baseVp, scale) {
    return { width: baseVp.width * scale, height: baseVp.height * scale };
  }

  function renderVirtualPageToCanvas(vPage, canvas, targetCssWidth, targetCssHeight, dprCap = 2, isStale = null) {
    if (abortCtrl.signal.aborted) return Promise.resolve();

    // Foreground visible render always takes priority over background prerender
    cancelBackgroundRender();

    // Cancel any previous in-flight render on this canvas immediately
    if (canvas._renderTask) {
      try {
        canvas._renderTask.cancel();
      } catch {
        // Ignore cancel race
      }
      canvas._renderTask = null;
    }

    const jobToken = (canvas._leafJobToken || 0) + 1;
    canvas._leafJobToken = jobToken;
    const checkStale = () =>
      abortCtrl.signal.aborted ||
      canvas._leafJobToken !== jobToken ||
      (typeof isStale === 'function' ? isStale() : !canvas.isConnected);

    const run = async () => {
      if (checkStale()) return;

      const page = await acquireSourcePage(vPage.sourceIndex);
      if (checkStale()) return;

      const baseVp = page.getViewport({ scale: 1 });
      const geom = computeRenderGeometry(baseVp, vPage, targetCssWidth, targetCssHeight, dprCap);
      const vp = page.getViewport({ scale: geom.scale });

      canvas.width = geom.pxW;
      canvas.height = geom.pxH;
      canvas.style.width = `${geom.cssW}px`;
      canvas.style.height = `${geom.cssH}px`;

      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, geom.pxW, geom.pxH);

      const task = page.render({
        canvasContext: ctx,
        viewport: vp,
        transform: [geom.dpr, 0, 0, geom.dpr, geom.offsetX, 0],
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
    };

    renderChain = renderChain.then(run, run);
    return renderChain;
  }

  function renderVirtualPageToBitmap(vPage, targetCssWidth, targetCssHeight, dprCap = 2, signal = null) {
    if (abortCtrl.signal.aborted || signal?.aborted) return Promise.resolve(null);

    let result = null;
    const run = async () => {
      if (abortCtrl.signal.aborted || signal?.aborted) return null;

      const page = await acquireSourcePage(vPage.sourceIndex);
      if (abortCtrl.signal.aborted || signal?.aborted) return null;

      const baseVp = page.getViewport({ scale: 1 });
      const geom = computeRenderGeometry(baseVp, vPage, targetCssWidth, targetCssHeight, dprCap);
      const vp = page.getViewport({ scale: geom.scale });

      if (!scratchCanvas) scratchCanvas = document.createElement('canvas');
      scratchCanvas.width = geom.pxW;
      scratchCanvas.height = geom.pxH;

      const ctx = scratchCanvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, geom.pxW, geom.pxH);

      const task = page.render({
        canvasContext: ctx,
        viewport: vp,
        transform: [geom.dpr, 0, 0, geom.dpr, geom.offsetX, 0],
      });
      activeBgTask = task;

      try {
        await task.promise;
        if (abortCtrl.signal.aborted || signal?.aborted) return null;
        if (typeof createImageBitmap === 'function') {
          const bitmap = await createImageBitmap(scratchCanvas);
          result = { kind: 'bitmap', bitmap, cssW: geom.cssW, cssH: geom.cssH, pxW: geom.pxW, pxH: geom.pxH };
        } else {
          const copy = document.createElement('canvas');
          copy.width = geom.pxW;
          copy.height = geom.pxH;
          copy.getContext('2d', { alpha: false }).drawImage(scratchCanvas, 0, 0);
          result = { kind: 'canvas', canvas: copy, cssW: geom.cssW, cssH: geom.cssH, pxW: geom.pxW, pxH: geom.pxH };
        }
      } catch (err) {
        if (err?.name !== 'RenderingCancelledException') {
          result = null;
        }
      } finally {
        if (activeBgTask === task) activeBgTask = null;
        if (scratchCanvas) {
          scratchCanvas.width = 0;
          scratchCanvas.height = 0;
        }
      }
      return result;
    };

    renderChain = renderChain.then(run, run);
    return renderChain;
  }

  return {
    type: 'fixed',
    kind: 'pdf',
    title,
    sourcePages,
    toc,
    ensureProbed,
    ensureProbedAsync,
    cancelBackgroundRender,
    renderVirtualPageToCanvas,
    renderVirtualPageToBitmap,
    destroy() {
      abortCtrl.abort();
      cancelBackgroundRender();
      if (blobTransport) {
        blobTransport.abort();
        blobTransport = null;
      }
      if (lastRenderedPage) {
        try { lastRenderedPage.cleanup(); } catch {}
        lastRenderedPage = null;
        lastRenderedSourceIndex = -1;
      }
      if (scratchCanvas) {
        scratchCanvas.width = 0;
        scratchCanvas.height = 0;
        scratchCanvas = null;
      }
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

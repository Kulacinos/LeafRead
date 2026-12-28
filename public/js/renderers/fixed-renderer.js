import {
  buildVirtualPages,
  buildDisplaySteps,
  findVirtualIndexForAnchor,
  findStepIndexForVirtual,
  getAnchorFromVirtual,
} from '../state.js';

function releaseCanvas(canvas) {
  if (!canvas) return;
  if (canvas._renderTask) {
    try {
      canvas._renderTask.cancel();
    } catch {
      // Ignore cancel race
    }
    canvas._renderTask = null;
  }
  canvas.width = 0;
  canvas.height = 0;
}

function cleanupContainerCanvases(container) {
  if (!container) return;
  for (const canvas of container.querySelectorAll('canvas')) {
    releaseCanvas(canvas);
  }
}

/**
 * Compute fitted display dimensions preserving aspect ratio within (maxW, maxH).
 */
function fitBox(srcW, srcH, maxW, maxH) {
  const safeMaxW = Math.max(40, maxW);
  const safeMaxH = Math.max(40, maxH);
  const scale = Math.min(safeMaxW / Math.max(1, srcW), safeMaxH / Math.max(1, srcH));
  return {
    width: Math.max(1, Math.floor(srcW * scale)),
    height: Math.max(1, Math.floor(srcH * scale)),
  };
}

export function createFixedRenderer({ stage, adapter, settings, onStateChange }) {
  let currentSettings = { ...settings };
  let virtualPages = [];
  let steps = [];
  let currentStepIndex = 0;
  let currentVirtualIndex = 0;
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  let activeWrapper = null;
  let webtoonRenderObserver = null;
  let webtoonScrollHandler = null;
  let webtoonScrollTimer = 0;
  let resizeObserver = null;
  let renderGen = 0;
  let destroyed = false;

  // Bounded prerender cache (-2, -1, current, +1..+4 = max 8 frames)
  const MAX_CACHE_FRAMES = 8;
  const frameCache = new Map();
  const inFlightPrerenders = new Map();
  let prerenderGen = 0;
  let prerenderTimer = 0;
  let prerenderIdleId = 0;
  let prerenderAbort = null;

  function makeFrameKey(vp, cssW, cssH) {
    return `${vp.sourceIndex}:${vp.part}:${vp.cropX.toFixed(4)}:${vp.cropW.toFixed(4)}:${cssW}x${cssH}@${currentSettings.dprCap}`;
  }

  function disposeFrame(entry) {
    if (!entry) return;
    if (entry.bitmap && typeof entry.bitmap.close === 'function') {
      try { entry.bitmap.close(); } catch {}
    }
    if (entry.canvas) {
      entry.canvas.width = 0;
      entry.canvas.height = 0;
    }
  }

  function invalidateSourceIndices(indices) {
    if (!Array.isArray(indices) || !indices.length) return;
    const set = new Set(indices);
    for (const [k, entry] of frameCache.entries()) {
      if (set.has(entry.sourceIndex)) {
        disposeFrame(entry);
        frameCache.delete(k);
      }
    }
  }

  function evictFarthestFrames() {
    while (frameCache.size > MAX_CACHE_FRAMES) {
      let worstKey = null;
      let worstScore = -1;
      for (const [k, entry] of frameCache.entries()) {
        const diff = entry.vIndex - currentVirtualIndex;
        // Slightly prefer evicting behind pages over upcoming pages on a tie
        const score = Math.abs(diff) * 2 + (diff < 0 ? 1 : 0);
        if (score > worstScore) {
          worstScore = score;
          worstKey = k;
        }
      }
      if (!worstKey) break;
      disposeFrame(frameCache.get(worstKey));
      frameCache.delete(worstKey);
    }
  }

  function cancelPrerenderLoop() {
    prerenderGen++;
    if (prerenderTimer) {
      clearTimeout(prerenderTimer);
      prerenderTimer = 0;
    }
    if (prerenderIdleId && typeof cancelIdleCallback === 'function') {
      cancelIdleCallback(prerenderIdleId);
      prerenderIdleId = 0;
    }
    if (prerenderAbort) {
      prerenderAbort.abort();
      prerenderAbort = null;
    }
    adapter.cancelBackgroundRender?.();
  }

  function clearFrameCache() {
    cancelPrerenderLoop();
    for (const entry of frameCache.values()) {
      disposeFrame(entry);
    }
    frameCache.clear();
    inFlightPrerenders.clear();
  }

  function waitIdle(ms) {
    return new Promise((resolve) => {
      prerenderTimer = setTimeout(() => {
        prerenderTimer = 0;
        if (typeof requestIdleCallback === 'function') {
          prerenderIdleId = requestIdleCallback(
            () => {
              prerenderIdleId = 0;
              resolve();
            },
            { timeout: 300 },
          );
        } else {
          resolve();
        }
      }, ms);
    });
  }

  // Single source of truth for slot sizes so prerender cache keys always match foreground renders
  function computeSlotSizesForStep(step, stageRect) {
    const isMobile = stageRect.width <= 768;
    const padX = isMobile ? 0 : 12;
    const padY = isMobile ? 0 : 12;
    const availW = Math.max(120, Math.floor(stageRect.width) - padX * 2);
    const availH = Math.max(160, Math.floor(stageRect.height) - padY * 2);

    if (currentSettings.mode === 'single') {
      const vp = step[0];
      if (isMobile) {
        const width = Math.max(120, Math.floor(stageRect.width));
        const height = Math.max(1, Math.round((width * vp.height) / Math.max(1, vp.width)));
        return [{ width, height }];
      }
      return [fitBox(vp.width, vp.height, availW, availH)];
    }

    if (currentSettings.mode === 'double') {
      if (step.length === 1) {
        return [fitBox(step[0].width, step[0].height, availW, availH)];
      }
      const spineGap = isMobile ? 2 : 6;
      const halfAvailW = Math.max(80, (availW - spineGap) / 2);
      return step.map((vp) => fitBox(vp.width, vp.height, halfAvailW, availH));
    }

    // fit-width
    const vp = step[0];
    const width = isMobile
      ? Math.max(120, Math.floor(stageRect.width))
      : Math.max(120, Math.min(availW, 980));
    const height = Math.max(120, Math.round((width * vp.height) / Math.max(1, vp.width)));
    return [{ width, height }];
  }

  function schedulePrerenderAhead(stepIdx) {
    if (destroyed || document.hidden || currentSettings.mode === 'webtoon') return;
    cancelPrerenderLoop();

    const myGen = prerenderGen;
    const abort = new AbortController();
    prerenderAbort = abort;

    // Prioritize immediate Next (+1) and immediate Back (-1) first, then +2..+4
    const offsets = currentSettings.mode === 'double' ? [1, -1, 2] : [1, -1, 2, 3, 4];
    const targetStepIndices = [];
    for (const off of offsets) {
      const idx = stepIdx + off;
      if (idx >= 0 && idx < steps.length) targetStepIndices.push(idx);
    }
    if (!targetStepIndices.length) return;

    void (async () => {
      // Probe upcoming pages FIRST so split spreads have exact dimensions before prerendering
      const currentSrcIdx = steps[stepIdx]?.[0]?.sourceIndex ?? 0;
      if (adapter.ensureProbedAsync) {
        await adapter.ensureProbedAsync(currentSrcIdx).catch(() => {});
        if (destroyed || document.hidden || myGen !== prerenderGen || abort.signal.aborted) return;
      }

      const isMobile = stage.getBoundingClientRect().width <= 768;

      for (let i = 0; i < targetStepIndices.length; i++) {
        // Fast start for +1 (no 300ms idle wait); gentle pacing for further items
        if (i === 0) {
          await new Promise((r) => {
            prerenderTimer = setTimeout(() => {
              prerenderTimer = 0;
              r();
            }, 25);
          });
        } else {
          await waitIdle(isMobile ? 100 : 50);
        }
        if (destroyed || document.hidden || myGen !== prerenderGen || abort.signal.aborted) return;

        const targetStep = steps[targetStepIndices[i]];
        if (!targetStep?.length) continue;

        const stageRect = stage.getBoundingClientRect();
        if (stageRect.width < 40 || stageRect.height < 40) return;
        const sizes = computeSlotSizesForStep(targetStep, stageRect);

        for (let p = 0; p < targetStep.length; p++) {
          if (destroyed || document.hidden || myGen !== prerenderGen || abort.signal.aborted) return;
          const vp = targetStep[p];
          const { width: cssW, height: cssH } = sizes[p];
          const key = makeFrameKey(vp, cssW, cssH);

          adapter.ensureProbed?.(vp.sourceIndex);
          if (frameCache.has(key) || inFlightPrerenders.has(key)) continue;

          if (adapter.kind === 'pdf' && adapter.renderVirtualPageToBitmap) {
            const promise = adapter
              .renderVirtualPageToBitmap(vp, cssW, cssH, currentSettings.dprCap, abort.signal)
              .then((res) => {
                inFlightPrerenders.delete(key);
                if (!res) return null;
                if (destroyed || myGen !== prerenderGen || abort.signal.aborted) {
                  disposeFrame(res);
                  return null;
                }
                const entry = { ...res, vIndex: vp.vIndex, sourceIndex: vp.sourceIndex };
                const prev = frameCache.get(key);
                if (prev) disposeFrame(prev);
                frameCache.set(key, entry);
                evictFarthestFrames();
                return entry;
              })
              .catch(() => {
                inFlightPrerenders.delete(key);
                return null;
              });
            inFlightPrerenders.set(key, promise);
            await promise;
          } else if (adapter.getPageImageUrl) {
            const promise = adapter
              .getPageImageUrl(vp.sourceIndex)
              .then(async (url) => {
                const img = new Image();
                img.decoding = 'async';
                img.src = url;
                await img.decode().catch(() => {});
                inFlightPrerenders.delete(key);
                if (destroyed || myGen !== prerenderGen || abort.signal.aborted) return null;
                const entry = {
                  kind: 'image',
                  url,
                  img,
                  cssW,
                  cssH,
                  vIndex: vp.vIndex,
                  sourceIndex: vp.sourceIndex,
                };
                frameCache.set(key, entry);
                evictFarthestFrames();
                return entry;
              })
              .catch(() => {
                inFlightPrerenders.delete(key);
                return null;
              });
            inFlightPrerenders.set(key, promise);
            await promise;
          }
        }
      }
    })();
  }

  function recomputeLayout() {
    virtualPages = buildVirtualPages(adapter.sourcePages, currentSettings);
    steps = buildDisplaySteps(virtualPages, currentSettings);
  }

  function disconnectObservers() {
    if (webtoonScrollTimer) {
      clearTimeout(webtoonScrollTimer);
      webtoonScrollTimer = 0;
    }
    if (webtoonRenderObserver) {
      webtoonRenderObserver.disconnect();
      webtoonRenderObserver = null;
    }
    if (webtoonScrollHandler && activeWrapper) {
      activeWrapper.removeEventListener('scroll', webtoonScrollHandler);
      webtoonScrollHandler = null;
    }
  }

  function clearStage() {
    disconnectObservers();
    cleanupContainerCanvases(stage);
    stage.innerHTML = '';
    activeWrapper = null;
  }

  function emitState() {
    if (!onStateChange) return;
    const isWebtoon = currentSettings.mode === 'webtoon';
    const currentStep = steps[currentStepIndex] || [];
    const primaryVp = virtualPages[currentVirtualIndex] || currentStep[0] || null;
    const total = isWebtoon ? virtualPages.length : steps.length;
    const index = isWebtoon ? currentVirtualIndex : currentStepIndex;

    let labelSuffix = '';
    if (primaryVp) {
      if (currentSettings.mode === 'double' && currentStep.length === 2) {
        const parts = currentStep
          .map((p) => (p.labelSuffix ? `${p.sourceIndex + 1}${p.labelSuffix}` : `${p.sourceIndex + 1}`));
        labelSuffix = `p.${parts.join(' + ')}`;
      } else if (primaryVp.labelSuffix) {
        labelSuffix = `Split ${primaryVp.labelSuffix} (p.${primaryVp.sourceIndex + 1})`;
      } else {
        labelSuffix = `p.${primaryVp.sourceIndex + 1}`;
      }
    }

    onStateChange({
      index,
      total: Math.max(1, total),
      zoom,
      labelSuffix,
      sourcePagesCount: adapter.sourcePages.length,
      virtualPagesCount: virtualPages.length,
      anchor: getAnchorFromVirtual(primaryVp, 0),
    });
  }

  function applyZoomTransform() {
    const target = stage.querySelector('.zoom-target');
    if (zoom <= 1.001) {
      panX = 0;
      panY = 0;
      stage.classList.remove('is-zoomed');
      if (target) {
        target.style.transform = '';
        target.style.willChange = '';
        target.style.cursor = '';
      }
    } else {
      stage.classList.add('is-zoomed');
      if (target) {
        target.style.willChange = 'transform';
        target.style.transform = `translate3d(${Math.round(panX)}px, ${Math.round(panY)}px, 0) scale(${zoom})`;
        target.style.cursor = 'grab';
      }
    }
  }

  function buildCroppedImageElement(url, vPage) {
    const box = document.createElement('div');
    box.className = 'img-crop-box';
    const img = document.createElement('img');
    img.src = url;
    img.alt = `Page ${vPage.sourceIndex + 1}${vPage.labelSuffix ? ` ${vPage.labelSuffix}` : ''}`;
    img.decoding = 'async';
    img.draggable = false;

    if (vPage.cropW < 0.999) {
      img.style.width = `${(1 / vPage.cropW) * 100}%`;
      img.style.maxWidth = 'none';
      img.style.height = '100%';
      // CSS translateX(%) is relative to the <img> element's OWN width
      img.style.transform = `translateX(-${vPage.cropX * 100}%)`;
    } else {
      img.style.width = '100%';
      img.style.height = '100%';
    }
    img.style.display = 'block';
    box.appendChild(img);
    return box;
  }

  function blitCachedIntoSlot(slot, vPage, cssW, cssH, key, cached) {
    slot.style.width = `${cssW}px`;
    slot.style.height = `${cssH}px`;
    slot.dataset.vindex = String(vPage.vIndex);
    adapter.ensureProbed?.(vPage.sourceIndex);

    if (adapter.kind === 'pdf') {
      const canvas = document.createElement('canvas');
      canvas.className = 'page-canvas';
      canvas.width = cached.pxW;
      canvas.height = cached.pxH;
      canvas.style.width = `${cached.cssW}px`;
      canvas.style.height = `${cached.cssH}px`;
      canvas.getContext('2d', { alpha: false }).drawImage(cached.bitmap || cached.canvas, 0, 0);
      slot.innerHTML = '';
      slot.appendChild(canvas);
    } else {
      slot.innerHTML = '';
      slot.appendChild(buildCroppedImageElement(cached.url, vPage));
    }
    // Refresh LRU recency
    frameCache.delete(key);
    frameCache.set(key, cached);
  }

  async function mountVirtualPageIntoSlot(slot, vPage, cssW, cssH, gen) {
    slot.style.width = `${cssW}px`;
    slot.style.height = `${cssH}px`;
    slot.dataset.vindex = String(vPage.vIndex);
    adapter.ensureProbed?.(vPage.sourceIndex);

    const key = makeFrameKey(vPage, cssW, cssH);

    if (adapter.kind === 'pdf') {
      // Check cached frame or reuse in-flight prerender for the exact page requested
      let cached = frameCache.get(key);
      if (!cached && inFlightPrerenders.has(key)) {
        cached = await inFlightPrerenders.get(key);
        if (gen !== renderGen || destroyed) return;
      }

      if (cached && (cached.bitmap || cached.canvas)) {
        blitCachedIntoSlot(slot, vPage, cssW, cssH, key, cached);
        return;
      }

      const canvas = document.createElement('canvas');
      canvas.className = 'page-canvas';
      slot.innerHTML = '';
      slot.appendChild(canvas);
      const isStale = () => gen !== renderGen || destroyed;
      try {
        await adapter.renderVirtualPageToCanvas(
          vPage,
          canvas,
          cssW,
          cssH,
          currentSettings.dprCap,
          isStale,
        );
      } catch (err) {
        if (isStale()) return;
        console.error('PDF render error:', err);
      }
      if (isStale()) {
        releaseCanvas(canvas);
        return;
      }
      // Snapshot visible page so flipping Back (Prev) is also 0ms instant
      if (typeof createImageBitmap === 'function' && canvas.width > 0 && canvas.height > 0) {
        try {
          const bitmap = await createImageBitmap(canvas);
          if (!isStale()) {
            const old = frameCache.get(key);
            if (old) disposeFrame(old);
            frameCache.set(key, {
              kind: 'bitmap',
              bitmap,
              cssW,
              cssH,
              pxW: canvas.width,
              pxH: canvas.height,
              vIndex: vPage.vIndex,
              sourceIndex: vPage.sourceIndex,
            });
            evictFarthestFrames();
          } else {
            bitmap.close();
          }
        } catch {
          // Non-fatal snapshot skip
        }
      }
    } else {
      const cached = frameCache.get(key);
      if (cached?.url) {
        blitCachedIntoSlot(slot, vPage, cssW, cssH, key, cached);
        return;
      }
      try {
        const url = await adapter.getPageImageUrl(vPage.sourceIndex);
        if (gen !== renderGen || destroyed) return;
        slot.innerHTML = '';
        slot.appendChild(buildCroppedImageElement(url, vPage));
        frameCache.set(key, {
          kind: 'image',
          url,
          cssW,
          cssH,
          vIndex: vPage.vIndex,
          sourceIndex: vPage.sourceIndex,
        });
        evictFarthestFrames();
      } catch (err) {
        console.error('Image load error:', err);
      }
    }
  }

  function buildPaginatedWrapper(step, isMobile) {
    const scroller = document.createElement('div');
    if (currentSettings.mode === 'fit-width') {
      scroller.className = 'fixed-fit-width-scroll';
    } else if (currentSettings.mode === 'single' && isMobile) {
      scroller.className = 'fixed-mobile-width-scroll';
    } else {
      scroller.className = 'fixed-paginated-wrap';
    }

    const zoomTarget = document.createElement('div');
    zoomTarget.className = 'zoom-target';

    const slots = [];
    if (currentSettings.mode === 'double') {
      const spread = document.createElement('div');
      spread.className = 'spread-row';
      if (currentSettings.direction === 'rtl') spread.classList.add('is-rtl');
      if (step.length === 1) {
        const s = document.createElement('div');
        s.className = 'page-slot page-filter-target';
        spread.appendChild(s);
        slots.push(s);
      } else {
        step.forEach((_, idx) => {
          const s = document.createElement('div');
          s.className = `page-slot page-filter-target spread-page spread-page-${idx}`;
          spread.appendChild(s);
          slots.push(s);
        });
      }
      zoomTarget.appendChild(spread);
    } else {
      const s = document.createElement('div');
      s.className = 'page-slot page-filter-target';
      zoomTarget.appendChild(s);
      slots.push(s);
    }

    scroller.appendChild(zoomTarget);
    return { scroller, slots };
  }

  async function renderPaginatedView() {
    const gen = ++renderGen;
    const step = steps[currentStepIndex] || [];
    if (!step.length) {
      clearStage();
      return;
    }
    currentVirtualIndex = step[0].vIndex;

    const stageRect = stage.getBoundingClientRect();
    const isMobile = stageRect.width <= 768;
    const sizes = computeSlotSizesForStep(step, stageRect);
    const keys = step.map((vp, idx) => makeFrameKey(vp, sizes[idx].width, sizes[idx].height));

    // Fast path: 0ms synchronous blit when every page in the target step is already cached
    const allCached = keys.every((k) => {
      const e = frameCache.get(k);
      return adapter.kind === 'pdf' ? Boolean(e?.bitmap || e?.canvas) : Boolean(e?.url);
    });

    if (allCached) {
      const { scroller, slots } = buildPaginatedWrapper(step, isMobile);
      step.forEach((vp, idx) => {
        blitCachedIntoSlot(slots[idx], vp, sizes[idx].width, sizes[idx].height, keys[idx], frameCache.get(keys[idx]));
      });
      clearStage();
      activeWrapper = scroller;
      stage.appendChild(scroller);
      if (currentSettings.mode === 'fit-width' || (currentSettings.mode === 'single' && isMobile)) {
        scroller.scrollTop = 0;
      }
      applyZoomTransform();
      emitState();
      schedulePrerenderAhead(currentStepIndex);
      return;
    }

    // Cache miss: render off-DOM so the previous page stays visible with ZERO blank flash!
    const hasInFlightTarget = keys.some((k) => inFlightPrerenders.has(k));
    if (!hasInFlightTarget) {
      cancelPrerenderLoop();
    }

    const { scroller, slots } = buildPaginatedWrapper(step, isMobile);
    await Promise.all(
      step.map((vp, idx) =>
        mountVirtualPageIntoSlot(slots[idx], vp, sizes[idx].width, sizes[idx].height, gen),
      ),
    );

    if (gen !== renderGen || destroyed) {
      cleanupContainerCanvases(scroller);
      return;
    }

    clearStage();
    activeWrapper = scroller;
    stage.appendChild(scroller);
    if (currentSettings.mode === 'fit-width' || (currentSettings.mode === 'single' && isMobile)) {
      scroller.scrollTop = 0;
    }
    applyZoomTransform();
    emitState();
    schedulePrerenderAhead(currentStepIndex);
  }

  async function renderWebtoonItem(el, gen) {
    const idx = Number(el.dataset.vindex);
    const vp = virtualPages[idx];
    if (!vp || el.dataset.mounted === '1') return;
    el.dataset.mounted = '1';
    el.dataset.renderGen = String(gen);

    const rect = el.getBoundingClientRect();
    const cssW = Math.max(120, Math.round(rect.width || Math.min(stage.clientWidth, 860)));
    const cssH = Math.max(80, Math.round((cssW * vp.height) / Math.max(1, vp.width)));
    adapter.ensureProbed?.(vp.sourceIndex);

    if (adapter.kind === 'pdf') {
      const canvas = document.createElement('canvas');
      canvas.className = 'page-canvas webtoon-canvas';
      el.innerHTML = '';
      el.appendChild(canvas);
      try {
        await adapter.renderVirtualPageToCanvas(vp, canvas, cssW, cssH, currentSettings.dprCap);
      } catch (err) {
        if (gen !== renderGen || destroyed) return;
        console.error('Webtoon PDF render error:', err);
      }
      if (el.dataset.mounted !== '1' || gen !== renderGen || destroyed) {
        releaseCanvas(canvas);
      }
    } else {
      try {
        const url = await adapter.getPageImageUrl(vp.sourceIndex);
        if (el.dataset.mounted !== '1' || gen !== renderGen || destroyed) return;
        el.innerHTML = '';
        el.appendChild(buildCroppedImageElement(url, vp));
      } catch (err) {
        console.error('Webtoon image error:', err);
      }
    }
  }

  function unmountWebtoonItem(el) {
    if (el.dataset.mounted !== '1') return;
    el.dataset.mounted = '0';
    cleanupContainerCanvases(el);
    el.innerHTML = '';
  }

  function renderWebtoonView(scrollToVIndex = currentVirtualIndex) {
    clearStage();
    const gen = ++renderGen;

    const scroller = document.createElement('div');
    scroller.className = 'webtoon-scroller';
    activeWrapper = scroller;

    const zoomTarget = document.createElement('div');
    zoomTarget.className = 'zoom-target webtoon-strip';
    zoomTarget.style.gap = `${Number(currentSettings.webtoonGap) || 0}px`;

    const items = [];
    for (let i = 0; i < virtualPages.length; i++) {
      const vp = virtualPages[i];
      const item = document.createElement('div');
      item.className = 'webtoon-item page-filter-target';
      item.dataset.vindex = String(i);
      item.dataset.mounted = '0';
      item.style.aspectRatio = `${vp.width} / ${vp.height}`;
      zoomTarget.appendChild(item);
      items.push(item);
    }

    scroller.appendChild(zoomTarget);
    stage.appendChild(scroller);
    applyZoomTransform();

    // Virtualize rendering: mount near viewport, tear down far-away canvases
    webtoonRenderObserver = new IntersectionObserver(
      (entries) => {
        if (gen !== renderGen || destroyed) return;
        for (const entry of entries) {
          if (entry.isIntersecting) {
            void renderWebtoonItem(entry.target, gen);
          } else {
            unmountWebtoonItem(entry.target);
          }
        }
      },
      {
        root: scroller,
        rootMargin: '30% 0px 85% 0px',
        threshold: 0,
      },
    );

    items.forEach((el) => webtoonRenderObserver.observe(el));

    // Track active virtual page with throttled scan of ONLY mounted elements
    webtoonScrollHandler = () => {
      if (webtoonScrollTimer) return;
      webtoonScrollTimer = setTimeout(() => {
        webtoonScrollTimer = 0;
        const mounted = scroller.querySelectorAll('.webtoon-item[data-mounted="1"]');
        if (!mounted.length) return;
        const viewRect = scroller.getBoundingClientRect();
        const midY = viewRect.top + viewRect.height * 0.4;
        let bestIdx = currentVirtualIndex;
        let bestDist = Infinity;
        for (const el of mounted) {
          const r = el.getBoundingClientRect();
          if (r.top <= midY && r.bottom >= midY) {
            bestIdx = Number(el.dataset.vindex);
            break;
          }
          const dist = Math.abs((r.top + r.bottom) / 2 - midY);
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = Number(el.dataset.vindex);
          }
        }
        if (bestIdx !== currentVirtualIndex) {
          currentVirtualIndex = bestIdx;
          currentStepIndex = findStepIndexForVirtual(steps, bestIdx);
          emitState();
        }
      }, 180);
    };
    scroller.addEventListener('scroll', webtoonScrollHandler, { passive: true });

    // Jump to target page without animation
    if (scrollToVIndex > 0 && items[scrollToVIndex]) {
      requestAnimationFrame(() => {
        items[scrollToVIndex].scrollIntoView({ block: 'start', behavior: 'auto' });
      });
    }

    currentVirtualIndex = Math.max(0, Math.min(virtualPages.length - 1, scrollToVIndex));
    currentStepIndex = findStepIndexForVirtual(steps, currentVirtualIndex);
    emitState();
  }

  function renderCurrent() {
    if (destroyed) return;
    if (currentSettings.mode === 'webtoon') {
      renderWebtoonView(currentVirtualIndex);
    } else {
      void renderPaginatedView();
    }
  }

  // Re-render smoothly on container resize (debounced)
  let resizeTimer = 0;
  let lastW = Math.round(stage.clientWidth);
  let lastH = Math.round(stage.clientHeight);
  resizeObserver = new ResizeObserver(() => {
    const nw = Math.round(stage.clientWidth);
    const nh = Math.round(stage.clientHeight);
    const isMobileWidthMode = nw <= 768 && currentSettings.mode !== 'double';
    // Ignore Android status/address-bar height-only changes in full-width mobile modes
    if (isMobileWidthMode) {
      if (Math.abs(nw - lastW) < 4) return;
    } else if (Math.abs(nw - lastW) < 4 && Math.abs(nh - lastH) < 4) {
      return;
    }
    lastW = nw;
    lastH = nh;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (destroyed) return;
      clearFrameCache();
      if (currentSettings.mode === 'webtoon') {
        // Resize canvases smoothly without losing scroll position
        const scroller = activeWrapper;
        if (!scroller) return;
        const mounted = scroller.querySelectorAll('.webtoon-item[data-mounted="1"]');
        const gen = renderGen;
        mounted.forEach((el) => {
          el.dataset.mounted = '0';
          void renderWebtoonItem(el, gen);
        });
      } else {
        void renderPaginatedView();
      }
    }, 150);
  });
  resizeObserver.observe(stage);

  // Initialize
  recomputeLayout();

  return {
    goToAnchor(anchor) {
      recomputeLayout();
      const vIdx = findVirtualIndexForAnchor(virtualPages, anchor);
      currentVirtualIndex = vIdx;
      currentStepIndex = findStepIndexForVirtual(steps, vIdx);
      renderCurrent();
    },
    goToIndex(index) {
      if (currentSettings.mode === 'webtoon') {
        const target = Math.max(0, Math.min(virtualPages.length - 1, Math.floor(index)));
        currentVirtualIndex = target;
        currentStepIndex = findStepIndexForVirtual(steps, target);
        const el = activeWrapper?.querySelector(`.webtoon-item[data-vindex="${target}"]`);
        if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' });
        emitState();
      } else {
        const target = Math.max(0, Math.min(steps.length - 1, Math.floor(index)));
        if (target === currentStepIndex && activeWrapper) return;
        currentStepIndex = target;
        currentVirtualIndex = steps[target]?.[0]?.vIndex ?? 0;
        if (zoom > 1) {
          zoom = 1;
          panX = 0;
          panY = 0;
        }
        void renderPaginatedView();
      }
    },
    goToSourceIndex(sourceIndex) {
      const vIdx = findVirtualIndexForAnchor(virtualPages, { sourceIndex, part: 0 });
      if (currentSettings.mode === 'webtoon') {
        this.goToIndex(vIdx);
      } else {
        this.goToIndex(findStepIndexForVirtual(steps, vIdx));
      }
    },
    next() {
      if (currentSettings.mode === 'webtoon') {
        if (activeWrapper) {
          activeWrapper.scrollBy({ top: activeWrapper.clientHeight * 0.78, behavior: 'smooth' });
        }
        return;
      }
      if (currentStepIndex < steps.length - 1) {
        this.goToIndex(currentStepIndex + 1);
      }
    },
    prev() {
      if (currentSettings.mode === 'webtoon') {
        if (activeWrapper) {
          activeWrapper.scrollBy({ top: -activeWrapper.clientHeight * 0.78, behavior: 'smooth' });
        }
        return;
      }
      if (currentStepIndex > 0) {
        this.goToIndex(currentStepIndex - 1);
      }
    },
    updateSettings(newSettings) {
      const currentVp = virtualPages[currentVirtualIndex] || steps[currentStepIndex]?.[0];
      const anchor = getAnchorFromVirtual(currentVp, 0);
      const prevGap = currentSettings.webtoonGap;
      const prevMode = currentSettings.mode;
      currentSettings = { ...newSettings };
      recomputeLayout();
      currentVirtualIndex = findVirtualIndexForAnchor(virtualPages, anchor);
      currentStepIndex = findStepIndexForVirtual(steps, currentVirtualIndex);

      if (prevMode === 'webtoon' && currentSettings.mode === 'webtoon' && prevGap !== currentSettings.webtoonGap) {
        const strip = activeWrapper?.querySelector('.webtoon-strip');
        if (strip) {
          strip.style.gap = `${Number(currentSettings.webtoonGap) || 0}px`;
          emitState();
          return;
        }
      }
      clearFrameCache();
      renderCurrent();
    },
    onDimensionsUpdated(changedIndices) {
      // Only invalidate the specific source pages whose dimensions actually changed
      if (Array.isArray(changedIndices) && changedIndices.length) {
        invalidateSourceIndices(changedIndices);
      }
      const currentVp = virtualPages[currentVirtualIndex] || steps[currentStepIndex]?.[0];
      const anchor = getAnchorFromVirtual(currentVp, 0);
      const prevCount = virtualPages.length;
      const prevTotalParts = currentVp?.totalParts || 1;
      const prevAspect = currentVp ? currentVp.sourceWidth / Math.max(1, currentVp.sourceHeight) : 1;
      recomputeLayout();
      const newVIdx = findVirtualIndexForAnchor(virtualPages, anchor);
      currentVirtualIndex = newVIdx;
      currentStepIndex = findStepIndexForVirtual(steps, newVIdx);
      const newVp = virtualPages[newVIdx];
      const newAspect = newVp ? newVp.sourceWidth / Math.max(1, newVp.sourceHeight) : prevAspect;
      // Ignore tiny scan-dimension jitter (< 1.5%) unless split state changed
      const activeChanged =
        newVp &&
        ((newVp.totalParts || 1) !== prevTotalParts ||
          Math.abs(newAspect - prevAspect) / Math.max(0.01, prevAspect) > 0.015);

      if (currentSettings.mode === 'webtoon') {
        if (virtualPages.length !== prevCount) {
          renderWebtoonView(currentVirtualIndex);
        } else {
          // Update placeholder aspect ratios in-place instead of tearing down Webtoon DOM
          const scroller = activeWrapper;
          if (scroller) {
            const nodes = scroller.querySelectorAll('.webtoon-item');
            nodes.forEach((el, i) => {
              const vp = virtualPages[i];
              if (vp) el.style.aspectRatio = `${vp.width} / ${vp.height}`;
            });
          }
          emitState();
        }
      } else if (activeChanged) {
        void renderPaginatedView();
      } else {
        emitState();
        schedulePrerenderAhead(currentStepIndex);
      }
    },
    setZoom(newZoom) {
      zoom = Math.max(1, Math.min(4, Math.round(newZoom * 100) / 100));
      applyZoomTransform();
      emitState();
    },
    getZoom() {
      return zoom;
    },
    panBy(dx, dy) {
      if (zoom <= 1) return;
      panX += dx;
      panY += dy;
      applyZoomTransform();
    },
    toggleDoubleTapZoom() {
      this.setZoom(zoom > 1.05 ? 1 : 2);
    },
    destroy() {
      destroyed = true;
      clearTimeout(resizeTimer);
      if (resizeObserver) resizeObserver.disconnect();
      clearFrameCache();
      clearStage();
    },
  };
}

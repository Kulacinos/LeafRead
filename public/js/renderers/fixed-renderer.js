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

  async function mountVirtualPageIntoSlot(slot, vPage, cssW, cssH, gen) {
    slot.style.width = `${cssW}px`;
    slot.style.height = `${cssH}px`;
    slot.dataset.vindex = String(vPage.vIndex);
    adapter.ensureProbed?.(vPage.sourceIndex);

    if (adapter.kind === 'pdf') {
      const canvas = document.createElement('canvas');
      canvas.className = 'page-canvas';
      slot.innerHTML = '';
      slot.appendChild(canvas);
      try {
        await adapter.renderVirtualPageToCanvas(vPage, canvas, cssW, cssH, currentSettings.dprCap);
      } catch (err) {
        if (gen !== renderGen || destroyed) return;
        console.error('PDF render error:', err);
      }
      if (gen !== renderGen || destroyed) {
        releaseCanvas(canvas);
      }
    } else {
      try {
        const url = await adapter.getPageImageUrl(vPage.sourceIndex);
        if (gen !== renderGen || destroyed) return;
        slot.innerHTML = '';
        slot.appendChild(buildCroppedImageElement(url, vPage));
      } catch (err) {
        console.error('Image load error:', err);
      }
    }
  }

  async function renderPaginatedView() {
    clearStage();
    const gen = ++renderGen;
    const step = steps[currentStepIndex] || [];
    if (!step.length) return;
    currentVirtualIndex = step[0].vIndex;

    const stageRect = stage.getBoundingClientRect();
    const isMobile = stageRect.width <= 768;
    const padX = isMobile ? 0 : 12;
    const padY = isMobile ? 0 : 12;
    const availW = Math.max(120, Math.floor(stageRect.width) - padX * 2);
    const availH = Math.max(160, Math.floor(stageRect.height) - padY * 2);

    const scroller = document.createElement('div');
    if (currentSettings.mode === 'fit-width') {
      scroller.className = 'fixed-fit-width-scroll';
    } else if (currentSettings.mode === 'single' && isMobile) {
      scroller.className = 'fixed-mobile-width-scroll';
    } else {
      scroller.className = 'fixed-paginated-wrap';
    }
    activeWrapper = scroller;

    const zoomTarget = document.createElement('div');
    zoomTarget.className = 'zoom-target';

    if (currentSettings.mode === 'single') {
      const vp = step[0];
      const slot = document.createElement('div');
      slot.className = 'page-slot page-filter-target';
      zoomTarget.appendChild(slot);
      scroller.appendChild(zoomTarget);
      stage.appendChild(scroller);
      applyZoomTransform();
      if (isMobile) {
        const cssW = Math.max(120, Math.floor(stageRect.width));
        const cssH = Math.max(1, Math.round((cssW * vp.height) / Math.max(1, vp.width)));
        scroller.scrollTop = 0;
        await mountVirtualPageIntoSlot(slot, vp, cssW, cssH, gen);
      } else {
        const fit = fitBox(vp.width, vp.height, availW, availH);
        await mountVirtualPageIntoSlot(slot, vp, fit.width, fit.height, gen);
      }
    } else if (currentSettings.mode === 'double') {
      const spread = document.createElement('div');
      spread.className = 'spread-row';
      if (currentSettings.direction === 'rtl') {
        spread.classList.add('is-rtl');
      }

      if (step.length === 1) {
        const vp = step[0];
        const fit = fitBox(vp.width, vp.height, availW, availH);
        const slot = document.createElement('div');
        slot.className = 'page-slot page-filter-target';
        spread.appendChild(slot);
        zoomTarget.appendChild(spread);
        scroller.appendChild(zoomTarget);
        stage.appendChild(scroller);
        applyZoomTransform();
        await mountVirtualPageIntoSlot(slot, vp, fit.width, fit.height, gen);
      } else {
        const spineGap = isMobile ? 2 : 6;
        const halfAvailW = Math.max(80, (availW - spineGap) / 2);
        const fits = step.map((vp) => fitBox(vp.width, vp.height, halfAvailW, availH));
        // Normalize heights gently if pages are similar
        const slots = step.map((_, idx) => {
          const s = document.createElement('div');
          s.className = `page-slot page-filter-target spread-page spread-page-${idx}`;
          return s;
        });
        slots.forEach((s) => spread.appendChild(s));
        zoomTarget.appendChild(spread);
        scroller.appendChild(zoomTarget);
        stage.appendChild(scroller);
        applyZoomTransform();
        await Promise.all(
          step.map((vp, idx) =>
            mountVirtualPageIntoSlot(slots[idx], vp, fits[idx].width, fits[idx].height, gen),
          ),
        );
      }
    } else if (currentSettings.mode === 'fit-width') {
      const vp = step[0];
      const cssW = isMobile
        ? Math.max(120, Math.floor(stageRect.width))
        : Math.max(120, Math.min(availW, 980));
      const cssH = Math.max(120, Math.round((cssW * vp.height) / Math.max(1, vp.width)));
      const slot = document.createElement('div');
      slot.className = 'page-slot page-filter-target';
      zoomTarget.appendChild(slot);
      scroller.appendChild(zoomTarget);
      stage.appendChild(scroller);
      scroller.scrollTop = 0;
      applyZoomTransform();
      await mountVirtualPageIntoSlot(slot, vp, cssW, cssH, gen);
    }

    emitState();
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
        rootMargin: '35% 0px 55% 0px',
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
      renderCurrent();
    },
    onDimensionsUpdated() {
      const currentVp = virtualPages[currentVirtualIndex] || steps[currentStepIndex]?.[0];
      const anchor = getAnchorFromVirtual(currentVp, 0);
      const prevCount = virtualPages.length;
      const prevCurrentSourceW = currentVp?.sourceWidth;
      const prevCurrentSourceH = currentVp?.sourceHeight;
      recomputeLayout();
      const newVIdx = findVirtualIndexForAnchor(virtualPages, anchor);
      currentVirtualIndex = newVIdx;
      currentStepIndex = findStepIndexForVirtual(steps, newVIdx);
      const newVp = virtualPages[newVIdx];
      const activeChanged =
        newVp &&
        (newVp.sourceWidth !== prevCurrentSourceW || newVp.sourceHeight !== prevCurrentSourceH);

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
      clearStage();
    },
  };
}

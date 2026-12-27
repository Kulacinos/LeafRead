import { computeSlices } from '../state.js';

export function createReflowRenderer({ stage, adapter, settings, onStateChange }) {
  let currentSettings = { ...settings };
  let totalPages = 1;
  let currentPage = 0;
  let readingRatio = 0;
  let zoom = 1;
  let colStride = 1;
  let colsEl = null;
  let scrollerEl = null;
  let resizeObserver = null;
  let destroyed = false;
  let relayoutTimer = 0;

  function applyTypographyVars(el) {
    const fontMap = {
      serif: 'Georgia, "Iowan Old Style", "Times New Roman", serif',
      sans: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
      mono: '"Cascadia Mono", "SFMono-Regular", Consolas, Menlo, monospace',
    };
    el.style.setProperty('--reader-font', fontMap[currentSettings.fontFamily] || fontMap.serif);
    el.style.setProperty('--reader-font-size', `${Math.round(currentSettings.fontSize * zoom)}px`);
    el.style.setProperty('--reader-line-height', String(currentSettings.lineHeight));
  }

  function restoreOriginalImages(root) {
    if (!root) return;
    const groups = Array.from(root.querySelectorAll('.split-image-group'));
    for (const group of groups) {
      const origSrc = group.dataset.origSrc;
      const origAlt = group.dataset.origAlt || '';
      const img = document.createElement('img');
      img.className = 'doc-img';
      img.src = origSrc;
      img.alt = origAlt;
      img.dataset.origSrc = origSrc;
      group.replaceWith(img);
    }
  }

  function applyReflowImageSplitting(root) {
    if (!root) return;
    restoreOriginalImages(root);
    if (currentSettings.splitMode === 'off') return;

    const imgs = Array.from(root.querySelectorAll('img.doc-img'));
    for (const img of imgs) {
      if (!img.complete) continue;
      const nw = img.naturalWidth;
      const nh = img.naturalHeight;
      if (nw < 240 || nh < 60) continue;
      const aspect = nw / nh;
      if (aspect < currentSettings.splitThreshold) continue;

      const src = img.dataset.origSrc || img.getAttribute('src');
      const alt = img.getAttribute('alt') || '';
      const slices = computeSlices(nw, nh, currentSettings);
      if (slices.length <= 1) continue;

      const group = document.createElement('div');
      group.className = 'split-image-group';
      group.dataset.origSrc = src;
      group.dataset.origAlt = alt;

      slices.forEach((slice, idx) => {
        const card = document.createElement('div');
        card.className = 'split-image-card';

        const frame = document.createElement('div');
        frame.className = 'split-crop-frame';
        frame.style.aspectRatio = `${nw * slice.cropW} / ${nh}`;

        const sliceImg = document.createElement('img');
        sliceImg.src = src;
        sliceImg.alt = `${alt} (${slice.labelSuffix || `${idx + 1}/${slices.length}`})`;
        sliceImg.draggable = false;
        sliceImg.style.width = `${(1 / slice.cropW) * 100}%`;
        sliceImg.style.maxWidth = 'none';
        sliceImg.style.height = '100%';
        sliceImg.style.transform = `translateX(-${slice.cropX * 100}%)`;
        sliceImg.style.display = 'block';

        frame.appendChild(sliceImg);
        card.appendChild(frame);

        const caption = document.createElement('div');
        caption.className = 'split-image-badge';
        caption.textContent = `Wide image split ${idx + 1}/${slices.length}${slice.labelSuffix ? ` (${slice.labelSuffix})` : ''}`;
        card.appendChild(caption);

        group.appendChild(card);
      });

      img.replaceWith(group);
    }
  }

  function wireImageListeners(root) {
    const imgs = Array.from(root.querySelectorAll('img.doc-img'));
    for (const img of imgs) {
      if (!img.dataset.origSrc) img.dataset.origSrc = img.getAttribute('src') || '';
      if (!img.complete) {
        img.addEventListener(
          'load',
          () => {
            if (destroyed) return;
            clearTimeout(relayoutTimer);
            relayoutTimer = setTimeout(() => {
              if (destroyed) return;
              applyReflowImageSplitting(root);
              recalcPagination(true);
            }, 60);
          },
          { once: true },
        );
      }
    }
  }

  function emitState() {
    if (!onStateChange) return;
    const isDouble = currentSettings.mode === 'double';
    onStateChange({
      index: currentPage,
      total: Math.max(1, totalPages),
      zoom,
      labelSuffix: isDouble ? '2-Page Spread' : currentSettings.mode === 'webtoon' ? 'Scroll' : 'Book Page',
      sourcePagesCount: totalPages,
      virtualPagesCount: totalPages,
      anchor: { sourceIndex: 0, part: 0, ratio: readingRatio },
    });
  }

  function recalcPagination(preserveRatio = true) {
    if (destroyed) return;
    if (currentSettings.mode === 'webtoon') {
      if (!scrollerEl) return;
      const maxScroll = Math.max(1, scrollerEl.scrollHeight - scrollerEl.clientHeight);
      totalPages = Math.max(1, Math.ceil(scrollerEl.scrollHeight / Math.max(200, scrollerEl.clientHeight)));
      if (preserveRatio) {
        scrollerEl.scrollTop = Math.round(readingRatio * maxScroll);
      }
      currentPage = Math.min(
        totalPages - 1,
        Math.max(0, Math.round((scrollerEl.scrollTop / maxScroll) * (totalPages - 1))),
      );
      emitState();
      return;
    }

    if (!colsEl) return;
    const stageRect = stage.getBoundingClientRect();
    const isMobile = stageRect.width <= 768;
    const framePadX = isMobile ? 28 : 56;
    const framePadY = isMobile ? 28 : 48;
    const outerMarginX = isMobile ? 0 : 40;
    const outerMarginY = isMobile ? 0 : 36;
    const innerH = Math.max(180, Math.floor(stageRect.height - framePadY - outerMarginY));

    if (currentSettings.mode === 'double') {
      const availW = Math.min(1360, Math.max(280, Math.floor(stageRect.width - framePadX - outerMarginX)));
      const gap = isMobile ? 24 : 56;
      const colW = Math.max(110, Math.floor((availW - gap) / 2));
      const frameW = 2 * colW + gap;
      colStride = 2 * (colW + gap);

      colsEl.style.width = `${frameW}px`;
      colsEl.style.height = `${innerH}px`;
      colsEl.style.columnWidth = `${colW}px`;
      colsEl.style.columnGap = `${gap}px`;
      colsEl.style.columnFill = 'auto';

      const totalCols = Math.max(1, Math.round((colsEl.scrollWidth + gap) / (colW + gap)));
      totalPages = Math.max(1, Math.ceil(totalCols / 2));

      const spine = stage.querySelector('.reflow-spine');
      if (spine) spine.style.display = 'block';
    } else {
      const maxW = currentSettings.mode === 'fit-width' ? 980 : 820;
      const frameW = isMobile
        ? Math.max(200, Math.floor(stageRect.width - framePadX))
        : Math.min(maxW, Math.max(200, Math.floor(stageRect.width - framePadX - outerMarginX)));
      const gap = isMobile ? 28 : 48;
      colStride = frameW + gap;

      colsEl.style.width = `${frameW}px`;
      colsEl.style.height = `${innerH}px`;
      colsEl.style.columnWidth = `${frameW}px`;
      colsEl.style.columnGap = `${gap}px`;
      colsEl.style.columnFill = 'auto';

      totalPages = Math.max(1, Math.round((colsEl.scrollWidth + gap) / (frameW + gap)));

      const spine = stage.querySelector('.reflow-spine');
      if (spine) spine.style.display = 'none';
    }

    if (preserveRatio) {
      currentPage = Math.max(0, Math.min(totalPages - 1, Math.round(readingRatio * Math.max(0, totalPages - 1))));
    } else {
      currentPage = Math.max(0, Math.min(totalPages - 1, currentPage));
    }

    colsEl.scrollLeft = currentPage * colStride;
    emitState();
  }

  function buildDom() {
    stage.innerHTML = '';
    colsEl = null;
    scrollerEl = null;

    if (currentSettings.mode === 'webtoon') {
      const scroller = document.createElement('div');
      scroller.className = 'reflow-webtoon-scroller';
      const content = document.createElement('div');
      content.className = 'reflow-content reflow-webtoon-content page-filter-target';
      content.innerHTML = adapter.html;
      applyTypographyVars(content);
      scroller.appendChild(content);
      stage.appendChild(scroller);

      scrollerEl = scroller;
      wireImageListeners(content);
      applyReflowImageSplitting(content);

      let raf = 0;
      scroller.addEventListener(
        'scroll',
        () => {
          if (raf) return;
          raf = requestAnimationFrame(() => {
            raf = 0;
            const maxScroll = Math.max(1, scroller.scrollHeight - scroller.clientHeight);
            readingRatio = Math.max(0, Math.min(1, scroller.scrollTop / maxScroll));
            currentPage = Math.min(
              totalPages - 1,
              Math.max(0, Math.round(readingRatio * Math.max(0, totalPages - 1))),
            );
            emitState();
          });
        },
        { passive: true },
      );

      requestAnimationFrame(() => recalcPagination(true));
    } else {
      const wrap = document.createElement('div');
      wrap.className = 'reflow-paginated-wrap';

      const bookFrame = document.createElement('div');
      bookFrame.className = 'reflow-book-frame page-filter-target';

      const cols = document.createElement('div');
      cols.className = `reflow-content reflow-columns ${currentSettings.mode === 'double' ? 'is-double' : 'is-single'}`;
      cols.innerHTML = adapter.html;
      applyTypographyVars(cols);

      const spine = document.createElement('div');
      spine.className = 'reflow-spine';
      spine.setAttribute('aria-hidden', 'true');

      bookFrame.appendChild(cols);
      bookFrame.appendChild(spine);
      wrap.appendChild(bookFrame);
      stage.appendChild(wrap);

      colsEl = cols;
      wireImageListeners(cols);
      applyReflowImageSplitting(cols);

      // Intercept internal #anchor link clicks cleanly
      cols.addEventListener('click', (e) => {
        const a = e.target.closest('a[href^="#"]');
        if (!a) return;
        const id = a.getAttribute('href').slice(1);
        if (!id) return;
        e.preventDefault();
        e.stopPropagation();
        jumpToAnchorId(id);
      });

      requestAnimationFrame(() => recalcPagination(true));
    }
  }

  function jumpToAnchorId(id) {
    const target = stage.querySelector(`[id="${CSS.escape(id)}"]`);
    if (!target) return;
    if (currentSettings.mode === 'webtoon' && scrollerEl) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else if (colsEl && colStride > 0) {
      const colsRect = colsEl.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const rawOffset = targetRect.left - colsRect.left + colsEl.scrollLeft;
      const targetPage = Math.max(0, Math.min(totalPages - 1, Math.floor(rawOffset / colStride)));
      currentPage = targetPage;
      colsEl.scrollLeft = currentPage * colStride;
      readingRatio = totalPages > 1 ? currentPage / (totalPages - 1) : 0;
      emitState();
    }
  }

  let resizeTimer = 0;
  resizeObserver = new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (!destroyed) recalcPagination(true);
    }, 100);
  });
  resizeObserver.observe(stage);

  buildDom();

  return {
    goToAnchor(anchor) {
      readingRatio = Math.max(0, Math.min(1, Number(anchor?.ratio) || 0));
      recalcPagination(true);
    },
    goToIndex(index) {
      const clamped = Math.max(0, Math.min(totalPages - 1, Math.floor(index)));
      currentPage = clamped;
      readingRatio = totalPages > 1 ? clamped / (totalPages - 1) : 0;
      if (currentSettings.mode === 'webtoon' && scrollerEl) {
        const maxScroll = Math.max(0, scrollerEl.scrollHeight - scrollerEl.clientHeight);
        scrollerEl.scrollTo({ top: Math.round(readingRatio * maxScroll), behavior: 'smooth' });
      } else if (colsEl) {
        colsEl.scrollLeft = currentPage * colStride;
      }
      emitState();
    },
    goToAnchorId: jumpToAnchorId,
    next() {
      if (currentSettings.mode === 'webtoon' && scrollerEl) {
        scrollerEl.scrollBy({ top: scrollerEl.clientHeight * 0.78, behavior: 'smooth' });
        return;
      }
      if (currentPage < totalPages - 1) {
        this.goToIndex(currentPage + 1);
      }
    },
    prev() {
      if (currentSettings.mode === 'webtoon' && scrollerEl) {
        scrollerEl.scrollBy({ top: -scrollerEl.clientHeight * 0.78, behavior: 'smooth' });
        return;
      }
      if (currentPage > 0) {
        this.goToIndex(currentPage - 1);
      }
    },
    updateSettings(newSettings) {
      const prevMode = currentSettings.mode;
      const prevSplit = `${currentSettings.splitMode}:${currentSettings.splitThreshold}:${currentSettings.splitOverlap}:${currentSettings.direction}`;
      currentSettings = { ...newSettings };
      const nextSplit = `${currentSettings.splitMode}:${currentSettings.splitThreshold}:${currentSettings.splitOverlap}:${currentSettings.direction}`;

      if (prevMode !== currentSettings.mode) {
        buildDom();
        return;
      }

      const content = stage.querySelector('.reflow-content');
      if (content) {
        applyTypographyVars(content);
        if (prevSplit !== nextSplit) {
          applyReflowImageSplitting(content);
        }
      }
      requestAnimationFrame(() => recalcPagination(true));
    },
    setZoom(newZoom) {
      zoom = Math.max(0.75, Math.min(2, Math.round(newZoom * 100) / 100));
      const content = stage.querySelector('.reflow-content');
      if (content) {
        applyTypographyVars(content);
        requestAnimationFrame(() => recalcPagination(true));
      }
    },
    getZoom() {
      return zoom;
    },
    panBy() {
      // Reflow mode scales typography cleanly rather than panning bitmap
    },
    toggleDoubleTapZoom() {
      this.setZoom(zoom > 1.05 ? 1 : 1.3);
    },
    destroy() {
      destroyed = true;
      clearTimeout(resizeTimer);
      clearTimeout(relayoutTimer);
      if (resizeObserver) resizeObserver.disconnect();
      stage.innerHTML = '';
    },
  };
}

import { openZip, normalizeZipPath, guessMimeType } from './zip-reader.js';

function resolveRelativePath(baseDir, relPath) {
  const cleanRel = String(relPath || '').split('#')[0].split('?')[0].replace(/\\/g, '/');
  if (!cleanRel) return baseDir;
  if (cleanRel.startsWith('/')) return normalizeZipPath(cleanRel);
  const raw = baseDir ? `${baseDir}/${cleanRel}` : cleanRel;
  const parts = raw.split('/');
  const out = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

function dirnamePath(p) {
  const idx = p.lastIndexOf('/');
  return idx === -1 ? '' : p.slice(0, idx);
}

function parseXmlDoc(text, mime = 'application/xml') {
  const parser = new DOMParser();
  const doc = parser.parseFromString(text, mime);
  if (doc.querySelector('parsererror') && mime === 'application/xhtml+xml') {
    return parser.parseFromString(text, 'text/html');
  }
  return doc;
}

export async function parseEpub(file) {
  const zip = await openZip(file);
  const containerEntry = zip.getEntry('META-INF/container.xml');
  if (!containerEntry) {
    throw new Error('Invalid EPUB: META-INF/container.xml is missing.');
  }

  const containerDoc = parseXmlDoc(await zip.extractText(containerEntry));
  const rootfile = containerDoc.getElementsByTagNameNS('*', 'rootfile')[0];
  const opfPath = normalizeZipPath(rootfile?.getAttribute('full-path') || '');
  if (!opfPath || !zip.getEntry(opfPath)) {
    throw new Error('Invalid EPUB: OPF package file not found.');
  }

  const opfDir = dirnamePath(opfPath);
  const opfDoc = parseXmlDoc(await zip.extractText(opfPath));

  const titleEl = opfDoc.getElementsByTagNameNS('*', 'title')[0];
  const bookTitle = titleEl?.textContent?.trim() || file.name;

  const manifest = new Map();
  let navItem = null;
  let ncxItem = null;

  for (const item of opfDoc.getElementsByTagNameNS('*', 'item')) {
    const id = item.getAttribute('id');
    const href = item.getAttribute('href');
    const mediaType = item.getAttribute('media-type') || '';
    const props = item.getAttribute('properties') || '';
    if (!id || !href) continue;
    const resolved = resolveRelativePath(opfDir, decodeURIComponent(href));
    const rec = { id, href, path: resolved, mediaType, props };
    manifest.set(id, rec);
    if (/\bnav\b/.test(props)) navItem = rec;
    if (mediaType === 'application/x-dtbncx+xml') ncxItem = rec;
  }

  const spineItems = [];
  const spinePathToChapterId = new Map();
  const spineEl = opfDoc.getElementsByTagNameNS('*', 'spine')[0];
  const ncxId = spineEl?.getAttribute('toc');
  if (!ncxItem && ncxId && manifest.has(ncxId)) {
    ncxItem = manifest.get(ncxId);
  }

  for (const ref of opfDoc.getElementsByTagNameNS('*', 'itemref')) {
    const idref = ref.getAttribute('idref');
    if (idref && manifest.has(idref)) {
      const item = manifest.get(idref);
      const chapterId = `epub-ch-${spineItems.length}`;
      spineItems.push({ ...item, chapterId });
      spinePathToChapterId.set(item.path, chapterId);
    }
  }

  if (!spineItems.length) {
    throw new Error('EPUB contains no readable chapters.');
  }

  // Parse TOC (prefer EPUB3 nav.xhtml, fallback to EPUB2 NCX)
  const toc = [];
  function mapHrefToAnchor(baseDir, rawHref) {
    if (!rawHref) return null;
    const [filePart, frag] = rawHref.split('#');
    const targetPath = filePart ? resolveRelativePath(baseDir, decodeURIComponent(filePart)) : '';
    const chapterId = spinePathToChapterId.get(targetPath);
    if (frag && chapterId) return `${chapterId}__${frag}`;
    return chapterId || null;
  }

  if (navItem && zip.getEntry(navItem.path)) {
    try {
      const navDir = dirnamePath(navItem.path);
      const navDoc = parseXmlDoc(await zip.extractText(navItem.path), 'text/html');
      const tocNav =
        navDoc.querySelector('nav[epub\\:type="toc"], nav[*|type="toc"], nav') || navDoc.body;
      function walkOl(ol, level) {
        if (!ol) return;
        for (const li of ol.children) {
          if (li.tagName.toLowerCase() !== 'li') continue;
          const a = li.querySelector(':scope > a');
          if (a) {
            const label = a.textContent.trim();
            const anchorId = mapHrefToAnchor(navDir, a.getAttribute('href'));
            if (label && anchorId) toc.push({ title: label, anchorId, level });
          }
          const sub = li.querySelector(':scope > ol');
          if (sub) walkOl(sub, level + 1);
        }
      }
      walkOl(tocNav?.querySelector('ol'), 0);
    } catch {
      // Fallback to NCX below
    }
  }

  if (!toc.length && ncxItem && zip.getEntry(ncxItem.path)) {
    try {
      const ncxDir = dirnamePath(ncxItem.path);
      const ncxDoc = parseXmlDoc(await zip.extractText(ncxItem.path));
      function walkNavPoints(parent, level) {
        for (let n = parent.firstElementChild; n; n = n.nextElementSibling) {
          if (n.localName !== 'navPoint') continue;
          const labelEl = n.getElementsByTagNameNS('*', 'text')[0];
          const contentEl = n.getElementsByTagNameNS('*', 'content')[0];
          const title = labelEl?.textContent?.trim();
          const src = contentEl?.getAttribute('src');
          const anchorId = mapHrefToAnchor(ncxDir, src);
          if (title && anchorId) toc.push({ title, anchorId, level });
          walkNavPoints(n, level + 1);
        }
      }
      const navMap = ncxDoc.getElementsByTagNameNS('*', 'navMap')[0];
      if (navMap) walkNavPoints(navMap, 0);
    } catch {
      // Keep empty TOC if malformed
    }
  }

  const blobUrls = [];
  const assetUrlCache = new Map();

  async function getAssetUrl(zipPath) {
    if (assetUrlCache.has(zipPath)) return assetUrlCache.get(zipPath);
    const entry = zip.getEntry(zipPath);
    if (!entry) return null;
    const blob = await zip.extractBlob(entry, guessMimeType(entry.name));
    const url = URL.createObjectURL(blob);
    blobUrls.push(url);
    assetUrlCache.set(zipPath, url);
    return url;
  }

  const chapterHtmlParts = [];

  for (let i = 0; i < spineItems.length; i++) {
    const item = spineItems[i];
    const entry = zip.getEntry(item.path);
    if (!entry) continue;
    const chDir = dirnamePath(item.path);
    const rawText = await zip.extractText(entry);
    const doc = parseXmlDoc(rawText, 'application/xhtml+xml');
    const body = doc.body || doc.documentElement;
    if (!body) continue;

    // Strip unsafe / layout-breaking tags
    for (const sel of ['script', 'iframe', 'object', 'embed', 'style', 'link', 'meta', 'title']) {
      for (const el of Array.from(body.querySelectorAll(sel))) {
        el.remove();
      }
    }

    // Remove inline event handlers and namespace-prefix IDs so cross-chapter anchors don't collide
    for (const el of Array.from(body.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) {
        if (/^on/i.test(attr.name) || attr.name === 'style') {
          el.removeAttribute(attr.name);
        }
      }
      const origId = el.getAttribute('id');
      if (origId) {
        el.setAttribute('id', `${item.chapterId}__${origId}`);
      }
    }

    // Resolve images to zero-copy blob URLs
    const imgs = Array.from(body.querySelectorAll('img'));
    for (const img of imgs) {
      const src = img.getAttribute('src');
      if (!src || /^https?:|^data:/i.test(src)) continue;
      const assetPath = resolveRelativePath(chDir, decodeURIComponent(src));
      const url = await getAssetUrl(assetPath);
      if (url) {
        img.setAttribute('src', url);
        img.classList.add('doc-img');
        img.setAttribute('loading', 'eager');
      } else {
        img.remove();
      }
    }

    // Resolve SVG <image> elements
    for (const svgImg of Array.from(body.querySelectorAll('image'))) {
      const href = svgImg.getAttribute('href') || svgImg.getAttribute('xlink:href');
      if (!href || /^https?:|^data:/i.test(href)) continue;
      const assetPath = resolveRelativePath(chDir, decodeURIComponent(href));
      const url = await getAssetUrl(assetPath);
      if (url) {
        svgImg.setAttribute('href', url);
        svgImg.setAttribute('xlink:href', url);
      }
    }

    // Rewrite internal links
    for (const a of Array.from(body.querySelectorAll('a'))) {
      const href = a.getAttribute('href');
      if (!href) continue;
      if (/^https?:|^mailto:/i.test(href)) {
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
      } else if (href.startsWith('#')) {
        a.setAttribute('href', `#${item.chapterId}__${href.slice(1)}`);
      } else {
        const mapped = mapHrefToAnchor(chDir, href);
        if (mapped) a.setAttribute('href', `#${mapped}`);
      }
    }

    if (!toc.length) {
      const h = body.querySelector('h1, h2, h3');
      const fallbackTitle = h?.textContent?.trim() || `Chapter ${i + 1}`;
      toc.push({ title: fallbackTitle, anchorId: item.chapterId, level: 0 });
    }

    chapterHtmlParts.push(
      `<section class="epub-chapter" id="${item.chapterId}">${body.innerHTML}</section>`,
    );
  }

  return {
    type: 'reflow',
    kind: 'epub',
    title: bookTitle,
    html: `<article class="doc-article">${chapterHtmlParts.join('\n')}</article>`,
    toc,
    destroy() {
      for (const u of blobUrls) URL.revokeObjectURL(u);
      blobUrls.length = 0;
    },
  };
}

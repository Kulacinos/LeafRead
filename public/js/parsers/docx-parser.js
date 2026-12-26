import { openZip, normalizeZipPath, guessMimeType } from './zip-reader.js';

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main';

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getAttr(el, localName, ns = null) {
  if (!el) return null;
  if (ns && el.getAttributeNS) {
    const v = el.getAttributeNS(ns, localName);
    if (v !== null && v !== '') return v;
  }
  return (
    el.getAttribute(`w:${localName}`) ??
    el.getAttribute(`r:${localName}`) ??
    el.getAttribute(localName)
  );
}

function firstChildByLocal(parent, localName) {
  if (!parent) return null;
  for (let n = parent.firstElementChild; n; n = n.nextElementSibling) {
    if (n.localName === localName) return n;
  }
  return null;
}

function childrenByLocal(parent, localName) {
  const out = [];
  if (!parent) return out;
  for (let n = parent.firstElementChild; n; n = n.nextElementSibling) {
    if (n.localName === localName) out.push(n);
  }
  return out;
}

function parseXml(xmlText) {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.querySelector('parsererror')) {
    throw new Error('Malformed XML inside Word document.');
  }
  return doc;
}

function resolveDocxTarget(target) {
  const clean = String(target || '').replace(/\\/g, '/');
  if (clean.startsWith('/')) return normalizeZipPath(clean);
  if (clean.startsWith('word/')) return normalizeZipPath(clean);
  const joined = `word/${clean}`;
  const parts = joined.split('/');
  const out = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

function boolProp(parent, name) {
  const el = firstChildByLocal(parent, name);
  if (!el) return false;
  const val = getAttr(el, 'val', W_NS);
  if (val === '0' || val === 'false' || val === 'none') return false;
  return true;
}

export async function parseDocx(file) {
  // Detect legacy binary OLE2 .doc format
  if (file.size >= 4) {
    const sig = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    if (sig[0] === 0xd0 && sig[1] === 0xcf && sig[2] === 0x11 && sig[3] === 0xe0) {
      throw new Error(
        'Legacy Word 97-2003 (.doc) binary format detected. Please re-save it as modern Word (.docx) or PDF and open it again.',
      );
    }
  }

  const zip = await openZip(file);
  const docEntry = zip.getEntry('word/document.xml');
  if (!docEntry) {
    throw new Error('Invalid .docx file: word/document.xml is missing.');
  }

  const blobUrls = [];
  const rels = new Map();
  const relsEntry = zip.getEntry('word/_rels/document.xml.rels');
  if (relsEntry) {
    try {
      const relDoc = parseXml(await zip.extractText(relsEntry));
      for (const el of relDoc.getElementsByTagName('Relationship')) {
        const id = el.getAttribute('Id');
        const target = el.getAttribute('Target');
        const mode = el.getAttribute('TargetMode');
        if (id && target) {
          rels.set(id, { target, external: mode === 'External' });
        }
      }
    } catch {
      // Optional rels fallback
    }
  }

  // Parse styles for heading level detection
  const styleHeadingLevel = new Map();
  const stylesEntry = zip.getEntry('word/styles.xml');
  if (stylesEntry) {
    try {
      const styleDoc = parseXml(await zip.extractText(stylesEntry));
      for (const styleEl of styleDoc.getElementsByTagNameNS('*', 'style')) {
        const styleId = getAttr(styleEl, 'styleId', W_NS);
        if (!styleId) continue;
        const nameEl = firstChildByLocal(styleEl, 'name');
        const nameVal = getAttr(nameEl, 'val', W_NS) || '';
        const pPr = firstChildByLocal(styleEl, 'pPr');
        const outlineEl = firstChildByLocal(pPr, 'outlineLvl');
        if (outlineEl) {
          const lvl = Number(getAttr(outlineEl, 'val', W_NS));
          if (lvl >= 0 && lvl <= 5) {
            styleHeadingLevel.set(styleId, lvl + 1);
            continue;
          }
        }
        const m = nameVal.match(/^heading\s*(\d)/i) || styleId.match(/^Heading(\d)/i);
        if (m) {
          styleHeadingLevel.set(styleId, Math.min(6, Math.max(1, Number(m[1]))));
        } else if (/^title$/i.test(nameVal) || /^title$/i.test(styleId)) {
          styleHeadingLevel.set(styleId, 1);
        } else if (/^subtitle$/i.test(nameVal) || /^subtitle$/i.test(styleId)) {
          styleHeadingLevel.set(styleId, 2);
        }
      }
    } catch {
      // Optional styles
    }
  }

  // Parse numbering definitions to distinguish ordered vs bullet lists
  const abstractNumOrdered = new Map();
  const numIdToAbstract = new Map();
  const numEntry = zip.getEntry('word/numbering.xml');
  if (numEntry) {
    try {
      const numDoc = parseXml(await zip.extractText(numEntry));
      for (const ab of numDoc.getElementsByTagNameNS('*', 'abstractNum')) {
        const abId = getAttr(ab, 'abstractNumId', W_NS);
        const lvl = firstChildByLocal(ab, 'lvl');
        const numFmt = firstChildByLocal(lvl, 'numFmt');
        const fmtVal = getAttr(numFmt, 'val', W_NS) || 'bullet';
        abstractNumOrdered.set(abId, fmtVal !== 'bullet' && fmtVal !== 'none');
      }
      for (const num of numDoc.getElementsByTagNameNS('*', 'num')) {
        const numId = getAttr(num, 'numId', W_NS);
        const abRef = firstChildByLocal(num, 'abstractNumId');
        const abId = getAttr(abRef, 'val', W_NS);
        if (numId && abId) numIdToAbstract.set(numId, abId);
      }
    } catch {
      // Optional numbering
    }
  }

  const imageUrlByRelId = new Map();
  async function getImageUrlForRel(relId) {
    if (!relId) return null;
    if (imageUrlByRelId.has(relId)) return imageUrlByRelId.get(relId);
    const rel = rels.get(relId);
    if (!rel || rel.external) return null;
    const entryPath = resolveDocxTarget(rel.target);
    const entry = zip.getEntry(entryPath);
    if (!entry) return null;
    const blob = await zip.extractBlob(entry, guessMimeType(entry.name));
    const url = URL.createObjectURL(blob);
    blobUrls.push(url);
    imageUrlByRelId.set(relId, url);
    return url;
  }

  function isMonoFont(rPr) {
    const rf = firstChildByLocal(rPr, 'rFonts');
    if (!rf) return false;
    const face = (
      getAttr(rf, 'ascii', W_NS) ||
      getAttr(rf, 'hAnsi', W_NS) ||
      ''
    ).toLowerCase();
    return /mono|courier|consolas|menlo|fira code|source code/.test(face);
  }

  async function renderRunContent(runEl) {
    const rPr = firstChildByLocal(runEl, 'rPr');
    let inner = '';

    for (let n = runEl.firstElementChild; n; n = n.nextElementSibling) {
      if (n.localName === 't') {
        inner += escapeHtml(n.textContent || '');
      } else if (n.localName === 'tab') {
        inner += '&emsp;';
      } else if (n.localName === 'br') {
        const type = getAttr(n, 'type', W_NS);
        if (type === 'page') {
          inner += '<div class="explicit-page-break"></div>';
        } else {
          inner += '<br>';
        }
      } else if (n.localName === 'drawing' || n.localName === 'pict') {
        const blips = n.getElementsByTagNameNS('*', 'blip');
        for (const blip of blips) {
          const embedId = blip.getAttributeNS(R_NS, 'embed') || blip.getAttribute('r:embed') || blip.getAttributeNS(A_NS, 'embed');
          const url = await getImageUrlForRel(embedId);
          if (url) {
            inner += `<figure class="doc-figure"><img class="doc-img" src="${url}" alt="Document image" loading="eager"></figure>`;
          }
        }
        const imgDatas = n.getElementsByTagNameNS('*', 'imagedata');
        for (const im of imgDatas) {
          const relId = im.getAttributeNS(R_NS, 'id') || im.getAttribute('r:id');
          const url = await getImageUrlForRel(relId);
          if (url) {
            inner += `<figure class="doc-figure"><img class="doc-img" src="${url}" alt="Document image" loading="eager"></figure>`;
          }
        }
      }
    }

    if (!inner || !rPr) return inner;
    // Don't wrap standalone figures in inline formatting tags
    if (inner.includes('<figure class="doc-figure">') && inner.replace(/<figure[\s\S]*?<\/figure>/g, '').trim() === '') {
      return inner;
    }

    if (boolProp(rPr, 'b')) inner = `<strong>${inner}</strong>`;
    if (boolProp(rPr, 'i')) inner = `<em>${inner}</em>`;
    if (boolProp(rPr, 'u')) inner = `<u>${inner}</u>`;
    if (boolProp(rPr, 'strike')) inner = `<s>${inner}</s>`;
    if (isMonoFont(rPr)) inner = `<code>${inner}</code>`;
    const va = firstChildByLocal(rPr, 'vertAlign');
    const vaVal = getAttr(va, 'val', W_NS);
    if (vaVal === 'superscript') inner = `<sup>${inner}</sup>`;
    if (vaVal === 'subscript') inner = `<sub>${inner}</sub>`;
    return inner;
  }

  async function renderParagraphChildren(pEl) {
    let html = '';
    for (let n = pEl.firstElementChild; n; n = n.nextElementSibling) {
      if (n.localName === 'r') {
        html += await renderRunContent(n);
      } else if (n.localName === 'hyperlink') {
        const relId = n.getAttributeNS(R_NS, 'id') || n.getAttribute('r:id');
        const anchor = getAttr(n, 'anchor', W_NS);
        let linkInner = '';
        for (const r of childrenByLocal(n, 'r')) {
          linkInner += await renderRunContent(r);
        }
        if (relId && rels.has(relId) && rels.get(relId).external) {
          const href = rels.get(relId).target;
          if (/^https?:|^mailto:/i.test(href)) {
            html += `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${linkInner}</a>`;
          } else {
            html += linkInner;
          }
        } else if (anchor) {
          html += `<a href="#${escapeHtml(anchor)}">${linkInner}</a>`;
        } else {
          html += linkInner;
        }
      } else if (n.localName === 'ins') {
        for (const r of childrenByLocal(n, 'r')) {
          html += await renderRunContent(r);
        }
      } else if (n.localName === 'sdt') {
        const content = firstChildByLocal(n, 'sdtContent');
        if (content) {
          for (const r of childrenByLocal(content, 'r')) {
            html += await renderRunContent(r);
          }
        }
      }
    }
    return html;
  }

  const toc = [];
  let tocCounter = 0;

  function detectHeadingLevel(pPr) {
    if (!pPr) return 0;
    const pStyle = firstChildByLocal(pPr, 'pStyle');
    const styleId = getAttr(pStyle, 'val', W_NS);
    if (styleId) {
      if (styleHeadingLevel.has(styleId)) return styleHeadingLevel.get(styleId);
      const m = styleId.match(/^Heading(\d)/i) || styleId.match(/^h(\d)$/i);
      if (m) return Math.min(6, Math.max(1, Number(m[1])));
      if (/^title$/i.test(styleId)) return 1;
      if (/^subtitle$/i.test(styleId)) return 2;
    }
    const outline = firstChildByLocal(pPr, 'outlineLvl');
    if (outline) {
      const v = Number(getAttr(outline, 'val', W_NS));
      if (v >= 0 && v <= 5) return v + 1;
    }
    return 0;
  }

  async function renderTable(tblEl) {
    const rows = childrenByLocal(tblEl, 'tr');
    if (!rows.length) return '';
    let html = '<div class="doc-table-wrap"><table class="doc-table"><tbody>';
    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
      const row = rows[rIdx];
      html += '<tr>';
      const cells = childrenByLocal(row, 'tc');
      for (const cell of cells) {
        const tcPr = firstChildByLocal(cell, 'tcPr');
        const gridSpanEl = firstChildByLocal(tcPr, 'gridSpan');
        const span = gridSpanEl ? Number(getAttr(gridSpanEl, 'val', W_NS)) : 1;
        const tag = rIdx === 0 ? 'th' : 'td';
        const attr = span > 1 ? ` colspan="${span}"` : '';
        let cellHtml = '';
        for (const p of childrenByLocal(cell, 'p')) {
          const content = await renderParagraphChildren(p);
          if (content.trim()) cellHtml += `<p>${content}</p>`;
        }
        html += `<${tag}${attr}>${cellHtml || '&nbsp;'}</${tag}>`;
      }
      html += '</tr>';
    }
    html += '</tbody></table></div>';
    return html;
  }

  const mainDoc = parseXml(await zip.extractText(docEntry));
  const body = mainDoc.getElementsByTagNameNS('*', 'body')[0];
  if (!body) {
    throw new Error('Invalid .docx file: document body is empty.');
  }

  const chunks = [];
  let openListTag = null;

  function closeOpenList() {
    if (openListTag) {
      chunks.push(`</${openListTag}>`);
      openListTag = null;
    }
  }

  async function processContainer(container) {
    for (let node = container.firstElementChild; node; node = node.nextElementSibling) {
      if (node.localName === 'p') {
        const pPr = firstChildByLocal(node, 'pPr');
        const headingLevel = detectHeadingLevel(pPr);
        const numPr = firstChildByLocal(pPr, 'numPr');
        const rawHtml = await renderParagraphChildren(node);
        const plainText = rawHtml.replace(/<[^>]+>/g, '').trim();
        const hasFigure = rawHtml.includes('<figure class="doc-figure">');
        const hasBreak = rawHtml.includes('explicit-page-break');

        if (!plainText && !hasFigure && !hasBreak) {
          closeOpenList();
          continue;
        }

        if (numPr && !headingLevel) {
          const numIdEl = firstChildByLocal(numPr, 'numId');
          const numId = getAttr(numIdEl, 'val', W_NS);
          const abId = numIdToAbstract.get(numId);
          const ordered = Boolean(abstractNumOrdered.get(abId));
          const listTag = ordered ? 'ol' : 'ul';
          if (openListTag !== listTag) {
            closeOpenList();
            chunks.push(`<${listTag}>`);
            openListTag = listTag;
          }
          chunks.push(`<li>${rawHtml}</li>`);
          continue;
        }

        closeOpenList();

        if (headingLevel > 0 && plainText) {
          const id = `docx-toc-${++tocCounter}`;
          toc.push({ title: plainText, anchorId: id, level: headingLevel - 1 });
          chunks.push(`<h${headingLevel} id="${id}">${rawHtml}</h${headingLevel}>`);
        } else if (hasFigure && !plainText) {
          chunks.push(rawHtml);
        } else if (hasBreak && !plainText) {
          chunks.push(rawHtml);
        } else {
          chunks.push(`<p>${rawHtml}</p>`);
        }
      } else if (node.localName === 'tbl') {
        closeOpenList();
        chunks.push(await renderTable(node));
      } else if (node.localName === 'sdt') {
        const content = firstChildByLocal(node, 'sdtContent');
        if (content) await processContainer(content);
      }
    }
  }

  await processContainer(body);
  closeOpenList();

  return {
    type: 'reflow',
    kind: 'docx',
    title: file.name,
    html: `<article class="doc-article">${chunks.join('\n')}</article>`,
    toc,
    destroy() {
      for (const u of blobUrls) URL.revokeObjectURL(u);
      blobUrls.length = 0;
    },
  };
}

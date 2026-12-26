function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatInlineMarkdown(escapedLine) {
  let s = escapedLine;
  // Inline code (protect before bold/italic)
  const codes = [];
  s = s.replace(/`([^`]+)`/g, (_, code) => {
    const idx = codes.push(`<code>${code}</code>`) - 1;
    return `\u0000CODE${idx}\u0000`;
  });
  // Images ![alt](url)
  s = s.replace(/!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, '<figure class="doc-figure"><img class="doc-img" src="$2" alt="$1"></figure>');
  // Links [text](url)
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  // Bold + italic
  s = s.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  s = s.replace(/(^|\s)_([^_\n]+)_(?=\s|$|[.,!?;:])/g, '$1<em>$2</em>');
  s = s.replace(/~~([^~]+)~~/g, '<s>$1</s>');

  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codes[Number(idx)]);
  return s;
}

export async function parseTextFile(file) {
  const raw = await file.text();
  const isMarkdown = /\.(md|markdown)$/i.test(file.name);
  const toc = [];
  let tocCounter = 0;

  if (!isMarkdown) {
    const blocks = raw.replace(/\r\n/g, '\n').split(/\n{2,}/);
    const parts = [];
    for (const block of blocks) {
      const trimmed = block.trim();
      if (!trimmed) continue;
      if (/^(chapter|part|book|section)\s+[\dIVXLCDM]+/i.test(trimmed) && trimmed.length < 100) {
        const id = `txt-toc-${++tocCounter}`;
        toc.push({ title: trimmed.split('\n')[0], anchorId: id, level: 0 });
        parts.push(`<h2 id="${id}">${escapeHtml(trimmed).replace(/\n/g, '<br>')}</h2>`);
      } else {
        parts.push(`<p>${escapeHtml(trimmed).replace(/\n/g, '<br>')}</p>`);
      }
    }
    return {
      type: 'reflow',
      kind: 'txt',
      title: file.name,
      html: `<article class="doc-article">${parts.join('\n')}</article>`,
      toc,
      destroy() {},
    };
  }

  // Lightweight safe Markdown parser (escapes raw HTML first)
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let i = 0;
  let listTag = null;

  function closeList() {
    if (listTag) {
      out.push(`</${listTag}>`);
      listTag = null;
    }
  }

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    const fence = line.match(/^```(\w*)\s*$/);
    if (fence) {
      closeList();
      const codeLines = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      i++; // skip closing fence
      out.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
      continue;
    }

    // Blank line
    if (!line.trim()) {
      closeList();
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line.trim())) {
      closeList();
      out.push('<hr>');
      i++;
      continue;
    }

    // Heading
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      closeList();
      const level = heading[1].length;
      const text = heading[2].trim();
      const id = `md-toc-${++tocCounter}`;
      toc.push({ title: text, anchorId: id, level: level - 1 });
      out.push(`<h${level} id="${id}">${formatInlineMarkdown(escapeHtml(text))}</h${level}>`);
      i++;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      closeList();
      const qLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        qLines.push(formatInlineMarkdown(escapeHtml(lines[i].replace(/^>\s?/, ''))));
        i++;
      }
      out.push(`<blockquote><p>${qLines.join('<br>')}</p></blockquote>`);
      continue;
    }

    // GFM Table
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])
    ) {
      closeList();
      const splitRow = (r) =>
        r
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => formatInlineMarkdown(escapeHtml(c.trim())));
      const headCells = splitRow(line);
      i += 2;
      let tHtml = '<div class="doc-table-wrap"><table class="doc-table"><thead><tr>';
      tHtml += headCells.map((c) => `<th>${c}</th>`).join('');
      tHtml += '</tr></thead><tbody>';
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        const cells = splitRow(lines[i]);
        tHtml += '<tr>' + cells.map((c) => `<td>${c}</td>`).join('') + '</tr>';
        i++;
      }
      tHtml += '</tbody></table></div>';
      out.push(tHtml);
      continue;
    }

    // Unordered list
    const ul = line.match(/^\s*[-*+]\s+(.+)$/);
    if (ul) {
      if (listTag !== 'ul') {
        closeList();
        out.push('<ul>');
        listTag = 'ul';
      }
      out.push(`<li>${formatInlineMarkdown(escapeHtml(ul[1]))}</li>`);
      i++;
      continue;
    }

    // Ordered list
    const ol = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (ol) {
      if (listTag !== 'ol') {
        closeList();
        out.push('<ol>');
        listTag = 'ol';
      }
      out.push(`<li>${formatInlineMarkdown(escapeHtml(ol[1]))}</li>`);
      i++;
      continue;
    }

    // Paragraph
    closeList();
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,6}\s|```|>\s?|[-*+]\s|\d+[.)]\s|---|\*\*\*)/.test(lines[i])
    ) {
      pLines.push(formatInlineMarkdown(escapeHtml(lines[i].trim())));
      i++;
    }
    out.push(`<p>${pLines.join('<br>')}</p>`);
  }
  closeList();

  return {
    type: 'reflow',
    kind: 'md',
    title: file.name,
    html: `<article class="doc-article">${out.join('\n')}</article>`,
    toc,
    destroy() {},
  };
}

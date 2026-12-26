import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, deflateRawSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const outDir = join(__dirname, '..', 'public', 'samples');

// --- CRC32 helper (shared for PNG and ZIP) ---
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// --- Minimal PNG generator ---
function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function makePng(width, height, painter) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 2; // RGB
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = painter(x, y, width, height);
      const off = y * (stride + 1) + 1 + x * 3;
      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
    }
  }
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- Minimal ZIP writer (supports store method=0 and deflate method=8) ---
function createZip(files) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const rawData = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8');
    const method = f.store ? 0 : 8;
    const compData = method === 0 ? rawData : deflateRawSync(rawData, { level: 6 });
    const crc = crc32(rawData);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compData.length, 18);
    lfh.writeUInt32LE(rawData.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, compData);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compData.length, 20);
    cd.writeUInt32LE(rawData.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);

    cdParts.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + compData.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

// --- 1. Sample PDF (Portrait + Landscape Spread + Portrait) ---
function buildPdf(pages) {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length; // 1-based
  };

  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  const fontRegId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pagesPlaceholderIdx = addObj('') - 1;

  const pageIds = [];
  for (const p of pages) {
    const stream = p.content;
    const contentId = addObj(
      `<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream`,
    );
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesPlaceholderIdx + 1} 0 R /MediaBox [0 0 ${p.w} ${p.h}] ` +
        `/Resources << /Font << /F1 ${fontId} 0 R /F2 ${fontRegId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    pageIds.push(pageId);
  }

  objects[pagesPlaceholderIdx] =
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesPlaceholderIdx + 1} 0 R >>`);

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

function generateSamplePdf() {
  const p1 = {
    w: 600,
    h: 840,
    content: [
      '0.98 0.97 0.94 rg 0 0 600 840 re f',
      '0.12 0.16 0.23 RG 3 w 32 32 536 776 re S',
      '0.96 0.62 0.04 rg 32 690 536 118 re f',
      '0.06 0.09 0.16 rg',
      'BT /F1 26 Tf 56 750 Td (LEAFREAD SAMPLE BOOK) Tj ET',
      'BT /F2 15 Tf 56 720 Td (Portrait Cover - Page 1 of 3 source pages) Tj ET',
      '0.12 0.16 0.23 rg',
      'BT /F1 18 Tf 56 610 Td (What This Sample Tests:) Tj ET',
      'BT /F2 14 Tf 56 575 Td (1. 1-Page Book mode with Left / Right tap navigation) Tj ET',
      'BT /F2 14 Tf 56 545 Td (2. Automatic Landscape Spread Splitting on Page 2) Tj ET',
      'BT /F2 14 Tf 56 515 Td (   Source Page 2 is 1200 x 800 wide -> splits into 2 halves!) Tj ET',
      'BT /F2 14 Tf 56 485 Td (3. 2-Page Spread, Webtoon Strip, and Fit-Width modes) Tj ET',
      'BT /F2 14 Tf 56 455 Td (4. Right-to-Left Manga order for split halves & taps) Tj ET',
      '0.45 0.5 0.58 rg',
      'BT /F2 13 Tf 56 120 Td (Click or tap the RIGHT side of the screen to turn the page.) Tj ET',
      'BT /F1 13 Tf 255 64 Td (- PAGE 1 -) Tj ET',
    ].join('\n'),
  };

  const p2 = {
    w: 1200,
    h: 800,
    content: [
      // Left half background (cool blue tint)
      '0.88 0.94 0.99 rg 0 0 600 800 re f',
      // Right half background (warm amber tint)
      '0.99 0.93 0.84 rg 600 0 600 800 re f',
      // Borders for each half
      '0.11 0.31 0.58 RG 4 w 24 24 552 752 re S',
      '0.71 0.33 0.04 RG 4 w 624 24 552 752 re S',
      // Center fold line
      '0.2 0.2 0.2 RG 2 w [8 8] 0 d 600 0 m 600 800 l S [] 0 d',
      // Left half text
      '0.07 0.22 0.44 rg',
      'BT /F1 30 Tf 72 670 Td (SPREAD LEFT PAGE) Tj ET',
      'BT /F1 22 Tf 72 625 Td ((HALF A - LEFT SIDE)) Tj ET',
      'BT /F2 16 Tf 72 520 Td (Original PDF page size: 1200 x 800) Tj ET',
      'BT /F2 16 Tf 72 485 Td (Aspect ratio: 1.50 >= 1.20 threshold) Tj ET',
      'BT /F2 16 Tf 72 430 Td (In Western LTR mode, this LEFT half) Tj ET',
      'BT /F2 16 Tf 72 400 Td (appears first as a single book page.) Tj ET',
      'BT /F1 15 Tf 200 72 Td (- SPREAD 2L -) Tj ET',
      // Right half text
      '0.55 0.22 0.04 rg',
      'BT /F1 30 Tf 672 670 Td (SPREAD RIGHT PAGE) Tj ET',
      'BT /F1 22 Tf 672 625 Td ((HALF B - RIGHT SIDE)) Tj ET',
      'BT /F2 16 Tf 672 520 Td (This RIGHT half is rendered directly) Tj ET',
      'BT /F2 16 Tf 672 485 Td (from the same PDF page with zero copy.) Tj ET',
      'BT /F2 16 Tf 672 430 Td (Switch direction to RTL (Manga) to) Tj ET',
      'BT /F2 16 Tf 672 400 Td (read THIS right half before the left!) Tj ET',
      'BT /F1 15 Tf 800 72 Td (- SPREAD 2R -) Tj ET',
    ].join('\n'),
  };

  const p3 = {
    w: 600,
    h: 840,
    content: [
      '0.95 0.98 0.95 rg 0 0 600 840 re f',
      '0.08 0.35 0.22 RG 3 w 32 32 536 776 re S',
      '0.06 0.48 0.31 rg 32 690 536 118 re f',
      '1 1 1 rg',
      'BT /F1 26 Tf 56 750 Td (FINAL PORTRAIT PAGE) Tj ET',
      'BT /F2 15 Tf 56 720 Td (Source Page 3 - Virtual Page 4 of 4) Tj ET',
      '0.08 0.24 0.16 rg',
      'BT /F1 20 Tf 56 590 Td (End of Sample PDF) Tj ET',
      'BT /F2 15 Tf 56 540 Td (Notice how 3 source PDF pages expanded) Tj ET',
      'BT /F2 15 Tf 56 512 Td (seamlessly into 4 virtual portrait pages.) Tj ET',
      'BT /F2 15 Tf 56 460 Td (Try toggling "Split: Off" in the top bar) Tj ET',
      'BT /F2 15 Tf 56 432 Td (to see the full wide landscape spread!) Tj ET',
      'BT /F1 13 Tf 255 64 Td (- PAGE 3 -) Tj ET',
    ].join('\n'),
  };

  return buildPdf([p1, p2, p3]);
}

// --- 2. Sample Wide Image Helper ---
function makeSpreadPng(w, h) {
  return makePng(w, h, (x, y) => {
    const isLeft = x < w / 2;
    const isBorder = x < 18 || x >= w - 18 || y < 18 || y >= h - 18;
    const isCenter = Math.abs(x - w / 2) < 6;
    if (isCenter) return [30, 41, 59];
    if (isBorder) return isLeft ? [30, 64, 175] : [180, 83, 9];
    // Subtle grid stripes to make left/right crop halves unmistakably distinct
    const stripe = ((x + y) % 60) < 12;
    if (isLeft) {
      return stripe ? [191, 219, 254] : [219, 234, 254];
    }
    return stripe ? [253, 230, 138] : [254, 243, 199];
  });
}

function makePortraitPng(w, h, baseRgb, accentRgb) {
  return makePng(w, h, (x, y) => {
    const border = x < 20 || x >= w - 20 || y < 20 || y >= h - 20;
    if (border) return accentRgb;
    if (y > 80 && y < 190 && x > 50 && x < w - 50) return accentRgb;
    const band = (y % 90) < 16;
    return band
      ? [Math.max(0, baseRgb[0] - 16), Math.max(0, baseRgb[1] - 16), Math.max(0, baseRgb[2] - 16)]
      : baseRgb;
  });
}

// --- 3. Sample Word .docx ---
function generateSampleDocx() {
  const widePng = makeSpreadPng(960, 540);
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/wide-diagram.png"/>
</Relationships>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
</w:styles>`;

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>LeafRead Word (.docx) Sample</w:t></w:r></w:p>
    <w:p><w:r><w:t>This document is parsed </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>100% offline</w:t></w:r><w:r><w:t> with a tiny native XML reader using </w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>zero heavy libraries</w:t></w:r><w:r><w:t>.</w:t></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Wide Embedded Landscape Image</w:t></w:r></w:p>
    <w:p><w:r><w:t>Below is a 960 x 540 wide landscape diagram (blue left half, amber right half). When Landscape Page Split is enabled, LeafRead splits it into two portrait cards read one at a time.</w:t></w:r></w:p>
    <w:p><w:r><w:drawing><a:blip r:embed="rIdImg1"/></w:drawing></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Reading Formats Table</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Mode</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Best For</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>1-Page Book</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Focused book reading on mobile and desktop</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>2-Page Spread</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Open book view on wide screens</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Webtoon Strip</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Continuous vertical scrolling</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Chapter Two - Closing Notes</w:t></w:r></w:p>
    <w:p><w:r><w:t>Switch between Serif, Sans, and Mono fonts inside the Settings drawer, or adjust font size, line spacing, and night/sepia reading themes without losing your reading position.</w:t></w:r></w:p>
    <w:p><w:r><w:t>All embedded images are converted into temporary blob URLs and revoked automatically when you close the document so RAM stays ultra slim.</w:t></w:r></w:p>
  </w:body>
</w:document>`;

  return createZip([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'word/document.xml', data: documentXml },
    { name: 'word/_rels/document.xml.rels', data: docRels },
    { name: 'word/styles.xml', data: stylesXml },
    { name: 'word/media/wide-diagram.png', data: widePng, store: true },
  ]);
}

// --- 4. Sample EPUB 3 ---
function generateSampleEpub() {
  const spreadPng = makeSpreadPng(1000, 560);
  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

  const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:leafread-sample-epub-1</dc:identifier>
    <dc:title>The Lightweight Reader</dc:title>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="img1" href="spread.png" media-type="image/png"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`;

  const navXhtml = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Contents</title></head>
<body>
  <nav epub:type="toc">
    <ol>
      <li><a href="ch1.xhtml">Chapter 1: Minimalist Reading</a></li>
      <li><a href="ch2.xhtml">Chapter 2: Wide Illustrations</a></li>
    </ol>
  </nav>
</body>
</html>`;

  const ch1 = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Chapter 1</title></head>
<body>
  <h1>Chapter 1: Minimalist Reading</h1>
  <p>Welcome to <strong>The Lightweight Reader</strong>, a sample EPUB 3 book bundled with LeafRead.</p>
  <p>Great reading apps should disappear into the background. Pages turn cleanly when you tap the left or right edge, typography scales cleanly across phones and desktops, and memory stays minimal even on huge books.</p>
  <blockquote><p>Reading on a screen feels effortless when nothing fights for your attention.</p></blockquote>
  <p>Open the <em>Contents</em> button in the top bar to jump straight between chapters, or try switching between 1-Page Book, 2-Page Spread, and Webtoon Strip modes.</p>
</body>
</html>`;

  const ch2 = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Chapter 2</title></head>
<body>
  <h1>Chapter 2: Wide Illustrations</h1>
  <p>This chapter includes a wide landscape illustration (1000 x 560). In book mode with Landscape Split active, each half is presented one at a time.</p>
  <p><img src="spread.png" alt="Wide landscape illustration"/></p>
  <p>Try toggling Split: Off in the top toolbar to view the entire illustration unsplit, or switch to RTL (Manga) mode to read the amber right half before the blue left half.</p>
</body>
</html>`;

  return createZip([
    { name: 'mimetype', data: 'application/epub+zip', store: true },
    { name: 'META-INF/container.xml', data: containerXml },
    { name: 'OEBPS/content.opf', data: contentOpf },
    { name: 'OEBPS/nav.xhtml', data: navXhtml },
    { name: 'OEBPS/ch1.xhtml', data: ch1 },
    { name: 'OEBPS/ch2.xhtml', data: ch2 },
    { name: 'OEBPS/spread.png', data: spreadPng, store: true },
  ]);
}

// --- 5. Sample Comic .cbz ---
function generateSampleCbz() {
  const cover = makePortraitPng(600, 850, [241, 245, 249], [30, 41, 59]);
  const spread = makeSpreadPng(1200, 800);
  const finale = makePortraitPng(600, 850, [236, 253, 245], [6, 95, 70]);

  return createZip([
    { name: '01-cover.png', data: cover, store: true },
    { name: '02-double-spread.png', data: spread, store: true },
    { name: '03-finale.png', data: finale, store: true },
  ]);
}

// --- 6. Sample Markdown Notes ---
const sampleMarkdown = `# LeafRead Quick Reference

Welcome to **LeafRead**, an ultra-lightweight offline reader built for mobile and desktop.

## Supported Formats

| Format | Parser | Memory Strategy |
| --- | --- | --- |
| PDF (.pdf) | Vendored PDF.js (lazy-loaded) | Slice canvas rendering + zeroed teardown |
| Word (.docx) | Native XML parser | Zero-copy blob URLs for embedded media |
| EPUB (.epub) | Native OPF/NCX/Nav parser | Sanitized chapters + blob URL assets |
| Comic (.cbz) | Random-access ZIP reader | Streams 1 image at a time, 8-item LRU |
| Markdown / TXT | Built-in parser | Pure HTML + auto Table of Contents |

## Reading Modes & Shortcuts

- \`1\` -> **1-Page Book** (default)
- \`2\` -> **2-Page Spread** (open book)
- \`3\` -> **Webtoon Strip** (continuous vertical scroll)
- \`4\` -> **Fit-Width Page**
- \`S\` -> Cycle **Landscape Page Split** (\`Half\` / \`Auto Multi\` / \`Off\`)
- \`F\` -> Toggle Fullscreen
- \`H\` -> Show / Hide HUD

> Tip: On phones and tablets, tap the left or right third of the screen to turn pages, or tap the center to hide the toolbars.

\`\`\`text
Landscape Spread (1200 x 800, ratio 1.50 >= 1.20)
  -> Split Half (LTR): Left Half [p.2L], then Right Half [p.2R]
  -> Split Half (RTL): Right Half [p.2R], then Left Half [p.2L]
\`\`\`
`;

async function main() {
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, 'sample-book.pdf'), generateSamplePdf());
  await writeFile(join(outDir, 'sample-doc.docx'), generateSampleDocx());
  await writeFile(join(outDir, 'sample-ebook.epub'), generateSampleEpub());
  await writeFile(join(outDir, 'sample-comic.cbz'), generateSampleCbz());
  await writeFile(join(outDir, 'sample-notes.md'), sampleMarkdown, 'utf8');
  console.log('Generated 5 sample files in public/samples/');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

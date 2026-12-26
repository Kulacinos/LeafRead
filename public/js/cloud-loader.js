import { openZip } from './parsers/zip-reader.js';

const DRIVE_ID_RE = /^[a-zA-Z0-9_-]{25,55}$/;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|avif|bmp|svg)$/i;

/**
 * Normalize open Google Drive links, Google Docs/Slides links, Dropbox,
 * GitHub blob URLs, bare Drive file IDs, or direct HTTP(S) URLs.
 */
export function normalizeCloudUrl(rawInput) {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) {
    throw new Error('Please paste a Google Drive link or document URL.');
  }

  // Bare Google Drive file ID
  if (DRIVE_ID_RE.test(trimmed)) {
    return {
      directUrl: `https://drive.usercontent.google.com/download?id=${encodeURIComponent(trimmed)}&export=download&confirm=t`,
      provider: 'Google Drive',
      suggestedName: 'Drive-Document',
    };
  }

  const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url;
  try {
    url = new URL(withProtocol);
  } catch {
    throw new Error('Invalid URL. Paste a valid Google Drive or https:// link.');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Only http:// and https:// links are supported.');
  }

  const host = url.hostname.toLowerCase();

  // Google Drive share links
  if (host === 'drive.google.com' || host === 'www.drive.google.com') {
    const fileMatch = url.pathname.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
    const id = fileMatch?.[1] || url.searchParams.get('id');
    if (id) {
      return {
        directUrl: `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=t`,
        provider: 'Google Drive',
        suggestedName: 'Drive-Document',
      };
    }
  }

  // Google Drive usercontent download endpoint
  if (host === 'drive.usercontent.google.com') {
    const id = url.searchParams.get('id');
    if (id) {
      url.searchParams.set('export', 'download');
      url.searchParams.set('confirm', 't');
    }
    return {
      directUrl: url.toString(),
      provider: 'Google Drive',
      suggestedName: 'Drive-Document',
    };
  }

  // Google Docs -> export as PDF
  if (host === 'docs.google.com') {
    const docMatch = url.pathname.match(/\/document\/d\/([a-zA-Z0-9_-]+)/);
    if (docMatch?.[1]) {
      return {
        directUrl: `https://docs.google.com/document/d/${encodeURIComponent(docMatch[1])}/export?format=pdf`,
        provider: 'Google Docs',
        suggestedName: 'Google-Doc.pdf',
      };
    }
    const slideMatch = url.pathname.match(/\/presentation\/d\/([a-zA-Z0-9_-]+)/);
    if (slideMatch?.[1]) {
      return {
        directUrl: `https://docs.google.com/presentation/d/${encodeURIComponent(slideMatch[1])}/export/pdf`,
        provider: 'Google Slides',
        suggestedName: 'Google-Slides.pdf',
      };
    }
  }

  // Dropbox
  if (host === 'dropbox.com' || host === 'www.dropbox.com') {
    url.searchParams.set('dl', '1');
    return {
      directUrl: url.toString(),
      provider: 'Dropbox',
      suggestedName: extractBasename(url.pathname) || 'Dropbox-Document',
    };
  }

  // GitHub blob -> raw.githubusercontent.com
  if (host === 'github.com' || host === 'www.github.com') {
    const ghMatch = url.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/(.+)$/);
    if (ghMatch) {
      const rawUrl = `https://raw.githubusercontent.com/${ghMatch[1]}/${ghMatch[2]}/${ghMatch[3]}`;
      return {
        directUrl: rawUrl,
        provider: 'GitHub',
        suggestedName: extractBasename(ghMatch[3]) || 'GitHub-Document',
      };
    }
  }

  return {
    directUrl: url.toString(),
    provider: 'Cloud URL',
    suggestedName: extractBasename(url.pathname) || 'Cloud-Document',
  };
}

function extractBasename(pathname) {
  try {
    const seg = String(pathname || '').split('/').filter(Boolean).pop() || '';
    const decoded = decodeURIComponent(seg);
    return decoded && decoded !== 'download' && decoded !== 'uc' && decoded !== 'view'
      ? decoded
      : '';
  } catch {
    return '';
  }
}

export function parseContentDispositionFilename(header) {
  if (!header) return '';
  const utf8Match = header.match(/filename\*\s*=\s*UTF-8''([^;\r\n]+)/i);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim());
    } catch {
      return utf8Match[1].trim();
    }
  }
  const plainMatch = header.match(/filename\s*=\s*"([^"]+)"/i) || header.match(/filename\s*=\s*([^;\r\n]+)/i);
  if (plainMatch?.[1]) {
    return plainMatch[1].trim().replace(/^"+|"+$/g, '');
  }
  return '';
}

function parseTotalSizeFromHeaders(headers) {
  const cr = headers.get('content-range') || '';
  const crMatch = cr.match(/\/(\d+)\s*$/);
  if (crMatch?.[1]) return Number(crMatch[1]);
  const cl = headers.get('content-length');
  if (cl && /^\d+$/.test(cl.trim())) return Number(cl.trim());
  return 0;
}

export function detectFormatFromBytes(bytes, filename = '', contentType = '') {
  const len = bytes?.length || 0;

  // Magic bytes take priority over extensionless cloud responses
  if (len >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d) {
    return 'pdf';
  }
  if (len >= 4 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) {
    return 'doc';
  }
  if (len >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    return 'zip-container';
  }
  if (len >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image';
  }
  if (len >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image';
  }
  if (len >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image';
  }
  if (
    len >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image';
  }
  if (len >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'image';
  }

  // Extension check
  const lowerName = String(filename || '').toLowerCase();
  if (lowerName.endsWith('.pdf')) return 'pdf';
  if (lowerName.endsWith('.docx')) return 'docx';
  if (lowerName.endsWith('.doc')) return 'doc';
  if (lowerName.endsWith('.epub')) return 'epub';
  if (lowerName.endsWith('.cbz') || lowerName.endsWith('.zip')) return 'cbz';
  if (lowerName.endsWith('.md') || lowerName.endsWith('.markdown')) return 'md';
  if (lowerName.endsWith('.txt')) return 'txt';
  if (IMAGE_EXT_RE.test(lowerName)) return 'image';

  // Content-Type check
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('application/pdf')) return 'pdf';
  if (ct.includes('wordprocessingml')) return 'docx';
  if (ct.includes('application/epub+zip')) return 'epub';
  if (ct.includes('comicbook+zip')) return 'cbz';
  if (ct.startsWith('image/')) return 'image';
  if (ct.includes('text/markdown')) return 'md';
  if (ct.includes('text/plain')) return 'txt';

  return 'unknown';
}

function ensureExtension(filename, format) {
  const clean = String(filename || 'Cloud-Document').trim() || 'Cloud-Document';
  const extMap = {
    pdf: '.pdf',
    docx: '.docx',
    doc: '.doc',
    epub: '.epub',
    cbz: '.cbz',
    md: '.md',
    txt: '.txt',
  };
  const desired = extMap[format];
  if (!desired) return clean;
  if (clean.toLowerCase().endsWith(desired)) return clean;
  if (format === 'cbz' && clean.toLowerCase().endsWith('.zip')) return clean;
  if (format === 'md' && clean.toLowerCase().endsWith('.markdown')) return clean;
  return `${clean}${desired}`;
}

async function resolveZipFormat(blob) {
  try {
    const zip = await openZip(blob);
    if (zip.getEntry('word/document.xml')) return 'docx';
    if (zip.getEntry('META-INF/container.xml')) return 'epub';
    return 'cbz';
  } catch {
    return 'cbz';
  }
}

function resolveFilenameFromResponse(headers, fallbackName) {
  const xName = headers.get('x-leafread-filename');
  if (xName) {
    try {
      const decoded = decodeURIComponent(xName);
      if (decoded.trim()) return decoded.trim();
    } catch {
      if (xName.trim()) return xName.trim();
    }
  }
  const cdName = parseContentDispositionFilename(headers.get('content-disposition'));
  if (cdName) return cdName;
  return fallbackName || 'Cloud-Document';
}

async function finalizeMemoryBlob(blob, rawFilename, contentType, probeBytes, extra) {
  let format = detectFormatFromBytes(probeBytes, rawFilename, contentType);
  if (format === 'zip-container') {
    format = await resolveZipFormat(blob);
  }
  if (format === 'doc') {
    throw new Error(
      'Legacy Word 97-2003 (.doc) binary format detected. Please re-save it as modern Word (.docx) or PDF.',
    );
  }
  if (format === 'unknown') {
    throw new Error(
      'Could not recognize this cloud file format. Supported: PDF, DOCX, EPUB, CBZ, MD, TXT, and images. Make sure the Google Drive link is set to "Anyone with the link".',
    );
  }

  const finalName = ensureExtension(rawFilename, format);
  if (format === 'pdf') {
    return {
      kind: 'pdf-bytes',
      bytes: probeBytes.byteLength === blob.size ? probeBytes : new Uint8Array(await blob.arrayBuffer()),
      format: 'pdf',
      name: finalName,
      size: blob.size,
      ...extra,
    };
  }

  const file = new File([blob], finalName, { type: contentType || 'application/octet-stream' });
  return {
    kind: 'memory-file',
    file,
    format,
    name: finalName,
    size: blob.size,
    ...extra,
  };
}

/**
 * Open a Google Drive or direct cloud URL without saving to local device storage.
 * PDFs supporting Range requests stream in 64 KB chunks via PDF.js.
 */
export async function openCloudUrl(rawInput, { onProgress } = {}) {
  const norm = normalizeCloudUrl(rawInput);
  const proxyUrl = `./__leafread_proxy__?url=${encodeURIComponent(norm.directUrl)}`;

  if (onProgress) onProgress(`Connecting to ${norm.provider}...`);

  let activeStreamUrl = proxyUrl;
  let probeRes = await fetch(proxyUrl, {
    headers: { Range: 'bytes=0-2047' },
    cache: 'no-store',
  });

  // Fallback for pure static hosts (e.g. GitHub Pages without server.mjs / native APK proxy)
  if (probeRes.status === 404 && !probeRes.headers.get('x-leafread-proxy')) {
    activeStreamUrl = norm.directUrl;
    probeRes = await fetch(norm.directUrl, {
      headers: { Range: 'bytes=0-2047' },
      cache: 'no-store',
    });
  }

  if (!probeRes.ok && probeRes.status !== 206) {
    let message = `Could not access cloud file (HTTP ${probeRes.status}).`;
    try {
      const errText = (await probeRes.text()).trim();
      if (errText && errText.length < 300) message = errText;
    } catch {
      // Keep default HTTP message
    }
    throw new Error(message);
  }

  const contentType = probeRes.headers.get('content-type') || '';
  const rawName = resolveFilenameFromResponse(probeRes.headers, norm.suggestedName);
  const totalSize = parseTotalSizeFromHeaders(probeRes.headers);
  const meta = { cloudUrl: rawInput.trim(), provider: norm.provider };

  // Case A: Upstream supports Range (206 Partial Content) -> only 2 KB downloaded so far!
  if (probeRes.status === 206) {
    const probeBytes = new Uint8Array(await probeRes.arrayBuffer());
    const format = detectFormatFromBytes(probeBytes, rawName, contentType);

    if (format === 'pdf') {
      return {
        kind: 'pdf-stream',
        url: activeStreamUrl,
        format: 'pdf',
        name: ensureExtension(rawName, 'pdf'),
        size: totalSize,
        ...meta,
      };
    }

    if (format === 'doc') {
      throw new Error(
        'Legacy Word 97-2003 (.doc) binary format detected. Please re-save it as modern Word (.docx) or PDF.',
      );
    }

    if (onProgress) onProgress(`Streaming ${rawName} into memory...`);
    const fullRes = await fetch(activeStreamUrl, { cache: 'no-store' });
    if (!fullRes.ok) {
      throw new Error(`Failed to stream cloud file (HTTP ${fullRes.status}).`);
    }
    const blob = await fullRes.blob();
    return finalizeMemoryBlob(blob, rawName, fullRes.headers.get('content-type') || contentType, probeBytes, meta);
  }

  // Case B: Upstream ignored Range and returned 200 -> consume body ONCE (no double download)
  if (onProgress) onProgress(`Reading ${rawName} in memory...`);
  const fullBytes = new Uint8Array(await probeRes.arrayBuffer());
  const blob = new Blob([fullBytes], { type: contentType || 'application/octet-stream' });
  return finalizeMemoryBlob(blob, rawName, contentType, fullBytes, meta);
}

/**
 * Check if the native Android app received a Google Drive / file-manager
 * "Open with -> LeafRead" content:// URI intent. Zero bytes copied to local storage.
 */
export async function checkAndroidIntentStream() {
  try {
    const res = await fetch('./__leafread_intent_meta__', { cache: 'no-store' });
    if (!res.ok) return null;
    const meta = await res.json();
    if (!meta?.hasFile || !meta.id) return null;

    const name = meta.name || 'Shared-Document';
    const size = Number(meta.size) || 0;
    const mimeType = meta.mimeType || '';
    const streamUrl = `./__leafread_intent_stream__?id=${encodeURIComponent(meta.id)}`;

    if (mimeType === 'application/pdf' || name.toLowerCase().endsWith('.pdf')) {
      return {
        kind: 'pdf-stream',
        id: meta.id,
        url: streamUrl,
        format: 'pdf',
        name: ensureExtension(name, 'pdf'),
        size,
        isIntent: true,
      };
    }

    const fileRes = await fetch(streamUrl, { cache: 'no-store' });
    if (!fileRes.ok) {
      throw new Error(`Could not stream shared file (HTTP ${fileRes.status}).`);
    }
    const blob = await fileRes.blob();
    const headBytes = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
    return finalizeMemoryBlob(blob, name, mimeType || blob.type, headBytes, {
      id: meta.id,
      isIntent: true,
    });
  } catch {
    return null;
  }
}

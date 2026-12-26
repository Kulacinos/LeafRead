/**
 * Random-access ZIP reader using Blob.slice() so even 500 MB CBZ/EPUB/DOCX
 * archives only load their Central Directory into memory and decompress
 * one entry at a time.
 */

const textDecoder = new TextDecoder('utf-8');
let fflateModulePromise = null;

async function getFflate() {
  if (!fflateModulePromise) {
    fflateModulePromise = import('../../vendor/fflate.js');
  }
  return fflateModulePromise;
}

export function normalizeZipPath(path) {
  return String(path || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

function readU64LE(view, offset) {
  const lo = view.getUint32(offset, true);
  const hi = view.getUint32(offset + 4, true);
  return hi * 0x100000000 + lo;
}

function parseZip64Extra(cdBytes, extraStart, extraLen, fields) {
  const view = new DataView(cdBytes.buffer, cdBytes.byteOffset + extraStart, extraLen);
  let p = 0;
  while (p + 4 <= extraLen) {
    const headerId = view.getUint16(p, true);
    const dataSize = view.getUint16(p + 2, true);
    p += 4;
    if (headerId === 0x0001 && p + dataSize <= extraLen) {
      let q = p;
      if (fields.uncompressedSize === 0xffffffff && q + 8 <= p + dataSize) {
        fields.uncompressedSize = readU64LE(view, q);
        q += 8;
      }
      if (fields.compressedSize === 0xffffffff && q + 8 <= p + dataSize) {
        fields.compressedSize = readU64LE(view, q);
        q += 8;
      }
      if (fields.localOffset === 0xffffffff && q + 8 <= p + dataSize) {
        fields.localOffset = readU64LE(view, q);
        q += 8;
      }
      break;
    }
    p += dataSize;
  }
}

export async function openZip(blob) {
  const fileSize = blob.size;
  if (fileSize < 22) {
    throw new Error('File is too small to be a valid ZIP archive.');
  }

  const tailLen = Math.min(fileSize, 65558);
  const tailStart = fileSize - tailLen;
  const tailBuf = await blob.slice(tailStart, fileSize).arrayBuffer();
  const tailView = new DataView(tailBuf);

  let eocdPos = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tailView.getUint32(i, true) === 0x06054b50) {
      const commentLen = tailView.getUint16(i + 20, true);
      if (i + 22 + commentLen <= tailLen) {
        eocdPos = i;
        break;
      }
    }
  }

  if (eocdPos === -1) {
    throw new Error('Invalid archive: ZIP End of Central Directory not found.');
  }

  let cdEntries = tailView.getUint16(eocdPos + 10, true);
  let cdSize = tailView.getUint32(eocdPos + 12, true);
  let cdOffset = tailView.getUint32(eocdPos + 16, true);

  // ZIP64 check
  if (cdEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locPos = eocdPos - 20;
    if (locPos >= 0 && tailView.getUint32(locPos, true) === 0x07064b50) {
      const zip64EocdOffset = readU64LE(tailView, locPos + 8);
      if (zip64EocdOffset + 56 <= fileSize) {
        const zBuf = await blob.slice(zip64EocdOffset, zip64EocdOffset + 56).arrayBuffer();
        const zView = new DataView(zBuf);
        if (zView.getUint32(0, true) === 0x06064b50) {
          cdEntries = readU64LE(zView, 32);
          cdSize = readU64LE(zView, 40);
          cdOffset = readU64LE(zView, 48);
        }
      }
    }
  }

  if (cdOffset + cdSize > fileSize) {
    throw new Error('Corrupted archive: Central Directory extends past end of file.');
  }

  const cdBuf = await blob.slice(cdOffset, cdOffset + cdSize).arrayBuffer();
  const cdBytes = new Uint8Array(cdBuf);
  const cdView = new DataView(cdBuf);

  const entries = [];
  const map = new Map();

  let offset = 0;
  for (let i = 0; i < cdEntries && offset + 46 <= cdBytes.length; i++) {
    const sig = cdView.getUint32(offset, true);
    if (sig !== 0x02014b50) break;

    const method = cdView.getUint16(offset + 10, true);
    const compressedSizeRaw = cdView.getUint32(offset + 20, true);
    const uncompressedSizeRaw = cdView.getUint32(offset + 24, true);
    const nameLen = cdView.getUint16(offset + 28, true);
    const extraLen = cdView.getUint16(offset + 30, true);
    const commentLen = cdView.getUint16(offset + 32, true);
    const localOffsetRaw = cdView.getUint32(offset + 42, true);

    const nameStart = offset + 46;
    const rawName = textDecoder.decode(cdBytes.subarray(nameStart, nameStart + nameLen));
    const name = normalizeZipPath(rawName);

    const fields = {
      compressedSize: compressedSizeRaw,
      uncompressedSize: uncompressedSizeRaw,
      localOffset: localOffsetRaw,
    };
    if (
      extraLen > 0 &&
      (compressedSizeRaw === 0xffffffff ||
        uncompressedSizeRaw === 0xffffffff ||
        localOffsetRaw === 0xffffffff)
    ) {
      parseZip64Extra(cdBytes, nameStart + nameLen, extraLen, fields);
    }

    const entry = {
      name,
      rawName,
      isDir: name.endsWith('/'),
      method,
      compressedSize: fields.compressedSize,
      uncompressedSize: fields.uncompressedSize,
      localOffset: fields.localOffset,
    };

    entries.push(entry);
    map.set(name, entry);
    offset = nameStart + nameLen + extraLen + commentLen;
  }

  async function extractBlob(entryOrPath, mimeType = 'application/octet-stream') {
    const entry = typeof entryOrPath === 'string'
      ? getEntry(entryOrPath)
      : entryOrPath;
    if (!entry) {
      throw new Error(`ZIP entry not found: ${entryOrPath}`);
    }

    // Always read the 30-byte Local File Header to get true localNameLen + localExtraLen
    const lfhBuf = await blob.slice(entry.localOffset, entry.localOffset + 30).arrayBuffer();
    const lfhView = new DataView(lfhBuf);
    if (lfhView.getUint32(0, true) !== 0x04034b50) {
      throw new Error(`Invalid local file header for ${entry.name}`);
    }
    const localNameLen = lfhView.getUint16(26, true);
    const localExtraLen = lfhView.getUint16(28, true);
    const dataStart = entry.localOffset + 30 + localNameLen + localExtraLen;
    const compBlob = blob.slice(dataStart, dataStart + entry.compressedSize);

    if (entry.method === 0) {
      return mimeType ? compBlob.slice(0, compBlob.size, mimeType) : compBlob;
    }

    if (entry.method === 8) {
      if (typeof DecompressionStream !== 'undefined') {
        try {
          const stream = compBlob.stream().pipeThrough(new DecompressionStream('deflate-raw'));
          const buf = await new Response(stream).arrayBuffer();
          return new Blob([buf], { type: mimeType });
        } catch {
          // Fall back to fflate inflateSync
        }
      }
      const { inflateSync } = await getFflate();
      const rawBytes = new Uint8Array(await compBlob.arrayBuffer());
      const inflated = inflateSync(rawBytes);
      return new Blob([inflated], { type: mimeType });
    }

    throw new Error(`Unsupported ZIP compression method (${entry.method}) for ${entry.name}`);
  }

  async function extractText(entryOrPath) {
    const out = await extractBlob(entryOrPath, 'text/plain');
    return textDecoder.decode(await out.arrayBuffer());
  }

  function getEntry(path) {
    const norm = normalizeZipPath(path);
    if (map.has(norm)) return map.get(norm);
    // Try URL-decoded path
    try {
      const decoded = normalizeZipPath(decodeURIComponent(norm));
      if (map.has(decoded)) return map.get(decoded);
    } catch {
      // Ignore malformed URI sequences
    }
    // Case-insensitive fallback
    const lower = norm.toLowerCase();
    for (const [k, v] of map.entries()) {
      if (k.toLowerCase() === lower) return v;
    }
    return null;
  }

  return { entries, map, getEntry, extractBlob, extractText };
}

export function guessMimeType(filename) {
  const ext = String(filename || '').split('.').pop().toLowerCase();
  switch (ext) {
    case 'jpg':
    case 'jpeg':
    case 'jpe':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'avif':
      return 'image/avif';
    case 'bmp':
      return 'image/bmp';
    case 'svg':
      return 'image/svg+xml';
    case 'xhtml':
      return 'application/xhtml+xml';
    case 'html':
    case 'htm':
      return 'text/html';
    case 'xml':
      return 'application/xml';
    case 'css':
      return 'text/css';
    default:
      return 'application/octet-stream';
  }
}

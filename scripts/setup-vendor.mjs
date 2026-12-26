import { copyFile, mkdir, access, writeFile, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');
const vendorDir = join(rootDir, 'public', 'vendor');
const iconsDir = join(rootDir, 'public', 'icons');

async function exists(p) {
  try {
    await access(p, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function copyFirstAvailable(candidates, dest) {
  for (const src of candidates) {
    if (await exists(src)) {
      await copyFile(src, dest);
      return src;
    }
  }
  throw new Error(`Could not find any source for ${dest}: ${candidates.join(', ')}`);
}

// --- Pure JS CRC32 + PNG Encoder (zero native deps) ---
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePngRgba(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const compressed = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function roundedRectSignedDist(px, py, cx, cy, hw, hh, r) {
  const dx = Math.abs(px - cx) - (hw - r);
  const dy = Math.abs(py - cy) - (hh - r);
  const outside = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  const inside = Math.min(Math.max(dx, dy), 0);
  return outside + inside - r;
}

function blendPixel(buf, idx, r, g, b, a) {
  const alpha = Math.max(0, Math.min(1, a));
  const inv = 1 - alpha;
  buf[idx] = Math.round(buf[idx] * inv + r * alpha);
  buf[idx + 1] = Math.round(buf[idx + 1] * inv + g * alpha);
  buf[idx + 2] = Math.round(buf[idx + 2] * inv + b * alpha);
  buf[idx + 3] = Math.round(Math.min(255, buf[idx + 3] + alpha * (255 - buf[idx + 3])));
}

function renderBookIconPng(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const s = size;

  for (let y = 0; y < s; y++) {
    for (let x = 0; x < s; x++) {
      const u = (x + 0.5) / s;
      const v = (y + 0.5) / s;
      const idx = (y * s + x) * 4;

      // Background rounded square (#1e293b)
      const bgDist = roundedRectSignedDist(u, v, 0.5, 0.5, 0.46, 0.46, 0.16);
      const bgAlpha = Math.max(0, Math.min(1, 0.5 - bgDist * s));
      if (bgAlpha > 0) {
        // Subtle vertical gradient
        const br = Math.round(24 + v * 12);
        const bg = Math.round(35 + v * 14);
        const bb = Math.round(52 + v * 18);
        blendPixel(rgba, idx, br, bg, bb, bgAlpha);
      }

      // Open book left/right covers (#f59e0b amber accent)
      const coverDist = roundedRectSignedDist(u, v, 0.5, 0.53, 0.34, 0.24, 0.035);
      const coverAlpha = Math.max(0, Math.min(1, 0.5 - coverDist * s));
      if (coverAlpha > 0) {
        blendPixel(rgba, idx, 245, 158, 11, coverAlpha);
      }

      // Left page (#f8fafc)
      const leftDist = roundedRectSignedDist(u, v, 0.335, 0.505, 0.145, 0.215, 0.025);
      const leftAlpha = Math.max(0, Math.min(1, 0.5 - leftDist * s));
      if (leftAlpha > 0) {
        blendPixel(rgba, idx, 248, 250, 252, leftAlpha);
      }

      // Right page (#e2e8f0)
      const rightDist = roundedRectSignedDist(u, v, 0.665, 0.505, 0.145, 0.215, 0.025);
      const rightAlpha = Math.max(0, Math.min(1, 0.5 - rightDist * s));
      if (rightAlpha > 0) {
        blendPixel(rgba, idx, 226, 232, 240, rightAlpha);
      }

      // Spine center crease (#0f172a)
      if (Math.abs(u - 0.5) < 0.012 && v > 0.285 && v < 0.725) {
        blendPixel(rgba, idx, 15, 23, 42, 0.75);
      }

      // Subtle text lines on pages
      for (const ly of [0.39, 0.455, 0.52, 0.585]) {
        if (Math.abs(v - ly) < 0.014) {
          if (u > 0.235 && u < 0.435) {
            blendPixel(rgba, idx, 100, 116, 139, 0.65);
          }
          if (u > 0.565 && u < 0.755 && ly < 0.56) {
            blendPixel(rgba, idx, 71, 85, 105, 0.65);
          }
        }
      }

      // Bookmark ribbon (#f59e0b)
      if (u > 0.69 && u < 0.75 && v > 0.285 && v < 0.42) {
        blendPixel(rgba, idx, 217, 119, 6, 0.95);
      }
    }
  }

  return encodePngRgba(size, size, rgba);
}

const iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#1e293b"/>
      <stop offset="100%" stop-color="#0f172a"/>
    </linearGradient>
  </defs>
  <rect x="20" y="20" width="472" height="472" rx="92" fill="url(#bg)"/>
  <rect x="82" y="152" width="348" height="240" rx="18" fill="#f59e0b"/>
  <rect x="97" y="140" width="152" height="222" rx="10" fill="#f8fafc"/>
  <rect x="263" y="140" width="152" height="222" rx="10" fill="#e2e8f0"/>
  <rect x="249" y="144" width="14" height="220" fill="#0f172a" opacity="0.65"/>
  <rect x="122" y="196" width="102" height="12" rx="6" fill="#64748b"/>
  <rect x="122" y="228" width="102" height="12" rx="6" fill="#94a3b8"/>
  <rect x="122" y="260" width="84" height="12" rx="6" fill="#94a3b8"/>
  <rect x="122" y="292" width="96" height="12" rx="6" fill="#94a3b8"/>
  <rect x="288" y="196" width="98" height="12" rx="6" fill="#475569"/>
  <rect x="288" y="228" width="98" height="12" rx="6" fill="#64748b"/>
  <rect x="288" y="260" width="76" height="12" rx="6" fill="#64748b"/>
  <path d="M352 140h32v76l-16-14-16 14z" fill="#d97706"/>
</svg>
`;

async function main() {
  await mkdir(vendorDir, { recursive: true });
  await mkdir(iconsDir, { recursive: true });

  // Clean up any legacy .mjs vendor files (Android WebView requires .js MIME)
  for (const oldFile of ['pdf.min.mjs', 'pdf.worker.min.mjs', 'fflate.mjs']) {
    await rm(join(vendorDir, oldFile), { force: true });
  }

  const pdfSrc = await copyFirstAvailable([
    join(rootDir, 'node_modules/pdfjs-dist/legacy/build/pdf.min.mjs'),
    join(rootDir, 'node_modules/pdfjs-dist/build/pdf.min.mjs'),
  ], join(vendorDir, 'pdf.min.js'));

  const workerSrc = await copyFirstAvailable([
    join(rootDir, 'node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs'),
    join(rootDir, 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs'),
  ], join(vendorDir, 'pdf.worker.min.js'));

  const fflateSrc = await copyFirstAvailable([
    join(rootDir, 'node_modules/fflate/esm/browser.js'),
  ], join(vendorDir, 'fflate.js'));

  await writeFile(join(iconsDir, 'icon.svg'), iconSvg, 'utf8');
  await writeFile(join(iconsDir, 'icon-192.png'), renderBookIconPng(192));
  await writeFile(join(iconsDir, 'icon-512.png'), renderBookIconPng(512));

  console.log('Vendored:');
  console.log(`  pdf.min.js         <- ${pdfSrc}`);
  console.log(`  pdf.worker.min.js  <- ${workerSrc}`);
  console.log(`  fflate.js          <- ${fflateSrc}`);
  console.log('Generated icons: icon.svg, icon-192.png, icon-512.png');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const __dirname = dirname(fileURLToPath(import.meta.url));
const resDir = join(__dirname, '..', 'android', 'app', 'src', 'main', 'res');

// Pure JS CRC32 + PNG encoder (zero native deps)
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

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePngRgba(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', deflateSync(raw, { level: 9 })),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function roundedRectSignedDist(px, py, cx, cy, hw, hh, r) {
  const dx = Math.abs(px - cx) - (hw - r);
  const dy = Math.abs(py - cy) - (hh - r);
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
}

function blendPixel(buf, idx, r, g, b, a) {
  const alpha = Math.max(0, Math.min(1, a));
  const inv = 1 - alpha;
  buf[idx] = Math.round(buf[idx] * inv + r * alpha);
  buf[idx + 1] = Math.round(buf[idx + 1] * inv + g * alpha);
  buf[idx + 2] = Math.round(buf[idx + 2] * inv + b * alpha);
  buf[idx + 3] = Math.round(Math.min(255, buf[idx + 3] + alpha * (255 - buf[idx + 3])));
}

function drawBookEmblem(rgba, idx, u, v, size) {
  // Open book amber cover (#f59e0b)
  const coverDist = roundedRectSignedDist(u, v, 0.5, 0.53, 0.34, 0.24, 0.035);
  const coverAlpha = Math.max(0, Math.min(1, 0.5 - coverDist * size));
  if (coverAlpha > 0) blendPixel(rgba, idx, 245, 158, 11, coverAlpha);

  // Left page (#f8fafc)
  const leftDist = roundedRectSignedDist(u, v, 0.335, 0.505, 0.145, 0.215, 0.025);
  const leftAlpha = Math.max(0, Math.min(1, 0.5 - leftDist * size));
  if (leftAlpha > 0) blendPixel(rgba, idx, 248, 250, 252, leftAlpha);

  // Right page (#e2e8f0)
  const rightDist = roundedRectSignedDist(u, v, 0.665, 0.505, 0.145, 0.215, 0.025);
  const rightAlpha = Math.max(0, Math.min(1, 0.5 - rightDist * size));
  if (rightAlpha > 0) blendPixel(rgba, idx, 226, 232, 240, rightAlpha);

  // Spine crease (#0f172a)
  if (Math.abs(u - 0.5) < 0.012 && v > 0.285 && v < 0.725) {
    blendPixel(rgba, idx, 15, 23, 42, 0.75);
  }

  // Page text lines
  for (const ly of [0.39, 0.455, 0.52, 0.585]) {
    if (Math.abs(v - ly) < 0.014) {
      if (u > 0.235 && u < 0.435) blendPixel(rgba, idx, 100, 116, 139, 0.65);
      if (u > 0.565 && u < 0.755 && ly < 0.56) blendPixel(rgba, idx, 71, 85, 105, 0.65);
    }
  }

  // Bookmark ribbon (#d97706)
  if (u > 0.69 && u < 0.75 && v > 0.285 && v < 0.42) {
    blendPixel(rgba, idx, 217, 119, 6, 0.95);
  }
}

function renderIcon(size, variant) {
  const rgba = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      const v = (y + 0.5) / size;
      const idx = (y * size + x) * 4;

      if (variant === 'square') {
        const bgDist = roundedRectSignedDist(u, v, 0.5, 0.5, 0.46, 0.46, 0.16);
        const bgAlpha = Math.max(0, Math.min(1, 0.5 - bgDist * size));
        if (bgAlpha > 0) {
          blendPixel(rgba, idx, Math.round(24 + v * 12), Math.round(35 + v * 14), Math.round(52 + v * 18), bgAlpha);
        }
        drawBookEmblem(rgba, idx, u, v, size);
      } else if (variant === 'round') {
        const circleDist = Math.hypot(u - 0.5, v - 0.5) - 0.48;
        const bgAlpha = Math.max(0, Math.min(1, 0.5 - circleDist * size));
        if (bgAlpha > 0) {
          blendPixel(rgba, idx, Math.round(24 + v * 12), Math.round(35 + v * 14), Math.round(52 + v * 18), bgAlpha);
          drawBookEmblem(rgba, idx, u, v, size);
        }
      } else if (variant === 'foreground') {
        // Scale emblem cleanly into adaptive icon 66/108 safe zone (~0.62)
        const su = (u - 0.5) / 0.62 + 0.5;
        const sv = (v - 0.5) / 0.62 + 0.5;
        if (su >= 0 && su <= 1 && sv >= 0 && sv <= 1) {
          drawBookEmblem(rgba, idx, su, sv, size * 0.62);
        }
      }
    }
  }
  return encodePngRgba(size, size, rgba);
}

const MIPMAPS = [
  { dir: 'mipmap-mdpi', icon: 48, fg: 108 },
  { dir: 'mipmap-hdpi', icon: 72, fg: 162 },
  { dir: 'mipmap-xhdpi', icon: 96, fg: 216 },
  { dir: 'mipmap-xxhdpi', icon: 144, fg: 324 },
  { dir: 'mipmap-xxxhdpi', icon: 192, fg: 432 },
];

async function main() {
  for (const m of MIPMAPS) {
    const targetDir = join(resDir, m.dir);
    await mkdir(targetDir, { recursive: true });
    await writeFile(join(targetDir, 'ic_launcher.png'), renderIcon(m.icon, 'square'));
    await writeFile(join(targetDir, 'ic_launcher_round.png'), renderIcon(m.icon, 'round'));
    await writeFile(join(targetDir, 'ic_launcher_foreground.png'), renderIcon(m.fg, 'foreground'));
  }

  const valuesDir = join(resDir, 'values');
  await mkdir(valuesDir, { recursive: true });
  await writeFile(
    join(valuesDir, 'ic_launcher_background.xml'),
    `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">#1E293B</color>\n</resources>\n`,
    'utf8',
  );

  console.log('Generated LeafRead Android launcher icons across mdpi..xxxhdpi');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

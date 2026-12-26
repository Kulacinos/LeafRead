import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { networkInterfaces } from 'node:os';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const publicDir = resolve(join(__dirname, 'public'));
const port = Number(process.env.PORT || 8080);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.epub': 'application/epub+zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.cbz': 'application/vnd.comicbook+zip',
  '.zip': 'application/zip',
  '.md': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
};

const PRIVATE_DRIVE_MSG =
  "This Google Drive file is private. Set sharing in Google Drive to 'Anyone with the link', or on Android use Google Drive -> Open with -> LeafRead.";

const BLOCKED_HOSTS = new Set([
  '169.254.169.254',
  'metadata.google.internal',
]);

function getLanAddresses() {
  const urls = [];
  const nets = networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(`http://${net.address}:${port}`);
      }
    }
  }
  return urls;
}

function parseFilename(cdHeader) {
  if (!cdHeader) return '';
  const utf8 = cdHeader.match(/filename\*\s*=\s*UTF-8''([^;\r\n]+)/i);
  if (utf8?.[1]) {
    try {
      return decodeURIComponent(utf8[1].trim());
    } catch {
      return utf8[1].trim();
    }
  }
  const plain = cdHeader.match(/filename\s*=\s*"([^"]+)"/i) || cdHeader.match(/filename\s*=\s*([^;\r\n]+)/i);
  return plain?.[1] ? plain[1].trim().replace(/^"+|"+$/g, '') : '';
}

function isAccountsLoginUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    const h = u.hostname.toLowerCase();
    return h === 'accounts.google.com' || /servicelogin/i.test(u.pathname);
  } catch {
    return false;
  }
}

function isDriveHost(urlStr) {
  try {
    const h = new URL(urlStr).hostname.toLowerCase();
    return h === 'drive.google.com' || h === 'drive.usercontent.google.com';
  } catch {
    return false;
  }
}

function extractDriveConfirmUrl(html, fallbackOrigin) {
  const formMatch = html.match(/<form[^>]*action="([^"]+)"[^>]*>([\s\S]*?)<\/form>/i);
  const action = formMatch?.[1] || `${fallbackOrigin}/download`;
  const scope = formMatch?.[2] || html;

  const params = new URLSearchParams();
  const inputRe = /<input[^>]*type=["']hidden["'][^>]*>/gi;
  let m;
  while ((m = inputRe.exec(scope)) !== null) {
    const tag = m[0];
    const nameMatch = tag.match(/name=["']([^"']+)["']/i);
    const valMatch = tag.match(/value=["']([^"']*)["']/i);
    if (nameMatch?.[1]) {
      params.set(nameMatch[1], valMatch?.[1] ?? '');
    }
  }

  if (!params.has('uuid') && !params.has('confirm')) {
    return null;
  }

  const target = new URL(action, fallbackOrigin);
  for (const [k, v] of params.entries()) {
    target.searchParams.set(k, v);
  }
  return target.toString();
}

async function fetchFollowDrive(initialUrl, method, rangeHeader, signal) {
  let currentUrl = initialUrl;
  let confirmTried = false;

  for (let hop = 0; hop < 7; hop++) {
    const parsed = new URL(currentUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { errorStatus: 400, errorMsg: 'Only http:// and https:// URLs are allowed.' };
    }
    if (BLOCKED_HOSTS.has(parsed.hostname.toLowerCase())) {
      return { errorStatus: 403, errorMsg: 'Blocked host.' };
    }
    if (isAccountsLoginUrl(currentUrl)) {
      return { errorStatus: 403, errorMsg: PRIVATE_DRIVE_MSG };
    }

    const reqHeaders = {
      'User-Agent': 'LeafRead/1.0',
    };
    if (rangeHeader) reqHeaders.Range = rangeHeader;

    const resp = await fetch(currentUrl, {
      method: method === 'HEAD' ? 'HEAD' : 'GET',
      headers: reqHeaders,
      redirect: 'manual',
      signal,
    });

    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get('location');
      if (!location) {
        return { errorStatus: 502, errorMsg: 'Redirect response missing Location header.' };
      }
      const nextUrl = new URL(location, currentUrl).toString();
      if (isAccountsLoginUrl(nextUrl)) {
        return { errorStatus: 403, errorMsg: PRIVATE_DRIVE_MSG };
      }
      currentUrl = nextUrl;
      continue;
    }

    const ct = (resp.headers.get('content-type') || '').toLowerCase();
    if (resp.status === 200 && ct.includes('text/html') && isDriveHost(currentUrl) && method !== 'HEAD') {
      const html = (await resp.text()).slice(0, 262144);
      if (/accounts\.google\.com|ServiceLogin/i.test(html)) {
        return { errorStatus: 403, errorMsg: PRIVATE_DRIVE_MSG };
      }
      if (!confirmTried) {
        const confirmUrl = extractDriveConfirmUrl(html, parsed.origin);
        if (confirmUrl) {
          confirmTried = true;
          currentUrl = confirmUrl;
          continue;
        }
      }
      return { errorStatus: 403, errorMsg: PRIVATE_DRIVE_MSG };
    }

    return { resp, finalUrl: currentUrl };
  }

  return { errorStatus: 502, errorMsg: 'Too many redirects while fetching cloud document.' };
}

async function handleCloudProxy(req, res, reqUrl) {
  const baseHeaders = {
    'X-LeafRead-Proxy': '1',
    'Cache-Control': 'no-store',
    'Access-Control-Expose-Headers':
      'Content-Length, Content-Range, Accept-Ranges, Content-Disposition, X-LeafRead-Filename, X-LeafRead-Proxy',
  };

  if (req.method === 'OPTIONS') {
    res.writeHead(200, {
      ...baseHeaders,
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Range',
    });
    res.end();
    return;
  }

  const targetUrl = reqUrl.searchParams.get('url');
  if (!targetUrl) {
    res.writeHead(400, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Missing url query parameter.');
    return;
  }

  const abortCtrl = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) abortCtrl.abort();
  });

  try {
    const result = await fetchFollowDrive(
      targetUrl,
      req.method,
      req.headers.range || '',
      abortCtrl.signal,
    );

    if (result.errorStatus) {
      res.writeHead(result.errorStatus, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(result.errorMsg);
      return;
    }

    const upstream = result.resp;
    const outHeaders = {
      ...baseHeaders,
      'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
    };

    for (const h of ['content-length', 'content-range', 'accept-ranges', 'content-disposition']) {
      const val = upstream.headers.get(h);
      if (val) outHeaders[h] = val;
    }

    const filename = parseFilename(upstream.headers.get('content-disposition'));
    if (filename) {
      outHeaders['X-LeafRead-Filename'] = encodeURIComponent(filename);
    }

    res.writeHead(upstream.status, outHeaders);

    if (req.method === 'HEAD' || !upstream.body) {
      res.end();
      return;
    }

    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on('error', () => {
      if (!res.writableEnded) res.end();
    });
    nodeStream.pipe(res);
  } catch (err) {
    if (err?.name === 'AbortError') return;
    res.writeHead(502, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Cloud stream error: ${err?.message || 'unable to reach host'}`);
  }
}

const server = createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url || '/', `http://localhost:${port}`);
    if (reqUrl.pathname === '/__leafread_proxy__') {
      await handleCloudProxy(req, res, reqUrl);
      return;
    }

    if (reqUrl.pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    let relPath = decodeURIComponent(reqUrl.pathname);
    if (relPath === '/') relPath = '/index.html';

    const filePath = resolve(join(publicDir, '.' + relPath));
    if (!filePath.startsWith(publicDir + sep) && filePath !== publicDir) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    let target = filePath;
    let info = await stat(target).catch(() => null);
    if (info && info.isDirectory()) {
      target = join(target, 'index.html');
      info = await stat(target).catch(() => null);
    }

    if (!info || !info.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const ext = extname(target).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const headers = {
      'Content-Type': contentType,
      'Content-Length': info.size,
      'X-Content-Type-Options': 'nosniff',
    };

    if (ext === '.mjs' || ext === '.js' || ext === '.css' || ext === '.html') {
      headers['Cache-Control'] = 'no-cache';
    } else {
      headers['Cache-Control'] = 'public, max-age=3600';
    }

    if (req.method === 'HEAD') {
      res.writeHead(200, headers);
      res.end();
      return;
    }

    const data = await readFile(target);
    res.writeHead(200, headers);
    res.end(data);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Server error: ${err?.message || 'unknown'}`);
  }
});

server.listen(port, '0.0.0.0', () => {
  console.log(`LeafRead running at:`);
  console.log(`  Local:   http://localhost:${port}`);
  for (const lan of getLanAddresses()) {
    console.log(`  Network: ${lan}`);
  }
  console.log(`Press Ctrl+C to stop.`);
});

# LeafRead

Lightweight, offline-capable book, comic, and document reader for Android, mobile browsers (PWA), and desktop. Built with plain HTML, CSS, and vanilla ES modules (`182.9 KB` uncompressed across the shell, styles, service worker, and all reader modules), zero UI frameworks, and on-demand format parsers that only load when you open a matching file.

## Install & Run

### Android APK

Download the latest signed APK directly from GitHub Releases:

https://github.com/Kulacinos/LeafRead/releases/latest/download/LeafRead.apk

Builds are produced automatically by GitHub Actions on every push to `main` (and via manual **Run workflow** dispatch) and are also attached as an unzipped `LeafRead.apk` artifact in [Actions](https://github.com/Kulacinos/LeafRead/actions).

### Desktop & Local Network (PWA)

Requires Node.js 22+.

```powershell
git clone https://github.com/Kulacinos/LeafRead.git
cd LeafRead
npm install
npm run setup
npm start
```

Open `http://localhost:8080` on desktop, or open the printed LAN URL (`http://<LAN_IP>:8080`) on a phone connected to the same Wi-Fi. `server.mjs` serves explicit `text/javascript` MIME headers for `.js`/`.mjs` modules and Web Workers, and provides the `/__leafread_proxy__` endpoint for zero-storage cloud streaming. On HTTPS-hosted deployments or `localhost`, install the app to your Home Screen or desktop app drawer for offline use via `public/sw.js`.

## Supported Formats & Resource Strategy

| Format | Parser Module | Memory & Loading Strategy |
| --- | --- | --- |
| PDF (`.pdf`) | `public/js/parsers/pdf-adapter.js` (vendored `pdfjs-dist` 4.10.38) | Rotation-aware `getViewport({ scale: 1 })`, slice-only canvas rendering, off-screen canvas teardown (`width = 0; height = 0`), and 64 KB HTTP `Range` chunk streaming for remote PDFs (`disableAutoFetch: true`). |
| Word (`.docx`) | `public/js/parsers/docx-parser.js` | Native XML parsing (`DOMParser`), headings/TOC, lists, tables, inline formatting, and zero-copy `blob:` URLs for embedded images. Detects legacy binary `.doc` files and prompts to re-save as `.docx` or PDF. |
| EPUB (`.epub`) | `public/js/parsers/epub-parser.js` | Native OPF/Spine/EPUB3 Nav/EPUB2 NCX parsing, sanitized chapter HTML, internal link rewriting, and tracked `blob:` asset URLs revoked on close. |
| Comics / Manga (`.cbz`, `.zip`) | `public/js/parsers/cbz-adapter.js` + `zip-reader.js` | Random-access `Blob.slice()` ZIP Central Directory reader (native `DecompressionStream('deflate-raw')` with lazy `fflate` fallback). Extracts 1 image at a time into an 8-entry LRU `blob:` cache. |
| Markdown / Text (`.md`, `.markdown`, `.txt`) | `public/js/parsers/text-parser.js` | HTML-escaped Markdown parser with tables, code blocks, blockquotes, lists, and auto-generated TOC (`CHAPTER`/`PART`/`SECTION` detection for `.txt`). |
| Images & Image Folders | `public/js/parsers/image-adapter.js` | Fast 64 KB binary header dimension probing (PNG, JPEG, GIF, WebP, BMP) with natural sorting and bounded 8-entry LRU `blob:` cache. Supports multi-file picker, folder picker, and drag-and-drop. |

## Reading Modes & Landscape Splitting

- **1-Page Book** (default): Fits a single page cleanly to the viewport with left/right edge turning.
- **2-Page Spread**: Side-by-side open book layout for both fixed pages (PDF, CBZ, images) and reflowable documents (Word, EPUB, TXT, MD), with a toggleable solo first cover page.
- **Webtoon Strip**: Continuous vertical scrolling with configurable page gap (`0px`, `8px`, `16px`) and `IntersectionObserver` virtualization that tears down off-screen canvases while preserving `aspect-ratio` placeholders.
- **Fit-Width Page**: Single page fitted to reading width with vertical scrolling for dense tall pages.
- **Landscape Page & Image Splitting** (on by default in `public/js/state.js`):
  - **Half (2p)**: Splits wide pages/images (`width / height >= threshold`, default `1.20`) vertically into 2 portrait book pages read one at a time.
  - **Auto Multi**: Splits ultra-wide panoramic images (`aspect >= 2.2`) into multiple slices.
  - **Off**: Displays the full unsplit spread.
  - Configurable threshold (`1.15x`, `1.20x`, `1.35x`, `1.50x`), center spine overlap (`0%`, `2%`, `4%`), and reading direction (`LTR` Book vs `RTL` Manga - reverses both split half order and left/right tap zones).
  - Embedded wide images inside `.docx`, `.epub`, and Markdown documents also split into portrait cards in paginated book modes.
- **Display & Navigation**: `Paper`, `Sepia`, `Night`, and `AMOLED` themes; CSS `Warm Sepia` and `Night Invert` page filters; reflowable font family (`Serif`, `Sans`, `Mono`), size, and line spacing; DPR render cap (`1.5x`, `2.5x` default, `3x`); pinch/double-tap/`Ctrl`+wheel zoom and drag pan; TOC drawer; page scrubber with jump-to-page input; `localStorage` reading progress; and Chromium IndexedDB `FileSystemFileHandle` reopen support.

## Google Drive & Cloud Streaming (Zero Local Storage)

LeafRead can stream documents directly from the cloud without downloading or caching files to local storage:

1. In Google Drive, set the file sharing to **Anyone with the link (Viewer)**.
2. Paste the link into **Stream from Google Drive or URL** on the Library screen and click **Stream** (or pass `?url=<LINK>` in the URL).
   - Supported link formats: `drive.google.com/file/d/<ID>/view`, `drive.google.com/open?id=<ID>`, bare Google Drive file IDs, Google Docs (exported as PDF), Google Slides (exported as PDF), Dropbox (`dl=1`), GitHub `/blob/` (`raw.githubusercontent.com`), and direct `http://`/`https://` links.
   - Format detection reads magic bytes (`%PDF-`, ZIP OOXML container entries, PNG/JPEG/GIF/WebP/BMP) even on extensionless cloud URLs, and extracts filenames from `Content-Disposition`.
   - Requests flow through `/__leafread_proxy__` with `Cache-Control: no-store` (bypassing Service Worker CacheStorage). Both `server.mjs` and the Android APK (`MainActivity.java` via `BridgeWebViewClient.shouldInterceptRequest` + `HttpURLConnection`) handle redirects, Google Drive large-file virus-scan HTML confirmation forms, private-file login detection (`403` sharing notice), and HTTP `Range` (`206`) chunked streaming.
   - Recent Reading stores only the URL string and last page number (tagged `[CLOUD]`), so tapping **Open** re-streams straight back to your saved position.
3. On Android, opening a supported file in the Google Drive app and choosing **Open with -> LeafRead** streams the `content://` URI directly through `ContentResolver.openInputStream` over `/__leafread_intent_stream__` with `Range` byte-skipping - nothing is copied into app storage.

## Controls & Keyboard Shortcuts

- **Touch / Mouse (paginated modes)**: Tap/click left third (`< 32%`) or right third (`> 68%`) to turn pages (reversed in Manga `RTL` mode). Tap/click center to toggle toolbars. Double-tap to toggle zoom. Swipe horizontally when unzoomed to turn pages.
- **Touch / Mouse (Webtoon mode)**: Tap/click left or right edges (`< 25%` / `> 75%`) to scroll up/down by `78%` of viewport height; tap center to toggle toolbars.
- **Keyboard**:
  - `ArrowRight` / `PageDown` / `Space`: Next page (previous on `ArrowRight` in `RTL`)
  - `ArrowLeft` / `PageUp` / `Shift+Space`: Previous page (next on `ArrowLeft` in `RTL`)
  - `Home` / `End`: First / last page
  - `1` / `2` / `3` / `4`: Switch between `1-Page`, `2-Page`, `Webtoon`, and `Fit-Width`
  - `S`: Cycle landscape split (`Half` / `Auto Multi` / `Off`)
  - `F`: Toggle fullscreen
  - `H`: Show / hide toolbars
  - `Esc`: Close drawers or return to Library
  - `Ctrl` + scroll wheel: Zoom in / out

## Project Layout

```text
.
|-- server.mjs                         Zero-dependency static server + /__leafread_proxy__
|-- capacitor.config.json              Capacitor 7 Android config (com.leafread.app)
|-- package.json                       Scripts and pinned dev/runtime dependencies
|-- .github/workflows/build-apk.yml    Node 24 GitHub Actions signed APK pipeline
|-- scripts/
|   |-- setup-vendor.mjs               Vendors pdf.min.js, pdf.worker.min.js, fflate.js & PWA icons
|   |-- generate-samples.mjs           Builds 5 demo files in public/samples/
|   |-- generate-android-icons.mjs     Generates mdpi..xxxhdpi launcher & adaptive icons
|-- public/
|   |-- index.html                     App shell & Library / Settings / TOC markup
|   |-- manifest.webmanifest           PWA manifest + OS file_handlers
|   |-- sw.js                          Offline shell cache (bypasses /samples/ & /__leafread_)
|   |-- css/styles.css                 Responsive mobile/desktop styles & 4 themes
|   |-- icons/                         SVG & PNG app icons
|   |-- js/
|       |-- app.js                     UI wiring, gestures, Android SAF & Back handling
|       |-- state.js                   Settings, virtual page splitting, progress & handles
|       |-- cloud-loader.js            Cloud URL normalizer, magic bytes & Android intent loader
|       |-- renderers/                 fixed-renderer.js & reflow-renderer.js
|       |-- parsers/                   pdf, docx, epub, cbz, zip, image, text parsers
|-- android/
    |-- app/build.gradle               Signing config (supports ANDROID_KEYSTORE_* env overrides)
    |-- app/leafread-release.keystore  Persistent PKCS12 signing keystore for seamless updates
    |-- app/src/main/AndroidManifest.xml  ACTION_VIEW filters for content:// & file:// documents
    |-- app/src/main/java/com/leafread/app/MainActivity.java  Native proxy & intent streamer
```

## Development Scripts

| Command | Purpose |
| --- | --- |
| `npm run setup` | Copies vendored `.js` bundles from `node_modules` into `public/vendor/` and generates PWA icons. |
| `npm run samples` | Generates optional local demo files in `public/samples/` for testing (not bundled into the APK). |
| `npm start` | Starts `server.mjs` on port `8080` (`PORT` env var supported). |
| `npm run cap:sync` | Runs `npm run setup` and syncs `public/` into the Capacitor Android project. |
| `npm run android:icons` | Regenerates Android launcher and adaptive foreground icons in `android/app/src/main/res/`. |

`public/vendor/`, `public/samples/`, and `android/app/src/main/assets/public/` are gitignored and regenerated automatically by `npm run cap:sync` during CI builds.

## Android Build & Signing

The GitHub Actions workflow `.github/workflows/build-apk.yml` uses Node 22, Temurin Java 21 (matching Capacitor 7), and the runner's pre-installed Android SDK (`platforms;android-35`, `build-tools;35.0.0`). It runs `npm ci`, `npm run cap:sync`, and `./gradlew assembleRelease --no-daemon`, uploads `LeafRead.apk` directly as an artifact (`archive: false`), and publishes it to GitHub Releases.

A persistent release keystore is committed at `android/app/leafread-release.keystore` so consecutive APK builds install cleanly over previous versions. To sign with your own keystore instead, set these environment variables or repository secrets: `ANDROID_KEYSTORE_PATH`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, and `ANDROID_KEY_PASSWORD`.

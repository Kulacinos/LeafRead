# LeafRead - Lightweight Offline Reader

Ultra-lightweight offline book and document reader for Android, iOS, and Desktop.
Supports PDF, Word (.docx), EPUB, CBZ comics, Markdown, TXT, and images with:

- 1-Page Book (tap left/right edges to turn pages)
- 2-Page Spread (with solo cover toggle)
- Webtoon Strip (continuous vertical scroll with canvas virtualization)
- Fit-Width Page
- Automatic Landscape Page and Image Splitting (Half 2p / Auto Multi / Off)
- Reading Direction: Left -> Right (Book) or Right -> Left (Manga)
- Paper, Sepia, Night, and AMOLED themes + CSS night invert / warm sepia filters
- Stream PDFs & documents directly from open Google Drive links, Google Docs/Slides, Dropbox, GitHub, or any direct URL with zero local storage burden

## Stream from Google Drive (Zero Local Storage)

1. In Google Drive, set the file sharing to **Anyone with the link (Viewer)**.
2. Copy the share link and paste it into **Stream from Google Drive or URL** in the LeafRead Library screen, then tap **Stream**.
   - PDFs stream in 64 KB range chunks on demand without saving the file to disk.
   - Word (.docx), EPUB, CBZ, Markdown, TXT, and images read directly in temporary memory.
   - Recent Reading stores only the link + last page so tapping **Open** re-streams right back to your page.
3. On Android APK, you can also open any file inside the Google Drive app and tap **Open with -> LeafRead** to stream directly via Android's `content://` provider without copying the file into LeafRead storage.

## Get the Android APK (Cloud Build via GitHub Actions)

No Android Studio or Android SDK is required on your PC. Push this repository
to GitHub and GitHub Actions will automatically compile a signed LeafRead.apk.

1. Create an empty repository on GitHub (for example: `leafread-app`).
2. Push this local repository to GitHub:

```powershell
git remote add origin https://github.com/<YOUR_USERNAME>/<YOUR_REPO>.git
git push -u origin main
```

3. Wait ~2-3 minutes for the "Build Android APK" workflow in the Actions tab
   to finish.
4. On your Android phone, download and install LeafRead.apk directly from:

```text
https://github.com/<YOUR_USERNAME>/<YOUR_REPO>/releases/latest/download/LeafRead.apk
```

You can also download `LeafRead-APK` from the GitHub Actions run Artifacts,
or click "Run workflow" anytime under Actions -> Build Android APK.

## Signing Keystore Note

A persistent release signing keystore is stored at
`android/app/leafread-release.keystore` so future APK updates install cleanly
over older versions. For private or production distribution, you can override
it using repository secrets / environment variables:
`ANDROID_KEYSTORE_PATH`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`,
`ANDROID_KEY_PASSWORD`.

## Run Locally on Desktop or Wi-Fi Mobile Browser

```powershell
npm install
npm run setup
npm start
```

Open `http://localhost:8080` on desktop, or open the printed LAN URL on your
phone over the same Wi-Fi.

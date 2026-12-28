package com.leafread.app;

import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Bundle;
import android.provider.OpenableColumns;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {

    private static final String PRIVATE_DRIVE_MSG =
        "This Google Drive file is private. Set sharing in Google Drive to 'Anyone with the link', or use Google Drive -> Open with -> LeafRead.";

    private volatile Uri pendingUri = null;
    private volatile String pendingName = "";
    private volatile long pendingSize = -1L;
    private volatile String pendingMime = "";
    private volatile String pendingId = "";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (this.bridge != null) {
            this.bridge.setWebViewClient(new LeafReadWebViewClient(this.bridge));
        }
        captureViewIntent(getIntent(), false);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        captureViewIntent(intent, true);
    }

    @Override
    public void onPause() {
        super.onPause();
        if (this.bridge != null && this.bridge.getWebView() != null) {
            this.bridge.getWebView().onPause();
            this.bridge.getWebView().pauseTimers();
        }
    }

    @Override
    public void onResume() {
        super.onResume();
        if (this.bridge != null && this.bridge.getWebView() != null) {
            this.bridge.getWebView().onResume();
            this.bridge.getWebView().resumeTimers();
        }
    }

    private void captureViewIntent(Intent intent, boolean notifyWebView) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) {
            return;
        }
        Uri uri = intent.getData();
        if (uri == null) {
            return;
        }

        String name = "";
        long size = -1L;
        String mime = intent.getType();
        ContentResolver cr = getContentResolver();

        if (mime == null || mime.isEmpty()) {
            try {
                mime = cr.getType(uri);
            } catch (Exception ignored) {
                mime = "";
            }
        }

        try (Cursor cursor = cr.query(uri, null, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (nameIdx >= 0 && !cursor.isNull(nameIdx)) {
                    name = cursor.getString(nameIdx);
                }
                int sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                    size = cursor.getLong(sizeIdx);
                }
            }
        } catch (Exception ignored) {
            // Keep defaults if provider omits metadata
        }

        if (name == null || name.isEmpty()) {
            String last = uri.getLastPathSegment();
            name = (last != null && !last.isEmpty()) ? last : "Shared-Document";
        }

        // Keep ONLY the content:// URI in memory - zero copy to local app storage!
        this.pendingUri = uri;
        this.pendingName = name;
        this.pendingSize = size;
        this.pendingMime = mime != null ? mime : "";
        this.pendingId = UUID.randomUUID().toString();

        if (notifyWebView && this.bridge != null) {
            this.bridge.triggerWindowJSEvent("leafreadIntentReady");
        }
    }

    private static String stripMimeParams(String contentType) {
        if (contentType == null || contentType.trim().isEmpty()) {
            return "application/octet-stream";
        }
        int semi = contentType.indexOf(';');
        String base = (semi >= 0 ? contentType.substring(0, semi) : contentType).trim();
        return base.isEmpty() ? "application/octet-stream" : base;
    }

    private static String safeReason(int status, String rawReason) {
        if (rawReason != null && !rawReason.trim().isEmpty()) {
            return rawReason.trim();
        }
        if (status == 206) return "Partial Content";
        if (status >= 200 && status < 300) return "OK";
        if (status == 400) return "Bad Request";
        if (status == 403) return "Forbidden";
        if (status == 404) return "Not Found";
        return "Error";
    }

    private static String extractFilename(String cdHeader) {
        if (cdHeader == null || cdHeader.isEmpty()) return "";
        Matcher utf8 = Pattern.compile("filename\\*\\s*=\\s*UTF-8''([^;\\r\\n]+)", Pattern.CASE_INSENSITIVE).matcher(cdHeader);
        if (utf8.find()) {
            try {
                return URLDecoder.decode(utf8.group(1).trim(), "UTF-8");
            } catch (Exception ignored) {
                return utf8.group(1).trim();
            }
        }
        Matcher plain = Pattern.compile("filename\\s*=\\s*\"([^\"]+)\"|filename\\s*=\\s*([^;\\r\\n]+)", Pattern.CASE_INSENSITIVE).matcher(cdHeader);
        if (plain.find()) {
            String val = plain.group(1) != null ? plain.group(1) : plain.group(2);
            return val != null ? val.trim().replaceAll("^\"+|\"+$", "") : "";
        }
        return "";
    }

    private static boolean isAccountsLogin(String urlStr) {
        try {
            URL u = new URL(urlStr);
            String host = u.getHost() != null ? u.getHost().toLowerCase() : "";
            String path = u.getPath() != null ? u.getPath().toLowerCase() : "";
            return host.equals("accounts.google.com") || path.contains("servicelogin");
        } catch (Exception e) {
            return false;
        }
    }

    private static boolean isDriveHost(String urlStr) {
        try {
            String host = new URL(urlStr).getHost();
            if (host == null) return false;
            host = host.toLowerCase();
            return host.equals("drive.google.com") || host.equals("drive.usercontent.google.com");
        } catch (Exception e) {
            return false;
        }
    }

    private static String extractDriveConfirmUrl(String html, String baseOrigin) {
        String action = baseOrigin + "/download";
        String scope = html;

        Matcher formMatcher = Pattern.compile("<form[^>]*action=\"([^\"]+)\"[^>]*>([\\s\\S]*?)</form>", Pattern.CASE_INSENSITIVE).matcher(html);
        if (formMatcher.find()) {
            action = formMatcher.group(1);
            scope = formMatcher.group(2);
        }

        StringBuilder query = new StringBuilder();
        boolean hasToken = false;
        Matcher inputMatcher = Pattern.compile("<input[^>]*type=[\"']hidden[\"'][^>]*>", Pattern.CASE_INSENSITIVE).matcher(scope);
        while (inputMatcher.find()) {
            String tag = inputMatcher.group(0);
            Matcher nameM = Pattern.compile("name=[\"']([^\"']+)[\"']", Pattern.CASE_INSENSITIVE).matcher(tag);
            Matcher valM = Pattern.compile("value=[\"']([^\"']*)[\"']", Pattern.CASE_INSENSITIVE).matcher(tag);
            if (nameM.find()) {
                String k = nameM.group(1);
                String v = valM.find() ? valM.group(1) : "";
                if ("uuid".equalsIgnoreCase(k) || "confirm".equalsIgnoreCase(k)) {
                    hasToken = true;
                }
                try {
                    if (query.length() > 0) query.append('&');
                    query.append(URLEncoder.encode(k, "UTF-8")).append('=').append(URLEncoder.encode(v, "UTF-8"));
                } catch (Exception ignored) {
                    // Ignore malformed param
                }
            }
        }

        if (!hasToken) return null;
        String resolvedAction = action.startsWith("http") ? action : baseOrigin + (action.startsWith("/") ? "" : "/") + action;
        return resolvedAction + (resolvedAction.contains("?") ? "&" : "?") + query;
    }

    private static String readStreamBounded(InputStream in, int maxBytes) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int total = 0;
        int n;
        while ((n = in.read(buf)) != -1 && total < maxBytes) {
            int take = Math.min(n, maxBytes - total);
            bos.write(buf, 0, take);
            total += take;
        }
        return bos.toString("UTF-8");
    }

    private static WebResourceResponse makeTextResponse(int status, String message) {
        Map<String, String> headers = new HashMap<>();
        headers.put("X-LeafRead-Proxy", "1");
        headers.put("Cache-Control", "no-store");
        headers.put("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges, Content-Disposition, X-LeafRead-Filename, X-LeafRead-Proxy");
        byte[] bytes = message.getBytes(StandardCharsets.UTF_8);
        return new WebResourceResponse(
            "text/plain",
            "UTF-8",
            status,
            safeReason(status, null),
            headers,
            new ByteArrayInputStream(bytes)
        );
    }

    private static WebResourceResponse handleCloudProxy(WebResourceRequest request) {
        if ("OPTIONS".equalsIgnoreCase(request.getMethod())) {
            Map<String, String> headers = new HashMap<>();
            headers.put("X-LeafRead-Proxy", "1");
            headers.put("Cache-Control", "no-store");
            headers.put("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
            headers.put("Access-Control-Allow-Headers", "Range");
            return new WebResourceResponse("text/plain", "UTF-8", 200, "OK", headers, new ByteArrayInputStream(new byte[0]));
        }

        String targetUrl = request.getUrl().getQueryParameter("url");
        if (targetUrl == null || targetUrl.trim().isEmpty()) {
            return makeTextResponse(400, "Missing url parameter.");
        }

        String rangeHeader = null;
        if (request.getRequestHeaders() != null) {
            for (Map.Entry<String, String> entry : request.getRequestHeaders().entrySet()) {
                if ("range".equalsIgnoreCase(entry.getKey())) {
                    rangeHeader = entry.getValue();
                    break;
                }
            }
        }

        String currentUrl = targetUrl.trim();
        boolean confirmTried = false;

        try {
            for (int hop = 0; hop < 7; hop++) {
                if (isAccountsLogin(currentUrl)) {
                    return makeTextResponse(403, PRIVATE_DRIVE_MSG);
                }

                URL urlObj = new URL(currentUrl);
                String proto = urlObj.getProtocol().toLowerCase();
                if (!"http".equals(proto) && !"https".equals(proto)) {
                    return makeTextResponse(400, "Only http:// and https:// URLs are allowed.");
                }

                HttpURLConnection conn = (HttpURLConnection) urlObj.openConnection();
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(30000);
                conn.setRequestMethod("GET");
                conn.setRequestProperty("User-Agent", "LeafRead/1.0");
                if (rangeHeader != null && !rangeHeader.isEmpty()) {
                    conn.setRequestProperty("Range", rangeHeader);
                }

                int code = conn.getResponseCode();
                if (code >= 300 && code < 400) {
                    String loc = conn.getHeaderField("Location");
                    conn.disconnect();
                    if (loc == null || loc.isEmpty()) {
                        return makeTextResponse(502, "Redirect missing Location header.");
                    }
                    String nextUrl = new URL(urlObj, loc).toString();
                    if (isAccountsLogin(nextUrl)) {
                        return makeTextResponse(403, PRIVATE_DRIVE_MSG);
                    }
                    currentUrl = nextUrl;
                    continue;
                }

                String rawCt = conn.getContentType();
                String cleanMime = stripMimeParams(rawCt);

                if (code == 200 && cleanMime.contains("text/html") && isDriveHost(currentUrl)) {
                    InputStream htmlStream = conn.getInputStream();
                    String html = readStreamBounded(htmlStream, 262144);
                    htmlStream.close();
                    conn.disconnect();

                    if (html.contains("accounts.google.com") || html.contains("ServiceLogin")) {
                        return makeTextResponse(403, PRIVATE_DRIVE_MSG);
                    }
                    if (!confirmTried) {
                        String origin = urlObj.getProtocol() + "://" + urlObj.getAuthority();
                        String confirmUrl = extractDriveConfirmUrl(html, origin);
                        if (confirmUrl != null) {
                            confirmTried = true;
                            currentUrl = confirmUrl;
                            continue;
                        }
                    }
                    return makeTextResponse(403, PRIVATE_DRIVE_MSG);
                }

                Map<String, String> outHeaders = new HashMap<>();
                outHeaders.put("X-LeafRead-Proxy", "1");
                outHeaders.put("Cache-Control", "no-store");
                outHeaders.put("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges, Content-Disposition, X-LeafRead-Filename, X-LeafRead-Proxy");

                for (String h : new String[]{"Content-Length", "Content-Range", "Accept-Ranges", "Content-Disposition"}) {
                    String v = conn.getHeaderField(h);
                    if (v != null && !v.isEmpty()) {
                        outHeaders.put(h, v);
                    }
                }

                String filename = extractFilename(conn.getHeaderField("Content-Disposition"));
                if (!filename.isEmpty()) {
                    outHeaders.put("X-LeafRead-Filename", URLEncoder.encode(filename, "UTF-8").replace("+", "%20"));
                }

                InputStream bodyStream = (code >= 400 ? conn.getErrorStream() : conn.getInputStream());
                if (bodyStream == null) {
                    bodyStream = new ByteArrayInputStream(new byte[0]);
                }

                String encoding = conn.getContentEncoding();
                if (encoding == null) encoding = "UTF-8";

                return new WebResourceResponse(
                    cleanMime,
                    encoding,
                    code,
                    safeReason(code, conn.getResponseMessage()),
                    outHeaders,
                    new ClosingConnectionStream(bodyStream, conn)
                );
            }
            return makeTextResponse(502, "Too many redirects while streaming cloud file.");
        } catch (Exception e) {
            return makeTextResponse(502, "Cloud stream error: " + (e.getMessage() != null ? e.getMessage() : "network failure"));
        }
    }

    private WebResourceResponse handleIntentMeta() {
        try {
            JSONObject obj = new JSONObject();
            if (pendingUri != null && !pendingId.isEmpty()) {
                obj.put("hasFile", true);
                obj.put("id", pendingId);
                obj.put("name", pendingName);
                obj.put("size", pendingSize);
                obj.put("mimeType", pendingMime);
            } else {
                obj.put("hasFile", false);
            }
            Map<String, String> headers = new HashMap<>();
            headers.put("Cache-Control", "no-store");
            byte[] bytes = obj.toString().getBytes(StandardCharsets.UTF_8);
            return new WebResourceResponse("application/json", "UTF-8", 200, "OK", headers, new ByteArrayInputStream(bytes));
        } catch (Exception e) {
            return makeTextResponse(500, "Failed to read shared file metadata.");
        }
    }

    private WebResourceResponse handleIntentStream(WebResourceRequest request) {
        Uri uri = this.pendingUri;
        if (uri == null) {
            return makeTextResponse(404, "No shared file pending.");
        }

        String reqId = request.getUrl().getQueryParameter("id");
        if (reqId != null && !reqId.isEmpty() && !reqId.equals(this.pendingId)) {
            return makeTextResponse(404, "Shared file session expired.");
        }

        try {
            InputStream rawStream = getContentResolver().openInputStream(uri);
            if (rawStream == null) {
                return makeTextResponse(404, "Could not open shared file stream.");
            }

            long totalSize = this.pendingSize;
            String mime = stripMimeParams(this.pendingMime);
            String rangeHeader = null;
            if (request.getRequestHeaders() != null) {
                for (Map.Entry<String, String> entry : request.getRequestHeaders().entrySet()) {
                    if ("range".equalsIgnoreCase(entry.getKey())) {
                        rangeHeader = entry.getValue();
                        break;
                    }
                }
            }

            Map<String, String> headers = new HashMap<>();
            headers.put("Cache-Control", "no-store");
            headers.put("Accept-Ranges", totalSize > 0 ? "bytes" : "none");

            if (rangeHeader != null && totalSize > 0) {
                Matcher rm = Pattern.compile("bytes=(\\d+)-(\\d*)").matcher(rangeHeader);
                if (rm.find()) {
                    long start = Long.parseLong(rm.group(1));
                    long end = rm.group(2).isEmpty() ? totalSize - 1 : Math.min(totalSize - 1, Long.parseLong(rm.group(2)));
                    if (start <= end && start < totalSize) {
                        long skipped = 0;
                        while (skipped < start) {
                            long step = rawStream.skip(start - skipped);
                            if (step <= 0) break;
                            skipped += step;
                        }
                        long length = (end - start) + 1;
                        headers.put("Content-Range", "bytes " + start + "-" + end + "/" + totalSize);
                        headers.put("Content-Length", String.valueOf(length));
                        return new WebResourceResponse(
                            mime,
                            "UTF-8",
                            206,
                            "Partial Content",
                            headers,
                            new BoundedInputStream(rawStream, length)
                        );
                    }
                }
            }

            if (totalSize > 0) {
                headers.put("Content-Length", String.valueOf(totalSize));
            }
            return new WebResourceResponse(mime, "UTF-8", 200, "OK", headers, rawStream);
        } catch (Exception e) {
            return makeTextResponse(500, "Failed to stream shared file: " + (e.getMessage() != null ? e.getMessage() : "IO error"));
        }
    }

    private class LeafReadWebViewClient extends BridgeWebViewClient {
        LeafReadWebViewClient(Bridge bridge) {
            super(bridge);
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            String path = request.getUrl() != null ? request.getUrl().getPath() : null;
            if (path != null) {
                if (path.endsWith("/__leafread_proxy__")) {
                    return handleCloudProxy(request);
                }
                if (path.endsWith("/__leafread_intent_meta__")) {
                    return handleIntentMeta();
                }
                if (path.endsWith("/__leafread_intent_stream__")) {
                    return handleIntentStream(request);
                }
            }
            return super.shouldInterceptRequest(view, request);
        }
    }

    private static class ClosingConnectionStream extends FilterInputStream {
        private final HttpURLConnection conn;

        ClosingConnectionStream(InputStream in, HttpURLConnection conn) {
            super(in);
            this.conn = conn;
        }

        @Override
        public void close() throws IOException {
            try {
                super.close();
            } finally {
                conn.disconnect();
            }
        }
    }

    private static class BoundedInputStream extends FilterInputStream {
        private long remaining;

        BoundedInputStream(InputStream in, long maxBytes) {
            super(in);
            this.remaining = maxBytes;
        }

        @Override
        public int read() throws IOException {
            if (remaining <= 0) return -1;
            int b = super.read();
            if (b != -1) remaining--;
            return b;
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            if (remaining <= 0) return -1;
            int toRead = (int) Math.min(len, remaining);
            int n = super.read(b, off, toRead);
            if (n > 0) remaining -= n;
            return n;
        }
    }
}

package __ANDROID_APP_PACKAGE__;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Collections;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SNIHostName;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;

@CapacitorPlugin(name = "NativeAndroidUpdater")
public class NativeAndroidUpdaterPlugin extends Plugin {
    private static final String UPDATES_SUBDIR = "updates";
    private static final String PART_SUFFIX = ".part";
    private static final String APK_SUFFIX = ".apk";
    private static final int MAX_REDIRECTS = 5;
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 30_000;
    private static final int COPY_BUFFER_BYTES = 32 * 1024;
    private static final long PROGRESS_THROTTLE_MS = 150L;
    private static final long MAX_APK_BYTES = 500L * 1024L * 1024L;
    private static final int MAX_FILENAME_CHARS = 100;
    private static final Pattern SHA256_HEX_PATTERN = Pattern.compile("^[0-9a-fA-F]{64}$");
    private static final Pattern SAFE_FILENAME_CHARS = Pattern.compile("[^A-Za-z0-9._-]");

    private static final String ERR_INVALID_ARGS = "INVALID_ARGS";
    private static final String ERR_INSECURE_URL = "INSECURE_URL";
    private static final String ERR_CANCELLED = "CANCELLED";
    private static final String ERR_SHA256_MISMATCH = "SHA256_MISMATCH";
    private static final String ERR_PERMISSION_REQUIRED = "PERMISSION_REQUIRED";
    private static final String ERR_DOWNLOAD_FAILED = "DOWNLOAD_FAILED";
    private static final String ERR_INSTALL_FAILED = "INSTALL_FAILED";

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final AtomicBoolean cancelRequested = new AtomicBoolean(false);
    private final AtomicBoolean downloadInFlight = new AtomicBoolean(false);
    private final AtomicReference<HttpURLConnection> activeConnection = new AtomicReference<>(null);

    @Override
    public void load() {
        super.load();
        cleanupStaleUpdateFiles();
    }

    @Override
    protected void handleOnDestroy() {
        cancelRequested.set(true);
        disconnectActiveConnection();
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    private void cleanupStaleUpdateFiles() {
        Context ctx = getContext();
        if (ctx == null) {
            return;
        }
        File updatesDir = new File(ctx.getCacheDir(), UPDATES_SUBDIR);
        if (!updatesDir.isDirectory()) {
            return;
        }
        File[] files = updatesDir.listFiles();
        if (files == null) {
            return;
        }
        for (File file : files) {
            if (file == null || !file.isFile()) {
                continue;
            }
            String lower = file.getName().toLowerCase(Locale.US);
            if (lower.endsWith(APK_SUFFIX) || lower.endsWith(PART_SUFFIX)) {
                //noinspection ResultOfMethodCallIgnored
                file.delete();
            }
        }
    }

    private File ensureUpdatesDir(Context ctx) throws IOException {
        File updatesDir = new File(ctx.getCacheDir(), UPDATES_SUBDIR);
        if (!updatesDir.exists() && !updatesDir.mkdirs()) {
            throw new IOException("Unable to create update cache directory");
        }
        if (!updatesDir.isDirectory()) {
            throw new IOException("Update cache path is not a directory");
        }
        return updatesDir.getCanonicalFile();
    }

    private static boolean isWithinDirectory(File candidate, File allowedRoot) {
        if (candidate == null || allowedRoot == null) {
            return false;
        }
        try {
            String candidatePath = candidate.getCanonicalPath();
            String rootPath = allowedRoot.getCanonicalPath();
            String prefix = rootPath.endsWith(File.separator) ? rootPath : rootPath + File.separator;
            return candidatePath.startsWith(prefix);
        } catch (IOException ignored) {
            return false;
        }
    }

    private static String sanitizeApkBaseName(String rawName) {
        String candidate = rawName == null ? "" : rawName.trim();
        int slashIdx = Math.max(candidate.lastIndexOf('/'), candidate.lastIndexOf('\\'));
        if (slashIdx >= 0) {
            candidate = candidate.substring(slashIdx + 1);
        }
        candidate = SAFE_FILENAME_CHARS.matcher(candidate).replaceAll("_");
        while (candidate.contains("..")) {
            candidate = candidate.replace("..", "_");
        }
        String lower = candidate.toLowerCase(Locale.US);
        if (lower.endsWith(PART_SUFFIX)) {
            candidate = candidate.substring(0, candidate.length() - PART_SUFFIX.length());
            lower = candidate.toLowerCase(Locale.US);
        }
        if (lower.endsWith(APK_SUFFIX)) {
            candidate = candidate.substring(0, candidate.length() - APK_SUFFIX.length());
        }
        candidate = candidate.replaceAll("^[._-]+|[._-]+$", "");
        if (candidate.isEmpty()) {
            candidate = "mistake-book-update";
        }
        if (candidate.length() > MAX_FILENAME_CHARS) {
            candidate = candidate.substring(0, MAX_FILENAME_CHARS);
        }
        return candidate;
    }

    private static final Pattern IPV4_LITERAL_PATTERN =
        Pattern.compile("^\\d{1,3}(?:\\.\\d{1,3}){3}$");

    private static String normalizeHost(String rawHost) {
        String host = rawHost == null ? "" : rawHost.trim();
        if (host.startsWith("[") && host.endsWith("]") && host.length() > 2) {
            host = host.substring(1, host.length() - 1);
        }
        while (host.endsWith(".")) {
            host = host.substring(0, host.length() - 1);
        }
        return host;
    }

    private static String formatUrlHost(InetAddress addr) {
        String raw = addr.getHostAddress();
        if (raw == null || raw.isEmpty()) {
            throw new SecurityException("Resolved IP address has no hostAddress");
        }
        int scopeIdx = raw.indexOf('%');
        if (scopeIdx >= 0) {
            raw = raw.substring(0, scopeIdx);
        }
        return addr instanceof Inet6Address ? "[" + raw + "]" : raw;
    }

    private static String buildHostHeader(String cleanHost, int explicitPort) {
        String hostPart = cleanHost.indexOf(':') >= 0 ? "[" + cleanHost + "]" : cleanHost;
        return (explicitPort > 0 && explicitPort != 443) ? hostPart + ":" + explicitPort : hostPart;
    }

    private static boolean isIpLiteral(String host) {
        return host.indexOf(':') >= 0 || IPV4_LITERAL_PATTERN.matcher(host).matches();
    }

    private static InetAddress[] resolveVerifiedPublicAddresses(URL url) throws IOException {
        if (url == null) {
            return null;
        }
        if (!"https".equalsIgnoreCase(url.getProtocol())) {
            return null;
        }
        String userInfo = url.getUserInfo();
        if (userInfo != null && !userInfo.isEmpty()) {
            return null;
        }
        String rawHost = url.getHost();
        if (rawHost == null || rawHost.trim().isEmpty()) {
            return null;
        }
        String host = normalizeHost(rawHost).toLowerCase(Locale.US);
        if (
            host.isEmpty() ||
            host.equals("localhost") ||
            host.endsWith(".localhost") ||
            host.endsWith(".local")
        ) {
            return null;
        }

        // Resolve DNS once and verify ALL returned addresses are public
        InetAddress[] addresses = InetAddress.getAllByName(host);
        if (addresses == null || addresses.length == 0) {
            return null;
        }
        for (InetAddress addr : addresses) {
            if (isNonPublicAddress(addr)) {
                return null;
            }
        }
        return addresses;
    }

    private static boolean isDisallowedHostOrAddress(URL url) throws IOException {
        return resolveVerifiedPublicAddresses(url) == null;
    }

    private static boolean isNonPublicAddress(InetAddress addr) {
        if (addr == null) {
            return true;
        }
        if (
            addr.isAnyLocalAddress() ||
            addr.isLoopbackAddress() ||
            addr.isLinkLocalAddress() ||
            addr.isSiteLocalAddress() ||
            addr.isMulticastAddress()
        ) {
            return true;
        }
        byte[] raw = addr.getAddress();
        if (addr instanceof Inet4Address && raw.length == 4) {
            return isNonPublicIpv4Bytes(raw, 0);
        }
        if (addr instanceof Inet6Address && raw.length == 16) {
            // IPv6 Unique Local Address (fc00::/7)
            if ((raw[0] & 0xfe) == 0xfc) {
                return true;
            }
            // IPv6 Link-Local (fe80::/10)
            if ((raw[0] & 0xff) == 0xfe && (raw[1] & 0xc0) == 0x80) {
                return true;
            }
            // IPv4-mapped IPv6 (::ffff:0:0/96)
            boolean isV4Mapped = true;
            for (int i = 0; i < 10; i++) {
                if (raw[i] != 0) {
                    isV4Mapped = false;
                    break;
                }
            }
            if (isV4Mapped && (raw[10] & 0xff) == 0xff && (raw[11] & 0xff) == 0xff) {
                return isNonPublicIpv4Bytes(raw, 12);
            }
        }
        return false;
    }

    private static boolean isNonPublicIpv4Bytes(byte[] raw, int offset) {
        int b0 = raw[offset] & 0xff;
        int b1 = raw[offset + 1] & 0xff;
        // 0.0.0.0/8 (this network), 127.0.0.0/8 (loopback)
        if (b0 == 0 || b0 == 127) {
            return true;
        }
        // 10.0.0.0/8
        if (b0 == 10) {
            return true;
        }
        // 100.64.0.0/10 (CGNAT)
        if (b0 == 100 && (b1 & 0xc0) == 64) {
            return true;
        }
        // 172.16.0.0/12
        if (b0 == 172 && b1 >= 16 && b1 <= 31) {
            return true;
        }
        // 192.168.0.0/16
        if (b0 == 192 && b1 == 168) {
            return true;
        }
        // 169.254.0.0/16 (link-local)
        if (b0 == 169 && b1 == 254) {
            return true;
        }
        // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved)
        if (b0 >= 224) {
            return true;
        }
        return false;
    }

    private static final class PinnedSSLSocketFactory extends SSLSocketFactory {
        private final SSLSocketFactory delegate;
        private final String originalHost;
        private final InetAddress pinnedAddress;
        private final int defaultPort;
        private final int connectTimeoutMs;

        PinnedSSLSocketFactory(
            SSLSocketFactory delegate,
            String originalHost,
            InetAddress pinnedAddress,
            int defaultPort,
            int connectTimeoutMs
        ) {
            this.delegate = delegate;
            this.originalHost = originalHost;
            this.pinnedAddress = pinnedAddress;
            this.defaultPort = defaultPort;
            this.connectTimeoutMs = connectTimeoutMs;
        }

        @Override
        public String[] getDefaultCipherSuites() {
            return delegate.getDefaultCipherSuites();
        }

        @Override
        public String[] getSupportedCipherSuites() {
            return delegate.getSupportedCipherSuites();
        }

        @Override
        public Socket createSocket() throws IOException {
            return configureTlsSocket(delegate.createSocket());
        }

        @Override
        public Socket createSocket(Socket s, String host, int port, boolean autoClose)
            throws IOException {
            int targetPort = port > 0 ? port : defaultPort;
            boolean canReuse = s != null && s.isConnected() && pinnedAddress.equals(s.getInetAddress());
            Socket wrapped;
            if (canReuse) {
                wrapped = delegate.createSocket(s, originalHost, targetPort, autoClose);
            } else {
                if (s != null) {
                    try {
                        s.close();
                    } catch (IOException ignored) {
                        // Ignore close errors on unverified socket
                    }
                }
                Socket raw = openPinnedRawSocket(targetPort, null, 0);
                wrapped = delegate.createSocket(raw, originalHost, targetPort, true);
            }
            return configureTlsSocket(wrapped);
        }

        @Override
        public Socket createSocket(String host, int port) throws IOException {
            int targetPort = port > 0 ? port : defaultPort;
            Socket raw = openPinnedRawSocket(targetPort, null, 0);
            return configureTlsSocket(delegate.createSocket(raw, originalHost, targetPort, true));
        }

        @Override
        public Socket createSocket(String host, int port, InetAddress localHost, int localPort)
            throws IOException {
            int targetPort = port > 0 ? port : defaultPort;
            Socket raw = openPinnedRawSocket(targetPort, localHost, localPort);
            return configureTlsSocket(delegate.createSocket(raw, originalHost, targetPort, true));
        }

        @Override
        public Socket createSocket(InetAddress host, int port) throws IOException {
            int targetPort = port > 0 ? port : defaultPort;
            Socket raw = openPinnedRawSocket(targetPort, null, 0);
            return configureTlsSocket(delegate.createSocket(raw, originalHost, targetPort, true));
        }

        @Override
        public Socket createSocket(
            InetAddress address,
            int port,
            InetAddress localAddress,
            int localPort
        ) throws IOException {
            int targetPort = port > 0 ? port : defaultPort;
            Socket raw = openPinnedRawSocket(targetPort, localAddress, localPort);
            return configureTlsSocket(delegate.createSocket(raw, originalHost, targetPort, true));
        }

        private Socket openPinnedRawSocket(int port, InetAddress localAddress, int localPort)
            throws IOException {
            Socket socket = new Socket();
            if (localAddress != null) {
                socket.bind(new InetSocketAddress(localAddress, localPort));
            }
            try {
                socket.connect(new InetSocketAddress(pinnedAddress, port), connectTimeoutMs);
            } catch (IOException | RuntimeException err) {
                try {
                    socket.close();
                } catch (IOException ignored) {
                    // Ignore close error
                }
                throw err;
            }
            return socket;
        }

        private Socket configureTlsSocket(Socket socket) {
            if (
                socket instanceof SSLSocket &&
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.N &&
                !isIpLiteral(originalHost)
            ) {
                SSLSocket sslSocket = (SSLSocket) socket;
                SSLParameters params = sslSocket.getSSLParameters();
                params.setServerNames(Collections.singletonList(new SNIHostName(originalHost)));
                sslSocket.setSSLParameters(params);
            }
            return socket;
        }
    }

    private HttpURLConnection openVerifiedHttpsConnection(String initialUrl) throws IOException {
        URL currentUrl = new URL(initialUrl);
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            if (cancelRequested.get()) {
                throw new IOException("Cancelled");
            }
            InetAddress[] verifiedAddresses = resolveVerifiedPublicAddresses(currentUrl);
            if (verifiedAddresses == null || verifiedAddresses.length == 0) {
                throw new SecurityException("Blocked non-HTTPS or non-public download URL");
            }
            final String cleanHost = normalizeHost(currentUrl.getHost());
            final InetAddress pinnedAddress = verifiedAddresses[0];
            final int explicitPort = currentUrl.getPort();
            final int targetPort = explicitPort > 0 ? explicitPort : 443;
            final URL pinnedUrl = new URL(
                "https",
                formatUrlHost(pinnedAddress),
                explicitPort > 0 ? explicitPort : -1,
                currentUrl.getFile()
            );
            final String hostHeader = buildHostHeader(cleanHost, explicitPort);
            final HostnameVerifier defaultVerifier = HttpsURLConnection.getDefaultHostnameVerifier();
            final SSLSocketFactory baseSocketFactory = HttpsURLConnection.getDefaultSSLSocketFactory();

            HttpsURLConnection conn = (HttpsURLConnection) pinnedUrl.openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestMethod("GET");
            conn.setRequestProperty("Host", hostHeader);
            conn.setRequestProperty("Accept", "application/vnd.android.package-archive,application/octet-stream,*/*");
            conn.setRequestProperty("User-Agent", "MistakeBook-Android-Updater/1.0");
            conn.setSSLSocketFactory(
                new PinnedSSLSocketFactory(
                    baseSocketFactory,
                    cleanHost,
                    pinnedAddress,
                    targetPort,
                    CONNECT_TIMEOUT_MS
                )
            );
            conn.setHostnameVerifier((_hostname, session) ->
                defaultVerifier.verify(cleanHost, session)
            );
            activeConnection.set(conn);

            try {
                int code = conn.getResponseCode();
                if (
                    code == HttpURLConnection.HTTP_MOVED_PERM ||
                    code == HttpURLConnection.HTTP_MOVED_TEMP ||
                    code == HttpURLConnection.HTTP_SEE_OTHER ||
                    code == 307 ||
                    code == 308
                ) {
                    String location = conn.getHeaderField("Location");
                    conn.disconnect();
                    activeConnection.compareAndSet(conn, null);
                    if (location == null || location.trim().isEmpty()) {
                        throw new IOException("Redirect response missing Location header");
                    }
                    if (hop == MAX_REDIRECTS) {
                        throw new IOException("Too many redirects");
                    }
                    currentUrl = new URL(currentUrl, location.trim());
                    continue;
                }
                if (code != HttpURLConnection.HTTP_OK) {
                    conn.disconnect();
                    activeConnection.compareAndSet(conn, null);
                    throw new IOException("HTTP " + code);
                }
                return conn;
            } catch (IOException | SecurityException err) {
                conn.disconnect();
                activeConnection.compareAndSet(conn, null);
                throw err;
            }
        }
        throw new IOException("Too many redirects");
    }

    private void disconnectActiveConnection() {
        HttpURLConnection conn = activeConnection.getAndSet(null);
        if (conn != null) {
            try {
                conn.disconnect();
            } catch (Exception ignored) {
                // Ignore disconnect errors during cancellation/teardown
            }
        }
    }

    private void emitProgress(int percent, long downloadedBytes, long totalBytes, String status) {
        JSObject payload = new JSObject();
        payload.put("percent", Math.max(0, Math.min(100, percent)));
        payload.put("downloadedBytes", Math.max(0L, downloadedBytes));
        payload.put("totalBytes", Math.max(0L, totalBytes));
        payload.put("status", status);
        notifyListeners("downloadProgress", payload);
    }

    private static String toHexLower(byte[] bytes) {
        char[] hexChars = "0123456789abcdef".toCharArray();
        char[] out = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            int v = bytes[i] & 0xff;
            out[i * 2] = hexChars[v >>> 4];
            out[i * 2 + 1] = hexChars[v & 0x0f];
        }
        return new String(out);
    }

    @PluginMethod
    public void downloadAndVerifyApk(PluginCall call) {
        final String downloadUrl = call.getString("downloadUrl", "").trim();
        final String expectedSha256 = call.getString("expectedSha256", "").trim();
        final String rawFileName = call.getString("fileName", "mistake-book-update.apk");

        // Fail-Closed: require exact 64-char hex SHA-256 before making any network request
        if (!SHA256_HEX_PATTERN.matcher(expectedSha256).matches()) {
            call.reject("Missing or invalid expected SHA-256 checksum", ERR_INVALID_ARGS);
            return;
        }
        if (downloadUrl.isEmpty()) {
            call.reject("Missing downloadUrl", ERR_INVALID_ARGS);
            return;
        }
        try {
            URL parsed = new URL(downloadUrl);
            if (!"https".equalsIgnoreCase(parsed.getProtocol())) {
                call.reject("Only HTTPS download URLs are permitted", ERR_INSECURE_URL);
                return;
            }
            if (parsed.getUserInfo() != null && !parsed.getUserInfo().isEmpty()) {
                call.reject("Download URL must not include credentials", ERR_INSECURE_URL);
                return;
            }
        } catch (Exception err) {
            call.reject("Invalid downloadUrl", ERR_INVALID_ARGS);
            return;
        }

        if (!downloadInFlight.compareAndSet(false, true)) {
            call.reject("Another update download is already in progress", ERR_DOWNLOAD_FAILED);
            return;
        }

        final Context appContext = getContext() != null ? getContext().getApplicationContext() : null;
        if (appContext == null) {
            downloadInFlight.set(false);
            call.reject("Application context unavailable", ERR_DOWNLOAD_FAILED);
            return;
        }

        final String safeBase = sanitizeApkBaseName(rawFileName);
        final String finalApkName = safeBase + APK_SUFFIX;
        final String expectedLower = expectedSha256.toLowerCase(Locale.US);
        cancelRequested.set(false);

        try {
            executor.execute(() -> {
                File partFile = null;
                HttpURLConnection conn = null;
                long totalBytes = 0L;
                long downloadedBytes = 0L;
                int lastPercent = -1;
                long lastEmitMs = 0L;

                try {
                    File updatesDir = ensureUpdatesDir(appContext);
                    partFile = new File(updatesDir, finalApkName + PART_SUFFIX).getCanonicalFile();
                    File finalFile = new File(updatesDir, finalApkName).getCanonicalFile();

                    if (!isWithinDirectory(partFile, updatesDir) || !isWithinDirectory(finalFile, updatesDir)) {
                        throw new SecurityException("Resolved update file path escaped cache directory");
                    }
                    if (partFile.exists()) {
                        //noinspection ResultOfMethodCallIgnored
                        partFile.delete();
                    }

                    emitProgress(0, 0L, 0L, "downloading");

                    conn = openVerifiedHttpsConnection(downloadUrl);
                    long contentLength = conn.getContentLengthLong();
                    if (contentLength > 0L) {
                        totalBytes = contentLength;
                    }
                    if (totalBytes > MAX_APK_BYTES) {
                        throw new IOException("APK exceeds maximum allowed size");
                    }

                    MessageDigest digest;
                    try {
                        digest = MessageDigest.getInstance("SHA-256");
                    } catch (NoSuchAlgorithmException err) {
                        throw new IOException("SHA-256 algorithm unavailable", err);
                    }

                    try (
                        InputStream is = conn.getInputStream();
                        FileOutputStream fos = new FileOutputStream(partFile)
                    ) {
                        byte[] buf = new byte[COPY_BUFFER_BYTES];
                        int read;
                        while ((read = is.read(buf)) >= 0) {
                            if (cancelRequested.get()) {
                                throw new InterruptedException("Download cancelled");
                            }
                            if (read == 0) {
                                continue;
                            }
                            downloadedBytes += read;
                            if (downloadedBytes > MAX_APK_BYTES) {
                                throw new IOException("APK exceeds maximum allowed size");
                            }
                            digest.update(buf, 0, read);
                            fos.write(buf, 0, read);

                            long nowMs = System.currentTimeMillis();
                            int percent = totalBytes > 0L
                                ? (int) Math.min(99L, (downloadedBytes * 100L) / totalBytes)
                                : 0;
                            if (
                                (totalBytes > 0L && percent != lastPercent && (nowMs - lastEmitMs >= PROGRESS_THROTTLE_MS || percent >= 99)) ||
                                (totalBytes == 0L && nowMs - lastEmitMs >= PROGRESS_THROTTLE_MS)
                            ) {
                                lastPercent = percent;
                                lastEmitMs = nowMs;
                                emitProgress(percent, downloadedBytes, totalBytes, "downloading");
                            }
                        }
                        fos.getFD().sync();
                    }

                    if (cancelRequested.get()) {
                        throw new InterruptedException("Download cancelled");
                    }
                    if (downloadedBytes <= 0L) {
                        throw new IOException("Downloaded APK file is empty");
                    }

                    emitProgress(100, downloadedBytes, totalBytes > 0L ? totalBytes : downloadedBytes, "verifying");

                    String computedHex = toHexLower(digest.digest());
                    boolean matches = MessageDigest.isEqual(
                        computedHex.getBytes(StandardCharsets.UTF_8),
                        expectedLower.getBytes(StandardCharsets.UTF_8)
                    );
                    if (!matches) {
                        if (partFile.exists()) {
                            //noinspection ResultOfMethodCallIgnored
                            partFile.delete();
                        }
                        emitProgress(0, downloadedBytes, totalBytes, "error");
                        call.reject("SHA-256 verification failed", ERR_SHA256_MISMATCH);
                        return;
                    }

                    if (finalFile.exists() && !finalFile.delete()) {
                        throw new IOException("Unable to replace previous APK cache");
                    }
                    if (!partFile.renameTo(finalFile)) {
                        throw new IOException("Unable to finalize verified APK file");
                    }

                    JSObject result = new JSObject();
                    result.put("filePath", finalFile.getCanonicalPath());
                    result.put("fileName", finalApkName);
                    result.put("sha256", computedHex);
                    result.put("sizeBytes", downloadedBytes);
                    call.resolve(result);
                } catch (InterruptedException ignored) {
                    deleteQuietly(partFile);
                    emitProgress(Math.max(0, lastPercent), downloadedBytes, totalBytes, "cancelled");
                    call.reject("Download cancelled", ERR_CANCELLED);
                } catch (SecurityException err) {
                    deleteQuietly(partFile);
                    emitProgress(Math.max(0, lastPercent), downloadedBytes, totalBytes, "error");
                    call.reject(err.getMessage() != null ? err.getMessage() : "Blocked unsafe URL", ERR_INSECURE_URL);
                } catch (Exception err) {
                    deleteQuietly(partFile);
                    if (cancelRequested.get()) {
                        emitProgress(Math.max(0, lastPercent), downloadedBytes, totalBytes, "cancelled");
                        call.reject("Download cancelled", ERR_CANCELLED);
                    } else {
                        emitProgress(Math.max(0, lastPercent), downloadedBytes, totalBytes, "error");
                        call.reject(err.getMessage() != null ? err.getMessage() : "Download failed", ERR_DOWNLOAD_FAILED);
                    }
                } finally {
                    if (conn != null) {
                        try {
                            conn.disconnect();
                        } catch (Exception ignored) {
                            // Ignore disconnect errors
                        }
                        activeConnection.compareAndSet(conn, null);
                    }
                    downloadInFlight.set(false);
                }
            });
        } catch (RejectedExecutionException err) {
            downloadInFlight.set(false);
            call.reject("Updater executor unavailable", ERR_DOWNLOAD_FAILED);
        }
    }

    private static void deleteQuietly(File file) {
        if (file != null && file.exists()) {
            //noinspection ResultOfMethodCallIgnored
            file.delete();
        }
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        cancelRequested.set(true);
        disconnectActiveConnection();
        JSObject result = new JSObject();
        result.put("cancelled", true);
        call.resolve(result);
    }

    private boolean canInstallPackages(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return true;
        }
        return ctx != null && ctx.getPackageManager().canRequestPackageInstalls();
    }

    @PluginMethod
    public void canRequestPackageInstalls(PluginCall call) {
        JSObject result = new JSObject();
        result.put("granted", canInstallPackages(getContext()));
        call.resolve(result);
    }

    @PluginMethod
    public void openUnknownSourcesSettings(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            JSObject result = new JSObject();
            result.put("granted", true);
            call.resolve(result);
            return;
        }
        Context ctx = getContext();
        if (ctx == null) {
            call.reject("Context unavailable", ERR_PERMISSION_REQUIRED);
            return;
        }
        if (canInstallPackages(ctx)) {
            JSObject result = new JSObject();
            result.put("granted", true);
            call.resolve(result);
            return;
        }
        try {
            Intent intent = new Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:" + ctx.getPackageName())
            );
            startActivityForResult(call, intent, "handleUnknownSourcesResult");
        } catch (ActivityNotFoundException err) {
            call.reject("Unable to open unknown app sources settings", ERR_PERMISSION_REQUIRED);
        } catch (Exception err) {
            call.reject(
                err.getMessage() != null ? err.getMessage() : "Unable to open permission settings",
                ERR_PERMISSION_REQUIRED
            );
        }
    }

    @ActivityCallback
    private void handleUnknownSourcesResult(PluginCall call, ActivityResult result) {
        if (call == null) {
            return;
        }
        JSObject payload = new JSObject();
        payload.put("granted", canInstallPackages(getContext()));
        call.resolve(payload);
    }

    @PluginMethod
    public void installApk(PluginCall call) {
        final String rawFilePath = call.getString("filePath", "").trim();
        if (rawFilePath.isEmpty()) {
            call.reject("Missing filePath", ERR_INVALID_ARGS);
            return;
        }
        Context ctx = getContext();
        if (ctx == null) {
            call.reject("Context unavailable", ERR_INSTALL_FAILED);
            return;
        }
        if (!canInstallPackages(ctx)) {
            call.reject("Unknown app sources permission not granted", ERR_PERMISSION_REQUIRED);
            return;
        }

        try {
            File updatesDir = new File(ctx.getCacheDir(), UPDATES_SUBDIR).getCanonicalFile();
            String normalizedPath = rawFilePath.startsWith("file://")
                ? rawFilePath.substring("file://".length())
                : rawFilePath;
            File targetFile = new File(normalizedPath).getCanonicalFile();

            if (!isWithinDirectory(targetFile, updatesDir)) {
                call.reject("APK path must be inside cacheDir/updates/", ERR_INVALID_ARGS);
                return;
            }
            if (!targetFile.getName().toLowerCase(Locale.US).endsWith(APK_SUFFIX)) {
                call.reject("Target file must be an APK", ERR_INVALID_ARGS);
                return;
            }
            if (!targetFile.exists() || !targetFile.isFile() || targetFile.length() <= 0L) {
                call.reject("APK file does not exist or is empty", ERR_INSTALL_FAILED);
                return;
            }
            if (!verifyApkArchiveIntegrity(ctx, targetFile)) {
                call.reject(
                    "APK verification failed (package, signing certificate, or version mismatch)",
                    ERR_INSTALL_FAILED
                );
                return;
            }

            Uri apkUri = FileProvider.getUriForFile(
                ctx,
                ctx.getPackageName() + ".fileprovider",
                targetFile
            );
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(apkUri, "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(intent);

            JSObject result = new JSObject();
            result.put("launched", true);
            call.resolve(result);
        } catch (ActivityNotFoundException | SecurityException err) {
            call.reject(
                err.getMessage() != null ? err.getMessage() : "Unable to launch package installer",
                ERR_INSTALL_FAILED
            );
        } catch (Exception err) {
            call.reject(
                err.getMessage() != null ? err.getMessage() : "Unable to launch package installer",
                ERR_INSTALL_FAILED
            );
        }
    }

    @SuppressWarnings("deprecation")
    private static boolean verifyApkArchiveIntegrity(Context ctx, File apkFile) {
        try {
            PackageManager pm = ctx.getPackageManager();
            int flags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? PackageManager.GET_SIGNING_CERTIFICATES
                : PackageManager.GET_SIGNATURES;
            PackageInfo archiveInfo = pm.getPackageArchiveInfo(apkFile.getAbsolutePath(), flags);
            if (archiveInfo == null || archiveInfo.packageName == null) {
                return false;
            }
            if (!ctx.getPackageName().equals(archiveInfo.packageName)) {
                return false;
            }
            PackageInfo installedInfo = pm.getPackageInfo(ctx.getPackageName(), flags);
            long archiveVersion = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? archiveInfo.getLongVersionCode()
                : archiveInfo.versionCode;
            long installedVersion = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? installedInfo.getLongVersionCode()
                : installedInfo.versionCode;
            if (archiveVersion <= installedVersion) {
                return false;
            }
            Set<String> archiveDigests = extractSigningCertSha256Set(archiveInfo);
            Set<String> installedDigests = extractSigningCertSha256Set(installedInfo);
            return !archiveDigests.isEmpty() && archiveDigests.equals(installedDigests);
        } catch (Exception ignored) {
            return false;
        }
    }

    @SuppressWarnings("deprecation")
    private static Set<String> extractSigningCertSha256Set(PackageInfo info)
        throws NoSuchAlgorithmException {
        Set<String> out = new HashSet<>();
        Signature[] signatures;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            if (info.signingInfo == null) {
                return out;
            }
            signatures = info.signingInfo.hasMultipleSigners()
                ? info.signingInfo.getApkContentsSigners()
                : info.signingInfo.getSigningCertificateHistory();
        } else {
            signatures = info.signatures;
        }
        if (signatures == null || signatures.length == 0) {
            return out;
        }
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        for (Signature sig : signatures) {
            if (sig == null) {
                continue;
            }
            digest.reset();
            byte[] hash = digest.digest(sig.toByteArray());
            StringBuilder hex = new StringBuilder(hash.length * 2);
            for (byte b : hash) {
                hex.append(String.format(Locale.US, "%02x", b));
            }
            out.add(hex.toString());
        }
        return out;
    }
}

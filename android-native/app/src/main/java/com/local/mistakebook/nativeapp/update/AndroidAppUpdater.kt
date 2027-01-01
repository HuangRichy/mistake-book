package com.local.mistakebook.nativeapp.update

import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import com.local.mistakebook.nativeapp.BuildConfig
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.URL
import java.net.URLEncoder
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory
import kotlin.math.min

enum class UpdateChannel(val id: String) {
    STABLE("stable"),
    SNAPSHOT("snapshot");

    companion object {
        fun fromId(raw: String?): UpdateChannel =
            entries.firstOrNull { it.id.equals(raw, ignoreCase = true) } ?: SNAPSHOT
    }
}

data class NativeUpdateRelease(
    val tag: String,
    val version: String,
    val versionCode: Int?,
    val title: String,
    val notes: String,
    val assetName: String,
    val downloadUrl: String,
    val sizeBytes: Long,
    val sha256: String,
    val isPrerelease: Boolean,
    val releaseUrl: String,
)

data class UpdateDownloadProgress(
    val percent: Int,
    val downloadedBytes: Long,
    val totalBytes: Long,
)

sealed interface UpdateCheckResult {
    data class UpdateAvailable(val release: NativeUpdateRelease) : UpdateCheckResult
    data class UpToDate(val currentVersion: String, val latestVersion: String?) : UpdateCheckResult
    data class Failed(val message: String, val isHashError: Boolean = false) : UpdateCheckResult
}

class UpdateCancelledException : RuntimeException("Update download cancelled")

class UpdateIntegrityException(message: String) : RuntimeException(message)

/**
 * Self-update client for the native Android app (arm64-v8a).
 *
 * Security invariants:
 * - Release metadata and SHA-256 digests are fetched ONLY from official GitHub hosts.
 * - Optional HTTPS mirror is used ONLY for accelerating APK byte downloads; SHA-256 stays
 *   pinned to the official GitHub digest (Fail-Closed if missing or invalid).
 * - Every HTTP hop enforces HTTPS and rejects private/loopback/link-local/CGNAT IPs (SSRF guard).
 * - Partial files are deleted immediately on cancellation, failure, or hash mismatch.
 */
object AndroidAppUpdater {

    const val GITHUB_REPO = "HuangRichy/mistake-book"
    private const val RELEASES_API_URL = "https://api.github.com/repos/$GITHUB_REPO/releases?per_page=20"
    private const val UPDATES_SUBDIR = "updates"
    private const val NATIVE_APK_SUFFIX = "-android-native-arm64.apk"
    private const val MAX_REDIRECTS = 5
    private const val MAX_METADATA_BYTES = 4 * 1024 * 1024 // 4 MB
    private const val MAX_SUMS_BYTES = 512 * 1024 // 512 KB
    private const val MAX_APK_BYTES = 512L * 1024L * 1024L // 512 MB
    private const val CONNECT_TIMEOUT_MS = 15_000
    private const val READ_TIMEOUT_MS = 45_000
    private const val BUFFER_SIZE = 64 * 1024
    private val USER_AGENT = "MistakeBook-Android-Native/${BuildConfig.VERSION_NAME}"

    private val OFFICIAL_GITHUB_HOSTS = setOf(
        "api.github.com",
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
        "github-releases.githubusercontent.com",
    )

    private val HEX_64_REGEX = Regex("^[0-9a-fA-F]{64}$")
    private val DIGEST_REGEX = Regex("^sha256:([0-9a-fA-F]{64})$", RegexOption.IGNORE_CASE)
    private val SUMS_LINE_REGEX = Regex("^([0-9a-fA-F]{64})\\s+\\*?(.+)$")
    private val SEMVER_REGEX = Regex("^v?(\\d+)\\.(\\d+)\\.(\\d+)(?:-([0-9A-Za-z.-]+))?(?:\\+.*)?$", RegexOption.IGNORE_CASE)
    private val SAFE_SEGMENT_REGEX = Regex("^[A-Za-z0-9._+-]{1,128}$")
    private val NUMERIC_ID_REGEX = Regex("^[0-9]+$")
    private val LAST_NUMBER_REGEX = Regex("(\\d+)(?!.*\\d)")

    private val json = Json { ignoreUnknownKeys = true }

    fun updatesDir(context: Context): File =
        File(context.applicationContext.cacheDir, UPDATES_SUBDIR)

    /**
     * Deletes stale `.apk` and `.part` files inside `cacheDir/updates`.
     */
    fun cleanupStaleApks(context: Context): Int {
        val dir = updatesDir(context)
        if (!dir.exists() || !dir.isDirectory) return 0
        var deleted = 0
        dir.listFiles()?.forEach { file ->
            if (!file.isFile) return@forEach
            val lower = file.name.lowercase()
            if (lower.endsWith(".apk") || lower.endsWith(".part")) {
                if (runCatching { file.delete() }.getOrDefault(false)) {
                    deleted += 1
                }
            }
        }
        return deleted
    }

    /**
     * Validates an optional HTTPS mirror base URL for APK downloads.
     * Returns empty string when blank, or null if invalid/unsafe.
     */
    fun validateMirrorBaseUrl(raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ""
        val parsed = runCatching { URL(trimmed) }.getOrNull() ?: return null
        if (!parsed.protocol.equals("https", ignoreCase = true)) return null
        if (parsed.host.isNullOrBlank()) return null
        if (!parsed.userInfo.isNullOrEmpty()) return null
        if (parsed.query != null || parsed.ref != null) return null
        if (!isPublicHost(parsed.host)) return null
        return trimmed
    }

    suspend fun checkForUpdate(
        channel: UpdateChannel,
        mirrorBaseUrl: String = "",
    ): UpdateCheckResult = withContext(Dispatchers.IO) {
        if (mirrorBaseUrl.isNotBlank() && validateMirrorBaseUrl(mirrorBaseUrl) == null) {
            return@withContext UpdateCheckResult.Failed("镜像地址无效，仅支持公网 HTTPS 地址")
        }

        val currentVersion = BuildConfig.VERSION_NAME
        val currentVersionCode = BuildConfig.VERSION_CODE

        val bodyText = runCatching {
            fetchTextStrict(
                urlString = RELEASES_API_URL,
                officialGitHubOnly = true,
                maxBytes = MAX_METADATA_BYTES,
                acceptHeader = "application/vnd.github+json",
            )
        }.getOrElse { err ->
            return@withContext UpdateCheckResult.Failed(err.message ?: "无法连接 GitHub 发布源")
        }

        val array = runCatching { json.parseToJsonElement(bodyText) as? JsonArray }
            .getOrNull()
            ?: return@withContext UpdateCheckResult.Failed("发布信息格式无效")

        data class Candidate(
            val tag: String,
            val version: String,
            val versionCode: Int?,
            val title: String,
            val notes: String,
            val assetName: String,
            val canonicalDownloadUrl: String,
            val sizeBytes: Long,
            val digestSha256: String?,
            val sumsUrl: String?,
            val isPrerelease: Boolean,
            val releaseUrl: String,
            val parsedSemVer: SemVer,
        )

        val candidates = ArrayList<Candidate>()
        for (element in array) {
            val obj = element as? JsonObject ?: continue
            val isDraft = obj["draft"]?.jsonPrimitive?.booleanOrNull == true
            if (isDraft) continue

            val tag = obj["tag_name"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
            if (tag.isEmpty() || tag.length > 64) continue
            if (tag.startsWith("setup-v", ignoreCase = true)) continue
            if (!isSafePathSegment(tag)) continue

            val parsedSemVer = parseSemVer(tag) ?: continue
            val isPrerelease = (obj["prerelease"]?.jsonPrimitive?.booleanOrNull == true) ||
                parsedSemVer.prerelease != null

            if (channel == UpdateChannel.STABLE && isPrerelease) continue

            val assets = obj["assets"] as? JsonArray ?: continue
            var matchedAsset: JsonObject? = null
            var sumsAsset: JsonObject? = null

            for (assetEl in assets) {
                val assetObj = assetEl as? JsonObject ?: continue
                val name = assetObj["name"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                if (name.isEmpty() || !isSafePathSegment(name)) continue
                if (name.equals("SHA256SUMS.txt", ignoreCase = true)) {
                    sumsAsset = assetObj
                } else if (isNativeArm64ApkAsset(name)) {
                    matchedAsset = assetObj
                }
            }

            val apkAsset = matchedAsset ?: continue
            val assetName = apkAsset["name"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
            val rawBrowserUrl = apkAsset["browser_download_url"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
            if (rawBrowserUrl.isNotEmpty() && !isOfficialGitHubUrl(rawBrowserUrl)) continue

            val sizeBytes = apkAsset["size"]?.jsonPrimitive?.longOrNull?.coerceAtLeast(0L) ?: 0L
            val digestSha = parseDigestSha256(apkAsset["digest"]?.jsonPrimitive?.contentOrNull)
            val encodedTag = encodePathSegment(tag)
            val encodedAsset = encodePathSegment(assetName)
            val canonicalDownloadUrl = "https://github.com/$GITHUB_REPO/releases/download/$encodedTag/$encodedAsset"
            val sumsUrl = if (sumsAsset != null) {
                val sumsName = sumsAsset["name"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                val rawSumsUrl = sumsAsset["browser_download_url"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                if (rawSumsUrl.isEmpty() || isOfficialGitHubUrl(rawSumsUrl)) {
                    "https://github.com/$GITHUB_REPO/releases/download/$encodedTag/${encodePathSegment(sumsName)}"
                } else {
                    null
                }
            } else {
                null
            }

            val version = tag.removePrefix("v").removePrefix("V")
            val versionCode = computeVersionCode(version)
            val title = obj["name"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty().ifBlank { tag }
            val notes = obj["body"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
            val releaseUrl = "https://github.com/$GITHUB_REPO/releases/tag/$encodedTag"

            candidates.add(
                Candidate(
                    tag = tag,
                    version = version,
                    versionCode = versionCode,
                    title = title,
                    notes = notes,
                    assetName = assetName,
                    canonicalDownloadUrl = canonicalDownloadUrl,
                    sizeBytes = sizeBytes,
                    digestSha256 = digestSha,
                    sumsUrl = sumsUrl,
                    isPrerelease = isPrerelease,
                    releaseUrl = releaseUrl,
                    parsedSemVer = parsedSemVer,
                ),
            )
        }

        val best = candidates.maxWithOrNull { a, b ->
            val semCmp = compareSemVer(a.parsedSemVer, b.parsedSemVer)
            if (semCmp != 0) semCmp else (a.versionCode ?: 0).compareTo(b.versionCode ?: 0)
        } ?: return@withContext UpdateCheckResult.UpToDate(currentVersion = currentVersion, latestVersion = null)

        val currentParsed = parseSemVer(currentVersion)
        val isNewer = if (currentParsed != null) {
            val cmp = compareSemVer(best.parsedSemVer, currentParsed)
            cmp > 0 || (cmp == 0 && best.versionCode != null && best.versionCode > currentVersionCode)
        } else {
            best.version != currentVersion
        }

        if (!isNewer) {
            return@withContext UpdateCheckResult.UpToDate(
                currentVersion = currentVersion,
                latestVersion = best.version,
            )
        }

        // Fail-Closed: resolve official SHA-256 strictly from GitHub API digest or official SHA256SUMS.txt
        val officialSha256 = best.digestSha256 ?: best.sumsUrl?.let { sumsUrl ->
            runCatching {
                val sumsText = fetchTextStrict(
                    urlString = sumsUrl,
                    officialGitHubOnly = true,
                    maxBytes = MAX_SUMS_BYTES,
                    acceptHeader = "text/plain",
                )
                parseSha256FromSums(sumsText, best.assetName)
            }.getOrNull()
        }

        if (officialSha256 == null || !HEX_64_REGEX.matches(officialSha256)) {
            return@withContext UpdateCheckResult.Failed(
                message = "Missing or invalid official SHA-256 digest for ${best.tag}",
                isHashError = true,
            )
        }

        UpdateCheckResult.UpdateAvailable(
            NativeUpdateRelease(
                tag = best.tag,
                version = best.version,
                versionCode = best.versionCode,
                title = best.title,
                notes = best.notes,
                assetName = best.assetName,
                downloadUrl = best.canonicalDownloadUrl,
                sizeBytes = best.sizeBytes,
                sha256 = officialSha256.lowercase(),
                isPrerelease = best.isPrerelease,
                releaseUrl = best.releaseUrl,
            ),
        )
    }

    /**
     * Downloads the release APK with optional mirror fallback while pinning SHA-256 to official GitHub.
     * Enforces HTTPS + per-hop SSRF private/loopback IP rejection (max 5 redirects).
     */
    suspend fun downloadAndVerify(
        context: Context,
        release: NativeUpdateRelease,
        mirrorBaseUrl: String = "",
        isCancelled: () -> Boolean = { false },
        onProgress: (UpdateDownloadProgress) -> Unit = {},
    ): File = withContext(Dispatchers.IO) {
        val expectedSha = release.sha256.trim().lowercase()
        if (!HEX_64_REGEX.matches(expectedSha)) {
            throw UpdateIntegrityException("Invalid expected SHA-256 digest")
        }
        if (!isOfficialGitHubUrl(release.downloadUrl)) {
            throw SecurityException("Release download URL must point to official GitHub")
        }
        if (!isNativeArm64ApkAsset(release.assetName)) {
            throw IllegalArgumentException("Release asset is not a native arm64 APK: ${release.assetName}")
        }

        val dir = updatesDir(context).apply { mkdirs() }
        val canonicalDir = dir.canonicalFile
        val safeBaseName = sanitizeSafeFileName(release.assetName)
        val targetApk = File(canonicalDir, safeBaseName).canonicalFile
        val partFile = File(canonicalDir, "$safeBaseName.part").canonicalFile

        require(isContainedIn(canonicalDir, targetApk) && isContainedIn(canonicalDir, partFile)) {
            "Resolved update file path escaped updates directory"
        }

        val candidates = ArrayList<DownloadCandidate>()
        val validatedMirror = validateMirrorBaseUrl(mirrorBaseUrl)
        if (!validatedMirror.isNullOrEmpty()) {
            val mirrored = applyMirror(release.downloadUrl, validatedMirror)
            candidates.add(DownloadCandidate(url = mirrored, officialGitHubOnly = false))
        }
        candidates.add(DownloadCandidate(url = release.downloadUrl, officialGitHubOnly = true))

        var lastError: Throwable? = null
        for ((idx, candidate) in candidates.withIndex()) {
            if (isCancelled()) {
                deleteQuietly(partFile)
                throw UpdateCancelledException()
            }
            deleteQuietly(partFile)

            try {
                downloadSingleCandidate(
                    candidate = candidate,
                    partFile = partFile,
                    expectedSizeBytes = release.sizeBytes,
                    expectedSha256 = expectedSha,
                    isCancelled = isCancelled,
                    onProgress = onProgress,
                )
                if (isCancelled()) {
                    deleteQuietly(partFile)
                    throw UpdateCancelledException()
                }
                moveAtomically(partFile, targetApk)
                return@withContext targetApk
            } catch (err: UpdateCancelledException) {
                deleteQuietly(partFile)
                throw err
            } catch (err: UpdateIntegrityException) {
                // Fail-Closed: delete .part immediately and refuse unverified/tampered bytes
                deleteQuietly(partFile)
                throw err
            } catch (err: Throwable) {
                deleteQuietly(partFile)
                lastError = err
                if (idx == candidates.lastIndex) break
            }
        }
        throw lastError ?: IllegalStateException("Update download failed")
    }

    fun canRequestPackageInstalls(context: Context): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.packageManager.canRequestPackageInstalls()
        } else {
            true
        }

    fun buildUnknownSourcesIntent(context: Context): Intent =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${context.packageName}"),
            )
        } else {
            Intent(Settings.ACTION_SECURITY_SETTINGS)
        }

    fun launchApkInstaller(context: Context, apkFile: File): Boolean {
        if (!apkFile.exists() || !apkFile.isFile) return false
        val canonicalDir = updatesDir(context).canonicalFile
        val canonicalApk = apkFile.canonicalFile
        if (!isContainedIn(canonicalDir, canonicalApk)) return false
        if (!verifyApkMatchesInstalledApp(context, canonicalApk)) return false

        val uri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.fileprovider",
            canonicalApk,
        )
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        return runCatching {
            context.startActivity(intent)
            true
        }.getOrDefault(false)
    }

    @Suppress("DEPRECATION")
    private fun verifyApkMatchesInstalledApp(context: Context, apkFile: File): Boolean {
        return runCatching {
            val pm = context.packageManager
            val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                PackageManager.GET_SIGNING_CERTIFICATES
            } else {
                PackageManager.GET_SIGNATURES
            }
            val archiveInfo = pm.getPackageArchiveInfo(apkFile.absolutePath, flags) ?: return false
            val installedInfo = pm.getPackageInfo(context.packageName, flags)

            if (archiveInfo.packageName != context.packageName) return false

            val archiveVersion = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                archiveInfo.longVersionCode
            } else {
                archiveInfo.versionCode.toLong()
            }
            val installedVersion = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                installedInfo.longVersionCode
            } else {
                installedInfo.versionCode.toLong()
            }
            if (archiveVersion <= installedVersion) return false

            val archiveDigests = signingCertSha256Digests(archiveInfo)
            val installedDigests = signingCertSha256Digests(installedInfo)
            archiveDigests.isNotEmpty() && archiveDigests == installedDigests
        }.getOrDefault(false)
    }

    @Suppress("DEPRECATION")
    private fun signingCertSha256Digests(info: PackageInfo): Set<String> {
        val signatures: Array<Signature> = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val signingInfo = info.signingInfo ?: return emptySet()
            if (signingInfo.hasMultipleSigners()) {
                signingInfo.apkContentsSigners ?: emptyArray()
            } else {
                signingInfo.signingCertificateHistory ?: emptyArray()
            }
        } else {
            info.signatures ?: emptyArray()
        }
        if (signatures.isEmpty()) return emptySet()
        val digest = MessageDigest.getInstance("SHA-256")
        return signatures.mapTo(mutableSetOf()) { sig ->
            digest.reset()
            digest.digest(sig.toByteArray()).joinToString("") { "%02x".format(it) }
        }
    }

    private data class DownloadCandidate(
        val url: String,
        val officialGitHubOnly: Boolean,
    )

    private fun downloadSingleCandidate(
        candidate: DownloadCandidate,
        partFile: File,
        expectedSizeBytes: Long,
        expectedSha256: String,
        isCancelled: () -> Boolean,
        onProgress: (UpdateDownloadProgress) -> Unit,
    ) {
        val conn = openSafeHttpsConnection(
            startUrl = candidate.url,
            officialGitHubOnly = candidate.officialGitHubOnly,
            acceptHeader = "application/vnd.android.package-archive, application/octet-stream",
        )
        try {
            val contentLength = conn.contentLengthLong.takeIf { it > 0L } ?: expectedSizeBytes
            if (contentLength > MAX_APK_BYTES) {
                error("APK exceeds maximum allowed size ($contentLength bytes)")
            }

            val digest = MessageDigest.getInstance("SHA-256")
            var downloaded = 0L
            var lastReportedPercent = -1
            var lastReportedAtMs = 0L
            val header = ByteArray(4)
            var headerFilled = 0
            val buffer = ByteArray(BUFFER_SIZE)

            conn.inputStream.use { input ->
                FileOutputStream(partFile).use { output ->
                    while (true) {
                        if (isCancelled()) throw UpdateCancelledException()
                        val read = input.read(buffer)
                        if (read <= 0) break

                        if (headerFilled < header.size) {
                            val toCopy = min(header.size - headerFilled, read)
                            System.arraycopy(buffer, 0, header, headerFilled, toCopy)
                            headerFilled += toCopy
                        }

                        downloaded += read
                        if (downloaded > MAX_APK_BYTES) {
                            error("APK stream exceeded maximum allowed size")
                        }

                        output.write(buffer, 0, read)
                        digest.update(buffer, 0, read)

                        val now = System.currentTimeMillis()
                        val percent = if (contentLength > 0L) {
                            ((downloaded * 100L) / contentLength).toInt().coerceIn(0, 99)
                        } else {
                            0
                        }
                        if (percent != lastReportedPercent || now - lastReportedAtMs >= 150L) {
                            lastReportedPercent = percent
                            lastReportedAtMs = now
                            onProgress(
                                UpdateDownloadProgress(
                                    percent = percent,
                                    downloadedBytes = downloaded,
                                    totalBytes = contentLength,
                                ),
                            )
                        }
                    }
                    output.fd.sync()
                }
            }

            if (isCancelled()) throw UpdateCancelledException()
            if (downloaded <= 0L) error("Downloaded APK is empty")
            if (headerFilled < 4 || !isZipMagic(header)) {
                throw UpdateIntegrityException("Downloaded file is not a valid APK archive")
            }

            val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
            if (!actualSha.equals(expectedSha256, ignoreCase = true)) {
                throw UpdateIntegrityException("SHA-256 verification failed")
            }

            onProgress(
                UpdateDownloadProgress(
                    percent = 100,
                    downloadedBytes = downloaded,
                    totalBytes = if (contentLength > 0L) contentLength else downloaded,
                ),
            )
        } finally {
            conn.disconnect()
        }
    }

    private fun fetchTextStrict(
        urlString: String,
        officialGitHubOnly: Boolean,
        maxBytes: Int,
        acceptHeader: String,
    ): String {
        val conn = openSafeHttpsConnection(
            startUrl = urlString,
            officialGitHubOnly = officialGitHubOnly,
            acceptHeader = acceptHeader,
        )
        try {
            val contentLength = conn.contentLengthLong
            if (contentLength > maxBytes) {
                error("Response exceeded maximum size ($contentLength bytes)")
            }
            conn.inputStream.use { input ->
                val out = java.io.ByteArrayOutputStream()
                val buf = ByteArray(16 * 1024)
                var total = 0
                while (true) {
                    val read = input.read(buf)
                    if (read <= 0) break
                    total += read
                    if (total > maxBytes) {
                        error("Response stream exceeded maximum size")
                    }
                    out.write(buf, 0, read)
                }
                return out.toString(Charsets.UTF_8.name())
            }
        } finally {
            conn.disconnect()
        }
    }

    private fun openSafeHttpsConnection(
        startUrl: String,
        officialGitHubOnly: Boolean,
        acceptHeader: String,
    ): HttpURLConnection {
        var currentUrl = URL(startUrl)
        var hops = 0
        while (true) {
            if (!currentUrl.protocol.equals("https", ignoreCase = true)) {
                throw SecurityException("Blocked non-HTTPS URL during update")
            }
            if (!currentUrl.userInfo.isNullOrEmpty()) {
                throw SecurityException("Blocked URL containing userinfo credentials")
            }
            val rawHost = currentUrl.host
            if (rawHost.isNullOrBlank()) {
                throw SecurityException("Blocked URL with empty host")
            }
            val cleanHost = normalizeHost(rawHost)
            if (cleanHost.isEmpty()) {
                throw SecurityException("Blocked URL with empty host")
            }
            if (officialGitHubOnly && !isOfficialGitHubHost(cleanHost)) {
                throw SecurityException("Blocked redirect outside official GitHub hosts: $cleanHost")
            }
            val verifiedAddresses = resolveVerifiedPublicAddresses(cleanHost)
                ?: throw SecurityException("Blocked private or loopback host: $cleanHost")
            val pinnedAddress = verifiedAddresses.first()
            val explicitPort = currentUrl.port
            val targetPort = if (explicitPort > 0) explicitPort else 443
            val pinnedUrl = URL(
                "https",
                formatUrlHost(pinnedAddress),
                if (explicitPort > 0) explicitPort else -1,
                currentUrl.file,
            )
            val hostHeader = buildHostHeader(cleanHost, explicitPort)
            val defaultVerifier = HttpsURLConnection.getDefaultHostnameVerifier()
            val baseSocketFactory = HttpsURLConnection.getDefaultSSLSocketFactory()

            val conn = (pinnedUrl.openConnection() as HttpsURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                requestMethod = "GET"
                setRequestProperty("Host", hostHeader)
                setRequestProperty("User-Agent", USER_AGENT)
                setRequestProperty("Accept", acceptHeader)
                sslSocketFactory = PinnedSSLSocketFactory(
                    delegate = baseSocketFactory,
                    originalHost = cleanHost,
                    pinnedAddress = pinnedAddress,
                    defaultPort = targetPort,
                    connectTimeoutMs = CONNECT_TIMEOUT_MS,
                )
                hostnameVerifier = HostnameVerifier { _, session ->
                    defaultVerifier.verify(cleanHost, session)
                }
            }
            val code = try {
                conn.responseCode
            } catch (err: Throwable) {
                conn.disconnect()
                throw err
            }
            if (code in listOf(301, 302, 303, 307, 308)) {
                val location = conn.getHeaderField("Location")
                conn.disconnect()
                if (location.isNullOrBlank()) {
                    error("Redirect response missing Location header")
                }
                hops += 1
                if (hops > MAX_REDIRECTS) {
                    error("Too many redirects (exceeded $MAX_REDIRECTS)")
                }
                currentUrl = URL(currentUrl, location)
                continue
            }
            if (code !in 200..299) {
                conn.disconnect()
                if (code == 403 || code == 429) {
                    error("GitHub API rate limit reached (HTTP $code)")
                }
                error("HTTP $code")
            }
            return conn
        }
    }

    private fun isOfficialGitHubHost(rawHost: String): Boolean {
        val host = normalizeHost(rawHost).lowercase()
        return host in OFFICIAL_GITHUB_HOSTS
    }

    private fun isOfficialGitHubUrl(rawUrl: String): Boolean {
        val url = runCatching { URL(rawUrl) }.getOrNull() ?: return false
        return url.protocol.equals("https", ignoreCase = true) &&
            url.userInfo.isNullOrEmpty() &&
            isOfficialGitHubHost(url.host)
    }

    private fun normalizeHost(rawHost: String): String =
        rawHost.trim().removePrefix("[").removeSuffix("]").trimEnd('.')

    private fun formatUrlHost(addr: InetAddress): String {
        val raw = addr.hostAddress?.substringBefore('%')
            ?: throw SecurityException("Resolved IP address has no hostAddress")
        return if (addr is Inet6Address) "[$raw]" else raw
    }

    private fun buildHostHeader(cleanHost: String, explicitPort: Int): String {
        val hostPart = if (cleanHost.contains(':')) "[$cleanHost]" else cleanHost
        return if (explicitPort > 0 && explicitPort != 443) "$hostPart:$explicitPort" else hostPart
    }

    private fun isIpLiteral(host: String): Boolean {
        if (host.contains(':')) return true
        return IPV4_LITERAL_REGEX.matches(host)
    }

    private val IPV4_LITERAL_REGEX = Regex("^\\d{1,3}(?:\\.\\d{1,3}){3}$")

    private class PinnedSSLSocketFactory(
        private val delegate: SSLSocketFactory,
        private val originalHost: String,
        private val pinnedAddress: InetAddress,
        private val defaultPort: Int,
        private val connectTimeoutMs: Int,
    ) : SSLSocketFactory() {

        override fun getDefaultCipherSuites(): Array<String> = delegate.defaultCipherSuites

        override fun getSupportedCipherSuites(): Array<String> = delegate.supportedCipherSuites

        override fun createSocket(): Socket = configureTlsSocket(delegate.createSocket())

        override fun createSocket(s: Socket?, host: String?, port: Int, autoClose: Boolean): Socket {
            val targetPort = if (port > 0) port else defaultPort
            val canReuse = s != null && s.isConnected && s.inetAddress == pinnedAddress
            val wrapped = if (canReuse) {
                delegate.createSocket(s, originalHost, targetPort, autoClose)
            } else {
                if (s != null) {
                    runCatching { s.close() }
                }
                val raw = openPinnedRawSocket(targetPort, null, 0)
                delegate.createSocket(raw, originalHost, targetPort, true)
            }
            return configureTlsSocket(wrapped)
        }

        override fun createSocket(host: String?, port: Int): Socket {
            val targetPort = if (port > 0) port else defaultPort
            val raw = openPinnedRawSocket(targetPort, null, 0)
            return configureTlsSocket(delegate.createSocket(raw, originalHost, targetPort, true))
        }

        override fun createSocket(
            host: String?,
            port: Int,
            localHost: InetAddress?,
            localPort: Int,
        ): Socket {
            val targetPort = if (port > 0) port else defaultPort
            val raw = openPinnedRawSocket(targetPort, localHost, localPort)
            return configureTlsSocket(delegate.createSocket(raw, originalHost, targetPort, true))
        }

        override fun createSocket(host: InetAddress?, port: Int): Socket {
            val targetPort = if (port > 0) port else defaultPort
            val raw = openPinnedRawSocket(targetPort, null, 0)
            return configureTlsSocket(delegate.createSocket(raw, originalHost, targetPort, true))
        }

        override fun createSocket(
            address: InetAddress?,
            port: Int,
            localAddress: InetAddress?,
            localPort: Int,
        ): Socket {
            val targetPort = if (port > 0) port else defaultPort
            val raw = openPinnedRawSocket(targetPort, localAddress, localPort)
            return configureTlsSocket(delegate.createSocket(raw, originalHost, targetPort, true))
        }

        private fun openPinnedRawSocket(
            port: Int,
            localAddress: InetAddress?,
            localPort: Int,
        ): Socket {
            val socket = Socket()
            if (localAddress != null) {
                socket.bind(InetSocketAddress(localAddress, localPort))
            }
            try {
                socket.connect(InetSocketAddress(pinnedAddress, port), connectTimeoutMs)
            } catch (err: Throwable) {
                runCatching { socket.close() }
                throw err
            }
            return socket
        }

        private fun configureTlsSocket(socket: Socket): Socket {
            if (socket is SSLSocket && Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && !isIpLiteral(originalHost)) {
                val params = socket.sslParameters
                params.serverNames = listOf(SNIHostName(originalHost))
                socket.sslParameters = params
            }
            return socket
        }
    }

    /**
     * Resolves host and rejects loopback, private RFC1918, link-local, CGNAT, unspecified,
     * multicast, IPv6 ULA, and IPv4-mapped IPv6 private addresses to prevent SSRF.
     */
    internal fun isPublicHost(rawHost: String): Boolean =
        resolveVerifiedPublicAddresses(rawHost) != null

    private fun resolveVerifiedPublicAddresses(rawHost: String): Array<InetAddress>? {
        val cleaned = normalizeHost(rawHost)
        if (cleaned.isEmpty()) return null
        val lower = cleaned.lowercase()
        if (lower == "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local")) {
            return null
        }
        val addresses = runCatching { InetAddress.getAllByName(cleaned) }.getOrNull()
            ?: return null
        if (addresses.isEmpty()) return null
        return if (addresses.all { isPublicAddress(it) }) addresses else null
    }

    private fun isPublicAddress(addr: InetAddress): Boolean {
        if (addr.isAnyLocalAddress ||
            addr.isLoopbackAddress ||
            addr.isLinkLocalAddress ||
            addr.isSiteLocalAddress ||
            addr.isMulticastAddress
        ) {
            return false
        }
        val bytes = addr.address
        return when (addr) {
            is Inet4Address -> isPublicIpv4Bytes(bytes, 0)
            is Inet6Address -> {
                if (bytes.size != 16) return false
                // fc00::/7 Unique Local Address
                if ((bytes[0].toInt() and 0xFE) == 0xFC) return false
                // ::ffff:0:0/96 IPv4-mapped IPv6 address
                val isMappedV4 = (0..9).all { bytes[it].toInt() == 0 } &&
                    (bytes[10].toInt() and 0xFF) == 0xFF &&
                    (bytes[11].toInt() and 0xFF) == 0xFF
                if (isMappedV4) {
                    isPublicIpv4Bytes(bytes, 12)
                } else {
                    true
                }
            }
            else -> false
        }
    }

    private fun isPublicIpv4Bytes(bytes: ByteArray, offset: Int): Boolean {
        val b0 = bytes[offset].toInt() and 0xFF
        val b1 = bytes[offset + 1].toInt() and 0xFF
        // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
        if (b0 == 0 || b0 == 10 || b0 == 127) return false
        // 100.64.0.0/10 CGNAT
        if (b0 == 100 && (b1 and 0xC0) == 64) return false
        // 169.254.0.0/16 Link-local
        if (b0 == 169 && b1 == 254) return false
        // 172.16.0.0/12
        if (b0 == 172 && b1 in 16..31) return false
        // 192.168.0.0/16
        if (b0 == 192 && b1 == 168) return false
        // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved
        if (b0 >= 224) return false
        return true
    }

    private fun applyMirror(officialUrl: String, validatedMirror: String): String {
        val base = if (validatedMirror.endsWith("/")) validatedMirror else "$validatedMirror/"
        return "$base$officialUrl"
    }

    private fun isNativeArm64ApkAsset(assetName: String): Boolean =
        assetName.endsWith(NATIVE_APK_SUFFIX, ignoreCase = false) &&
            isSafePathSegment(assetName)

    private fun isSafePathSegment(segment: String): Boolean =
        segment.isNotEmpty() &&
            segment != "." &&
            segment != ".." &&
            !segment.contains("..") &&
            !segment.contains('/') &&
            !segment.contains('\\') &&
            SAFE_SEGMENT_REGEX.matches(segment)

    private fun sanitizeSafeFileName(assetName: String): String {
        val cleaned = assetName.replace(Regex("[^A-Za-z0-9._-]"), "_")
        val base = if (cleaned.endsWith(".apk", ignoreCase = true)) cleaned else "$cleaned.apk"
        return base.takeLast(120)
    }

    private fun encodePathSegment(segment: String): String =
        URLEncoder.encode(segment, "UTF-8").replace("+", "%20")

    private fun isContainedIn(baseDir: File, candidate: File): Boolean {
        val basePath = baseDir.canonicalPath
        val prefix = if (basePath.endsWith(File.separator)) basePath else basePath + File.separator
        return candidate.canonicalPath.startsWith(prefix)
    }

    private fun isZipMagic(header: ByteArray): Boolean =
        header[0] == 0x50.toByte() &&
            header[1] == 0x4B.toByte() &&
            header[2] == 0x03.toByte() &&
            header[3] == 0x04.toByte()

    private fun moveAtomically(source: File, target: File) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                Files.move(
                    source.toPath(),
                    target.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE,
                )
                return
            } catch (_: AtomicMoveNotSupportedException) {
                Files.move(source.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
                return
            }
        }
        if (target.exists()) target.delete()
        if (!source.renameTo(target)) {
            source.copyTo(target, overwrite = true)
            source.delete()
        }
    }

    private fun deleteQuietly(file: File) {
        runCatching { if (file.exists()) file.delete() }
    }

    internal fun parseDigestSha256(rawDigest: String?): String? {
        if (rawDigest.isNullOrBlank()) return null
        val match = DIGEST_REGEX.matchEntire(rawDigest.trim()) ?: return null
        return match.groupValues[1].lowercase()
    }

    internal fun parseSha256FromSums(sumsContent: String, targetAssetName: String): String? {
        sumsContent.lineSequence().forEach { rawLine ->
            val line = rawLine.trim()
            if (line.isEmpty()) return@forEach
            val match = SUMS_LINE_REGEX.matchEntire(line) ?: return@forEach
            val hash = match.groupValues[1].lowercase()
            val fileToken = match.groupValues[2].trim().substringAfterLast('/').substringAfterLast('\\')
            if (fileToken == targetAssetName) {
                return hash
            }
        }
        return null
    }

    internal data class SemVer(
        val major: Int,
        val minor: Int,
        val patch: Int,
        val prerelease: List<String>?,
    )

    internal fun parseSemVer(raw: String): SemVer? {
        val m = SEMVER_REGEX.matchEntire(raw.trim()) ?: return null
        val major = m.groupValues[1].toIntOrNull() ?: return null
        val minor = m.groupValues[2].toIntOrNull() ?: return null
        val patch = m.groupValues[3].toIntOrNull() ?: return null
        val pre = m.groupValues[4].takeIf { it.isNotEmpty() }?.split('.')
        return SemVer(major, minor, patch, pre)
    }

    private fun prereleaseStageRank(id: String): Int? = when (id.lowercase()) {
        "snapshot" -> 0
        "dev" -> 1
        "nightly" -> 2
        "canary" -> 3
        "alpha" -> 4
        "beta" -> 5
        "rc" -> 6
        else -> null
    }

    internal fun compareSemVer(a: SemVer, b: SemVer): Int {
        if (a.major != b.major) return a.major.compareTo(b.major)
        if (a.minor != b.minor) return a.minor.compareTo(b.minor)
        if (a.patch != b.patch) return a.patch.compareTo(b.patch)

        val preA = a.prerelease
        val preB = b.prerelease
        if (preA == null && preB == null) return 0
        if (preA == null) return 1
        if (preB == null) return -1

        val count = min(preA.size, preB.size)
        for (i in 0 until count) {
            val idA = preA[i]
            val idB = preB[i]
            if (idA == idB) continue
            val numA = if (NUMERIC_ID_REGEX.matches(idA)) idA.toLongOrNull() else null
            val numB = if (NUMERIC_ID_REGEX.matches(idB)) idB.toLongOrNull() else null
            return when {
                numA != null && numB != null -> numA.compareTo(numB)
                numA != null -> -1
                numB != null -> 1
                else -> {
                    val rankA = prereleaseStageRank(idA)
                    val rankB = prereleaseStageRank(idB)
                    if (rankA != null && rankB != null && rankA != rankB) {
                        rankA.compareTo(rankB)
                    } else {
                        idA.compareTo(idB)
                    }
                }
            }
        }
        return preA.size.compareTo(preB.size)
    }

    /**
     * Mirrors `scripts/version-code.mjs` monotonic staged versionCode calculation.
     */
    internal fun computeVersionCode(rawVersion: String): Int? {
        val m = SEMVER_REGEX.matchEntire(rawVersion.trim()) ?: return null
        val major = m.groupValues[1].toIntOrNull() ?: return null
        val minor = m.groupValues[2].toIntOrNull() ?: return null
        val patch = m.groupValues[3].toIntOrNull() ?: return null
        if (minor >= 100 || patch >= 100) return null

        val base = major * 1_000_000 + minor * 10_000 + patch * 100
        val preRelease = m.groupValues[4]
        if (preRelease.isEmpty()) return base

        val stage = preRelease.substringBefore('.').lowercase().replace(Regex("\\d+$"), "")
        val seq = LAST_NUMBER_REGEX.find(preRelease)?.groupValues?.get(1)?.toIntOrNull() ?: 1
        val (offset, maxSeq) = when (stage) {
            "alpha" -> 39 to 20
            "beta" -> 59 to 20
            "rc" -> 79 to 20
            else -> 0 to 39
        }
        if (seq < 1 || seq > maxSeq) return null
        return (base - 100 + offset + seq).takeIf { it > 0 }
    }
}

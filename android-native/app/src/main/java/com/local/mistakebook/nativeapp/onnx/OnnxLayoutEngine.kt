package com.local.mistakebook.nativeapp.onnx

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import android.content.Context
import android.graphics.Bitmap
import com.local.mistakebook.core.BBox
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.Closeable
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.FloatBuffer
import java.security.MessageDigest
import kotlin.math.roundToInt

enum class OnnxLayoutTier(
    val id: String,
    val displayName: String,
    val inputSize: Int,
    val expectedBytes: Long,
    val minValidBytes: Long,
    val sha256: String,
    val mean: FloatArray,
    val std: FloatArray,
    val labels: List<String>,
    val huggingFaceUrl: String,
    val hfMirrorUrl: String,
) {
    SMALL(
        id = "pp_doclayout_s",
        displayName = "PP-DocLayout-S (Lite · 4.7 MB)",
        inputSize = 480,
        expectedBytes = 4_917_852L,
        minValidBytes = 1_000_000L,
        sha256 = "33688dbee1c23e34b81777e97cb428eb40f24b242c02b5f623484959e830aec8",
        mean = floatArrayOf(0.485f, 0.456f, 0.406f),
        std = floatArrayOf(0.229f, 0.224f, 0.225f),
        labels = PP_DOCLAYOUT_LABELS,
        huggingFaceUrl = "https://huggingface.co/stefanj0/PP-DocLayout-S-ONNX/resolve/main/pp_doclayout_s.onnx",
        hfMirrorUrl = "https://hf-mirror.com/stefanj0/PP-DocLayout-S-ONNX/resolve/main/pp_doclayout_s.onnx",
    ),
    MEDIUM(
        id = "pp_doclayout_m",
        displayName = "PP-DocLayout-M (Balanced · 22.4 MB)",
        inputSize = 640,
        expectedBytes = 23_484_258L,
        minValidBytes = 5_000_000L,
        sha256 = "7a1b6fe535dbda80c8545b6ce404c5f51cb56a0e9f852f9b3b25311a15224a6b",
        mean = floatArrayOf(0.485f, 0.456f, 0.406f),
        std = floatArrayOf(0.229f, 0.224f, 0.225f),
        labels = PP_DOCLAYOUT_LABELS,
        huggingFaceUrl = "https://huggingface.co/rizzoaiacademy/rizzo-ocr/resolve/main/PP-DocLayout-M/inference.onnx",
        hfMirrorUrl = "https://hf-mirror.com/rizzoaiacademy/rizzo-ocr/resolve/main/PP-DocLayout-M/inference.onnx",
    ),
    LARGE_INT8(
        id = "pp_doclayout_l_int8",
        displayName = "PP-DocLayout-L INT8 (Advanced · 32.0 MB)",
        inputSize = 640,
        expectedBytes = 33_581_278L,
        minValidBytes = 10_000_000L,
        sha256 = "9ce1ea78167419015fc8880e0e7baca9016131b1f456f6f0210ad517474dfbeb",
        mean = floatArrayOf(0f, 0f, 0f),
        std = floatArrayOf(1f, 1f, 1f),
        labels = PP_DOCLAYOUT_LABELS,
        huggingFaceUrl = "https://huggingface.co/Ralutet/PP-DocLayout-L-onnx-int8/resolve/main/pp-doclayout-l.onnx",
        hfMirrorUrl = "https://hf-mirror.com/Ralutet/PP-DocLayout-L-onnx-int8/resolve/main/pp-doclayout-l.onnx",
    ),
    PLUS_LARGE(
        id = "pp_doclayout_plus_l",
        displayName = "PP-DocLayout_plus-L (Flagship · 123.7 MB)",
        inputSize = 800,
        expectedBytes = 129_736_329L,
        minValidBytes = 40_000_000L,
        sha256 = "77afb2caa74dd13240d087d2eced91d7fcd2caebd16006a0a66162fc8707ff0e",
        mean = floatArrayOf(0f, 0f, 0f),
        std = floatArrayOf(1f, 1f, 1f),
        labels = PP_DOCLAYOUT_PLUS_L_LABELS,
        huggingFaceUrl = "https://huggingface.co/PaddlePaddle/PP-DocLayout_plus-L_onnx/resolve/main/inference.onnx",
        hfMirrorUrl = "https://hf-mirror.com/PaddlePaddle/PP-DocLayout_plus-L_onnx/resolve/main/inference.onnx",
    );

    companion object {
        fun fromId(id: String): OnnxLayoutTier = entries.firstOrNull { it.id == id } ?: SMALL
    }
}

enum class OnnxDownloadSource { HUGGING_FACE, HF_MIRROR }

data class OnnxLayoutBlock(
    val category: String,
    val rawLabel: String,
    val classId: Int,
    val bbox: BBox,
    val score: Float,
)

data class OnnxDetectionOutcome(
    val tier: OnnxLayoutTier,
    val blocks: List<OnnxLayoutBlock>,
    val durationMs: Long,
)

private val PP_DOCLAYOUT_LABELS = listOf(
    "paragraph_title", "image", "text", "number", "abstract", "content",
    "figure_title", "formula", "table", "table_title", "reference", "doc_title",
    "footnote", "header", "algorithm", "footer", "seal", "chart_title",
    "chart", "formula_number", "header_image", "footer_image", "aside_text",
)

private val PP_DOCLAYOUT_PLUS_L_LABELS = listOf(
    "paragraph_title", "image", "text", "number", "abstract", "content",
    "figure_title", "formula", "table", "reference", "doc_title", "footnote",
    "header", "algorithm", "footer", "seal", "chart", "formula_number",
    "aside_text", "reference_content",
)

/**
 * 4-tier Apache-2.0 PP-DocLayout model manager and ONNX Runtime Android inference engine.
 * Models are downloaded on demand into app-private storage and verified with SHA-256.
 */
class OnnxLayoutEngine(context: Context) : Closeable {

    private val modelDir = File(context.applicationContext.filesDir, "onnx-models")
    private val sessionLock = Mutex()
    private var ortEnv: OrtEnvironment? = null
    private var activeTier: OnnxLayoutTier? = null
    private var activeSession: OrtSession? = null

    fun modelFile(tier: OnnxLayoutTier): File = File(modelDir, "${tier.id}.onnx")

    fun isModelDownloaded(tier: OnnxLayoutTier): Boolean {
        val file = modelFile(tier)
        return file.exists() && file.length() >= tier.minValidBytes
    }

    fun deleteModel(tier: OnnxLayoutTier): Boolean {
        if (activeTier == tier) {
            runCatching { activeSession?.close() }
            activeSession = null
            activeTier = null
        }
        val file = modelFile(tier)
        return !file.exists() || file.delete()
    }

    suspend fun downloadModel(
        tier: OnnxLayoutTier,
        source: OnnxDownloadSource,
        onProgress: (Float) -> Unit = {},
    ): File = withContext(Dispatchers.IO) {
        modelDir.mkdirs()
        val urlString = when (source) {
            OnnxDownloadSource.HUGGING_FACE -> tier.huggingFaceUrl
            OnnxDownloadSource.HF_MIRROR -> tier.hfMirrorUrl
        }
        var currentUrl = URL(urlString)
        require(currentUrl.protocol.equals("https", ignoreCase = true)) {
            "ONNX model download requires HTTPS"
        }
        val target = modelFile(tier)
        val tmp = File(modelDir, "${tier.id}.onnx.part")
        if (tmp.exists()) tmp.delete()

        var conn: HttpURLConnection? = null
        try {
            var redirects = 0
            while (true) {
                conn = (currentUrl.openConnection() as HttpURLConnection).apply {
                    instanceFollowRedirects = false
                    connectTimeout = 20_000
                    readTimeout = 60_000
                    setRequestProperty("User-Agent", "MistakeBook-Android-Native/0.4.2-beta.2")
                }
                val code = conn.responseCode
                if (code in listOf(301, 302, 303, 307, 308)) {
                    val location = conn.getHeaderField("Location")
                        ?: error("Redirect missing Location header")
                    conn.disconnect()
                    conn = null
                    redirects += 1
                    if (redirects > 5) error("Too many redirects while downloading ${tier.id}")
                    val nextUrl = URL(currentUrl, location)
                    if (!nextUrl.protocol.equals("https", ignoreCase = true)) {
                        error("Blocked non-HTTPS redirect during model download")
                    }
                    currentUrl = nextUrl
                    continue
                }
                if (code !in 200..299) {
                    error("Download failed with HTTP $code")
                }
                break
            }
            val activeConn = conn ?: error("Connection unavailable")
            val totalBytes = activeConn.contentLengthLong.takeIf { it > 0L } ?: tier.expectedBytes
            val digest = MessageDigest.getInstance("SHA-256")
            var downloaded = 0L
            val buf = ByteArray(64 * 1024)

            activeConn.inputStream.use { input ->
                FileOutputStream(tmp).use { output ->
                    while (true) {
                        val read = input.read(buf)
                        if (read <= 0) break
                        output.write(buf, 0, read)
                        digest.update(buf, 0, read)
                        downloaded += read
                        onProgress((downloaded.toFloat() / totalBytes.toFloat()).coerceIn(0f, 1f))
                    }
                    output.fd.sync()
                }
            }

            if (downloaded < tier.minValidBytes) {
                tmp.delete()
                error("Downloaded file too small ($downloaded bytes)")
            }
            val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
            if (!actualSha.equals(tier.sha256, ignoreCase = true)) {
                tmp.delete()
                error("SHA-256 verification failed for ${tier.id}")
            }

            if (!tmp.renameTo(target)) {
                tmp.copyTo(target, overwrite = true)
                tmp.delete()
            }
            onProgress(1f)
            target
        } catch (err: Throwable) {
            if (tmp.exists()) tmp.delete()
            throw err
        } finally {
            conn?.disconnect()
        }
    }

    suspend fun detect(
        bitmap: Bitmap,
        tier: OnnxLayoutTier,
        scoreThreshold: Float = DEFAULT_SCORE_THRESHOLD,
    ): OnnxDetectionOutcome = withContext(Dispatchers.Default) {
        val startMs = System.currentTimeMillis()
        val session = ensureSession(tier)
        val env = ortEnv ?: error("ORT environment unavailable")
        val inputSize = tier.inputSize
        val origW = bitmap.width.toFloat().coerceAtLeast(1f)
        val origH = bitmap.height.toFloat().coerceAtLeast(1f)

        val resized = Bitmap.createScaledBitmap(bitmap, inputSize, inputSize, true)
        val pixels = IntArray(inputSize * inputSize)
        resized.getPixels(pixels, 0, inputSize, 0, 0, inputSize, inputSize)
        if (resized !== bitmap && !resized.isRecycled) resized.recycle()

        val plane = inputSize * inputSize
        val tensorData = FloatArray(3 * plane)
        val rMean = tier.mean[0]
        val gMean = tier.mean[1]
        val bMean = tier.mean[2]
        val rStd = tier.std[0]
        val gStd = tier.std[1]
        val bStd = tier.std[2]

        for (i in 0 until plane) {
            val px = pixels[i]
            val r = ((px shr 16) and 0xFF) / 255f
            val g = ((px shr 8) and 0xFF) / 255f
            val b = (px and 0xFF) / 255f
            tensorData[i] = (r - rMean) / rStd
            tensorData[plane + i] = (g - gMean) / gStd
            tensorData[2 * plane + i] = (b - bMean) / bStd
        }

        val inputs = HashMap<String, OnnxTensor>()
        val createdTensors = ArrayList<OnnxTensor>()
        try {
            val imageTensor = OnnxTensor.createTensor(
                env,
                FloatBuffer.wrap(tensorData),
                longArrayOf(1L, 3L, inputSize.toLong(), inputSize.toLong()),
            )
            createdTensors.add(imageTensor)

            for (name in session.inputNames) {
                when (name) {
                    "image" -> inputs[name] = imageTensor
                    "im_shape" -> {
                        val t = OnnxTensor.createTensor(
                            env,
                            FloatBuffer.wrap(floatArrayOf(inputSize.toFloat(), inputSize.toFloat())),
                            longArrayOf(1L, 2L),
                        )
                        createdTensors.add(t)
                        inputs[name] = t
                    }
                    "scale_factor" -> {
                        val t = OnnxTensor.createTensor(
                            env,
                            FloatBuffer.wrap(floatArrayOf(inputSize.toFloat() / origH, inputSize.toFloat() / origW)),
                            longArrayOf(1L, 2L),
                        )
                        createdTensors.add(t)
                        inputs[name] = t
                    }
                }
            }
            if (inputs.isEmpty()) {
                inputs[session.inputNames.first()] = imageTensor
            }

            session.run(inputs).use { results ->
                val raw = results[0].value
                val blocks = decodeDetections(raw, tier, origW, origH, scoreThreshold)
                OnnxDetectionOutcome(
                    tier = tier,
                    blocks = blocks,
                    durationMs = (System.currentTimeMillis() - startMs).coerceAtLeast(0L),
                )
            }
        } finally {
            createdTensors.forEach { runCatching { it.close() } }
        }
    }

    private suspend fun ensureSession(tier: OnnxLayoutTier): OrtSession = sessionLock.withLock {
        val current = activeSession
        if (current != null && activeTier == tier) return@withLock current

        val file = modelFile(tier)
        if (!file.exists() || file.length() < tier.minValidBytes) {
            error("Model ${tier.id} is not downloaded")
        }
        runCatching { current?.close() }
        val env = ortEnv ?: OrtEnvironment.getEnvironment().also { ortEnv = it }
        val options = OrtSession.SessionOptions().apply {
            setIntraOpNumThreads(2)
            setOptimizationLevel(OrtSession.SessionOptions.OptLevel.BASIC_OPT)
        }
        val created = env.createSession(file.absolutePath, options)
        activeSession = created
        activeTier = tier
        created
    }

    private fun decodeDetections(
        rawValue: Any?,
        tier: OnnxLayoutTier,
        origW: Float,
        origH: Float,
        threshold: Float,
    ): List<OnnxLayoutBlock> {
        val rows = ArrayList<FloatArray>()
        when (rawValue) {
            is Array<*> -> {
                for (item in rawValue) {
                    if (item is FloatArray && item.size >= 6) {
                        rows.add(item)
                    } else if (item is Array<*>) {
                        for (nested in item) {
                            if (nested is FloatArray && nested.size >= 6) rows.add(nested)
                        }
                    }
                }
            }
        }

        val out = ArrayList<OnnxLayoutBlock>()
        for (row in rows) {
            val classId = row[0].roundToInt()
            val score = row[1]
            if (score < threshold || classId < 0) continue

            val x1 = row[2]
            val y1 = row[3]
            val x2 = row[4]
            val y2 = row[5]
            val xmin = ((x1 / origW) * 1000f).roundToInt().coerceIn(0, 1000)
            val ymin = ((y1 / origH) * 1000f).roundToInt().coerceIn(0, 1000)
            val xmax = ((x2 / origW) * 1000f).roundToInt().coerceIn(xmin, 1000)
            val ymax = ((y2 / origH) * 1000f).roundToInt().coerceIn(ymin, 1000)
            if (xmax - xmin < 4 || ymax - ymin < 4) continue

            val rawLabel = tier.labels.getOrNull(classId) ?: "other"
            out.add(
                OnnxLayoutBlock(
                    category = mapCategory(rawLabel),
                    rawLabel = rawLabel,
                    classId = classId,
                    bbox = BBox(ymin = ymin, xmin = xmin, ymax = ymax, xmax = xmax),
                    score = score,
                ),
            )
        }
        return out
    }

    private fun mapCategory(rawLabel: String): String = when (rawLabel) {
        "image", "chart", "seal" -> "figure"
        "formula" -> "formula"
        "table" -> "table"
        "paragraph_title", "doc_title", "figure_title", "table_title", "chart_title" -> "title"
        "header", "footer", "header_image", "footer_image", "footnote", "number" -> "header_footer"
        "text", "abstract", "content", "reference", "algorithm", "aside_text", "reference_content" -> "text"
        else -> "other"
    }

    override fun close() {
        runCatching { activeSession?.close() }
        activeSession = null
        activeTier = null
        runCatching { ortEnv?.close() }
        ortEnv = null
    }

    companion object {
        const val DEFAULT_SCORE_THRESHOLD = 0.35f
    }
}

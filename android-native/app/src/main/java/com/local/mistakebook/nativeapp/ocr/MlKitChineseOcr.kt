package com.local.mistakebook.nativeapp.ocr

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.net.Uri
import androidx.exifinterface.media.ExifInterface
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions
import com.local.mistakebook.core.BBox
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import java.io.Closeable
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.math.max
import kotlin.math.roundToInt

data class OcrToken(
    val text: String,
    val bbox: BBox,
)

data class OcrLine(
    val text: String,
    val bbox: BBox,
    val tokens: List<OcrToken>,
)

data class OcrPageResult(
    val fullText: String,
    val imageWidth: Int,
    val imageHeight: Int,
    val lines: List<OcrLine>,
    val durationMs: Long,
)

/**
 * Offline ML Kit Chinese text recognizer normalizing bounding boxes to [ymin, xmin, ymax, xmax] in 0..1000.
 */
class MlKitChineseOcr(private val context: Context) : Closeable {

    private val recognizer = TextRecognition.getClient(ChineseTextRecognizerOptions.Builder().build())

    suspend fun recognizeUri(uri: Uri, maxLongEdge: Int = DEFAULT_MAX_LONG_EDGE): OcrPageResult =
        withContext(Dispatchers.IO) {
            val bitmap = decodeOrientedBitmap(uri, maxLongEdge)
            try {
                recognizeBitmap(bitmap)
            } finally {
                if (!bitmap.isRecycled) {
                    bitmap.recycle()
                }
            }
        }

    suspend fun recognizeBitmap(bitmap: Bitmap): OcrPageResult {
        val startMs = System.currentTimeMillis()
        val width = bitmap.width.coerceAtLeast(1)
        val height = bitmap.height.coerceAtLeast(1)
        val inputImage = InputImage.fromBitmap(bitmap, 0)

        val visionText = suspendCancellableCoroutine { continuation ->
            recognizer.process(inputImage)
                .addOnSuccessListener { result ->
                    if (continuation.isActive) continuation.resume(result)
                }
                .addOnFailureListener { error ->
                    if (continuation.isActive) continuation.resumeWithException(error)
                }
        }

        val lines = ArrayList<OcrLine>()
        for (block in visionText.textBlocks) {
            for (line in block.lines) {
                val lineBox = line.boundingBox?.let { normalizeRect(it.top, it.left, it.bottom, it.right, width, height) }
                    ?: continue
                val tokens = line.elements.mapNotNull { elem ->
                    val box = elem.boundingBox ?: return@mapNotNull null
                    OcrToken(
                        text = elem.text,
                        bbox = normalizeRect(box.top, box.left, box.bottom, box.right, width, height),
                    )
                }
                lines.add(OcrLine(text = line.text, bbox = lineBox, tokens = tokens))
            }
        }

        return OcrPageResult(
            fullText = visionText.text,
            imageWidth = width,
            imageHeight = height,
            lines = lines,
            durationMs = (System.currentTimeMillis() - startMs).coerceAtLeast(0L),
        )
    }

    fun decodeOrientedBitmap(uri: Uri, maxLongEdge: Int = DEFAULT_MAX_LONG_EDGE): Bitmap {
        val resolver = context.contentResolver
        val boundsOpts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        resolver.openInputStream(uri)?.use { stream ->
            BitmapFactory.decodeStream(stream, null, boundsOpts)
        } ?: error("Unable to open image stream")

        val rawW = boundsOpts.outWidth.coerceAtLeast(1)
        val rawH = boundsOpts.outHeight.coerceAtLeast(1)
        var sampleSize = 1
        while (max(rawW / sampleSize, rawH / sampleSize) > maxLongEdge * 2) {
            sampleSize *= 2
        }

        val decodeOpts = BitmapFactory.Options().apply {
            inSampleSize = sampleSize
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }
        val decoded = resolver.openInputStream(uri)?.use { stream ->
            BitmapFactory.decodeStream(stream, null, decodeOpts)
        } ?: error("Failed to decode bitmap")

        val orientation = resolver.openInputStream(uri)?.use { stream ->
            ExifInterface(stream).getAttributeInt(
                ExifInterface.TAG_ORIENTATION,
                ExifInterface.ORIENTATION_NORMAL,
            )
        } ?: ExifInterface.ORIENTATION_NORMAL

        val matrix = Matrix()
        when (orientation) {
            ExifInterface.ORIENTATION_ROTATE_90 -> matrix.postRotate(90f)
            ExifInterface.ORIENTATION_ROTATE_180 -> matrix.postRotate(180f)
            ExifInterface.ORIENTATION_ROTATE_270 -> matrix.postRotate(270f)
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.postScale(-1f, 1f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> matrix.postScale(1f, -1f)
            ExifInterface.ORIENTATION_TRANSPOSE -> {
                matrix.postRotate(90f)
                matrix.postScale(-1f, 1f)
            }
            ExifInterface.ORIENTATION_TRANSVERSE -> {
                matrix.postRotate(270f)
                matrix.postScale(-1f, 1f)
            }
        }

        val longEdge = max(decoded.width, decoded.height)
        if (longEdge > maxLongEdge) {
            val scale = maxLongEdge.toFloat() / longEdge.toFloat()
            matrix.postScale(scale, scale)
        }

        if (matrix.isIdentity) return decoded
        val transformed = Bitmap.createBitmap(decoded, 0, 0, decoded.width, decoded.height, matrix, true)
        if (transformed !== decoded && !decoded.isRecycled) {
            decoded.recycle()
        }
        return transformed
    }

    override fun close() {
        recognizer.close()
    }

    private fun normalizeRect(
        top: Int,
        left: Int,
        bottom: Int,
        right: Int,
        width: Int,
        height: Int,
    ): BBox {
        val ymin = ((top.toFloat() / height.toFloat()) * 1000f).roundToInt().coerceIn(0, 1000)
        val xmin = ((left.toFloat() / width.toFloat()) * 1000f).roundToInt().coerceIn(0, 1000)
        val ymax = ((bottom.toFloat() / height.toFloat()) * 1000f).roundToInt().coerceIn(ymin, 1000)
        val xmax = ((right.toFloat() / width.toFloat()) * 1000f).roundToInt().coerceIn(xmin, 1000)
        return BBox(ymin = ymin, xmin = xmin, ymax = ymax, xmax = xmax)
    }

    companion object {
        const val DEFAULT_MAX_LONG_EDGE = 2560
    }
}

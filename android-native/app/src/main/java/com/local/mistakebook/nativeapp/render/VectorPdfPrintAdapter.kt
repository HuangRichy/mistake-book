package com.local.mistakebook.nativeapp.render

import android.content.Context
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.graphics.pdf.PdfDocument
import android.os.Bundle
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.print.PageRange
import android.print.PrintAttributes
import android.print.PrintDocumentAdapter
import android.print.PrintDocumentInfo
import android.print.PrintManager
import com.local.mistakebook.core.MistakeQuestion
import java.io.FileOutputStream
import kotlin.math.max

/**
 * Exports selected MistakeQuestion entries as crisp A4 vector PDFs through Android's Print framework.
 */
class VectorPdfPrintAdapter(
    private val context: Context,
    private val questions: List<MistakeQuestion>,
    private val documentTitle: String,
) : PrintDocumentAdapter() {

    private var pageCount = 1
    private var printAttributes: PrintAttributes? = null

    override fun onLayout(
        oldAttributes: PrintAttributes?,
        newAttributes: PrintAttributes,
        cancellationSignal: CancellationSignal?,
        callback: LayoutResultCallback,
        extras: Bundle?,
    ) {
        if (cancellationSignal?.isCanceled == true) {
            callback.onLayoutCancelled()
            return
        }
        printAttributes = newAttributes
        val estimatedPages = paginateQuestions(questions).size.coerceAtLeast(1)
        pageCount = estimatedPages
        val info = PrintDocumentInfo.Builder("$documentTitle.pdf")
            .setContentType(PrintDocumentInfo.CONTENT_TYPE_DOCUMENT)
            .setPageCount(estimatedPages)
            .build()
        callback.onLayoutFinished(info, true)
    }

    override fun onWrite(
        pages: Array<out PageRange>,
        destination: ParcelFileDescriptor,
        cancellationSignal: CancellationSignal?,
        callback: WriteResultCallback,
    ) {
        val pdf = PdfDocument()
        try {
            val paginated = paginateQuestions(questions)
            val titlePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.BLACK
                textSize = 13f
                typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
            }
            val bodyPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.rgb(34, 34, 38)
                textSize = 10.5f
                typeface = Typeface.create(Typeface.DEFAULT, Typeface.NORMAL)
            }
            val metaPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.rgb(110, 110, 118)
                textSize = 9f
            }
            val rulePaint = Paint().apply {
                color = Color.rgb(215, 215, 222)
                strokeWidth = 0.7f
            }

            for ((pageIndex, pageItems) in paginated.withIndex()) {
                if (cancellationSignal?.isCanceled == true) {
                    callback.onWriteCancelled()
                    return
                }
                val pageInfo = PdfDocument.PageInfo.Builder(A4_WIDTH_PT, A4_HEIGHT_PT, pageIndex + 1).create()
                val page = pdf.startPage(pageInfo)
                val canvas = page.canvas
                canvas.drawColor(Color.WHITE)

                var cursorY = MARGIN_PT
                canvas.drawText(documentTitle, MARGIN_PT, cursorY + 12f, titlePaint)
                canvas.drawText("${pageIndex + 1} / ${paginated.size}", A4_WIDTH_PT - MARGIN_PT - 42f, cursorY + 12f, metaPaint)
                cursorY += 20f
                canvas.drawLine(MARGIN_PT, cursorY, A4_WIDTH_PT - MARGIN_PT, cursorY, rulePaint)
                cursorY += 16f

                for ((itemIdx, question) in pageItems.withIndex()) {
                    val numberLabel = "${itemIdx + 1}. [${question.subject}]"
                    canvas.drawText(numberLabel, MARGIN_PT, cursorY + 11f, titlePaint)
                    if (question.tags.isNotEmpty()) {
                        canvas.drawText(
                            question.tags.joinToString(" · "),
                            MARGIN_PT + 160f,
                            cursorY + 11f,
                            metaPaint,
                        )
                    }
                    cursorY += 18f

                    val lines = wrapText(
                        question.markdownContent.ifBlank { "(No text content)" },
                        bodyPaint,
                        CONTENT_WIDTH_PT,
                    )
                    for (line in lines) {
                        if (cursorY > A4_HEIGHT_PT - MARGIN_PT - 36f) break
                        canvas.drawText(line, MARGIN_PT, cursorY + 10f, bodyPaint)
                        cursorY += 14.5f
                    }

                    // Reserve proportional answer writing space in millimeters (1 mm ≈ 2.83465 pt)
                    val spacePt = (question.answerSpaceMm.coerceIn(0.0, 80.0) * 2.83465).toFloat()
                    cursorY += max(18f, spacePt)
                    canvas.drawLine(MARGIN_PT, cursorY, A4_WIDTH_PT - MARGIN_PT, cursorY, rulePaint)
                    cursorY += 14f
                }

                pdf.finishPage(page)
            }

            FileOutputStream(destination.fileDescriptor).use { out ->
                pdf.writeTo(out)
            }
            callback.onWriteFinished(arrayOf(PageRange.ALL_PAGES))
        } catch (err: Exception) {
            callback.onWriteFailed(err.message ?: "Failed to export PDF")
        } finally {
            pdf.close()
        }
    }

    private fun paginateQuestions(items: List<MistakeQuestion>): List<List<MistakeQuestion>> {
        if (items.isEmpty()) return listOf(emptyList())
        val pages = ArrayList<List<MistakeQuestion>>()
        var current = ArrayList<MistakeQuestion>()
        var usedHeightPt = 36f
        val maxHeightPt = A4_HEIGHT_PT - MARGIN_PT * 2f

        for (q in items) {
            val lineEstimate = max(2, q.markdownContent.length / 42 + q.markdownContent.count { it == '\n' } + 1)
            val answerSpacePt = (q.answerSpaceMm.coerceIn(0.0, 80.0) * 2.83465).toFloat()
            val itemHeightPt = 32f + lineEstimate * 14.5f + max(18f, answerSpacePt) + 14f
            if (current.isNotEmpty() && usedHeightPt + itemHeightPt > maxHeightPt) {
                pages.add(current)
                current = ArrayList()
                usedHeightPt = 36f
            }
            current.add(q)
            usedHeightPt += itemHeightPt
        }
        if (current.isNotEmpty()) pages.add(current)
        return pages
    }

    private fun wrapText(text: String, paint: Paint, maxWidth: Float): List<String> {
        val out = ArrayList<String>()
        for (rawLine in text.split('\n')) {
            if (rawLine.isEmpty()) {
                out.add("")
                continue
            }
            var start = 0
            while (start < rawLine.length) {
                val count = paint.breakText(rawLine, start, rawLine.length, true, maxWidth, null)
                    .coerceAtLeast(1)
                out.add(rawLine.substring(start, start + count))
                start += count
            }
        }
        return out
    }

    companion object {
        // ISO A4 in PostScript points (72 pt/in)
        private const val A4_WIDTH_PT = 595
        private const val A4_HEIGHT_PT = 842
        private const val MARGIN_PT = 40f
        private const val CONTENT_WIDTH_PT = A4_WIDTH_PT - MARGIN_PT * 2f

        fun launchPrintJob(
            context: Context,
            jobName: String,
            questions: List<MistakeQuestion>,
        ) {
            val printManager = context.getSystemService(Context.PRINT_SERVICE) as? PrintManager ?: return
            val attrs = PrintAttributes.Builder()
                .setMediaSize(PrintAttributes.MediaSize.ISO_A4)
                .setMinMargins(PrintAttributes.Margins.NO_MARGINS)
                .build()
            printManager.print(jobName, VectorPdfPrintAdapter(context, questions, jobName), attrs)
        }
    }
}

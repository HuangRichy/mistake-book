package com.local.mistakebook.nativeapp.render

import android.annotation.SuppressLint
import android.graphics.Color
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import java.io.ByteArrayInputStream
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.Locale

/**
 * Offline read-only WebView island for rendering math expressions and SMILES chemical notation.
 * Strictly blocks all remote network requests and disables JavaScript and file/content access.
 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun MathIslandView(
    markdownContent: String,
    smilesList: List<String> = emptyList(),
    darkTheme: Boolean = false,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val template = remember(context) {
        context.assets.open("math_island/index.html")
            .bufferedReader(StandardCharsets.UTF_8)
            .use { it.readText() }
    }
    val html = remember(template, markdownContent, smilesList, darkTheme) {
        buildOfflineMathHtml(template, markdownContent, smilesList, darkTheme)
    }
    val htmlSignature = remember(html) {
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(html.toByteArray(StandardCharsets.UTF_8))
        buildString(digest.size * 2 + 16) {
            append(html.length)
            append(':')
            for (b in digest) {
                append(String.format(Locale.US, "%02x", b))
            }
        }
    }

    AndroidView(
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = 64.dp),
        factory = { ctx ->
            WebView(ctx).apply {
                setBackgroundColor(Color.TRANSPARENT)
                isVerticalScrollBarEnabled = false
                isHorizontalScrollBarEnabled = false
                settings.apply {
                    javaScriptEnabled = false
                    allowFileAccess = false
                    allowContentAccess = false
                    blockNetworkLoads = true
                    blockNetworkImage = true
                    cacheMode = WebSettings.LOAD_NO_CACHE
                    domStorageEnabled = false
                    databaseEnabled = false
                    setSupportZoom(false)
                    builtInZoomControls = false
                    displayZoomControls = false
                }
                webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(
                        view: WebView?,
                        request: WebResourceRequest?,
                    ): Boolean = true

                    override fun shouldInterceptRequest(
                        view: WebView?,
                        request: WebResourceRequest?,
                    ): WebResourceResponse = WebResourceResponse(
                        "text/plain",
                        "UTF-8",
                        ByteArrayInputStream(ByteArray(0)),
                    )
                }
            }
        },
        update = { webView ->
            if (webView.tag as? String != htmlSignature) {
                webView.tag = htmlSignature
                webView.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null)
            }
        },
        onRelease = { webView ->
            webView.stopLoading()
            webView.destroy()
        },
    )
}

internal fun buildOfflineMathHtml(
    template: String,
    markdown: String,
    smilesList: List<String>,
    darkTheme: Boolean,
): String {
    val bodyBuilder = StringBuilder()
    val colorOverride = if (darkTheme) {
        "<style>html,body{color:#F2F2F7;}</style>"
    } else {
        "<style>html,body{color:#1C1C1E;}</style>"
    }
    bodyBuilder.append(colorOverride)

    val paragraphs = markdown.split(Regex("\\n{2,}"))
    for (paragraph in paragraphs) {
        val trimmed = paragraph.trim()
        if (trimmed.isEmpty()) continue
        if (trimmed.startsWith("$$") && trimmed.endsWith("$$") && trimmed.length >= 4) {
            val expr = trimmed.removePrefix("$$").removeSuffix("$$").trim()
            bodyBuilder.append("<div class=\"math-block\">")
                .append(formatLatexToHtml(expr))
                .append("</div>")
        } else {
            bodyBuilder.append("<p>")
                .append(formatInlineMarkdownAndMath(trimmed))
                .append("</p>")
        }
    }

    for (smiles in smilesList) {
        val clean = smiles.trim()
        if (clean.isEmpty()) continue
        bodyBuilder.append("<div class=\"smiles-card\">")
            .append("<div class=\"smiles-label\">SMILES</div>")
            .append(renderSmilesBadgeSvg(clean))
            .append("<div class=\"smiles-code\">").append(escapeHtml(clean)).append("</div>")
            .append("</div>")
    }

    return template.replace("{{BODY}}", bodyBuilder.toString())
}

private fun formatInlineMarkdownAndMath(text: String): String {
    val regex = Regex("""\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$""")
    val out = StringBuilder()
    var last = 0
    for (match in regex.findAll(text)) {
        if (match.range.first > last) {
            out.append(escapeHtml(text.substring(last, match.range.first)).replace("\n", "<br/>"))
        }
        val blockExpr = match.groups[1]?.value
        val inlineExpr = match.groups[2]?.value
        if (blockExpr != null) {
            out.append("<div class=\"math-block\">").append(formatLatexToHtml(blockExpr)).append("</div>")
        } else if (inlineExpr != null) {
            out.append("<span class=\"math-inline\">").append(formatLatexToHtml(inlineExpr)).append("</span>")
        }
        last = match.range.last + 1
    }
    if (last < text.length) {
        out.append(escapeHtml(text.substring(last)).replace("\n", "<br/>"))
    }
    return out.toString()
}

private fun formatLatexToHtml(raw: String): String {
    var s = escapeHtml(raw)
    // Convert \frac{num}{den} to stacked fraction markup
    val fracRegex = Regex("""\\frac\{([^{}]+)\}\{([^{}]+)\}""")
    repeat(3) {
        s = fracRegex.replace(s) { m ->
            "<span class=\"frac\"><span class=\"num\">${m.groupValues[1]}</span><span class=\"den\">${m.groupValues[2]}</span></span>"
        }
    }
    s = s.replace(Regex("""\^\{([^{}]+)\}""")) { "<sup>${it.groupValues[1]}</sup>" }
        .replace(Regex("""_\{([^{}]+)\}""")) { "<sub>${it.groupValues[1]}</sub>" }
        .replace(Regex("""\^([0-9A-Za-z+\-])""")) { "<sup>${it.groupValues[1]}</sup>" }
        .replace(Regex("""_([0-9A-Za-z+\-])""")) { "<sub>${it.groupValues[1]}</sub>" }
    val replacements = listOf(
        "\\times" to "×",
        "\\cdot" to "·",
        "\\div" to "÷",
        "\\pm" to "±",
        "\\leq" to "≤",
        "\\le" to "≤",
        "\\geq" to "≥",
        "\\ge" to "≥",
        "\\neq" to "≠",
        "\\approx" to "≈",
        "\\infty" to "∞",
        "\\sqrt" to "√",
        "\\pi" to "π",
        "\\alpha" to "α",
        "\\beta" to "β",
        "\\gamma" to "γ",
        "\\delta" to "δ",
        "\\theta" to "θ",
        "\\lambda" to "λ",
        "\\sigma" to "σ",
        "\\sum" to "∑",
        "\\int" to "∫",
        "\\rightarrow" to "→",
        "\\to" to "→",
        "\\Rightarrow" to "⇒",
        "\\rightleftharpoons" to "⇌",
        "\\in" to "∈",
        "\\notin" to "∉",
        "\\subset" to "⊂",
        "\\cup" to "∪",
        "\\cap" to "∩",
    )
    for ((k, v) in replacements) {
        s = s.replace(k, v)
    }
    return s
}

private fun renderSmilesBadgeSvg(smiles: String): String {
    // Lightweight deterministic benzene/chain vector glyph rendered strictly offline via inline SVG.
    val hasRing = smiles.any { it == '1' || it == 'c' }
    val glyph = if (hasRing) {
        """<svg xmlns="http://www.w3.org/2000/svg" width="56" height="44" viewBox="0 0 56 44" style="display:block;margin:2px 0 4px;">
            <polygon points="28,4 44,13 44,31 28,40 12,31 12,13" fill="none" stroke="currentColor" stroke-width="1.8"/>
            <polygon points="28,9 39.5,15.5 39.5,28.5 28,35 16.5,28.5 16.5,15.5" fill="none" stroke="currentColor" stroke-width="1.1" stroke-dasharray="6 3"/>
        </svg>"""
    } else {
        """<svg xmlns="http://www.w3.org/2000/svg" width="80" height="30" viewBox="0 0 80 30" style="display:block;margin:2px 0 4px;">
            <polyline points="6,20 22,10 38,20 54,10 72,20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
            <circle cx="22" cy="10" r="2.2" fill="currentColor"/>
            <circle cx="54" cy="10" r="2.2" fill="currentColor"/>
        </svg>"""
    }
    return glyph
}

private fun escapeHtml(input: String): String = input
    .replace("&", "&amp;")
    .replace("<", "&lt;")
    .replace(">", "&gt;")
    .replace("\"", "&quot;")
    .replace("'", "&#39;")

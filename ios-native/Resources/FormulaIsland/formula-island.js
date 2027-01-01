/* ==========================================================================
 * FormulaIsland — 100% Offline Markdown + KaTeX + mhchem + SMILES Renderer
 * Shared between index.html (card island) and print.html (vector PDF export).
 * Zero external requests. Strict DOM-only construction for untrusted text.
 * ========================================================================== */
(function (global) {
  'use strict';

  var ALLOWED_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif|bmp|avif|heic|heif)(?:[;,]|$)/i;
  var ALLOWED_BLOB_RE = /^blob:/i;
  var NON_ASCII_RE = /[^\x21-\x7E]/;
  var REACTION_OR_WS_RE = /[\s>]/;
  var WIDE_INLINE_MATH_RE = /\\(?:xrightarrow|xleftarrow|xrightleftharpoons|longrightarrow|longleftarrow|Longrightarrow|Longleftarrow|rightleftharpoons|leftrightharpoons)|\\ce\{[^}]*(?:->|<-|<=>|⇌|→)/;
  var CHOICE_PREFIX_RE = /^(\s*)((?:[（(][A-H][）)])|(?:[A-H][.．、）)]))(\s*)/;
  var SUBQ_PREFIX_RE = /^(\s*)((?:[（(]\d{1,2}[）)])|[①②③④⑤⑥⑦⑧⑨⑩])(\s*)/;
  var BLANK_RUN_RE = /_{3,}/g;
  var SVG_NS = 'http://www.w3.org/2000/svg';

  var smilesCache = new Map();
  var MAX_SMILES_CACHE = 128;

  function escapeHtml(text) {
    return String(text || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function isAllowedImageUrl(url) {
    if (typeof url !== 'string') return false;
    var trimmed = url.trim();
    if (!trimmed) return false;
    return ALLOWED_DATA_IMAGE_RE.test(trimmed) || ALLOWED_BLOB_RE.test(trimmed);
  }

  function isPlausibleSmiles(raw) {
    if (typeof raw !== 'string') return false;
    var trimmed = raw.trim();
    if (trimmed.length < 2 || trimmed.length > 400) return false;
    if (REACTION_OR_WS_RE.test(trimmed)) return false;
    if (NON_ASCII_RE.test(trimmed)) return false;
    return true;
  }

  function createSvgFallbackNode(smiles, isDark) {
    var stroke = isDark ? '#E5E7EB' : '#111111';
    var muted = isDark ? '#9BA3B4' : '#5A6270';
    var bg = isDark ? 'rgba(255,255,255,0.04)' : 'rgba(20,23,31,0.03)';
    var label = String(smiles || '').trim();
    if (label.length > 36) {
      label = label.slice(0, 35) + '…';
    }

    var svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'mistake-smiles-svg mistake-smiles-fallback');
    svg.setAttribute('viewBox', '0 0 220 68');
    svg.setAttribute('width', '220');
    svg.setAttribute('height', '68');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);

    var rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('x', '1');
    rect.setAttribute('y', '1');
    rect.setAttribute('width', '218');
    rect.setAttribute('height', '66');
    rect.setAttribute('rx', '8');
    rect.setAttribute('fill', bg);
    rect.setAttribute('stroke', stroke);
    rect.setAttribute('stroke-opacity', '0.18');
    rect.setAttribute('stroke-width', '1');
    svg.appendChild(rect);

    // Stylized benzene ring emblem on the left
    var hex = document.createElementNS(SVG_NS, 'polygon');
    hex.setAttribute('points', '32,16 46,24 46,40 32,48 18,40 18,24');
    hex.setAttribute('fill', 'none');
    hex.setAttribute('stroke', stroke);
    hex.setAttribute('stroke-width', '1.6');
    hex.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(hex);

    var inner = document.createElementNS(SVG_NS, 'circle');
    inner.setAttribute('cx', '32');
    inner.setAttribute('cy', '32');
    inner.setAttribute('r', '9');
    inner.setAttribute('fill', 'none');
    inner.setAttribute('stroke', stroke);
    inner.setAttribute('stroke-width', '1.2');
    svg.appendChild(inner);

    var title = document.createElementNS(SVG_NS, 'text');
    title.setAttribute('x', '60');
    title.setAttribute('y', '28');
    title.setAttribute('fill', muted);
    title.setAttribute('font-size', '10');
    title.setAttribute('font-family', '-apple-system, BlinkMacSystemFont, sans-serif');
    title.textContent = 'SMILES';
    svg.appendChild(title);

    var code = document.createElementNS(SVG_NS, 'text');
    code.setAttribute('x', '60');
    code.setAttribute('y', '45');
    code.setAttribute('fill', stroke);
    code.setAttribute('font-size', '12');
    code.setAttribute('font-family', 'ui-monospace, SFMono-Regular, Menlo, monospace');
    code.textContent = label;
    svg.appendChild(code);

    return svg;
  }

  function renderSmilesSvgNode(smiles, isDark) {
    var cleaned = String(smiles || '').trim();
    if (!isPlausibleSmiles(cleaned)) {
      return createSvgFallbackNode(cleaned, isDark);
    }

    var strokeColor = isDark ? '#F2F4F8' : '#111111';
    var cacheKey = (isDark ? 'd:' : 'l:') + cleaned;
    if (smilesCache.has(cacheKey)) {
      var cached = smilesCache.get(cacheKey);
      if (cached) {
        return cached.cloneNode(true);
      }
      return createSvgFallbackNode(cleaned, isDark);
    }

    var sd = global.SmilesDrawer;
    if (!sd || typeof sd.parse !== 'function' || typeof sd.SvgDrawer !== 'function') {
      return createSvgFallbackNode(cleaned, isDark);
    }

    var holder = document.createElement('div');
    holder.className = 'mistake-smiles-holder';
    var placeholder = createSvgFallbackNode(cleaned, isDark);
    holder.appendChild(placeholder);

    try {
      sd.parse(
        cleaned,
        function (tree) {
          try {
            var theme = {
              C: strokeColor, O: strokeColor, N: strokeColor, F: strokeColor,
              CL: strokeColor, BR: strokeColor, I: strokeColor, P: strokeColor,
              S: strokeColor, B: strokeColor, SI: strokeColor, H: strokeColor,
              BACKGROUND: 'transparent',
            };
            var drawer = new sd.SvgDrawer({
              width: 280,
              height: 180,
              bondThickness: 1.5,
              bondLength: 20,
              shortBondLength: 0.85,
              fontSizeLarge: 11,
              fontSizeSmall: 7,
              padding: 12,
              compactDrawing: true,
              themes: { light: theme, dark: theme },
            });
            var svg = document.createElementNS(SVG_NS, 'svg');
            svg.setAttribute('xmlns', SVG_NS);
            svg.setAttribute('class', 'mistake-smiles-svg');
            drawer.draw(tree, svg, isDark ? 'dark' : 'light');

            if (svg.querySelector('path, line, polygon')) {
              if (smilesCache.size >= MAX_SMILES_CACHE) {
                var oldest = smilesCache.keys().next().value;
                if (oldest !== undefined) smilesCache.delete(oldest);
              }
              smilesCache.set(cacheKey, svg.cloneNode(true));
              while (holder.firstChild) holder.removeChild(holder.firstChild);
              holder.appendChild(svg);
              if (typeof global.__mbScheduleResize === 'function') {
                global.__mbScheduleResize();
              }
            } else {
              smilesCache.set(cacheKey, null);
            }
          } catch (_err) {
            smilesCache.set(cacheKey, null);
          }
        },
        function () {
          smilesCache.set(cacheKey, null);
        }
      );
    } catch (_err) {
      smilesCache.set(cacheKey, null);
    }

    return holder;
  }

  function renderLatexToHtml(tex, displayMode) {
    if (global.katex && typeof global.katex.renderToString === 'function') {
      try {
        return global.katex.renderToString(tex, {
          displayMode: Boolean(displayMode),
          throwOnError: false,
          strict: false,
          trust: false,
          output: 'htmlAndMathml',
        });
      } catch (_err) {
        return '<span class="katex-error">' + escapeHtml(tex) + '</span>';
      }
    }
    return '<code class="katex-fallback">' + escapeHtml(tex) + '</code>';
  }

  function isPotentiallyWideInlineMath(tex) {
    return tex.length >= 48 || WIDE_INLINE_MATH_RE.test(tex);
  }

  /**
   * Extracts code blocks, inline code, math delimiters ($$...$$, \[...\], $...$, \(...\)),
   * {{SMILES:...}} and {{FIG_X}} tokens before running lightweight Markdown layout.
   */
  function extractProtectedTokens(markdown, nonce) {
    var blockMath = Object.create(null);
    var inlineMath = Object.create(null);
    var codeBlocks = Object.create(null);
    var inlineCodes = Object.create(null);
    var result = '';
    var i = 0;
    var idx = 0;
    var len = markdown.length;

    function pushBlockMath(tex) {
      var token = 'MKB' + nonce + 'BLK' + (idx++) + 'E';
      blockMath[token] = renderLatexToHtml(tex, true);
      result += '\n' + token + '\n';
    }

    function pushInlineMath(tex) {
      var token = 'MKB' + nonce + 'INL' + (idx++) + 'E';
      inlineMath[token] = {
        html: renderLatexToHtml(tex, false),
        wide: isPotentiallyWideInlineMath(tex),
      };
      result += token;
    }

    while (i < len) {
      // 1. Fenced code block ```...```
      if (markdown.startsWith('```', i)) {
        var closeFence = markdown.indexOf('```', i + 3);
        if (closeFence !== -1) {
          var rawBlock = markdown.slice(i + 3, closeFence);
          var firstNl = rawBlock.indexOf('\n');
          var lang = '';
          var codeText = rawBlock;
          if (firstNl !== -1) {
            lang = rawBlock.slice(0, firstNl).trim();
            codeText = rawBlock.slice(firstNl + 1);
          }
          var cbToken = 'MKB' + nonce + 'CBK' + (idx++) + 'E';
          codeBlocks[cbToken] = { lang: lang, code: codeText.replace(/\n$/, '') };
          result += '\n' + cbToken + '\n';
          i = closeFence + 3;
          continue;
        }
      }

      // 2. Inline code `...`
      if (markdown[i] === '`') {
        var tickCount = 1;
        while (i + tickCount < len && markdown[i + tickCount] === '`') tickCount++;
        var fence = '`'.repeat(tickCount);
        var closeTick = markdown.indexOf(fence, i + tickCount);
        if (closeTick !== -1) {
          var icToken = 'MKB' + nonce + 'ICD' + (idx++) + 'E';
          inlineCodes[icToken] = markdown.slice(i + tickCount, closeTick);
          result += icToken;
          i = closeTick + tickCount;
          continue;
        }
      }

      // 3. Block math \[...\]
      if (markdown[i] === '\\' && markdown[i + 1] === '[') {
        var j = i + 2;
        var foundBracket = -1;
        while (j < len - 1) {
          if (markdown[j] === '\\') {
            if (markdown[j + 1] === ']') {
              foundBracket = j;
              break;
            }
            j += 2;
            continue;
          }
          j++;
        }
        if (foundBracket !== -1) {
          var texB = markdown.slice(i + 2, foundBracket).trim();
          if (texB.length > 0) {
            pushBlockMath(texB);
            i = foundBracket + 2;
            continue;
          }
        }
      }

      // 4. Inline math \(...\)
      if (markdown[i] === '\\' && markdown[i + 1] === '(') {
        var j2 = i + 2;
        var foundParen = -1;
        while (j2 < len - 1) {
          if (markdown[j2] === '\n' && markdown[j2 + 1] === '\n') break;
          if (markdown[j2] === '\\') {
            if (markdown[j2 + 1] === ')') {
              foundParen = j2;
              break;
            }
            j2 += 2;
            continue;
          }
          j2++;
        }
        if (foundParen !== -1) {
          var texP = markdown.slice(i + 2, foundParen).trim();
          if (texP.length > 0) {
            pushInlineMath(texP);
            i = foundParen + 2;
            continue;
          }
        }
      }

      // 5. Escaped characters (e.g. \$ or \\)
      if (markdown[i] === '\\' && i + 1 < len) {
        if (markdown[i + 1] === '$') {
          result += '$';
        } else {
          result += markdown[i] + markdown[i + 1];
        }
        i += 2;
        continue;
      }

      // 6. Block math $$...$$
      if (markdown[i] === '$' && markdown[i + 1] === '$') {
        var j3 = i + 2;
        var foundDD = -1;
        while (j3 < len - 1) {
          if (markdown[j3] === '\\') {
            j3 += 2;
            continue;
          }
          if (markdown[j3] === '$' && markdown[j3 + 1] === '$') {
            foundDD = j3;
            break;
          }
          j3++;
        }
        if (foundDD !== -1) {
          var texDD = markdown.slice(i + 2, foundDD).trim();
          if (texDD.length > 0) {
            pushBlockMath(texDD);
            i = foundDD + 2;
            continue;
          }
        }
      }

      // 7. Inline math $...$ (single line, avoid "$ 5 ... $")
      if (markdown[i] === '$') {
        var j4 = i + 1;
        var foundD = -1;
        while (j4 < len && markdown[j4] !== '\n') {
          if (markdown[j4] === '\\') {
            j4 += 2;
            continue;
          }
          if (markdown[j4] === '$') {
            foundD = j4;
            break;
          }
          j4++;
        }
        if (foundD !== -1 && foundD > i + 1) {
          var rawD = markdown.slice(i + 1, foundD);
          if (rawD.trim().length > 0 && !/^\s/.test(rawD) && !/\s$/.test(rawD)) {
            pushInlineMath(rawD.trim());
            i = foundD + 1;
            continue;
          }
        }
      }

      result += markdown[i];
      i++;
    }

    return {
      text: result,
      blockMath: blockMath,
      inlineMath: inlineMath,
      codeBlocks: codeBlocks,
      inlineCodes: inlineCodes,
    };
  }

  function appendInlineFormatting(parent, rawText, tokens, ctx) {
    // Parse bold (**...**), italic (*...*), strikethrough (~~...~~), and protected tokens
    var inlineRe = /(\{\{SMILES:([^}]+)\}\}|\{\{([A-Za-z0-9_-]+)\}\}|MKB[a-z0-9]+(?:BLK|INL|CBK|ICD)\d+E|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*)/g;
    var lastIndex = 0;
    var match;

    while ((match = inlineRe.exec(rawText)) !== null) {
      if (match.index > lastIndex) {
        appendTextWithBlanks(parent, rawText.slice(lastIndex, match.index));
      }

      var full = match[1];
      if (match[2] !== undefined) {
        // {{SMILES:...}}
        var figVec = document.createElement('figure');
        figVec.className = 'mistake-fig mistake-fig-vector';
        var card = document.createElement('div');
        card.className = 'mistake-fig-vector-card';
        card.appendChild(renderSmilesSvgNode(match[2], ctx.isDark));
        figVec.appendChild(card);
        parent.appendChild(figVec);
      } else if (match[3] !== undefined) {
        // {{FIG_X}}
        parent.appendChild(createFigureNode(match[3], ctx));
      } else if (tokens.inlineMath[full]) {
        var entry = tokens.inlineMath[full];
        var span = document.createElement('span');
        span.className = entry.wide
          ? 'mistake-math-inline mistake-math-inline-wide'
          : 'mistake-math-inline';
        span.innerHTML = entry.html;
        parent.appendChild(span);
      } else if (tokens.blockMath[full]) {
        var bdiv = document.createElement('div');
        bdiv.className = 'mistake-math-block';
        bdiv.innerHTML = tokens.blockMath[full];
        parent.appendChild(bdiv);
      } else if (tokens.inlineCodes[full] !== undefined) {
        var code = document.createElement('code');
        code.textContent = tokens.inlineCodes[full];
        parent.appendChild(code);
      } else if (tokens.codeBlocks[full] !== undefined) {
        var pre = document.createElement('pre');
        var cb = document.createElement('code');
        cb.textContent = tokens.codeBlocks[full].code;
        pre.appendChild(cb);
        parent.appendChild(pre);
      } else if (match[4] !== undefined) {
        var strong = document.createElement('strong');
        appendInlineFormatting(strong, match[4], tokens, ctx);
        parent.appendChild(strong);
      } else if (match[5] !== undefined) {
        var del = document.createElement('del');
        appendInlineFormatting(del, match[5], tokens, ctx);
        parent.appendChild(del);
      } else if (match[6] !== undefined) {
        var em = document.createElement('em');
        appendInlineFormatting(em, match[6], tokens, ctx);
        parent.appendChild(em);
      } else {
        appendTextWithBlanks(parent, full);
      }

      lastIndex = match.index + full.length;
    }

    if (lastIndex < rawText.length) {
      appendTextWithBlanks(parent, rawText.slice(lastIndex));
    }
  }

  function appendTextWithBlanks(parent, text) {
    BLANK_RUN_RE.lastIndex = 0;
    if (!BLANK_RUN_RE.test(text)) {
      parent.appendChild(document.createTextNode(text));
      return;
    }
    BLANK_RUN_RE.lastIndex = 0;
    var last = 0;
    var m;
    while ((m = BLANK_RUN_RE.exec(text)) !== null) {
      if (m.index > last) {
        parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      }
      var blank = document.createElement('span');
      blank.className = 'mistake-blank';
      blank.setAttribute('aria-hidden', 'true');
      parent.appendChild(blank);
      last = m.index + m[0].length;
    }
    if (last < text.length) {
      parent.appendChild(document.createTextNode(text.slice(last)));
    }
  }

  function createFigureNode(figId, ctx) {
    var fig = document.createElement('figure');
    var info = ctx.figures && Object.prototype.hasOwnProperty.call(ctx.figures, figId)
      ? ctx.figures[figId]
      : null;

    if (info && typeof info === 'object') {
      if (info.renderMode === 'vector' && info.smiles) {
        fig.className = 'mistake-fig mistake-fig-vector';
        fig.setAttribute('data-fig-id', figId);
        var vcard = document.createElement('div');
        vcard.className = 'mistake-fig-vector-card';
        vcard.appendChild(renderSmilesSvgNode(info.smiles, ctx.isDark));
        fig.appendChild(vcard);
        return fig;
      }
      if (isAllowedImageUrl(info.dataUrl)) {
        fig.className = 'mistake-fig';
        fig.setAttribute('data-fig-id', figId);
        var img = document.createElement('img');
        img.setAttribute('src', info.dataUrl.trim());
        img.setAttribute('alt', info.label || figId);
        fig.appendChild(img);
        return fig;
      }
    } else if (typeof info === 'string' && isAllowedImageUrl(info)) {
      fig.className = 'mistake-fig';
      fig.setAttribute('data-fig-id', figId);
      var img2 = document.createElement('img');
      img2.setAttribute('src', info.trim());
      img2.setAttribute('alt', figId);
      fig.appendChild(img2);
      return fig;
    }

    fig.className = 'mistake-fig mistake-fig-missing';
    var ph = document.createElement('div');
    ph.className = 'mistake-fig-placeholder';
    ph.textContent = '配图不可用';
    fig.appendChild(ph);
    return fig;
  }

  function splitTableRow(line) {
    var trimmed = line.trim();
    if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
    if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
    return trimmed.split('|').map(function (cell) { return cell.trim(); });
  }

  function isTableSeparator(line) {
    var trimmed = line.trim();
    if (!trimmed.includes('|') && !trimmed.includes('-')) return false;
    var cells = splitTableRow(trimmed);
    return cells.length > 0 && cells.every(function (c) { return /^:?-{3,}:?$/.test(c); });
  }

  function hoistBlockNodes(container) {
    var paragraphs = Array.from(container.querySelectorAll('p'));
    paragraphs.forEach(function (p) {
      var children = Array.from(p.childNodes);
      var hasBlock = children.some(function (n) {
        return n.nodeType === 1 && (n.classList.contains('mistake-fig') || n.classList.contains('mistake-math-block') || n.tagName === 'PRE');
      });
      if (!hasBlock) return;
      var frag = document.createDocumentFragment();
      var buf = [];
      function flush() {
        while (buf.length && ((buf[0].nodeType === 3 && !buf[0].nodeValue.trim()) || buf[0].tagName === 'BR')) buf.shift();
        while (buf.length && ((buf[buf.length - 1].nodeType === 3 && !buf[buf.length - 1].nodeValue.trim()) || buf[buf.length - 1].tagName === 'BR')) buf.pop();
        if (!buf.length) return;
        var nextP = document.createElement('p');
        buf.forEach(function (n) { nextP.appendChild(n); });
        frag.appendChild(nextP);
        buf = [];
      }
      children.forEach(function (child) {
        if (child.nodeType === 1 && (child.classList.contains('mistake-fig') || child.classList.contains('mistake-math-block') || child.tagName === 'PRE')) {
          flush();
          frag.appendChild(child);
        } else {
          buf.push(child);
        }
      });
      flush();
      p.replaceWith(frag);
    });
  }

  function renderMarkdownToElement(markdown, container, options) {
    var opts = options || {};
    var isDark = Boolean(opts.isDark);
    var figures = opts.figures && typeof opts.figures === 'object' ? opts.figures : null;
    while (container.firstChild) container.removeChild(container.firstChild);
    if (!markdown) return;

    var normalized = String(markdown).replace(/\r\n?/g, '\n');
    var nonce = Math.random().toString(36).slice(2, 8);
    var tokens = extractProtectedTokens(normalized, nonce);
    var ctx = { isDark: isDark, figures: figures };
    var lines = tokens.text.split('\n');
    var i = 0;

    function flushParagraph(bufLines) {
      if (!bufLines.length) return;
      var p = document.createElement('p');
      bufLines.forEach(function (lineText, lineIdx) {
        if (lineIdx > 0) p.appendChild(document.createElement('br'));
        var choiceMatch = lineText.match(CHOICE_PREFIX_RE);
        var subqMatch = !choiceMatch ? lineText.match(SUBQ_PREFIX_RE) : null;
        if (choiceMatch || subqMatch) {
          var m = choiceMatch || subqMatch;
          var kind = choiceMatch ? 'choice' : 'subq';
          var row = document.createElement('div');
          row.className = 'mistake-' + kind + '-item';
          var lbl = document.createElement('span');
          lbl.className = 'mistake-' + kind + '-label';
          lbl.textContent = m[2];
          var body = document.createElement('span');
          body.className = 'mistake-' + kind + '-body';
          appendInlineFormatting(body, lineText.slice(m[0].length), tokens, ctx);
          row.appendChild(lbl);
          row.appendChild(body);
          // Insert marker directly into paragraph to hoist later
          if (p.childNodes.length > 0) {
            container.appendChild(p);
            p = document.createElement('p');
          }
          container.appendChild(row);
          return;
        }
        appendInlineFormatting(p, lineText, tokens, ctx);
      });
      if (p.childNodes.length > 0) {
        container.appendChild(p);
      }
    }

    var paraBuf = [];
    while (i < lines.length) {
      var line = lines[i];
      var trimmed = line.trim();

      if (!trimmed) {
        flushParagraph(paraBuf);
        paraBuf = [];
        i++;
        continue;
      }

      // Standalone block math token
      if (tokens.blockMath[trimmed]) {
        flushParagraph(paraBuf);
        paraBuf = [];
        var mathBlock = document.createElement('div');
        mathBlock.className = 'mistake-math-block';
        mathBlock.innerHTML = tokens.blockMath[trimmed];
        container.appendChild(mathBlock);
        i++;
        continue;
      }

      // Standalone fenced code block token
      if (tokens.codeBlocks[trimmed]) {
        flushParagraph(paraBuf);
        paraBuf = [];
        var pre = document.createElement('pre');
        var code = document.createElement('code');
        code.textContent = tokens.codeBlocks[trimmed].code;
        pre.appendChild(code);
        container.appendChild(pre);
        i++;
        continue;
      }

      // Horizontal rule
      if (/^(?:---+|___+|\*\*\*+)$/.test(trimmed)) {
        flushParagraph(paraBuf);
        paraBuf = [];
        container.appendChild(document.createElement('hr'));
        i++;
        continue;
      }

      // Headings
      var hMatch = line.match(/^(#{1,4})\s+(.+)$/);
      if (hMatch) {
        flushParagraph(paraBuf);
        paraBuf = [];
        var hEl = document.createElement('h' + hMatch[1].length);
        appendInlineFormatting(hEl, hMatch[2].trim(), tokens, ctx);
        container.appendChild(hEl);
        i++;
        continue;
      }

      // Blockquote
      if (/^>\s?/.test(line)) {
        flushParagraph(paraBuf);
        paraBuf = [];
        var bq = document.createElement('blockquote');
        var bqLines = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          bqLines.push(lines[i].replace(/^>\s?/, ''));
          i++;
        }
        renderMarkdownToElement(bqLines.join('\n'), bq, opts);
        container.appendChild(bq);
        continue;
      }

      // GFM Table
      if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        flushParagraph(paraBuf);
        paraBuf = [];
        var table = document.createElement('table');
        var thead = document.createElement('thead');
        var headerRow = document.createElement('tr');
        splitTableRow(line).forEach(function (cell) {
          var th = document.createElement('th');
          appendInlineFormatting(th, cell, tokens, ctx);
          headerRow.appendChild(th);
        });
        thead.appendChild(headerRow);
        table.appendChild(thead);
        i += 2;
        var tbody = document.createElement('tbody');
        while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
          var tr = document.createElement('tr');
          splitTableRow(lines[i]).forEach(function (cell) {
            var td = document.createElement('td');
            appendInlineFormatting(td, cell, tokens, ctx);
            tr.appendChild(td);
          });
          tbody.appendChild(tr);
          i++;
        }
        table.appendChild(tbody);
        container.appendChild(table);
        continue;
      }

      // Unordered list
      if (/^[-*+]\s+/.test(trimmed)) {
        flushParagraph(paraBuf);
        paraBuf = [];
        var ul = document.createElement('ul');
        while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
          var li = document.createElement('li');
          appendInlineFormatting(li, lines[i].trim().replace(/^[-*+]\s+/, ''), tokens, ctx);
          ul.appendChild(li);
          i++;
        }
        container.appendChild(ul);
        continue;
      }

      // Ordered list
      if (/^\d+\.\s+/.test(trimmed)) {
        flushParagraph(paraBuf);
        paraBuf = [];
        var ol = document.createElement('ol');
        while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
          var oli = document.createElement('li');
          appendInlineFormatting(oli, lines[i].trim().replace(/^\d+\.\s+/, ''), tokens, ctx);
          ol.appendChild(oli);
          i++;
        }
        container.appendChild(ol);
        continue;
      }

      paraBuf.push(line);
      i++;
    }
    flushParagraph(paraBuf);
    hoistBlockNodes(container);

    // Fallback pass via KaTeX auto-render if any escaped delimiters slipped through
    if (typeof global.renderMathInElement === 'function' && container.textContent && /[$\\]/.test(container.textContent)) {
      try {
        global.renderMathInElement(container, {
          delimiters: [
            { left: '$$', right: '$$', display: true },
            { left: '\\[', right: '\\]', display: true },
            { left: '$', right: '$', display: false },
            { left: '\\(', right: '\\)', display: false },
          ],
          throwOnError: false,
          strict: false,
          trust: false,
          ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code'],
        });
      } catch (_err) {
        // ignore
      }
    }
  }

  function getAvailableWidth(el, fallbackRoot) {
    var block = (el.closest && el.closest('.mistake-choice-body, .mistake-subq-body, li, p, td, .print-question-body, .print-inline-analysis, .print-answer-item')) || fallbackRoot;
    if (!block) return 0;
    var cs = global.getComputedStyle(block);
    var padL = parseFloat(cs.paddingLeft) || 0;
    var padR = parseFloat(cs.paddingRight) || 0;
    return Math.max(0, block.clientWidth - padL - padR);
  }

  function fitOverflowingKatex(rootEl, minScale) {
    if (!rootEl || rootEl.clientWidth <= 0) return;
    var floor = typeof minScale === 'number' ? minScale : 0.72;
    var wrappers = rootEl.querySelectorAll('.mistake-math-block, .mistake-math-inline');
    if (!wrappers.length) return;

    var items = [];
    wrappers.forEach(function (wrapper) {
      var katexEl = wrapper.querySelector('.katex');
      if (katexEl) {
        items.push({ wrapper: wrapper, katexEl: katexEl });
      }
    });

    // Reset phase
    items.forEach(function (it) {
      it.katexEl.style.fontSize = '';
      it.katexEl.style.transform = '';
      it.katexEl.style.transformOrigin = '';
      it.katexEl.style.display = '';
      it.wrapper.style.height = '';
      it.wrapper.style.marginBottom = '';
      it.wrapper.style.marginRight = '';
    });

    // Measure phase
    var candidates = [];
    items.forEach(function (it) {
      var avail = getAvailableWidth(it.wrapper, rootEl);
      if (avail <= 0) return;
      var natural = Math.max(it.katexEl.scrollWidth, it.katexEl.getBoundingClientRect().width);
      if (natural > avail + 1) {
        candidates.push({
          wrapper: it.wrapper,
          katexEl: it.katexEl,
          avail: avail,
          natural: natural,
          isBlock: it.wrapper.classList.contains('mistake-math-block'),
        });
      }
    });

    // Write phase (transform scale keeps KaTeX vector glyphs sharp in PDF export)
    candidates.forEach(function (c) {
      var scale = Math.max(floor, (c.avail - 2) / c.natural);
      var origH = c.katexEl.offsetHeight;
      c.katexEl.style.display = 'inline-block';
      c.katexEl.style.transformOrigin = 'left center';
      c.katexEl.style.transform = 'scale(' + scale.toFixed(4) + ')';
      if (c.isBlock && origH > 0) {
        c.wrapper.style.height = Math.ceil(origH * scale + 4) + 'px';
        c.wrapper.style.overflow = scale <= floor + 0.001 && c.natural * scale > c.avail ? 'hidden' : 'visible';
      } else if (!c.isBlock) {
        var ghostW = c.natural * (1 - scale);
        c.wrapper.style.marginRight = '-' + ghostW.toFixed(2) + 'px';
      }
    });
  }

  global.FormulaIsland = {
    escapeHtml: escapeHtml,
    isAllowedImageUrl: isAllowedImageUrl,
    renderMarkdownToElement: renderMarkdownToElement,
    fitOverflowingKatex: fitOverflowingKatex,
    renderSmilesSvgNode: renderSmilesSvgNode,
  };
})(window);

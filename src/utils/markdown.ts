import DOMPurify from 'dompurify';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import 'katex/contrib/mhchem';
import { marked } from 'marked';

// HTML 属性安全转义
function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// 仅允许安全协议的插图 URL（blob: / data:image/ / http(s)://）
function isAllowedFigureUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  return /^(?:blob:|data:image\/|https?:\/\/)/i.test(trimmed);
}

// 保护块级与行内数学公式，避免被 marked 解析器破坏（同时绕开代码块）
function extractAndRenderMath(
  markdown: string,
  nonce: string,
): {
  protectedText: string;
  blockMathMap: Map<string, string>;
  inlineMathMap: Map<string, string>;
} {
  const blockMathMap = new Map<string, string>();
  const inlineMathMap = new Map<string, string>();
  let result = '';
  let i = 0;
  let tokenIndex = 0;
  const len = markdown.length;

  const pushBlockMath = (tex: string) => {
    const token = `MKB${nonce}BLK${tokenIndex++}E`;
    const rendered = katex.renderToString(tex, {
      displayMode: true,
      throwOnError: false,
      trust: false,
    });
    blockMathMap.set(token, `<div class="mistake-math-block">${rendered}</div>`);
    result += token;
  };

  const pushInlineMath = (tex: string) => {
    const token = `MKB${nonce}INL${tokenIndex++}E`;
    const rendered = katex.renderToString(tex, {
      displayMode: false,
      throwOnError: false,
      trust: false,
    });
    inlineMathMap.set(token, rendered);
    result += token;
  };

  while (i < len) {
    // 1. 跳过围栏代码块 ```...```
    if (markdown.startsWith('```', i)) {
      const closeIdx = markdown.indexOf('```', i + 3);
      if (closeIdx !== -1) {
        result += markdown.slice(i, closeIdx + 3);
        i = closeIdx + 3;
        continue;
      }
    }

    // 2. 跳过行内代码 `...`
    if (markdown[i] === '`') {
      let tickCount = 1;
      while (i + tickCount < len && markdown[i + tickCount] === '`') {
        tickCount++;
      }
      const fence = '`'.repeat(tickCount);
      const closeIdx = markdown.indexOf(fence, i + tickCount);
      if (closeIdx !== -1) {
        result += markdown.slice(i, closeIdx + tickCount);
        i = closeIdx + tickCount;
        continue;
      }
    }

    // 3. 匹配块级公式 \[...\]
    if (markdown[i] === '\\' && markdown[i + 1] === '[') {
      let j = i + 2;
      let found = -1;
      while (j < len - 1) {
        if (markdown[j] === '\\') {
          if (markdown[j + 1] === ']') {
            found = j;
            break;
          }
          j += 2;
          continue;
        }
        j++;
      }

      if (found !== -1) {
        const tex = markdown.slice(i + 2, found).trim();
        if (tex.length > 0) {
          pushBlockMath(tex);
          i = found + 2;
          continue;
        }
      }
    }

    // 4. 匹配行内公式 \(...\)
    if (markdown[i] === '\\' && markdown[i + 1] === '(') {
      let j = i + 2;
      let found = -1;
      while (j < len - 1) {
        if (markdown[j] === '\n' && markdown[j + 1] === '\n') {
          break;
        }
        if (markdown[j] === '\\') {
          if (markdown[j + 1] === ')') {
            found = j;
            break;
          }
          j += 2;
          continue;
        }
        j++;
      }

      if (found !== -1) {
        const tex = markdown.slice(i + 2, found).trim();
        if (tex.length > 0) {
          pushInlineMath(tex);
          i = found + 2;
          continue;
        }
      }
    }

    // 5. 保留其他转义字符（如 \$、\\）
    if (markdown[i] === '\\' && i + 1 < len) {
      result += markdown[i] + markdown[i + 1];
      i += 2;
      continue;
    }

    // 6. 匹配块级公式 $$...$$
    if (markdown[i] === '$' && markdown[i + 1] === '$') {
      let j = i + 2;
      let found = -1;
      while (j < len - 1) {
        if (markdown[j] === '\\') {
          j += 2;
          continue;
        }
        if (markdown[j] === '$' && markdown[j + 1] === '$') {
          found = j;
          break;
        }
        j++;
      }

      if (found !== -1) {
        const tex = markdown.slice(i + 2, found).trim();
        pushBlockMath(tex);
        i = found + 2;
        continue;
      }
    }

    // 7. 匹配行内公式 $...$（不跨行）
    if (markdown[i] === '$') {
      let j = i + 1;
      let found = -1;
      while (j < len && markdown[j] !== '\n') {
        if (markdown[j] === '\\') {
          j += 2;
          continue;
        }
        if (markdown[j] === '$') {
          found = j;
          break;
        }
        j++;
      }

      if (found !== -1 && found > i + 1) {
        const rawTex = markdown.slice(i + 1, found);
        // 避免空白占位或纯数字金额（如 "$ 5" 后面又恰好遇到 "$"）误触发
        if (rawTex.trim().length > 0 && !/^\s/.test(rawTex)) {
          pushInlineMath(rawTex.trim());
          i = found + 1;
          continue;
        }
      }
    }

    result += markdown[i];
    i++;
  }

  return { protectedText: result, blockMathMap, inlineMathMap };
}

// 构建插图 figure 标签 HTML（仅允许安全协议；缺图时渲染文字占位块而非空 img）
function buildFigureHtml(figId: string, figureUrlMap: Record<string, string>): string {
  const rawUrl = figureUrlMap[figId] ?? '';
  const safeAlt = escapeHtmlAttr(figId);
  if (!isAllowedFigureUrl(rawUrl)) {
    return `<figure class="mistake-fig mistake-fig-missing"><div class="mistake-fig-placeholder">[插图 ${safeAlt} 暂不可用]</div></figure>`;
  }
  const safeUrl = escapeHtmlAttr(rawUrl.trim());
  return `<figure class="mistake-fig"><img src="${safeUrl}" alt="${safeAlt}" /></figure>`;
}

/**
 * 将包含块级占位符（块级公式或 {{FIG_X}}）的 <p> 拆分为合法的同级节点，
 * 避免 <p> 内非法嵌套 <div> / <figure> 导致浏览器强行闭合产生空段落
 */
function hoistBlockTokensOutOfParagraphs(
  html: string,
  blockTokenRegex: RegExp,
  renderToken: (token: string) => string,
): string {
  return html.replace(/<p>([\s\S]*?)<\/p>/g, (fullMatch, inner: string) => {
    if (!blockTokenRegex.test(inner)) {
      blockTokenRegex.lastIndex = 0;
      return fullMatch;
    }
    blockTokenRegex.lastIndex = 0;

    const splitRegex = new RegExp(
      `(?:<br\\s*\\/?>\\s*)*(${blockTokenRegex.source})(?:\\s*<br\\s*\\/?>)*`,
      'g',
    );

    const parts: string[] = [];
    let lastIdx = 0;
    let match: RegExpExecArray | null = null;

    while ((match = splitRegex.exec(inner)) !== null) {
      const before = inner.slice(lastIdx, match.index).trim();
      if (before) {
        parts.push(`<p>${before}</p>`);
      }
      parts.push(renderToken(match[1]));
      lastIdx = match.index + match[0].length;
    }

    const after = inner.slice(lastIdx).trim();
    if (after) {
      parts.push(`<p>${after}</p>`);
    }

    return parts.join('');
  });
}

/**
 * 将包含 LaTeX 公式（含 mhchem 化学式）与 {{FIG_X}} 占位符的 Markdown 渲染为安全 HTML
 */
export function renderMistakeHtml(
  markdown: string,
  figureUrlMap: Record<string, string>,
): string {
  if (!markdown) {
    return '';
  }

  const nonce = Math.random().toString(36).slice(2, 8);

  // 第一步：保护并渲染公式，避免 marked 改写反斜杠与上下标
  const { protectedText, blockMathMap, inlineMathMap } = extractAndRenderMath(
    markdown,
    nonce,
  );

  // 第二步：通过 marked 将 Markdown 转为 HTML
  const rawHtml = marked.parse(protectedText, {
    async: false,
    breaks: true,
    gfm: true,
  });

  // 第三步：在还原 KaTeX 占位符与 {{FIG_X}} 之前执行 DOMPurify 清洗，彻底封堵存储型 XSS
  let html = DOMPurify.sanitize(rawHtml, {
    FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed', 'form'],
  });

  // 第四步：将 {{FIG_X}} 与块级公式占位符从 <p> 中提升出来并替换为对应块级节点
  const figTokenRegex = /\{\{[A-Za-z0-9_-]+\}\}/g;
  html = hoistBlockTokensOutOfParagraphs(html, figTokenRegex, (token) => {
    const figId = token.slice(2, -2);
    return buildFigureHtml(figId, figureUrlMap);
  });
  html = html.replace(/\{\{([A-Za-z0-9_-]+)\}\}/g, (_match, figId: string) =>
    buildFigureHtml(figId, figureUrlMap),
  );

  if (blockMathMap.size > 0) {
    const blockMathRegex = new RegExp(`MKB${nonce}BLK\\d+E`, 'g');
    html = hoistBlockTokensOutOfParagraphs(
      html,
      blockMathRegex,
      (token) => blockMathMap.get(token) ?? token,
    );
    blockMathMap.forEach((renderedHtml, token) => {
      html = html.split(token).join(renderedHtml);
    });
  }

  // 第五步：还原所有行内 KaTeX 公式节点
  inlineMathMap.forEach((renderedHtml, token) => {
    html = html.split(token).join(renderedHtml);
  });

  return html;
}

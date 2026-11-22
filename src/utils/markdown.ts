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

// 保护块级与行内数学公式，避免被 marked 解析器破坏（同时绕开代码块）
function extractAndRenderMath(markdown: string): {
  protectedText: string;
  mathMap: Map<string, string>;
} {
  const mathMap = new Map<string, string>();
  let result = '';
  let i = 0;
  let tokenIndex = 0;
  const len = markdown.length;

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

    // 3. 保留转义字符（如 \$）
    if (markdown[i] === '\\' && i + 1 < len) {
      result += markdown[i] + markdown[i + 1];
      i += 2;
      continue;
    }

    // 4. 匹配块级公式 $$...$$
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
        const token = `MATHBLOCKTOKEN${tokenIndex++}END`;
        const rendered = katex.renderToString(tex, {
          displayMode: true,
          throwOnError: false,
        });
        mathMap.set(token, rendered);
        result += token;
        i = found + 2;
        continue;
      }
    }

    // 5. 匹配行内公式 $...$（不跨行）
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
          const token = `MATHINLINETOKEN${tokenIndex++}END`;
          const rendered = katex.renderToString(rawTex.trim(), {
            displayMode: false,
            throwOnError: false,
          });
          mathMap.set(token, rendered);
          result += token;
          i = found + 1;
          continue;
        }
      }
    }

    result += markdown[i];
    i++;
  }

  return { protectedText: result, mathMap };
}

// 构建插图 figure 标签 HTML
function buildFigureHtml(figId: string, figureUrlMap: Record<string, string>): string {
  const url = figureUrlMap[figId] ?? '';
  const safeUrl = escapeHtmlAttr(url);
  const safeAlt = escapeHtmlAttr(figId);
  return `<figure class="mistake-fig"><img src="${safeUrl}" alt="${safeAlt}" /></figure>`;
}

/**
 * 将包含 LaTeX 公式（含 mhchem 化学式）与 {{FIG_X}} 占位符的 Markdown 渲染为 HTML
 */
export function renderMistakeHtml(
  markdown: string,
  figureUrlMap: Record<string, string>,
): string {
  if (!markdown) {
    return '';
  }

  // 第一步：保护并渲染公式，避免 marked 改写反斜杠与上下标
  const { protectedText, mathMap } = extractAndRenderMath(markdown);

  // 第二步：通过 marked 将 Markdown 转为 HTML
  let html = marked.parse(protectedText, {
    async: false,
    breaks: true,
    gfm: true,
  });

  // 第三步：将独立成段的 <p>{{FIG_0}}</p> 与行内 {{FIG_0}} 占位符替换为 figure 标签
  html = html.replace(
    /<p>\s*\{\{([A-Za-z0-9_-]+)\}\}\s*<\/p>/g,
    (_match, figId: string) => buildFigureHtml(figId, figureUrlMap),
  );
  html = html.replace(/\{\{([A-Za-z0-9_-]+)\}\}/g, (_match, figId: string) =>
    buildFigureHtml(figId, figureUrlMap),
  );

  // 第四步：还原所有已渲染的 KaTeX 公式节点
  mathMap.forEach((renderedHtml, token) => {
    html = html.split(token).join(renderedHtml);
  });

  return html;
}

import DOMPurify from 'dompurify';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import 'katex/contrib/mhchem';
import { marked } from 'marked';
import { t } from '../i18n';

// 仅允许安全协议与常见位图 Data URL（明确拒绝 data:image/svg+xml 与非字符串入参）
export function isAllowedFigureUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  return /^(?:blob:|data:image\/(?:png|jpeg|jpg|webp|gif)(?:[;,]|$)|https?:\/\/)/i.test(
    trimmed,
  );
}

export function createSafeFigureUrlMap(
  source: Record<string, string> | null | undefined,
): Record<string, string> {
  const safeMap: Record<string, string> = Object.create(null);
  if (!source || typeof source !== 'object') return safeMap;
  for (const key of Object.keys(source)) {
    const val = source[key];
    if (typeof val === 'string') {
      safeMap[key] = val;
    }
  }
  return safeMap;
}

export function resolveSafeFigureUrl(
  figId: string,
  figureUrlMap: Record<string, string> | null | undefined,
): string {
  if (!figureUrlMap || typeof figureUrlMap !== 'object') return '';
  if (!Object.prototype.hasOwnProperty.call(figureUrlMap, figId)) return '';
  const candidate: unknown = figureUrlMap[figId];
  return typeof candidate === 'string' ? candidate : '';
}

// 判断行内公式是否属于超长化学多步转化/反应方程式，需要独立横向隔离容器
const WIDE_INLINE_MATH_RE =
  /\\(?:xrightarrow|xleftarrow|xrightleftharpoons|longrightarrow|longleftarrow|Longrightarrow|Longleftarrow|rightleftharpoons|leftrightharpoons)|\\ce\{[^}]*(?:->|<-|<=>|⇌|→)/;

function isPotentiallyWideInlineMath(tex: string): boolean {
  if (tex.length >= 48) return true;
  return WIDE_INLINE_MATH_RE.test(tex);
}

// 保护块级与行内数学公式，避免被 marked 解析器破坏（同时绕开代码块）
function extractAndRenderMath(
  markdown: string,
  nonce: string,
): {
  protectedText: string;
  blockMathMap: Map<string, string>;
  inlineMathMap: Map<string, { html: string; wide: boolean }>;
} {
  const blockMathMap = new Map<string, string>();
  const inlineMathMap = new Map<string, { html: string; wide: boolean }>();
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
    blockMathMap.set(token, rendered);
    result += token;
  };

  const pushInlineMath = (tex: string) => {
    const token = `MKB${nonce}INL${tokenIndex++}E`;
    const rendered = katex.renderToString(tex, {
      displayMode: false,
      throwOnError: false,
      trust: false,
    });
    inlineMathMap.set(token, { html: rendered, wide: isPotentiallyWideInlineMath(tex) });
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

export interface FigureRenderMeta {
  compact?: boolean;
}

// 通过真实 DOM API 构建插图 <figure> 节点（零字符串拼接，彻底免疫属性注入与原型链查表崩溃）
function createFigureElement(
  figId: string,
  figureUrlMap: Record<string, string>,
  figureMetaMap?: Record<string, FigureRenderMeta>,
): HTMLElement {
  const figure = document.createElement('figure');
  const rawUrl = resolveSafeFigureUrl(figId, figureUrlMap);

  if (!isAllowedFigureUrl(rawUrl)) {
    figure.className = 'mistake-fig mistake-fig-missing';
    const placeholder = document.createElement('div');
    placeholder.className = 'mistake-fig-placeholder';
    placeholder.textContent = t('markdown.figureUnavailable', { figId });
    figure.appendChild(placeholder);
    return figure;
  }

  figure.className = 'mistake-fig';
  const meta =
    figureMetaMap && Object.prototype.hasOwnProperty.call(figureMetaMap, figId)
      ? figureMetaMap[figId]
      : undefined;
  if (meta?.compact) {
    figure.setAttribute('data-fig-size', 'compact');
  }
  const img = document.createElement('img');
  img.setAttribute('src', rawUrl.trim());
  img.setAttribute('alt', figId);
  figure.appendChild(img);
  return figure;
}

function createHtmlFragment(html: string): DocumentFragment {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  return tpl.content;
}

function isBlockInsertedElement(node: Node): node is HTMLElement {
  return (
    node.nodeType === Node.ELEMENT_NODE &&
    ((node as HTMLElement).classList.contains('mistake-fig') ||
      (node as HTMLElement).classList.contains('mistake-math-block'))
  );
}

function isBreakOrWhitespaceNode(node: Node): boolean {
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.nodeValue ?? '').trim().length === 0;
  }
  return node.nodeType === Node.ELEMENT_NODE && (node as HTMLElement).tagName === 'BR';
}

/**
 * 将位于 <p> 内的块级节点（.mistake-fig / .mistake-math-block）以 DOM 节点拆分的方式提升为同级节点，
 * 避免 <p> 内非法嵌套 <div> / <figure> 导致浏览器强行闭合产生空段落
 */
function hoistBlockNodesOutOfParagraphs(root: DocumentFragment): void {
  const paragraphs = Array.from(root.querySelectorAll('p'));
  for (const p of paragraphs) {
    const children = Array.from(p.childNodes);
    const hasDirectBlock = children.some(isBlockInsertedElement);
    if (!hasDirectBlock) continue;

    const replacement = document.createDocumentFragment();
    let inlineBuffer: Node[] = [];

    const flushInlineBuffer = () => {
      // 剥离块级元素前后多余的 <br> 与纯空白文本节点
      while (inlineBuffer.length > 0 && isBreakOrWhitespaceNode(inlineBuffer[0])) {
        inlineBuffer.shift();
      }
      while (
        inlineBuffer.length > 0 &&
        isBreakOrWhitespaceNode(inlineBuffer[inlineBuffer.length - 1])
      ) {
        inlineBuffer.pop();
      }
      if (inlineBuffer.length === 0) return;

      const nextP = document.createElement('p');
      for (const item of inlineBuffer) {
        nextP.appendChild(item);
      }
      replacement.appendChild(nextP);
      inlineBuffer = [];
    };

    for (const child of children) {
      if (isBlockInsertedElement(child)) {
        flushInlineBuffer();
        replacement.appendChild(child);
      } else {
        inlineBuffer.push(child);
      }
    }
    flushInlineBuffer();

    p.replaceWith(replacement);
  }
}

/**
 * 将包含 LaTeX 公式（含 mhchem 化学式）与 {{FIG_X}} 占位符的 Markdown 渲染为安全 HTML：
 * 1. 先提取并渲染 KaTeX 公式为带随机 nonce 的占位符；
 * 2. 经 marked 转 HTML 后由 DOMPurify 净化；
 * 3. 写入 <template> 后通过 TreeWalker(NodeFilter.SHOW_TEXT) 仅在纯文本节点中替换 DOM 节点，
 *    绝不触碰任何 HTML 标签属性值，彻底根治后置替换导致的属性逃逸 XSS。
 */
export function renderMistakeHtml(
  markdown: string,
  figureUrlMap: Record<string, string>,
  figureMetaMap?: Record<string, FigureRenderMeta>,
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

  // 第三步：在还原任何占位符前执行 DOMPurify 清洗，封堵存储型 XSS
  const sanitizedHtml = DOMPurify.sanitize(rawHtml, {
    FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed', 'form'],
  });

  // 第四步：仅在 <template> 的纯文本节点（SHOW_TEXT）中查找并替换为 KaTeX / {{FIG_X}} DOM 节点
  const template = document.createElement('template');
  template.innerHTML = sanitizedHtml;

  const tokenParts = ['\\{\\{[A-Za-z0-9_-]+\\}\\}'];
  if (blockMathMap.size > 0) {
    tokenParts.push(`MKB${nonce}BLK\\d+E`);
  }
  if (inlineMathMap.size > 0) {
    tokenParts.push(`MKB${nonce}INL\\d+E`);
  }
  const combinedTokenRegex = new RegExp(`(${tokenParts.join('|')})`, 'g');

  // 先收集所有文本节点，再执行 DOM 替换（避免边遍历边改动导致 TreeWalker 漏扫）
  const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
  const matchedTextNodes: Text[] = [];
  for (let currentNode = walker.nextNode(); currentNode; currentNode = walker.nextNode()) {
    const textNode = currentNode as Text;
    if (textNode.parentElement?.closest('code, pre, textarea')) continue;
    const text = textNode.nodeValue ?? '';
    combinedTokenRegex.lastIndex = 0;
    if (text && combinedTokenRegex.test(text)) {
      matchedTextNodes.push(textNode);
    }
  }

  const safeFigureUrlMap = createSafeFigureUrlMap(figureUrlMap);
  let insertedAnyBlock = false;

  for (const textNode of matchedTextNodes) {
    const text = textNode.nodeValue ?? '';
    combinedTokenRegex.lastIndex = 0;

    const fragment = document.createDocumentFragment();
    let lastIndex = 0;
    let match: RegExpExecArray | null = null;

    while ((match = combinedTokenRegex.exec(text)) !== null) {
      if (match.index > lastIndex) {
        fragment.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
      }

      const token = match[1];
      if (token.startsWith('{{') && token.endsWith('}}')) {
        const figId = token.slice(2, -2);
        fragment.appendChild(createFigureElement(figId, safeFigureUrlMap, figureMetaMap));
        insertedAnyBlock = true;
      } else if (blockMathMap.has(token)) {
        const blockDiv = document.createElement('div');
        blockDiv.className = 'mistake-math-block';
        blockDiv.appendChild(createHtmlFragment(blockMathMap.get(token)!));
        fragment.appendChild(blockDiv);
        insertedAnyBlock = true;
      } else if (inlineMathMap.has(token)) {
        const inlineEntry = inlineMathMap.get(token)!;
        const inlineSpan = document.createElement('span');
        inlineSpan.className = inlineEntry.wide
          ? 'mistake-math-inline mistake-math-inline-wide'
          : 'mistake-math-inline';
        inlineSpan.appendChild(createHtmlFragment(inlineEntry.html));
        fragment.appendChild(inlineSpan);
      } else {
        fragment.appendChild(document.createTextNode(token));
      }

      lastIndex = match.index + match[0].length;
    }

    if (lastIndex < text.length) {
      fragment.appendChild(document.createTextNode(text.slice(lastIndex)));
    }

    textNode.replaceWith(fragment);
  }

  // 第五步：将块级公式与插图从 <p> 中以 DOM 节点拆分的方式提升到同级
  if (insertedAnyBlock) {
    hoistBlockNodesOutOfParagraphs(template.content);
  }

  return template.innerHTML;
}

function getCardBlockAvailableWidth(el: HTMLElement, fallbackRoot: HTMLElement): number {
  const block = el.closest<HTMLElement>('li, p, td, .lg-reading') ?? fallbackRoot;
  const style = typeof window !== 'undefined' ? window.getComputedStyle(block) : null;
  const padL = style ? parseFloat(style.paddingLeft) || 0 : 0;
  const padR = style ? parseFloat(style.paddingRight) || 0 : 0;
  return Math.max(0, block.clientWidth - padL - padR);
}

/**
 * 题卡预览区（拍题核对卡 / 错题本卡片 / 编辑预览）超宽 KaTeX 公式自适应：
 * - 先在可读下限（0.80）内按容器真实可用宽度轻量等比缩小公式字号（KaTeX 原生 em 缩放，零幽灵留白）；
 * - 若多步化学转化方程式缩至 0.80 仍超出卡片宽度，则仅给该条公式启用独立横向滚动，
 *   绝不撑偏或裁切普通中文题干与选项左侧。
 */
export function fitCardOverflowingKatex(rootEl: HTMLElement | null): void {
  if (!rootEl || rootEl.clientWidth <= 0) return;

  const wrappers = rootEl.querySelectorAll<HTMLElement>(
    '.mistake-math-block, .mistake-math-inline',
  );
  if (wrappers.length === 0) return;

  wrappers.forEach((wrapper) => {
    const innerKatex = wrapper.querySelector<HTMLElement>('.katex');
    if (!innerKatex) return;

    // 重置旧缩放状态后重新测量真实宽度
    innerKatex.style.fontSize = '';
    wrapper.removeAttribute('data-overflow-scroll');

    const availableWidth = getCardBlockAvailableWidth(wrapper, rootEl);
    if (availableWidth <= 0) return;

    const katexWidth = innerKatex.scrollWidth;
    if (katexWidth <= availableWidth - 2) return;

    const isBlock = wrapper.classList.contains('mistake-math-block');
    const baseEm = isBlock ? 1.1 : 1.06;
    const scale = Math.max(0.8, (availableWidth - 4) / katexWidth);
    innerKatex.style.fontSize = `${(baseEm * scale).toFixed(3)}em`;

    if (innerKatex.scrollWidth > availableWidth - 2) {
      wrapper.setAttribute('data-overflow-scroll', 'true');
      wrapper.scrollLeft = 0;
    }
  });
}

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
  let blockCloseIdx = 0;
  let inlineCloseIdx = 0;
  let inlineParaBreakIdx = 0;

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
      if (blockCloseIdx !== -1 && blockCloseIdx < i + 2) {
        blockCloseIdx = markdown.indexOf('\\]', i + 2);
      }
      let found = -1;
      if (blockCloseIdx !== -1) {
        let j = i + 2;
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
      if (inlineCloseIdx !== -1 && inlineCloseIdx < i + 2) {
        inlineCloseIdx = markdown.indexOf('\\)', i + 2);
      }
      if (inlineCloseIdx !== -1 && inlineParaBreakIdx !== -1 && inlineParaBreakIdx < i + 2) {
        inlineParaBreakIdx = markdown.indexOf('\n\n', i + 2);
      }
      let found = -1;
      if (
        inlineCloseIdx !== -1 &&
        (inlineParaBreakIdx === -1 || inlineCloseIdx < inlineParaBreakIdx)
      ) {
        let j = i + 2;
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
  /** 面向用户的自然语言标签（如「题目配图」「配图 1」），避免界面裸露 FIG_0 */
  label?: string;
  /** 已校验的单分子矢量 SVG（经 DOMPurify SVG profile 严格净化，不放宽 isAllowedFigureUrl） */
  vectorSvg?: string;
}

export interface RenderMistakeOptions {
  /** 仅在核对题卡内启用：为每张内联插图附加操作微栏挂载槽位 */
  figureActionSlots?: boolean;
}

// 通过真实 DOM API 构建插图 <figure> 节点（零字符串拼接，彻底免疫属性注入与原型链查表崩溃）
function createFigureElement(
  figId: string,
  figureUrlMap: Record<string, string>,
  figureMetaMap?: Record<string, FigureRenderMeta>,
  figureActionSlots = false,
): HTMLElement {
  const figure = document.createElement('figure');
  const meta =
    figureMetaMap && Object.prototype.hasOwnProperty.call(figureMetaMap, figId)
      ? figureMetaMap[figId]
      : undefined;
  const displayLabel = meta?.label?.trim() || t('figure.labelSingle');

  const appendMicrobarSlot = () => {
    if (!figureActionSlots) return;
    const slot = document.createElement('div');
    slot.className = 'mistake-fig-microbar-slot';
    slot.setAttribute('data-fig-slot', figId);
    figure.appendChild(slot);
  };

  if (meta?.vectorSvg && typeof meta.vectorSvg === 'string') {
    const safeSvg = DOMPurify.sanitize(meta.vectorSvg, {
      USE_PROFILES: { svg: true, svgFilters: false },
      FORBID_TAGS: ['script', 'foreignObject', 'iframe', 'object', 'embed', 'style'],
    });
    if (safeSvg && safeSvg.includes('<svg')) {
      figure.className = 'mistake-fig mistake-fig-vector';
      figure.setAttribute('data-fig-id', figId);
      if (meta.compact) {
        figure.setAttribute('data-fig-size', 'compact');
      }
      const card = document.createElement('div');
      card.className = 'mistake-fig-vector-card';
      card.innerHTML = safeSvg;
      figure.appendChild(card);
      appendMicrobarSlot();
      return figure;
    }
  }

  const rawUrl = resolveSafeFigureUrl(figId, figureUrlMap);

  if (!isAllowedFigureUrl(rawUrl)) {
    figure.className = 'mistake-fig mistake-fig-missing';
    const placeholder = document.createElement('div');
    placeholder.className = 'mistake-fig-placeholder';
    placeholder.textContent = t('markdown.figureUnavailable', { figId: displayLabel });
    figure.appendChild(placeholder);
    return figure;
  }

  figure.className = 'mistake-fig';
  figure.setAttribute('data-fig-id', figId);
  if (meta?.compact) {
    figure.setAttribute('data-fig-size', 'compact');
  }
  const img = document.createElement('img');
  img.setAttribute('src', rawUrl.trim());
  img.setAttribute('alt', displayLabel);
  figure.appendChild(img);
  appendMicrobarSlot();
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

const CHOICE_PREFIX_RE = /^(\s*)((?:[（(][A-H][）)])|(?:[A-H][.．、）)]))(\s*)/;
const SUBQ_PREFIX_RE = /^(\s*)((?:[（(]\d{1,2}[）)])|[①②③④⑤⑥⑦⑧⑨⑩])(\s*)/;
const BLANK_RUN_RE = /_{3,}/g;

/**
 * 试卷级结构语义增强（安全纯 DOM 操作，仅针对屏幕阅读排版提供悬挂缩进与细填空线，不破坏 @media print）：
 * - 识别 A./B./C./D.（含全角标点与括号）开头的选择题行，包裹为两列 Grid 悬挂缩进结构；
 * - 识别 (1)/(2)/①–⑩ 开头的小问行，包裹为悬挂缩进结构并保持段前呼吸间距；
 * - 将纯文本中连续 3 个以上下划线（____）替换为克制的细底边框填空线。
 */
function enhanceExamTypography(root: DocumentFragment): void {
  // 1. 拆分 <p> 中由 <br> 分隔的行，识别选项与小问
  const paragraphs = Array.from(root.querySelectorAll('p'));
  for (const p of paragraphs) {
    const lines: Node[][] = [[]];
    for (const child of Array.from(p.childNodes)) {
      if (child.nodeType === Node.ELEMENT_NODE && (child as HTMLElement).tagName === 'BR') {
        lines.push([]);
      } else {
        lines[lines.length - 1].push(child);
      }
    }

    const classified = lines.map((nodes) => {
      const firstText = nodes.find(
        (n) => n.nodeType !== Node.TEXT_NODE || (n.nodeValue ?? '').trim().length > 0,
      );
      if (!firstText || firstText.nodeType !== Node.TEXT_NODE) {
        return { kind: 'plain' as const, nodes, label: '' };
      }
      const raw = firstText.nodeValue ?? '';
      const choiceMatch = raw.match(CHOICE_PREFIX_RE);
      if (choiceMatch && choiceMatch[0].length <= raw.length) {
        firstText.nodeValue = raw.slice(choiceMatch[0].length);
        return { kind: 'choice' as const, nodes, label: choiceMatch[2] };
      }
      const subqMatch = raw.match(SUBQ_PREFIX_RE);
      if (subqMatch && subqMatch[0].length <= raw.length) {
        firstText.nodeValue = raw.slice(subqMatch[0].length);
        return { kind: 'subq' as const, nodes, label: subqMatch[2] };
      }
      return { kind: 'plain' as const, nodes, label: '' };
    });

    if (!classified.some((c) => c.kind !== 'plain')) {
      continue;
    }

    const frag = document.createDocumentFragment();
    let plainBuffer: Node[][] = [];

    const flushPlain = () => {
      if (plainBuffer.length === 0) return;
      const nonEmpty = plainBuffer.filter((lineNodes) =>
        lineNodes.some(
          (n) => n.nodeType !== Node.TEXT_NODE || (n.nodeValue ?? '').trim().length > 0,
        ),
      );
      if (nonEmpty.length > 0) {
        const plainP = document.createElement('p');
        nonEmpty.forEach((lineNodes, idx) => {
          if (idx > 0) plainP.appendChild(document.createElement('br'));
          for (const n of lineNodes) plainP.appendChild(n);
        });
        frag.appendChild(plainP);
      }
      plainBuffer = [];
    };

    for (const item of classified) {
      if (item.kind === 'plain') {
        plainBuffer.push(item.nodes);
        continue;
      }
      flushPlain();
      const wrap = document.createElement('div');
      wrap.className = item.kind === 'choice' ? 'mistake-choice-item' : 'mistake-subq-item';
      const labelSpan = document.createElement('span');
      labelSpan.className =
        item.kind === 'choice' ? 'mistake-choice-label' : 'mistake-subq-label';
      labelSpan.textContent = item.label;
      const bodySpan = document.createElement('span');
      bodySpan.className =
        item.kind === 'choice' ? 'mistake-choice-body' : 'mistake-subq-body';
      for (const n of item.nodes) bodySpan.appendChild(n);
      wrap.appendChild(labelSpan);
      wrap.appendChild(bodySpan);
      frag.appendChild(wrap);
    }
    flushPlain();
    p.replaceWith(frag);
  }

  // 2. 将纯文本中的连续下划线 ____ 替换为统一细底边框填空线（跳过 KaTeX / code / pre）
  const blankWalker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const blankNodes: Text[] = [];
  for (let node = blankWalker.nextNode(); node; node = blankWalker.nextNode()) {
    const textNode = node as Text;
    if (textNode.parentElement?.closest('.katex, code, pre, textarea, .mistake-blank')) {
      continue;
    }
    BLANK_RUN_RE.lastIndex = 0;
    if (textNode.nodeValue && BLANK_RUN_RE.test(textNode.nodeValue)) {
      blankNodes.push(textNode);
    }
  }
  for (const textNode of blankNodes) {
    const text = textNode.nodeValue ?? '';
    BLANK_RUN_RE.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let lastIdx = 0;
    let match: RegExpExecArray | null = null;
    while ((match = BLANK_RUN_RE.exec(text)) !== null) {
      if (match.index > lastIdx) {
        frag.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
      }
      const blank = document.createElement('span');
      blank.className = 'mistake-blank';
      blank.setAttribute('aria-hidden', 'true');
      frag.appendChild(blank);
      lastIdx = match.index + match[0].length;
    }
    if (lastIdx < text.length) {
      frag.appendChild(document.createTextNode(text.slice(lastIdx)));
    }
    textNode.replaceWith(frag);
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
  options?: RenderMistakeOptions,
): string {
  if (!markdown) {
    return '';
  }

  const nonce = Math.random().toString(36).slice(2, 8);
  const figureActionSlots = Boolean(options?.figureActionSlots);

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
        fragment.appendChild(
          createFigureElement(figId, safeFigureUrlMap, figureMetaMap, figureActionSlots),
        );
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

  // 第六步：试卷级选择题悬挂缩进、小问缩进与填空细横线增强
  enhanceExamTypography(template.content);

  return template.innerHTML;
}

const CARD_BLOCK_SELECTOR =
  '.mistake-choice-body, .mistake-subq-body, li, p, td, .lg-reading';

function getCardBlockAvailableWidth(el: HTMLElement, fallbackRoot: HTMLElement): number {
  const block = el.closest<HTMLElement>(CARD_BLOCK_SELECTOR) ?? fallbackRoot;
  const style = typeof window !== 'undefined' ? window.getComputedStyle(block) : null;
  const padL = style ? parseFloat(style.paddingLeft) || 0 : 0;
  const padR = style ? parseFloat(style.paddingRight) || 0 : 0;
  return Math.max(0, block.clientWidth - padL - padR);
}

const CARD_KATEX_MIN_SCALE = 0.72;

/**
 * 题卡预览区（拍题核对卡 / 错题本卡片 / 编辑预览）超宽 KaTeX 公式自适应：
 * - 按 Write → Read → Write → (Read → Write) 分阶段批量执行，避免循环内交替读写触发布局抖动；
 * - 先测量真实所在块（含 .mistake-choice-body / .mistake-subq-body / p / li / td / .lg-reading）可用宽度，若自然宽度超出则按比例等比缩字，最低缩至 0.72 倍；
 * - 若因字体舍入或 iOS 最小字号限制仍略宽，补充 transform: scale 并同步修正占位高度（消除底部留白）；
 * - 仅当缩至 0.72 仍超出容器宽度时，才给该条公式单独开启横向滚动，确保常规多步化学反应式（含末尾 → Ag）一眼完整可见。
 */
export function fitCardOverflowingKatex(rootEl: HTMLElement | null): void {
  if (!rootEl || rootEl.clientWidth <= 0) return;

  const wrappers = rootEl.querySelectorAll<HTMLElement>(
    '.mistake-math-block, .mistake-math-inline',
  );
  if (wrappers.length === 0) return;

  interface KatexItem {
    wrapper: HTMLElement;
    innerKatex: HTMLElement;
  }

  const items: KatexItem[] = [];
  wrappers.forEach((wrapper) => {
    const innerKatex = wrapper.querySelector<HTMLElement>('.katex');
    if (innerKatex) {
      items.push({ wrapper, innerKatex });
    }
  });
  if (items.length === 0) return;

  // Phase 1 (Batch Write)：统一重置旧缩放状态
  for (const { wrapper, innerKatex } of items) {
    innerKatex.style.fontSize = '';
    innerKatex.style.transform = '';
    innerKatex.style.transformOrigin = '';
    innerKatex.style.display = '';
    wrapper.style.height = '';
    wrapper.style.marginBottom = '';
    wrapper.removeAttribute('data-overflow-scroll');
    wrapper.removeAttribute('data-overflow-fit');
  }

  interface KatexMeasurement extends KatexItem {
    blockWidth: number;
    targetWidth: number;
    naturalWidth: number;
    isBlock: boolean;
    isWideInline: boolean;
    baseEm: number;
  }

  // Phase 2 (Batch Read)：集中读取块宽度、节点矩形与公式自然宽度
  const measurements: KatexMeasurement[] = [];
  for (const item of items) {
    const { wrapper, innerKatex } = item;
    const blockWidth = getCardBlockAvailableWidth(wrapper, rootEl);
    if (blockWidth <= 0) continue;

    const isBlock = wrapper.classList.contains('mistake-math-block');
    const isWideInline = wrapper.classList.contains('mistake-math-inline-wide');
    const baseEm = isBlock ? 1.1 : 1.06;

    // 计算可用宽度：若行内公式紧跟短前缀（如 `C. `）且同处一行，优先考虑同行剩余宽度
    let targetWidth = blockWidth;
    if (!isBlock) {
      const parentBlock = wrapper.closest<HTMLElement>(CARD_BLOCK_SELECTOR) ?? rootEl;
      const parentRect = parentBlock.getBoundingClientRect();
      const wrapRect = wrapper.getBoundingClientRect();
      if (parentRect.width > 0 && wrapRect.width > 0) {
        const style = typeof window !== 'undefined' ? window.getComputedStyle(parentBlock) : null;
        const padR = style ? parseFloat(style.paddingRight) || 0 : 0;
        const remaining = parentRect.right - padR - wrapRect.left;
        if (remaining >= blockWidth * 0.72 && remaining < blockWidth) {
          targetWidth = remaining;
        }
      }
    }

    const naturalWidth = Math.max(innerKatex.scrollWidth, innerKatex.getBoundingClientRect().width);
    measurements.push({
      ...item,
      blockWidth,
      targetWidth,
      naturalWidth,
      isBlock,
      isWideInline,
      baseEm,
    });
  }

  // Phase 3 (Batch Write)：统一写入目标字号并收集待复测候选
  const transformCandidates: KatexMeasurement[] = [];
  for (const m of measurements) {
    if (m.naturalWidth <= m.targetWidth - 2) {
      if (m.isWideInline) {
        m.wrapper.setAttribute('data-overflow-fit', 'scaled');
      }
      continue;
    }

    // 若公式宽于同行剩余宽度但缩至 >= 0.72 可在整行宽度内完整显示，则让行内宽公式独占可用宽度
    let targetWidth = m.targetWidth;
    if (!m.isBlock && m.naturalWidth * CARD_KATEX_MIN_SCALE > targetWidth - 2 && targetWidth < m.blockWidth) {
      targetWidth = m.blockWidth;
    }

    const desiredScale = Math.max(CARD_KATEX_MIN_SCALE, (targetWidth - 4) / m.naturalWidth);
    m.innerKatex.style.fontSize = `${(m.baseEm * desiredScale).toFixed(3)}em`;
    transformCandidates.push({ ...m, targetWidth });
  }

  // Phase 4：仅在存在缩字候选时执行一次批量复测读取与批量 transform 兜底写入
  if (transformCandidates.length === 0) return;

  interface PostMeasureItem extends KatexMeasurement {
    fittedWidth: number;
    origH: number;
  }

  // Phase 4a (Batch Read)
  const postMeasures: PostMeasureItem[] = [];
  for (const c of transformCandidates) {
    const fittedWidth = Math.max(c.innerKatex.scrollWidth, c.innerKatex.getBoundingClientRect().width);
    const origH = fittedWidth > c.targetWidth - 2 ? c.innerKatex.offsetHeight : 0;
    postMeasures.push({ ...c, fittedWidth, origH });
  }

  // Phase 4b (Batch Write)
  for (const p of postMeasures) {
    let fittedWidth = p.fittedWidth;
    // 兜底：若 WebKit 最小字号或字体舍入导致字号缩放未达目标比例，使用 transform 补齐至最低 0.72 并修正占位高度
    if (fittedWidth > p.targetWidth - 2) {
      const effectiveRatio = fittedWidth / Math.max(1, p.naturalWidth);
      const remainingScaleBudget = CARD_KATEX_MIN_SCALE / Math.max(0.01, effectiveRatio);
      const neededTransformScale = (p.targetWidth - 4) / Math.max(1, fittedWidth);
      const transformScale = Math.max(remainingScaleBudget, Math.min(1, neededTransformScale));

      if (transformScale < 0.99) {
        p.innerKatex.style.display = 'inline-block';
        p.innerKatex.style.transformOrigin = 'left center';
        p.innerKatex.style.transform = `scale(${transformScale.toFixed(4)})`;
        if (p.origH > 0) {
          const shrinkPx = Math.floor(p.origH * (1 - transformScale));
          if (shrinkPx > 1) {
            if (p.isBlock) {
              p.wrapper.style.height = `${Math.ceil(p.origH * transformScale + 6)}px`;
            } else {
              p.wrapper.style.marginBottom = `-${Math.floor(shrinkPx / 2)}px`;
            }
          }
        }
        fittedWidth = fittedWidth * transformScale;
      }
    }

    if (fittedWidth > p.blockWidth - 1) {
      p.wrapper.setAttribute('data-overflow-scroll', 'true');
      p.wrapper.scrollLeft = 0;
    } else {
      p.wrapper.setAttribute('data-overflow-fit', 'scaled');
    }
  }
}

/**
 * 统一挂载题卡 KaTeX 公式自适应监听：
 * - 立即执行 + 下一帧执行；
 * - 监听 ResizeObserver 容器尺寸变化；
 * - 监听 document.fonts.ready 与 loadingdone，防止 KaTeX 字体异步加载后撑宽公式导致右侧漏字。
 */
export function observeCardOverflowingKatex(
  el: HTMLElement | null,
  onAfterFit?: () => void,
): () => void {
  if (!el) return () => {};
  let disposed = false;

  const runFit = () => {
    if (disposed || el.clientWidth <= 0) return;
    fitCardOverflowingKatex(el);
    onAfterFit?.();
  };

  runFit();
  const rafId =
    typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame(runFit)
      : 0;

  let observer: ResizeObserver | null = null;
  if (typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(runFit);
    observer.observe(el);
  }

  const fontSet = typeof document !== 'undefined' ? document.fonts : undefined;
  const handleFontsDone = () => runFit();
  if (fontSet?.ready) {
    void fontSet.ready.then(handleFontsDone);
  }
  if (fontSet && typeof fontSet.addEventListener === 'function') {
    fontSet.addEventListener('loadingdone', handleFontsDone);
  }

  return () => {
    disposed = true;
    if (rafId && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(rafId);
    }
    observer?.disconnect();
    if (fontSet && typeof fontSet.removeEventListener === 'function') {
      fontSet.removeEventListener('loadingdone', handleFontsDone);
    }
  };
}

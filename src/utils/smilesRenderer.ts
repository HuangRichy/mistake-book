import { useEffect, useMemo, useState } from 'react';
import DOMPurify from 'dompurify';

const MAX_SMILES_CACHE_SIZE = 256;
const svgCache = new Map<string, string | null>();

const REACTION_OR_WHITESPACE_RE = /[\s>]/;
const NON_ASCII_RE = /[^\x21-\x7E]/;

/**
 * 轻量预校验：仅允许非空、纯 ASCII、无空白且非反应式 (`>`) 的单个有机分子 SMILES。
 */
export function isPlausibleSingleMoleculeSmiles(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (trimmed.length < 2 || trimmed.length > 400) return false;
  if (REACTION_OR_WHITESPACE_RE.test(trimmed)) return false;
  if (NON_ASCII_RE.test(trimmed)) return false;
  return true;
}

const TEXTBOOK_THEME = {
  C: '#111111',
  O: '#111111',
  N: '#111111',
  F: '#111111',
  CL: '#111111',
  BR: '#111111',
  I: '#111111',
  P: '#111111',
  S: '#111111',
  B: '#111111',
  SI: '#111111',
  H: '#111111',
  BACKGROUND: 'transparent',
};

const SVG_SANITIZE_CONFIG = {
  USE_PROFILES: { svg: true, svgFilters: false },
  FORBID_TAGS: ['script', 'foreignObject', 'iframe', 'object', 'embed', 'style'],
};

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeXmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

interface ShimNode {
  tagName: string;
  attrs: Record<string, string>;
  style: Record<string, string>;
  children: Array<ShimNode | string>;
  textContent: string;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  setAttributeNS(_ns: string | null, name: string, value: string): void;
  appendChild(child: ShimNode | string): ShimNode | string;
  removeChild(child: ShimNode | string): void;
  hasChildNodes(): boolean;
  get firstChild(): ShimNode | string | null;
  getBBox(): { x: number; y: number; width: number; height: number };
  outerHTML?: string;
}

function serializeShimNode(node: ShimNode | string): string {
  if (typeof node === 'string') return escapeXmlText(node);
  const styleEntries = Object.entries(node.style).filter(([, v]) => v);
  const attrMap: Record<string, string> = { ...node.attrs };
  if (styleEntries.length > 0 && !attrMap.style) {
    attrMap.style = styleEntries.map(([k, v]) => `${k}:${v}`).join(';');
  }
  const attrStr = Object.entries(attrMap)
    .map(([k, v]) => ` ${k}="${escapeXmlAttr(String(v))}"`)
    .join('');
  const childrenXml = node.children.map(serializeShimNode).join('');
  const body = childrenXml || (node.textContent ? escapeXmlText(node.textContent) : '');
  if (!body) return `<${node.tagName}${attrStr}/>`;
  return `<${node.tagName}${attrStr}>${body}</${node.tagName}>`;
}

class MinimalSvgShimNode implements ShimNode {
  tagName: string;
  attrs: Record<string, string> = {};
  style: Record<string, string> = {};
  children: Array<ShimNode | string> = [];
  textContent = '';

  constructor(tagName: string) {
    this.tagName = tagName;
  }

  setAttribute(name: string, value: string): void {
    this.attrs[name] = String(value);
  }

  getAttribute(name: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.attrs, name)
      ? this.attrs[name]
      : null;
  }

  setAttributeNS(_ns: string | null, name: string, value: string): void {
    this.attrs[name] = String(value);
  }

  appendChild(child: ShimNode | string): ShimNode | string {
    this.children.push(child);
    return child;
  }

  removeChild(child: ShimNode | string): void {
    const idx = this.children.indexOf(child);
    if (idx !== -1) this.children.splice(idx, 1);
  }

  hasChildNodes(): boolean {
    return this.children.length > 0;
  }

  get firstChild(): ShimNode | string | null {
    return this.children[0] ?? null;
  }

  getBBox(): { x: number; y: number; width: number; height: number } {
    const x = Number(this.attrs.x ?? 0);
    const y = Number(this.attrs.y ?? 0);
    return {
      x: Number.isFinite(x) ? x : 0,
      y: Number.isFinite(y) ? y : 0,
      width: 12,
      height: 12,
    };
  }

  getContext(): {
    font: string;
    measureText: (s: string) => {
      width: number;
      actualBoundingBoxAscent: number;
      actualBoundingBoxDescent: number;
    };
  } {
    return {
      font: '',
      measureText: (s: string) => ({
        width: String(s ?? '').length * 7,
        actualBoundingBoxAscent: 8,
        actualBoundingBoxDescent: 2,
      }),
    };
  }
}

function createMinimalSvgElement(tagName: string): ShimNode {
  return new MinimalSvgShimNode(tagName);
}

function installNodeDocumentShim(): () => void {
  const g = globalThis as Record<string, unknown>;
  const hadDoc = 'document' in g;
  const prevDoc = g.document;
  const hadSvgEl = 'SVGSVGElement' in g;
  const prevSvgEl = g.SVGSVGElement;
  g.SVGSVGElement = MinimalSvgShimNode;
  g.document = {
    createElementNS: (_ns: string, tag: string) => createMinimalSvgElement(tag),
    createElement: (tag: string) => createMinimalSvgElement(tag),
    createTextNode: (text: string) => String(text),
    getElementById: () => null,
    querySelectorAll: () => [],
    body: createMinimalSvgElement('body'),
  };
  return () => {
    if (hadDoc) {
      g.document = prevDoc;
    } else {
      delete g.document;
    }
    if (hadSvgEl) {
      g.SVGSVGElement = prevSvgEl;
    } else {
      delete g.SVGSVGElement;
    }
  };
}

function cacheSet(key: string, value: string | null): void {
  if (svgCache.size >= MAX_SMILES_CACHE_SIZE) {
    const oldest = svgCache.keys().next().value;
    if (oldest !== undefined) svgCache.delete(oldest);
  }
  svgCache.set(key, value);
}

/**
 * 动态懒加载 smiles-drawer（MIT 协议，独立异步 chunk），校验 SMILES 并输出纯净黑白教材级矢量 `<svg>`：
 * - 非法、空或含反应箭头 `>` 的 SMILES 一律返回 `null`；
 * - 浏览器环境通过 DOMPurify 严格净化 SVG 标签与属性；
 * - Node.js 单测环境自带轻量 SVG 节点垫片，可直接校验真实 `C1CO1` -> `<svg>` 渲染与畸形回退。
 */
export async function validateAndRenderSmilesSvg(
  smiles: string,
): Promise<string | null> {
  if (!isPlausibleSingleMoleculeSmiles(smiles)) {
    return null;
  }
  const cleaned = smiles.trim();
  if (svgCache.has(cleaned)) {
    return svgCache.get(cleaned) ?? null;
  }

  let cleanupShim: (() => void) | null = null;
  try {
    const isDomless = typeof document === 'undefined';
    if (isDomless) {
      cleanupShim = installNodeDocumentShim();
    }

    const mod = await import('smiles-drawer');
    const SmilesDrawer = (mod.default ?? mod) as {
      parse: (
        s: string,
        ok: (tree: unknown) => void,
        err?: (e: unknown) => void,
      ) => void;
      SvgDrawer: new (options: Record<string, unknown>) => {
        draw: (
          tree: unknown,
          target: unknown,
          themeName?: string,
        ) => unknown;
      };
    };

    const tree = await new Promise<unknown>((resolve) => {
      try {
        SmilesDrawer.parse(
          cleaned,
          (parsed) => resolve(parsed),
          () => resolve(null),
        );
      } catch {
        resolve(null);
      }
    });

    if (!tree || typeof tree !== 'object') {
      cacheSet(cleaned, null);
      return null;
    }

    const drawer = new SmilesDrawer.SvgDrawer({
      width: 320,
      height: 220,
      bondThickness: 1.5,
      bondLength: 22,
      shortBondLength: 0.85,
      fontSizeLarge: 11,
      fontSizeSmall: 7,
      padding: 14,
      compactDrawing: true,
      themes: {
        light: TEXTBOOK_THEME,
        dark: TEXTBOOK_THEME,
      },
    });

    const target = isDomless
      ? createMinimalSvgElement('svg')
      : document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    target.setAttribute('xmlns', 'http://www.w3.org/2000/svg');

    drawer.draw(tree, target, 'light');

    const rawSvg = isDomless
      ? serializeShimNode(target as ShimNode)
      : (target as SVGSVGElement).outerHTML;

    if (!rawSvg || !rawSvg.includes('<svg') || !/<(?:path|line|polygon)\b/i.test(rawSvg)) {
      cacheSet(cleaned, null);
      return null;
    }

    const withClass = rawSvg.replace(
      /<svg\b/,
      '<svg class="mistake-smiles-svg"',
    );
    const sanitized = isDomless
      ? withClass
      : DOMPurify.sanitize(withClass, SVG_SANITIZE_CONFIG);

    if (!sanitized || !sanitized.includes('<svg')) {
      cacheSet(cleaned, null);
      return null;
    }

    cacheSet(cleaned, sanitized);
    return sanitized;
  } catch {
    cacheSet(cleaned, null);
    return null;
  } finally {
    cleanupShim?.();
  }
}

/**
 * 批量为包含 `smiles` 且处于 `'vector'` 渲染模式的插图异步生成安全 `<svg>` 映射。
 */
export function useSmilesSvgMap(
  figures: ReadonlyArray<{
    id: string;
    smiles?: string;
    renderMode?: 'image' | 'vector';
  }>,
): Record<string, string> {
  const vectorTargets = useMemo(
    () =>
      figures
        .filter(
          (f): f is { id: string; smiles: string; renderMode: 'vector' } =>
            f.renderMode === 'vector' && Boolean(f.smiles?.trim()),
        )
        .map((f) => ({ id: f.id, smiles: f.smiles.trim() })),
    [figures],
  );

  const signature = useMemo(
    () => vectorTargets.map((t) => `${t.id}:${t.smiles}`).join('|'),
    [vectorTargets],
  );

  const [svgMap, setSvgMap] = useState<Record<string, string>>(
    () => Object.create(null) as Record<string, string>,
  );

  useEffect(() => {
    if (vectorTargets.length === 0) {
      setSvgMap((prev) =>
        Object.keys(prev).length === 0 ? prev : (Object.create(null) as Record<string, string>),
      );
      return;
    }
    let cancelled = false;
    void (async () => {
      const next = Object.create(null) as Record<string, string>;
      for (const item of vectorTargets) {
        const svg = await validateAndRenderSmilesSvg(item.smiles);
        if (cancelled) return;
        if (svg) next[item.id] = svg;
      }
      if (!cancelled) {
        setSvgMap(next);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [signature]);

  return svgMap;
}

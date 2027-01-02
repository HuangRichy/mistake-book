#!/usr/bin/env node
/**
 * 轻量自动化单测脚本：校验 v0.3.4 新增与加固的核心纯算法模块（零未声明依赖，基于仓库 typescript 转译）
 * 1. PDF 自定义文件名模板引擎（空变量折叠、非法/Bidi/控制字符净化、Windows 保留设备名、UTF-8 200 字节码点安全截断）
 * 2. Ink-Aware CCA 防切边算法（入参/越界/NaN 校验、自适应 Otsu 阈值、红/蓝彩笔过滤、水平断笔桥接、横线纸抑制）
 * 3. Markdown 插图查表防原型链属性崩溃（{{toString}} / {{constructor}} / {{__proto__}}）
 * 4. 显式打印分页高度预算与全端唯一零外部页边距真相源
 * 5. 阶段一检测框后处理（高 IoU 去重、教辅总结框过滤、纵排选择题选项碎片归并）
 * 6. i18n 单遍 ICU plural 安全插值（防二次递归、空串不强转 0、缺参不泄漏原始语法、zh-* 回退）
 * 7. 题框印刷墨迹吸附（Ink-Aware Question BBox Snap：切字吸附、彩笔过滤、邻题互斥、横线抑制、NaN/反转兜底）
 * 8. XY-Cut 确定性分栏排序（双栏/通栏混合/同行容差桶）与贴边残页过滤
 * 9. 双页中缝自动切分（横屏/竖屏含书脊阴影检测、单页零误触、坐标映射与跨缝去重）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mistake-book-algo-test-'));

// 将 node_modules 以 junction 方式挂载至临时转译目录，兼容 Linux/macOS/Windows 外部依赖解析
fs.symlinkSync(
  path.join(rootDir, 'node_modules'),
  path.join(tmpDir, 'node_modules'),
  process.platform === 'win32' ? 'junction' : 'dir',
);

const transpiledCache = new Map();

function resolveLocalTsFile(fromFileAbs, specifier) {
  const baseDir = path.dirname(fromFileAbs);
  const rawTarget = path.resolve(baseDir, specifier);
  const candidates = [
    rawTarget,
    `${rawTarget}.ts`,
    `${rawTarget}.tsx`,
    path.join(rawTarget, 'index.ts'),
    path.join(rawTarget, 'index.tsx'),
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      return cand;
    }
  }
  return null;
}

function getOutPathForSource(absSourcePath) {
  const relFromRoot = path.relative(rootDir, absSourcePath);
  const withoutExt = relFromRoot.replace(/\.(tsx?|mts)$/i, '');
  return path.join(tmpDir, 'src_out', `${withoutExt}.mjs`);
}

function transpileGraph(absEntryPath) {
  if (transpiledCache.has(absEntryPath)) {
    return transpiledCache.get(absEntryPath);
  }
  const outPath = getOutPathForSource(absEntryPath);
  transpiledCache.set(absEntryPath, outPath);

  const sourceText = fs.readFileSync(absEntryPath, 'utf8');
  const result = ts.transpileModule(sourceText, {
    fileName: absEntryPath,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      esModuleInterop: true,
      verbatimModuleSyntax: false,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });

  let code = result.outputText;
  // 移除纯样式副作用导入（如 katex.min.css），Node ESM 环境下不加载 CSS
  code = code.replace(/^\s*import\s+['"][^'"]+\.css['"];?\s*$/gm, '');

  // 递归转译本地相对路径导入与本地 workspace 插件 native-ios-kit 并重写为 .mjs
  const rewriteSpecifier = (spec) => {
    if (spec === 'native-ios-kit') {
      const targetOut = transpileGraph(path.join(rootDir, 'plugins/native-ios-kit/src/index.ts'));
      let rel = path.relative(path.dirname(outPath), targetOut).replace(/\\/g, '/');
      if (!rel.startsWith('.')) rel = `./${rel}`;
      return rel;
    }
    if (!spec.startsWith('.')) return spec;
    const resolved = resolveLocalTsFile(absEntryPath, spec);
    if (!resolved) return spec;
    const targetOut = transpileGraph(resolved);
    let rel = path.relative(path.dirname(outPath), targetOut).replace(/\\/g, '/');
    if (!rel.startsWith('.')) {
      rel = `./${rel}`;
    }
    return rel;
  };

  code = code.replace(
    /((?:import|export)\s+(?:[\s\S]*?\s+from\s+)?)(['"])(\.[^'"]+|native-ios-kit)\2/g,
    (_m, prefix, quote, spec) => `${prefix}${quote}${rewriteSpecifier(spec)}${quote}`,
  );
  code = code.replace(
    /(import\s*\(\s*)(['"])(\.[^'"]+)\2(\s*\))/g,
    (_m, pre, quote, spec, post) => `${pre}${quote}${rewriteSpecifier(spec)}${quote}${post}`,
  );

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, code, 'utf8');
  return outPath;
}

async function loadTsModule(relEntry) {
  const absEntry = path.join(rootDir, relEntry);
  const outPath = transpileGraph(absEntry);
  return import(pathToFileURL(outPath).href);
}

try {
  // 1. PDF 文件名模板引擎测试（含 UTF-8 截断、Windows 保留名、Bidi/控制字符过滤）
  const filenameMod = await loadTsModule('src/features/print/printFilename.ts');
  const { buildPdfExportFilename, truncateUtf8Safe, DEFAULT_PDF_FILENAME_TEMPLATE } = filenameMod;

  assert.equal(DEFAULT_PDF_FILENAME_TEMPLATE, '{folder}-{title}-{date}');

  const withFolder = buildPdfExportFilename('{folder}-{title}-{date}', {
    folder: '高一化学',
    title: '错题巩固练习卷',
    date: '2026-12-12',
    locale: 'zh-CN',
  });
  assert.equal(withFolder, '高一化学-错题巩固练习卷-2026-12-12.pdf');

  const withoutFolder = buildPdfExportFilename('{folder}-{title}-{date}', {
    folder: '',
    title: '错题卷',
    date: '2026-12-12',
    locale: 'zh-CN',
  });
  assert.equal(withoutFolder, '错题卷-2026-12-12.pdf', '空 folder 不得产生前导连字符');

  const emptyMiddle = buildPdfExportFilename('{folder}_{subject}_{count}_{dateCompact}', {
    folder: '有机化学',
    subject: '',
    count: 8,
    date: '2026-12-12',
    locale: 'zh-CN',
  });
  assert.equal(emptyMiddle, '有机化学_8题_20261212.pdf', '中间空变量应折叠双下划线');

  const bracketCollapse = buildPdfExportFilename('[{folder}] {title} ({count})', {
    folder: '',
    title: 'Organic Review',
    count: 5,
    date: '2026-12-12',
    locale: 'en-US',
  });
  assert.equal(bracketCollapse, 'Organic Review (5Q).pdf');

  const sanitized = buildPdfExportFilename('{folder}-{title}.pdf', {
    folder: 'A/B:C*D?E\u202E\u0000\u0085',
    title: 'Test<1>|2"3\u200F',
    date: '2026-12-12',
    locale: 'en-US',
  });
  assert.ok(!/[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e]/.test(sanitized), `非法或 Bidi 字符未净化: ${sanitized}`);
  assert.ok(sanitized.endsWith('.pdf') && !sanitized.endsWith('.pdf.pdf'));

  // Windows 保留设备名防护（大小写无关）
  for (const reserved of ['CON', 'con', 'nul', 'PRN', 'COM1', 'lpt9']) {
    const out = buildPdfExportFilename('{title}', { title: reserved, locale: 'en-US' });
    assert.ok(out.startsWith('_'), `Windows 保留名 ${reserved} 应加前缀保护，实际 ${out}`);
    assert.ok(out.endsWith('.pdf'));
  }

  // UTF-8 200 字节上限与代理对完整保护（4 字节 Emoji + 3 字节中文）
  const longEmojiTitle = '错题集🧪'.repeat(60);
  const longOut = buildPdfExportFilename('{title}', { title: longEmojiTitle, locale: 'zh-CN' });
  const utf8Bytes = Buffer.byteLength(longOut, 'utf8');
  assert.ok(utf8Bytes <= 200, `导出文件名 UTF-8 字节应 <= 200，实际 ${utf8Bytes}`);
  assert.ok(longOut.endsWith('.pdf'));
  // 确保未劈断 UTF-16 代理对（不包含孤立高低代理码元）
  assert.ok(
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(longOut),
    '截断不得劈断 UTF-16 代理对',
  );
  assert.equal(truncateUtf8Safe('🧪A', 3), '', '3 字节预算不足以容纳 4 字节 Emoji，不得劈断');
  assert.equal(truncateUtf8Safe('🧪A', 4), '🧪');

  const noExt = buildPdfExportFilename(
    '{folder}-{title}-{date}',
    {
      folder: '',
      title: '错题卷',
      date: '2026-12-12',
      locale: 'zh-CN',
    },
    { includeExtension: false },
  );
  assert.equal(noExt, '错题卷-2026-12-12');

  // 2. Markdown 插图原型链查找崩溃回归测试（P0-2）
  const mdMod = await loadTsModule('src/utils/markdown.ts');
  const { isAllowedFigureUrl, createSafeFigureUrlMap, resolveSafeFigureUrl } = mdMod;
  const plainObjMap = { FIG_1: 'blob:https://example.com/1' };
  const safeMap = createSafeFigureUrlMap(plainObjMap);
  assert.equal(Object.getPrototypeOf(safeMap), null, 'safeFigureUrlMap 必须为 null 原型对象');
  assert.equal(resolveSafeFigureUrl('toString', plainObjMap), '', '{{toString}} 不得命中原型方法');
  assert.equal(resolveSafeFigureUrl('constructor', plainObjMap), '', '{{constructor}} 不得命中原型方法');
  assert.equal(resolveSafeFigureUrl('__proto__', plainObjMap), '', '{{__proto__}} 不得命中原型属性');
  assert.equal(resolveSafeFigureUrl('toString', safeMap), '');
  assert.equal(resolveSafeFigureUrl('FIG_1', safeMap), 'blob:https://example.com/1');
  assert.equal(isAllowedFigureUrl(Object.prototype.toString), false, '非字符串入参必须安全返回 false');
  assert.equal(isAllowedFigureUrl('data:image/svg+xml,<svg/>'), false, '必须继续拒绝 SVG Data URL');
  assert.equal(isAllowedFigureUrl('data:image/png;base64,iVBOR'), true);

  // 3. Ink-Aware CCA 防切边算法测试（含 P0-3 入参/越界防护、断笔桥接与横线纸抑制）
  const cropMod = await loadTsModule('src/utils/inkAwareCrop.ts');
  const {
    computeInkAwareExpandedCropRect,
    isPrintedDarkInkPixel,
    isCompactFigureBBox,
    expandQuestionBBoxForOcr,
  } = cropMod;

  assert.equal(isPrintedDarkInkPixel(20, 20, 20), true, '黑色印刷体应识别为墨迹');
  assert.equal(isPrintedDarkInkPixel(220, 25, 25), false, '红色手写笔迹应被过滤');
  assert.equal(isPrintedDarkInkPixel(25, 70, 225), false, '蓝色手写笔迹应被过滤');
  assert.equal(isPrintedDarkInkPixel(245, 245, 245), false, '白纸背景应被过滤');

  // P0-3 回归：非法/NaN/短数组/不交集 boundsRect 不得崩溃或反转矩形
  const invalidGuard = computeInkAwareExpandedCropRect(
    new Uint8ClampedArray(8),
    200,
    100,
    { x: Number.NaN, y: -10, width: Number.NaN, height: 40 },
    { width: 200, height: 100 },
  );
  assert.ok(invalidGuard.width >= 1 && invalidGuard.height >= 1 && Number.isFinite(invalidGuard.x));

  const W = 200;
  const H = 100;
  const rgba = new Uint8ClampedArray(W * H * 4).fill(255);
  const setPx = (x, y, r, g, b) => {
    const idx = (y * W + x) * 4;
    rgba[idx] = r;
    rgba[idx + 1] = g;
    rgba[idx + 2] = b;
    rgba[idx + 3] = 255;
  };
  // 左侧：黑色印刷笔画穿过 x=47，并在 x=44..45 留 2px 断笔间隙延伸至 x=41（模拟 HO— 断裂字母）
  for (let x = 46; x <= 52; x += 1) {
    setPx(x, 50, 15, 15, 15);
    setPx(x, 51, 15, 15, 15);
  }
  for (let x = 41; x <= 43; x += 1) {
    setPx(x, 50, 18, 18, 18);
    setPx(x, 51, 18, 18, 18);
  }
  // 右侧：红笔干扰
  for (let x = 148; x <= 165; x += 1) {
    setPx(x, 50, 225, 20, 20);
    setPx(x, 51, 225, 20, 20);
  }

  const expanded = computeInkAwareExpandedCropRect(
    rgba,
    W,
    H,
    { x: 50, y: 20, width: 100, height: 60 },
    { width: 200, height: 100 },
    { defaultPadRatio: 0.015, maxExpandRatio: 0.06, breathingPx: 2 },
  );
  assert.equal(expanded.expandedEdges.left, true, '左边界黑色印刷笔画应触发 CCA 向左扩边');
  assert.ok(expanded.x <= 41, `短距桥接应完整包住 x=41 的断裂字母，实际 x=${expanded.x}`);
  assert.equal(expanded.expandedEdges.right, false, '右边界红笔手写干扰不得触发 CCA 扩边');

  // 非相交 boundsRect 应自动回退全缓冲区而绝不产生空/反转矩形
  const nonOverlapping = computeInkAwareExpandedCropRect(
    rgba,
    W,
    H,
    { x: 50, y: 20, width: 40, height: 40 },
    { width: 200, height: 100 },
    { boundsRect: { x: 150, y: 70, width: 40, height: 20 } },
  );
  assert.ok(nonOverlapping.width >= 40 && nonOverlapping.height >= 40);

  // 横线纸长细横线应被抑制，不得把右边界拖到搜索上限
  const ruledRgba = new Uint8ClampedArray(W * H * 4).fill(255);
  for (let x = 35; x <= 170; x += 1) {
    const idx = (50 * W + x) * 4;
    ruledRgba[idx] = 40;
    ruledRgba[idx + 1] = 40;
    ruledRgba[idx + 2] = 40;
  }
  const ruledRes = computeInkAwareExpandedCropRect(
    ruledRgba,
    W,
    H,
    { x: 50, y: 20, width: 100, height: 60 },
    { width: 200, height: 100 },
    { defaultPadRatio: 0.015, maxExpandRatio: 0.08, breathingPx: 2 },
  );
  assert.equal(ruledRes.expandedEdges.left, false, '横线作业纸长细水平线不应触发失控左扩');
  assert.equal(ruledRes.expandedEdges.right, false, '横线作业纸长细水平线不应触发失控右扩');

  assert.equal(isCompactFigureBBox([100, 100, 180, 320]), true, '矮小有机环应识别为紧凑插图');
  assert.equal(isCompactFigureBBox([100, 100, 480, 620]), false, '大图不应被限高');
  assert.deepEqual(expandQuestionBBoxForOcr([10, 5, 995, 990], 18, 14), [0, 0, 1000, 1000]);
  const nanExpanded = expandQuestionBBoxForOcr([Number.NaN, -50, 1200, Number.POSITIVE_INFINITY]);
  assert.ok(
    nanExpanded.every((v) => Number.isFinite(v) && v >= 0 && v <= 1000) &&
      nanExpanded[2] > nanExpanded[0] &&
      nanExpanded[3] > nanExpanded[1],
    `expandQuestionBBoxForOcr 必须安全处理 NaN/越界: ${JSON.stringify(nanExpanded)}`,
  );

  // 4. 打印纸张唯一页边距与显式分页预算测试
  const layoutMod = await loadTsModule('src/features/print/printLayout.ts');
  const { PAPER_SPECS, buildExplicitPrintSheets } = layoutMod;

  for (const key of ['a4', 'b5', 'thermal80', 'thermal58']) {
    assert.equal(PAPER_SPECS[key].pageMarginCss, '0', `${key} 外部 @page 边距必须恒为 0`);
  }

  const sheetsDouble = buildExplicitPrintSheets({
    questionHeightsPx: [300, 300, 300, 300, 300, 300],
    answerHeightsPx: [200, 200],
    columnCount: 2,
    contentHeightPx: 1031,
    docHeaderHeightPx: 90,
    answersHeaderHeightPx: 50,
    footerHeightPx: 32,
    safetyMarginPx: 14,
  });
  assert.ok(sheetsDouble.length >= 2, '双栏 6 题 + 解析页应正确分页');
  assert.equal(sheetsDouble.filter((s) => s.kind === 'answers').length, 1);

  // 5. 阶段一检测框后处理测试（总结框过滤 + 高 IoU 去重 + 纵排选择题碎片归并）
  const vlmMod = await loadTsModule('src/features/capture/vlmService.ts');
  const { postProcessLayoutQuestions, isSummaryBoxLabel } = vlmMod;

  assert.equal(isSummaryBoxLabel('【感悟进阶】'), true);
  assert.equal(isSummaryBoxLabel('判断途径'), true);
  assert.equal(isSummaryBoxLabel('7'), false);

  const processed = postProcessLayoutQuestions([
    { label: '7', bbox: [100, 50, 210, 900], figureBBoxes: [], isMarked: true, markReason: '黑圈' },
    { label: 'A.', bbox: [220, 60, 265, 880], figureBBoxes: [], isMarked: false },
    { label: 'B.', bbox: [272, 60, 318, 880], figureBBoxes: [], isMarked: false },
    { label: 'C.', bbox: [325, 60, 370, 880], figureBBoxes: [], isMarked: false },
    { label: 'D.', bbox: [378, 60, 425, 880], figureBBoxes: [], isMarked: false },
    { label: '7', bbox: [105, 55, 420, 895], figureBBoxes: [[140, 200, 200, 350]], isMarked: false },
    { label: '【感悟进阶】', bbox: [460, 50, 620, 920], figureBBoxes: [], isMarked: false },
    { label: '判断途径', bbox: [640, 50, 740, 920], figureBBoxes: [], isMarked: false },
  ]);
  assert.equal(processed.length, 1, `纵排拆碎题与总结框应合并/过滤为 1 道完整题，实际 ${processed.length}`);
  assert.equal(processed[0].bbox[0], 100);
  assert.equal(processed[0].bbox[2], 425, '合并后应完整包住至选项 D 底部');
  assert.equal(processed[0].isMarked, true, '应保留原题标记状态');
  assert.equal(processed[0].figureBBoxes.length, 1, '合并重复框时应保留插图框');

  // 6. i18n 单遍 ICU plural 安全插值与 zh-* 回退测试
  const i18nMod = await loadTsModule('src/i18n/index.ts');
  const { translateForLocale, selectPluralCategory } = i18nMod;

  assert.equal(translateForLocale('en-US', 'print.pagesUnit', { count: 1 }), '1 page');
  assert.equal(translateForLocale('en-US', 'print.pagesUnit', { count: 3 }), '3 pages');
  assert.equal(translateForLocale('zh-CN', 'print.pagesUnit', { count: 1 }), '1 页');

  // 即使运行环境缺失 Intl.PluralRules，zh-* 回退也必须返回 'other' 而非 'one'
  assert.equal(selectPluralCategory(1, 'zh-CN'), 'other');
  assert.equal(selectPluralCategory(1, 'zh-HK'), 'other');
  assert.equal(selectPluralCategory(1, 'zh-TW'), 'other');
  assert.equal(selectPluralCategory(1, 'en-US'), 'one');
  assert.equal(selectPluralCategory(2, 'en-US'), 'other');

  // 参数值中携带 {count} / # 字面量不得触发二次递归插值
  const injected = translateForLocale('en-US', 'print.adapter.iosExported', {
    pages: 2,
    fileName: '{pages}#test.pdf',
  });
  assert.ok(injected.includes('{pages}#test.pdf'), `参数值不应被二次插值: ${injected}`);

  // 缺复数参数不得向 UI 泄漏原始 ICU 语法
  const missingParam = translateForLocale('en-US', 'print.pagesUnit', {});
  assert.ok(!missingParam.includes('plural'), `缺失复数参数不应泄漏 ICU 语法: ${missingParam}`);

  // 空字符串不得被强转为 0 命中 =0 分支
  const emptyParam = translateForLocale('en-US', 'print.pagesUnit', { count: '' });
  assert.ok(!emptyParam.includes('plural') && !emptyParam.startsWith('0'), `空字符串不应强转为 0: ${emptyParam}`);

  // 7. 题框印刷墨迹吸附（Ink-Aware Question BBox Snap）测试
  const refinerMod = await loadTsModule('src/utils/questionBoxRefiner.ts');
  const {
    buildPagePrintedInkMask,
    snapQuestionBBoxesToInk,
    filterEdgeStubQuestions,
    sortQuestionsByXYCut,
    sanitizeNormalizedBBox,
  } = refinerMod;

  const drawRectRgba = (buf, bw, bh, x0, y0, x1, y1, r, g, b) => {
    const cx0 = Math.max(0, Math.floor(x0));
    const cy0 = Math.max(0, Math.floor(y0));
    const cx1 = Math.min(bw - 1, Math.floor(x1));
    const cy1 = Math.min(bh - 1, Math.floor(y1));
    for (let y = cy0; y <= cy1; y += 1) {
      for (let x = cx0; x <= cx1; x += 1) {
        const idx = (y * bw + x) * 4;
        buf[idx] = r;
        buf[idx + 1] = g;
        buf[idx + 2] = b;
        buf[idx + 3] = 255;
      }
    }
  };

  // 7a. 底边压在黑色印刷字上（y=197..205，norm y=394..410）应向外吸附过文字底端到达白带
  const qW = 400;
  const qH = 500;
  const snapRgba = new Uint8ClampedArray(qW * qH * 4).fill(255);
  // 模拟题末印刷字笔画块（多处字符簇跨越底边 y=200，延伸至 y=205）
  for (let cx = 60; cx <= 260; cx += 18) {
    drawRectRgba(snapRgba, qW, qH, cx, 196, cx + 8, 205, 22, 22, 22);
  }
  // 模拟左侧红笔手写贴近左边界 x=40（不应被当作印刷墨迹吸附）
  drawRectRgba(snapRgba, qW, qH, 32, 120, 44, 150, 225, 25, 25);
  // 模拟右侧蓝笔手写贴近右边界 x=320（不应被吸附）
  drawRectRgba(snapRgba, qW, qH, 316, 130, 328, 165, 20, 65, 225);

  const snapMask = buildPagePrintedInkMask(snapRgba, qW, qH, 1200, 1500);
  const [snappedQ1] = snapQuestionBBoxesToInk(
    [
      {
        label: '1',
        bbox: [200, 100, 400, 800],
        figureBBoxes: [[240, 150, 320, 350]],
      },
    ],
    snapMask,
  );
  assert.ok(
    snappedQ1.bbox[2] >= 412 && snappedQ1.bbox[2] <= 432,
    `底边压印刷字应安全外扩包住 y=410 且不超过上限 432，实际 ymax=${snappedQ1.bbox[2]}`,
  );
  assert.ok(
    snappedQ1.bbox[1] >= 94 && snappedQ1.bbox[3] <= 806,
    `红/蓝彩笔贴近左右边界不得触发大幅外扩，实际 xmin=${snappedQ1.bbox[1]}, xmax=${snappedQ1.bbox[3]}`,
  );
  assert.equal(snappedQ1.figureBBoxes.length, 1, '子插图坐标应保留');

  // 7b. 邻题互斥护栏：两题在 Y 方向紧挨（Q1 ymax=400，Q2 ymin=412），Q1 不得侵入 Q2 中点之后
  const neighborRgba = new Uint8ClampedArray(qW * qH * 4).fill(255);
  for (let cx = 60; cx <= 260; cx += 16) {
    drawRectRgba(neighborRgba, qW, qH, cx, 196, cx + 8, 212, 20, 20, 20);
  }
  const neighborMask = buildPagePrintedInkMask(neighborRgba, qW, qH, 1200, 1500);
  const [nQ1, nQ2] = snapQuestionBBoxesToInk(
    [
      { label: '1', bbox: [200, 100, 400, 800] },
      { label: '2', bbox: [412, 100, 620, 800] },
    ],
    neighborMask,
  );
  assert.ok(
    nQ1.bbox[2] <= 406 && nQ1.bbox[2] <= nQ2.bbox[0],
    `邻题互斥护栏必须阻止 Q1 侵入 Q2（midpoint=406），实际 Q1.ymax=${nQ1.bbox[2]}, Q2.ymin=${nQ2.bbox[0]}`,
  );

  // 7c. NaN / 越界 / 反转题框安全兜底
  const guardedBox = sanitizeNormalizedBBox([Number.NaN, 1200, -30, Number.POSITIVE_INFINITY]);
  assert.ok(
    guardedBox.every((v) => Number.isFinite(v) && v >= 0 && v <= 1000) &&
      guardedBox[0] < guardedBox[2] &&
      guardedBox[1] < guardedBox[3],
    `sanitizeNormalizedBBox 必须保证有限、合法范围与严格有序: ${JSON.stringify(guardedBox)}`,
  );
  const [snappedInvalid] = snapQuestionBBoxesToInk(
    [{ label: 'bad', bbox: [500, 600, 300, 200] }],
    snapMask,
  );
  assert.ok(
    snappedInvalid.bbox[0] < snappedInvalid.bbox[2] && snappedInvalid.bbox[1] < snappedInvalid.bbox[3],
    '反转坐标经吸附后仍须满足 ymin < ymax && xmin < xmax',
  );

  // 8. XY-Cut 确定性分栏排序 + 贴边残页题过滤测试
  // 8a. 双栏乱序输入（左栏 L1-L3，右栏 R1-R3）应稳定排为 L1, L2, L3, R1, R2, R3
  const shuffledTwoCol = [
    { label: 'R2', bbox: [360, 540, 560, 940] },
    { label: 'L3', bbox: [640, 50, 880, 450] },
    { label: 'R1', bbox: [80, 540, 310, 940] },
    { label: 'L1', bbox: [90, 50, 300, 450] },
    { label: 'R3', bbox: [620, 540, 870, 940] },
    { label: 'L2', bbox: [340, 50, 590, 450] },
  ];
  const sortedTwoCol1 = sortQuestionsByXYCut(shuffledTwoCol).map((q) => q.label);
  const sortedTwoCol2 = sortQuestionsByXYCut([...shuffledTwoCol].reverse()).map((q) => q.label);
  assert.deepEqual(sortedTwoCol1, ['L1', 'L2', 'L3', 'R1', 'R2', 'R3'], '双页双栏应先左栏上→下再右栏上→下');
  assert.deepEqual(sortedTwoCol2, sortedTwoCol1, 'XY-Cut 排序对输入打乱必须 100% 确定性一致');

  // 8b. 含通栏题混合排版（上两栏 -> 中间通栏 -> 下两栏）
  const mixedSpanning = [
    { label: 'B_R', bbox: [620, 530, 860, 950] },
    { label: 'TOP_R', bbox: [80, 530, 300, 950] },
    { label: 'MID_FULL', bbox: [360, 50, 550, 950] },
    { label: 'B_L', bbox: [630, 50, 860, 460] },
    { label: 'TOP_L', bbox: [90, 50, 310, 460] },
  ];
  assert.deepEqual(
    sortQuestionsByXYCut(mixedSpanning).map((q) => q.label),
    ['TOP_L', 'TOP_R', 'MID_FULL', 'B_L', 'B_R'],
    '通栏题应水平切分后再分别按左右栏排序',
  );

  // 8c. 同行小幅 Y 容差桶（18/1000）内按 xmin 从左到右稳定排序
  const sameRowPair = [
    { label: 'RIGHT', bbox: [100, 520, 260, 900] },
    { label: 'LEFT', bbox: [110, 60, 260, 460] },
  ];
  assert.deepEqual(
    sortQuestionsByXYCut(sameRowPair).map((q) => q.label),
    ['LEFT', 'RIGHT'],
    '同一行 Y 容差内应按左→右排序',
  );

  // 8d. 贴边残页过滤：极窄未圈画残页被过滤，正常贴边单栏题与圈画残页保留
  const withStubs = [
    { label: 'left_stub', bbox: [200, 0, 340, 55], isMarked: false },
    { label: 'right_stub', bbox: [400, 945, 530, 1000], isMarked: false },
    { label: 'marked_edge', bbox: [600, 940, 720, 998], isMarked: true },
    { label: 'normal_q1', bbox: [100, 20, 320, 940], isMarked: false },
    { label: 'normal_q2', bbox: [360, 25, 580, 930], isMarked: false },
  ];
  const afterStubFilter = filterEdgeStubQuestions(withStubs).map((q) => q.label);
  assert.deepEqual(
    afterStubFilter,
    ['marked_edge', 'normal_q1', 'normal_q2'],
    `应过滤左右极窄未圈画残页，保留正常宽题与已圈画题，实际 ${JSON.stringify(afterStubFilter)}`,
  );

  // 9. 双页中缝自动切分并发检测（横屏/竖屏 + 单页防误切 + 坐标映射与跨缝去重）
  const dualMod = await loadTsModule('src/utils/dualPageSplit.ts');
  const {
    detectDualPageSeam,
    computeDualPageCropWindows,
    mapHalfBBoxToFullPage,
    mergeDualPageLayoutQuestions,
  } = dualMod;

  const buildSyntheticSpreadMask = (sw, sh, srcW, srcH, isDualPage) => {
    const buf = new Uint8ClampedArray(sw * sh * 4);
    for (let y = 0; y < sh; y += 1) {
      for (let x = 0; x < sw; x += 1) {
        // 中缝处加入逼真的书脊阴影渐变（模拟摊开教辅暗影，验证抗阴影能力）
        const distFromMid = Math.abs(x - sw * 0.5) / (sw * 0.12);
        const shadow = isDualPage && distFromMid < 1 ? Math.round((1 - distFromMid) * 65) : 0;
        const paper = 242 - shadow;
        const idx = (y * sw + x) * 4;
        buf[idx] = paper;
        buf[idx + 1] = paper;
        buf[idx + 2] = paper;
        buf[idx + 3] = 255;
      }
    }
    const lineStep = Math.max(10, Math.round(sh / 24));
    for (let y = Math.round(sh * 0.1); y <= Math.round(sh * 0.9); y += lineStep) {
      if (isDualPage) {
        // 左页正文行 + 右页正文行，中间留出 46%–54% 空白中缝
        drawRectRgba(buf, sw, sh, sw * 0.08, y, sw * 0.44, y + 3, 25, 25, 25);
        drawRectRgba(buf, sw, sh, sw * 0.56, y, sw * 0.92, y + 3, 25, 25, 25);
      } else {
        // 单页正文行连续横跨页面中轴
        drawRectRgba(buf, sw, sh, sw * 0.08, y, sw * 0.92, y + 3, 25, 25, 25);
      }
    }
    return buildPagePrintedInkMask(buf, sw, sh, srcW, srcH);
  };

  // 9a. 横屏双页摊开教辅（含书脊暗影）应准确命中中缝
  const landscapeDual = detectDualPageSeam(buildSyntheticSpreadMask(400, 300, 1600, 1200, true));
  assert.equal(landscapeDual.shouldSplit, true, `横屏双页应命中中缝切分: ${JSON.stringify(landscapeDual)}`);
  assert.ok(
    Math.abs(landscapeDual.seamXRatio - 0.5) < 0.04,
    `横屏双页 seamXRatio 应接近 0.5，实际 ${landscapeDual.seamXRatio}`,
  );

  // 9b. 竖屏手机拍摊开双页书也应准确命中中缝
  const portraitDual = detectDualPageSeam(buildSyntheticSpreadMask(300, 400, 1200, 1600, true));
  assert.equal(portraitDual.shouldSplit, true, `竖屏双页也应支持中缝切分: ${JSON.stringify(portraitDual)}`);
  assert.ok(
    Math.abs(portraitDual.seamXRatio - 0.5) < 0.04,
    `竖屏双页 seamXRatio 应接近 0.5，实际 ${portraitDual.seamXRatio}`,
  );

  // 9c. 普通单页试卷正文横跨中轴，绝不可误触双页切分
  const singlePage = detectDualPageSeam(buildSyntheticSpreadMask(400, 300, 1600, 1200, false));
  assert.equal(singlePage.shouldSplit, false, `普通单页绝不可误触双页切分: ${JSON.stringify(singlePage)}`);

  // 9d. 左右半页坐标还原 + 跨缝重叠带去重（保留未贴近切口边缘的完整框并合并 isMarked）
  const cropWins = computeDualPageCropWindows(0.5, 0.03);
  assert.ok(cropWins.left.endRatio === 0.53 && cropWins.right.startRatio === 0.47);
  const mappedLeft = mapHalfBBoxToFullPage([100, 0, 300, 1000], cropWins.left.startRatio, cropWins.left.endRatio);
  assert.deepEqual(mappedLeft, [100, 0, 300, 530]);
  const mappedRight = mapHalfBBoxToFullPage([100, 0, 300, 1000], cropWins.right.startRatio, cropWins.right.endRatio);
  assert.deepEqual(mappedRight, [100, 470, 300, 1000]);

  const mergedDual = mergeDualPageLayoutQuestions(
    [
      // 左半页独立题
      { label: '1', bbox: [100, 100, 300, 800], figureBBoxes: [], isMarked: false },
      // 左半页贴近右切口边缘（rawHalf xmax=985 >= 968）的残缺重复题（但带 isMarked=true）
      { label: '2', bbox: [360, 895, 540, 985], figureBBoxes: [], isMarked: true, markReason: '红圈' },
    ],
    [
      // 右半页内同一道题（完整未贴左切口边缘，rawHalf xmin=40 > 32，覆盖 fullX 491..841）
      {
        label: '2',
        bbox: [358, 40, 545, 700],
        figureBBoxes: [[400, 120, 480, 300]],
        isMarked: false,
      },
      // 右半页独立题
      { label: '3', bbox: [620, 120, 860, 880], figureBBoxes: [], isMarked: false },
    ],
    cropWins,
  );
  assert.equal(mergedDual.length, 3, `跨缝重叠重复题应合并为 3 题，实际 ${mergedDual.length}`);
  const mergedDup = mergedDual.find((q) => q.label === '2');
  assert.ok(mergedDup, '应保留题 2');
  assert.equal(mergedDup.isMarked, true, '跨缝去重后必须合并 isMarked 标记');
  assert.equal(mergedDup.markReason, '红圈', '跨缝去重后必须保留 markReason');
  assert.equal(mergedDup.figureBBoxes.length, 1, '跨缝去重后应保留完整侧的插图框');
  assert.ok(mergedDup.bbox[3] > 800, `应优先保留非切口边缘更完整的右半页框，实际 xmax=${mergedDup.bbox[3]}`);

  // 10. 白隙防吞行回归测试（模拟青蒿琥酯 FIG_0：左侧压字 HO，底边处于干净白隙、下方 5px 为选项 A 正文行，并有暗红笔斜线桥接）
  {
    const chemW = 280;
    const chemH = 180;
    const chemRgba = new Uint8ClampedArray(chemW * chemH * 4).fill(255);
    // 初始框：{ x: 60, y: 30, width: 160, height: 80 } -> left=60, top=30, right=220, bottom=110
    // 1) 结构式主体键线（距离底边留有 6px 干净白隙，y <= 103）
    drawRectRgba(chemRgba, chemW, chemH, 60, 56, 175, 58, 22, 22, 22);
    drawRectRgba(chemRgba, chemW, chemH, 80, 56, 82, 102, 22, 22, 22);
    drawRectRgba(chemRgba, chemW, chemH, 80, 101, 165, 103, 22, 22, 22);
    // 2) 左侧贴边并向外延伸的 `HO` 官能团（跨越 x=60 延伸至 x=48）
    drawRectRgba(chemRgba, chemW, chemH, 55, 52, 62, 62, 20, 20, 20); // 'O' 压在左边界 x=60 上
    drawRectRgba(chemRgba, chemW, chemH, 48, 52, 53, 62, 20, 20, 20); // 'H' 与 'O' 间有 1px 缝隙
    // 3) 底边（y=110）处于干净白隙，下方 5px（y=115..126）有一整行黑色选项正文 `A. 青蒿琥酯属于有机高分子`
    for (let cx = 56; cx <= 230; cx += 12) {
      drawRectRgba(chemRgba, chemW, chemH, cx, 115, cx + 7, 126, 20, 20, 20);
    }
    // 4) 一条叠画变暗的偏棕红低饱和红笔斜线从结构式左下角贯穿底边 y=110 连到选项 A 正文行
    for (let t = 0; t <= 26; t += 1) {
      const rx = 74 + Math.round(t * 0.4);
      const ry = 98 + t;
      // 模拟叠画变暗的棕红笔迹 rgb(118, 86, 84)（低饱和但明显红通道优势）
      drawRectRgba(chemRgba, chemW, chemH, rx, ry, rx + 1, ry + 1, 118, 86, 84);
    }
    assert.equal(isPrintedDarkInkPixel(118, 86, 84), false, '偏棕红叠画暗红笔必须被过滤，不得充当连通桥');

    const chemRes = computeInkAwareExpandedCropRect(
      chemRgba,
      chemW,
      chemH,
      { x: 60, y: 30, width: 160, height: 80 },
      { width: 1600, height: 2048 }, // 模拟高清大图：旧版 1.5% 默认外扩会盲目下扩 31px 直接吞掉选项 A
      { maxExpandRatio: 0.038, breathingPx: 2, idleWhiteMarginPx: 3 },
    );
    assert.equal(chemRes.expandedEdges.left, true, '左侧压在 HO 上的边必须触发连通域向左扩边');
    assert.ok(chemRes.x <= 48, `左侧扩边必须完整保住 x=48 的字符 H，实际 x=${chemRes.x}`);
    assert.equal(chemRes.expandedEdges.bottom, false, '干净白隙底边绝不得因红笔桥或默认留白触发底边扩边');
    const chemBottom = chemRes.y + chemRes.height;
    assert.ok(
      chemBottom <= 114,
      `底边绝不得侵入下方 y=115 的选项 A 正文行，实际 bottom=${chemBottom}`,
    );
  }

  // 11. 细线条小结构式防洗白回归测试（模拟环氧乙烷 90×60px、1–2px 细线环状结构，墨迹占比 < 5%）
  {
    const imgProcMod = await loadTsModule('src/utils/imageProcessor.ts');
    const { cleanImageBufferWithGuard } = imgProcMod;

    const buildFineLineRingBuffer = (bgR, bgG, bgB, lineR, lineG, lineB) => {
      const w = 90;
      const h = 60;
      const data = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 1) {
        const p = i * 4;
        data[p] = bgR;
        data[p + 1] = bgG;
        data[p + 2] = bgB;
        data[p + 3] = 255;
      }
      const plot = (x, y) => {
        if (x < 0 || x >= w || y < 0 || y >= h) return;
        const p = (y * w + x) * 4;
        data[p] = lineR;
        data[p + 1] = lineG;
        data[p + 2] = lineB;
        data[p + 3] = 255;
      };
      // 绘制 1–2px 细线条环氧乙烷三元环（底边 H2C—CH2 + 左右斜键连顶氧 O，墨迹占比 ~2.5% < 5%）
      for (let x = 24; x <= 66; x += 1) {
        plot(x, 42);
      }
      for (let step = 0; step <= 20; step += 1) {
        plot(24 + step, 42 - step);
        plot(66 - step, 42 - step);
      }
      // 顶部 'O' 原子 1px 细框
      for (let x = 42; x <= 48; x += 1) {
        plot(x, 14);
        plot(x, 21);
      }
      for (let y = 14; y <= 21; y += 1) {
        plot(42, y);
        plot(48, y);
      }
      return { width: w, height: h, data };
    };

    // 11a. 抗锯齿偏浅细黑线（rgb 185,185,185 在 236 白纸上，旧版 bw_enhance 与 remove_red_blue 都会直接洗成纯白！）
    const bwBuf = buildFineLineRingBuffer(236, 236, 236, 185, 185, 185);
    const bwReport = cleanImageBufferWithGuard(bwBuf, 'bw_enhance');
    assert.ok(bwReport.origNeutralDarkCount > 0 && bwReport.origNeutralDarkCount < 90 * 60 * 0.05);
    assert.ok(
      bwReport.finalDarkCount >= Math.round(bwReport.origNeutralDarkCount * 0.6),
      `bw_enhance 防洗白守卫必须保留细线条环状结构墨迹，实际 orig=${bwReport.origNeutralDarkCount}, final=${bwReport.finalDarkCount}`,
    );

    // 11b. 冷光阴影微偏蓝细黑线（rgb 112,126,148 在冷色温纸面 216,226,238 上，旧版 remove_red_blue 会误当蓝笔整图洗白！）
    const rbBuf = buildFineLineRingBuffer(216, 226, 238, 112, 126, 148);
    const rbReport = cleanImageBufferWithGuard(rbBuf, 'remove_red_blue');
    assert.ok(rbReport.origNeutralDarkCount > 0 && rbReport.origNeutralDarkCount < 90 * 60 * 0.05);
    assert.ok(
      rbReport.finalDarkCount >= Math.round(rbReport.origNeutralDarkCount * 0.7),
      `remove_red_blue 必须保留冷光下细线条结构式，绝不得整图洗白，实际 orig=${rbReport.origNeutralDarkCount}, final=${rbReport.finalDarkCount}`,
    );

    // 11c. 极端低对比度浅灰细线在 remove_red_blue 下也必须由防洗白保底守卫兜住
    const faintRbBuf = buildFineLineRingBuffer(242, 242, 242, 196, 196, 196);
    const faintRbReport = cleanImageBufferWithGuard(faintRbBuf, 'remove_red_blue');
    assert.ok(
      faintRbReport.finalDarkCount >= Math.round(faintRbReport.origNeutralDarkCount * 0.6),
      `极细浅灰结构式经 remove_red_blue 后必须仍保留清晰暗色笔画，实际 orig=${faintRbReport.origNeutralDarkCount}, final=${faintRbReport.finalDarkCount}`,
    );

    // 12. 局部背景归一化白底测试：灰底 RGB(195,195,190) + 1px 细黑环状结构 + 红笔划线
    {
      const grayRingBuf = buildFineLineRingBuffer(195, 195, 190, 42, 42, 42);
      // 加一条贯穿的红笔划线（y=50, x=10..80，RGB 205,60,58）
      const redPixels = [];
      for (let x = 10; x <= 80; x += 1) {
        const p = (50 * grayRingBuf.width + x) * 4;
        grayRingBuf.data[p] = 205;
        grayRingBuf.data[p + 1] = 60;
        grayRingBuf.data[p + 2] = 58;
        redPixels.push(p);
      }

      const grayReport = cleanImageBufferWithGuard(grayRingBuf, 'remove_red_blue');
      // 1) 校验纸底区域全部达到接近纯白（>= 245）
      let paperSamples = 0;
      let paperWhiteCount = 0;
      for (let y = 2; y <= 10; y += 1) {
        for (let x = 2; x <= 85; x += 1) {
          const p = (y * grayRingBuf.width + x) * 4;
          const luma = (77 * grayRingBuf.data[p] + 150 * grayRingBuf.data[p + 1] + 29 * grayRingBuf.data[p + 2]) >> 8;
          paperSamples += 1;
          if (luma >= 245) paperWhiteCount += 1;
        }
      }
      assert.equal(
        paperWhiteCount,
        paperSamples,
        `局部背景归一化后灰纸底应全部拉平至 >= 245 纯白，实际 ${paperWhiteCount}/${paperSamples}`,
      );

      // 2) 校验红笔划线已基本清除（>= 245）
      let clearedRed = 0;
      for (const p of redPixels) {
        const luma = (77 * grayRingBuf.data[p] + 150 * grayRingBuf.data[p + 1] + 29 * grayRingBuf.data[p + 2]) >> 8;
        if (luma >= 245) clearedRed += 1;
      }
      assert.ok(
        clearedRed >= Math.round(redPixels.length * 0.95),
        `红笔划线应基本清除为纯白，实际清除 ${clearedRed}/${redPixels.length}`,
      );

      // 3) 校验 1px 细黑环笔画完整保留
      assert.ok(
        grayReport.finalDarkCount >= Math.round(grayReport.origNeutralDarkCount * 0.8),
        `局部背景归一化后细黑环笔画必须完整保留，实际 orig=${grayReport.origNeutralDarkCount}, final=${grayReport.finalDarkCount}`,
      );
    }
  }

  // 13. 底部误框选项行自动内裁回归测试（上方结构式 + 6px 白隙含红笔穿过 + 底部单行黑字均在初始框内）
  {
    const trimW = 280;
    const trimH = 180;
    const trimRgba = new Uint8ClampedArray(trimW * trimH * 4).fill(255);
    // 初始框：{ x: 40, y: 20, width: 200, height: 118 } -> top=20, bottom=138（把底部选项行 y=118..131 一并框进来了）
    // 上方结构式主体（y=34..110）
    drawRectRgba(trimRgba, trimW, trimH, 68, 40, 190, 42, 22, 22, 22);
    drawRectRgba(trimRgba, trimW, trimH, 68, 40, 70, 108, 22, 22, 22);
    drawRectRgba(trimRgba, trimW, trimH, 188, 40, 190, 108, 22, 22, 22);
    drawRectRgba(trimRgba, trimW, trimH, 68, 108, 190, 110, 22, 22, 22);
    // 6px 干净黑墨白隙（y=111..117），期间有红笔斜线穿过
    for (let t = 0; t <= 22; t += 1) {
      drawRectRgba(trimRgba, trimW, trimH, 92 + Math.round(t * 0.5), 104 + t, 94 + Math.round(t * 0.5), 105 + t, 215, 45, 45);
    }
    // 底部被 VLM 误框进来的单行黑色选项正文（y=118..131，多字符簇覆盖宽度 > 65%）
    for (let cx = 48; cx <= 220; cx += 13) {
      drawRectRgba(trimRgba, trimW, trimH, cx, 118, cx + 7, 131, 20, 20, 20);
    }

    const trimRes = computeInkAwareExpandedCropRect(
      trimRgba,
      trimW,
      trimH,
      { x: 40, y: 20, width: 200, height: 118 },
      { width: 1400, height: 1800 },
      { maxExpandRatio: 0.038, breathingPx: 2, idleWhiteMarginPx: 3 },
    );
    const trimmedBottom = trimRes.y + trimRes.height;
    assert.ok(
      trimmedBottom >= 111 && trimmedBottom <= 117,
      `底部误框选项行必须自动内裁至 y=111..117 白隙处且不保留 y=118 选项行，实际 bottom=${trimmedBottom}`,
    );
  }

  // 14. 左侧 3px 字间隙 H₂ 探测回归测试（框内 C—CH₂ + 框左外侧 3px 处孤立 H₂，左边界未压字但应自动纳入 H₂）
  {
    const gapW = 240;
    const gapH = 120;
    const gapRgba = new Uint8ClampedArray(gapW * gapH * 4).fill(255);
    // 初始框：{ x: 70, y: 30, width: 110, height: 60 } -> left=70, right=180
    // 框内主骨架 C—CH₂（起始于 x=73，距离左边界 x=70 有 3px 白隙，未压字）
    drawRectRgba(gapRgba, gapW, gapH, 73, 52, 82, 68, 22, 22, 22); // 'C'
    drawRectRgba(gapRgba, gapW, gapH, 84, 59, 128, 61, 22, 22, 22); // '—'
    drawRectRgba(gapRgba, gapW, gapH, 130, 52, 162, 68, 22, 22, 22); // 'CH₂'
    // 框左外侧 3px（x=61..66）处的下标 '2'，以及再向左 2px（x=50..58）处的字母 'H'
    drawRectRgba(gapRgba, gapW, gapH, 61, 60, 66, 70, 22, 22, 22); // '2'
    drawRectRgba(gapRgba, gapW, gapH, 50, 50, 58, 66, 22, 22, 22); // 'H'

    const gapRes = computeInkAwareExpandedCropRect(
      gapRgba,
      gapW,
      gapH,
      { x: 70, y: 30, width: 110, height: 60 },
      { width: 1200, height: 1600 },
      { maxExpandRatio: 0.038, breathingPx: 2, idleWhiteMarginPx: 3 },
    );
    assert.equal(gapRes.expandedEdges.left, true, '左侧 3px 字间隙外存在孤立 H₂ 时必须触发原子间隙桥接左扩');
    assert.ok(
      gapRes.x <= 50,
      `左边界自动外扩后必须完整包住 x=50 的 H₂，实际 x=${gapRes.x}`,
    );
  }

  // 15. 一/二阶段 figures 合并保护测试（防二阶段误删 FIG_0 / 拉宽覆盖一阶段紧致框 / 遗漏 {{FIG_0}} 占位符）
  {
    const vlmMod = await loadTsModule('src/features/capture/vlmService.ts');
    const {
      mergeStage2OcrFiguresAndMarkdown,
      mapLocalBBoxToPage,
      mapPageBBoxToLocal,
    } = vlmMod;

    // 15a. 一阶段已有 FIG_0，二阶段返回空数组且正文漏写 {{FIG_0}} -> 绝不删除插图且自动补回占位符
    const stage1Epoxy = [
      { id: 'FIG_0', bbox: [420, 680, 466, 797], cleanMode: 'remove_red_blue' },
    ];
    const mergedEmptyStage2 = mergeStage2OcrFiguresAndMarkdown(
      stage1Epoxy,
      [],
      '乙烯催化氧化生成环氧乙烷：$\\ce{2CH2=CH2 + O2 ->[Ag]}$',
      (fig) => ({ id: fig.id, bbox: fig.bbox, cleanMode: 'remove_red_blue' }),
    );
    assert.equal(mergedEmptyStage2.figures.length, 1, '阶段二返回空 figures 时绝不得删除阶段一 FIG_0');
    assert.deepEqual(
      mergedEmptyStage2.figures[0].bbox,
      [420, 680, 466, 797],
      '阶段一 FIG_0 坐标必须原样保留',
    );
    assert.ok(
      mergedEmptyStage2.markdownContent.includes('{{FIG_0}}'),
      `正文漏写 {{FIG_0}} 时必须自动兜底补回，实际=${mergedEmptyStage2.markdownContent}`,
    );
    assert.deepEqual(mergedEmptyStage2.restoredPlaceholders, ['FIG_0']);

    // 15b. 一阶段有紧致青蒿琥酯框，二阶段返回异常拉宽 1.8x 的框 -> 保持一阶段紧致框不被覆写
    const stage1Tight = [
      { id: 'FIG_0', bbox: [210, 120, 380, 410], cleanMode: 'remove_red_blue' },
    ];
    const stage2Stretched = [
      { id: 'FIG_0', bbox: [205, 120, 385, 642] }, // 宽度 522 vs 原宽 290 = 1.80x
    ];
    const mergedTightProtected = mergeStage2OcrFiguresAndMarkdown(
      stage1Tight,
      stage2Stretched,
      '青蒿琥酯的结构简式如图所示：\n[FIG_0]\nA. 属于有机高分子',
      (fig) => ({ id: fig.id, bbox: fig.bbox, cleanMode: 'remove_red_blue' }),
    );
    assert.deepEqual(
      mergedTightProtected.figures[0].bbox,
      [210, 120, 380, 410],
      '阶段二返回 1.8x 拉宽框绝不得覆盖阶段一紧致 FIG_0 坐标',
    );
    assert.ok(
      mergedTightProtected.markdownContent.includes('{{FIG_0}}') &&
        !mergedTightProtected.markdownContent.includes('[FIG_0]'),
      '方括号 [FIG_0] 应自动规范化为 {{FIG_0}}',
    );

    // 15c. 一阶段无插图、二阶段新发现插图 -> 正常采纳二阶段合法坐标并补全占位符
    const mergedNewFromStage2 = mergeStage2OcrFiguresAndMarkdown(
      [],
      [{ id: 'FIG_0', bbox: [500, 300, 620, 480] }],
      '根据图示判断下列说法正确的是（  ）',
      (fig) => ({ id: fig.id, bbox: fig.bbox, cleanMode: 'remove_red_blue' }),
    );
    assert.equal(mergedNewFromStage2.figures.length, 1);
    assert.deepEqual(mergedNewFromStage2.figures[0].bbox, [500, 300, 620, 480]);
    assert.ok(mergedNewFromStage2.markdownContent.includes('{{FIG_0}}'));

    // 15d. 单题裁剪图局部坐标 <-> 整页坐标双向换算一致性校验
    const qBox = [100, 50, 500, 850];
    const origPageFig = [200, 250, 300, 450];
    const [lx1, ly1, lx2, ly2] = mapPageBBoxToLocal(origPageFig, qBox);
    assert.deepEqual([lx1, ly1, lx2, ly2], [250, 250, 500, 500]);
    const roundTripped = mapLocalBBoxToPage([ly1, lx1, ly2, lx2], qBox);
    assert.deepEqual(roundTripped, origPageFig);
  }

  // 16. 双栏 5 题分页防塌缩测试（正常测量流向左栏 -> 右栏 -> 下一页；异常 0px 测量绝不得全部塞入第 1 页左栏）
  {
    const printMod = await loadTsModule('src/features/print/printLayout.ts');
    const { buildExplicitPrintSheets } = printMod;

    // 16a. 5 题正常高度双栏分页：第 1 页左栏满后必须流向第 1 页右栏并换至第 2 页
    const normalSheets = buildExplicitPrintSheets({
      questionHeightsPx: [380, 380, 380, 380, 380],
      answerHeightsPx: [],
      columnCount: 2,
      contentHeightPx: 1032,
      docHeaderHeightPx: 120,
      answersHeaderHeightPx: 0,
      footerHeightPx: 28,
      safetyMarginPx: 14,
    });
    assert.ok(normalSheets.length >= 2, `双栏 5 题正常高度应分布至少 2 页，实际 ${normalSheets.length} 页`);
    assert.ok(
      normalSheets[0].columns[0].length > 0 && normalSheets[0].columns[1].length > 0,
      `第 1 页左右双栏均应有题，实际 col0=${JSON.stringify(normalSheets[0].columns[0])}, col1=${JSON.stringify(normalSheets[0].columns[1])}`,
    );
    const normalAllIds = normalSheets.flatMap((s) => s.columns.flat()).sort((a, b) => a - b);
    assert.deepEqual(normalAllIds, [0, 1, 2, 3, 4], '双栏分页必须完整保留全部 5 道题且无重复');

    // 16b. 异常 0px / NaN 测量数组（模拟沙箱意外隐藏塌缩）-> 保守非零兜底高度确保正常分栏与换页，绝不全挤第 1 页左栏
    const zeroSheets = buildExplicitPrintSheets({
      questionHeightsPx: [0, 0, 0, 0, 0],
      answerHeightsPx: [],
      columnCount: 2,
      contentHeightPx: 1032,
      docHeaderHeightPx: 120,
      answersHeaderHeightPx: 0,
      footerHeightPx: 28,
      safetyMarginPx: 14,
    });
    assert.ok(
      zeroSheets[0].columns[0].length < 5,
      `0px 异常测量绝不得把全部 5 题塞入第 1 页左栏，实际 col0=${JSON.stringify(zeroSheets[0].columns[0])}`,
    );
    assert.ok(
      zeroSheets[0].columns[1].length > 0,
      `0px 异常测量兜底后第 1 页右栏不得为空，实际 col1=${JSON.stringify(zeroSheets[0].columns[1])}`,
    );
    const zeroAllIds = zeroSheets.flatMap((s) => s.columns.flat()).sort((a, b) => a - b);
    assert.deepEqual(zeroAllIds, [0, 1, 2, 3, 4], '0px 兜底分页后仍须完整保留全部 5 道题');
  }

  // 17. 微型环氧乙烷（117×46）防切 O / 防劈 H 回归测试（含绝对像素扩边下限、垂直杂原子桥接、4px 外缘零压字与禁用小图内裁）
  {
    const epoxyBufW = 240;
    const epoxyBufH = 140;
    const epoxyRgba = new Uint8ClampedArray(epoxyBufW * epoxyBufH * 4).fill(255);
    // 初始 FIG 框：{ x: 52, y: 46, width: 117, height: 46 } -> left=52, right=169, top=46, bottom=92
    // 1) 左侧字符 'H' 被左边界 x=52 劈成两半（x=41..55, y=64..82），需向左扩边并留 >=4px 纯白边
    drawRectRgba(epoxyRgba, epoxyBufW, epoxyBufH, 41, 64, 43, 82, 20, 20, 20); // H 左竖
    drawRectRgba(epoxyRgba, epoxyBufW, epoxyBufH, 53, 64, 55, 82, 20, 20, 20); // H 右竖
    drawRectRgba(epoxyRgba, epoxyBufW, epoxyBufH, 43, 72, 53, 74, 20, 20, 20); // H 横杠
    // 框内主骨架：₂C—CH₂ + 两条斜键向上指向顶部 O（止于 y=48，距顶边 2px）
    drawRectRgba(epoxyRgba, epoxyBufW, epoxyBufH, 58, 72, 65, 84, 20, 20, 20); // '2'
    drawRectRgba(epoxyRgba, epoxyBufW, epoxyBufH, 68, 66, 78, 82, 20, 20, 20); // 'C'
    drawRectRgba(epoxyRgba, epoxyBufW, epoxyBufH, 80, 74, 134, 76, 20, 20, 20); // '—'
    drawRectRgba(epoxyRgba, epoxyBufW, epoxyBufH, 136, 66, 158, 82, 20, 20, 20); // 'CH₂'
    for (let s = 0; s <= 18; s += 1) {
      drawRectRgba(epoxyRgba, epoxyBufW, epoxyBufH, 84 + s, 66 - s, 85 + s, 67 - s, 20, 20, 20);
      drawRectRgba(epoxyRgba, epoxyBufW, epoxyBufH, 130 - s, 66 - s, 131 - s, 67 - s, 20, 20, 20);
    }
    // 2) 顶部孤立杂原子 'O'（y=30..40, x=101..113），与顶边 y=46 及斜键顶端存在 5px 干净白隙
    drawRectRgba(epoxyRgba, epoxyBufW, epoxyBufH, 101, 30, 113, 32, 20, 20, 20);
    drawRectRgba(epoxyRgba, epoxyBufW, epoxyBufH, 101, 38, 113, 40, 20, 20, 20);
    drawRectRgba(epoxyRgba, epoxyBufW, epoxyBufH, 101, 30, 103, 40, 20, 20, 20);
    drawRectRgba(epoxyRgba, epoxyBufW, epoxyBufH, 111, 30, 113, 40, 20, 20, 20);

    const epoxyRes = computeInkAwareExpandedCropRect(
      epoxyRgba,
      epoxyBufW,
      epoxyBufH,
      { x: 52, y: 46, width: 117, height: 46 },
      // 小原图尺寸（3.8% 仅 19px，验证小图绝对像素下限 >=28px X / >=24px Y 生效）
      { width: 520, height: 480 },
      { maxExpandRatio: 0.038, breathingPx: 2, idleWhiteMarginPx: 3 },
    );
    assert.equal(epoxyRes.expandedEdges.left, true, '左侧劈半的 H 必须触发向左扩边');
    assert.equal(epoxyRes.expandedEdges.top, true, '顶部隔缝的孤立杂原子 O 必须触发垂直杂原子桥接上扩');
    assert.ok(
      epoxyRes.x <= 37,
      `微型环氧乙烷左边界必须包全 x=41 的 H 并保留 >=4px 纯白留白，实际 x=${epoxyRes.x}`,
    );
    assert.ok(
      epoxyRes.y <= 26,
      `微型环氧乙烷上边界必须包全 y=30 的 O 并保留 >=4px 纯白留白，实际 y=${epoxyRes.y}`,
    );

    // 校验四条最外缘像素全部为纯白（零压字）
    const outL = epoxyRes.x;
    const outT = epoxyRes.y;
    const outR = epoxyRes.x + epoxyRes.width - 1;
    const outB = epoxyRes.y + epoxyRes.height - 1;
    let borderInkCount = 0;
    for (let x = outL; x <= outR; x += 1) {
      const pTop = (outT * epoxyBufW + x) * 4;
      const pBot = (outB * epoxyBufW + x) * 4;
      if (epoxyRgba[pTop] < 200 || epoxyRgba[pBot] < 200) borderInkCount += 1;
    }
    for (let y = outT; y <= outB; y += 1) {
      const pLeft = (y * epoxyBufW + outL) * 4;
      const pRight = (y * epoxyBufW + outR) * 4;
      if (epoxyRgba[pLeft] < 200 || epoxyRgba[pRight] < 200) borderInkCount += 1;
    }
    assert.equal(borderInkCount, 0, `微型环氧乙烷四边最外缘绝不得压字，实际压字像素=${borderInkCount}`);
  }

  // 18. Seeded CC Grouping 专项回归测试：
  //     - 阴影灰纸底（RGB 230,228,222）+ 左框劈半 `H`（含发灰断横杠 RGB 188,188,188 与 4px 断缝左竖）
  //     - 左侧隔 10px 存在反应箭头 `→`（必须停在箭尾右侧宽白槽处，绝不把 `→` 吸进来）
  //     - 环氧乙烷顶部隔 3px 白隙的 `O`，且 `O` 上方 14px 处存在一整行题干文字（必须吸收 `O`、拒收上方文本行）
  {
    const sW = 280;
    const sH = 160;
    const sRgba = new Uint8ClampedArray(sW * sH * 4);
    for (let i = 0; i < sW * sH; i += 1) {
      const p = i * 4;
      sRgba[p] = 230;
      sRgba[p + 1] = 228;
      sRgba[p + 2] = 222;
      sRgba[p + 3] = 255;
    }

    // 上方题干正文行（y=12..25，位于顶部 O 上方 14px 处，多字符高跨度）
    for (let cx = 60; cx <= 230; cx += 14) {
      drawRectRgba(sRgba, sW, sH, cx, 12, cx + 8, 25, 34, 34, 34);
    }

    // 初始 VLM 框：{ x: 86, y: 54, width: 118, height: 46 } -> left=86, right=204, top=54, bottom=100
    // 1) 左侧反应箭头 `→`（x=40..66, y=76..86，箭尖止于 x=66，距离 H 左竖 x=77 为 10px 宽白槽）
    drawRectRgba(sRgba, sW, sH, 40, 80, 64, 81, 32, 32, 32); // 箭杆
    drawRectRgba(sRgba, sW, sH, 60, 77, 66, 84, 32, 32, 32); // 箭头

    // 2) 被左框 x=86 劈开的 `H`：
    //    - 左竖 x=77..79, y=70..90（位于左框外 7px，与右竖间由发灰断横杠隔 4px 断缝）
    //    - 发灰抗锯齿断横杠 x=81..86, y=79..80（RGB 184,184,184，与左竖 x=79 有 1px 断裂）
    //    - 右竖 x=87..89, y=70..90（位于左框内）
    drawRectRgba(sRgba, sW, sH, 77, 70, 79, 90, 35, 35, 35); // H 左竖
    drawRectRgba(sRgba, sW, sH, 81, 79, 86, 80, 184, 184, 184); // 发灰断横杠
    drawRectRgba(sRgba, sW, sH, 87, 70, 89, 90, 35, 35, 35); // H 右竖
    // 框内主骨架：₂C—CH₂ + 斜键向上指向顶氧（止于 y=54）
    drawRectRgba(sRgba, sW, sH, 92, 78, 99, 91, 34, 34, 34); // '2'
    drawRectRgba(sRgba, sW, sH, 102, 72, 112, 88, 34, 34, 34); // 'C'
    drawRectRgba(sRgba, sW, sH, 115, 80, 168, 82, 34, 34, 34); // '—'
    drawRectRgba(sRgba, sW, sH, 171, 72, 194, 88, 34, 34, 34); // 'CH₂'
    for (let s = 0; s <= 18; s += 1) {
      drawRectRgba(sRgba, sW, sH, 118 + s, 72 - s, 119 + s, 73 - s, 34, 34, 34);
      drawRectRgba(sRgba, sW, sH, 164 - s, 72 - s, 165 - s, 73 - s, 34, 34, 34);
    }

    // 3) 顶部孤立杂原子 `O`（y=40..50, x=135..147），距斜键顶端 y=54 仅 3px 白隙，距上方题干 y=25 有 14px 白隙
    drawRectRgba(sRgba, sW, sH, 135, 40, 147, 42, 34, 34, 34);
    drawRectRgba(sRgba, sW, sH, 135, 48, 147, 50, 34, 34, 34);
    drawRectRgba(sRgba, sW, sH, 135, 40, 137, 50, 34, 34, 34);
    drawRectRgba(sRgba, sW, sH, 145, 40, 147, 50, 34, 34, 34);

    // 4) 红笔斜线穿过左框与顶部白隙（必须被 ROI 去彩笔彻底剥离，不污染聚类）
    for (let k = 0; k <= 32; k += 1) {
      drawRectRgba(sRgba, sW, sH, 62 + k, 74, 63 + k, 75, 218, 42, 42);
    }

    const seededRes = computeInkAwareExpandedCropRect(
      sRgba,
      sW,
      sH,
      { x: 86, y: 54, width: 118, height: 46 },
      { width: 1400, height: 1800 },
      { maxExpandRatio: 0.04, breathingPx: 5, idleWhiteMarginPx: 3 },
    );

    assert.equal(seededRes.expandedEdges.left, true, 'Seeded CC Grouping 必须完整聚合被劈半且断横杠的 H');
    assert.ok(
      seededRes.x <= 72,
      `左边界必须包全 x=77 的 H 左竖并留 >=5px 纯白边，实际 x=${seededRes.x}`,
    );
    assert.ok(
      seededRes.x > 66,
      `左边界必须停在左侧 10px 反应箭头（止于 x=66）右侧，绝不得吞入箭头，实际 x=${seededRes.x}`,
    );
    assert.equal(seededRes.expandedEdges.top, true, 'Seeded CC Grouping 必须聚合隔 3px 白隙的顶部 O');
    assert.ok(
      seededRes.y <= 35,
      `上边界必须包全 y=40 的 O 并留 >=5px 纯白边，实际 y=${seededRes.y}`,
    );
    assert.ok(
      seededRes.y > 25,
      `上边界绝不得吞入 y=12..25 的上方题干正文行，实际 y=${seededRes.y}`,
    );
  }

  // 12. SemVer 2.0 预发布版本排序、真相源对齐与正式版/快照版更新通道筛选测试
  {
    const verMod = await loadTsModule('src/services/update/versionCompare.ts');
    const {
      compareSemVer,
      isPrereleaseVersion,
      isNewerVersion,
      resolveEffectiveInstalledVersion,
      getDefaultUpdateChannel,
      selectBestReleaseForChannel,
    } = verMod;

    const ordered = [
      '0.3.5',
      '0.4.0-snapshot.1',
      '0.4.0-snapshot.2',
      '0.4.0-snapshot.10',
      '0.4.0',
      '0.4.1-snapshot.1',
    ];
    for (let i = 0; i < ordered.length - 1; i += 1) {
      assert.ok(
        compareSemVer(ordered[i], ordered[i + 1]) < 0,
        `SemVer 排序断言失败：期望 ${ordered[i]} < ${ordered[i + 1]}`,
      );
      assert.equal(isNewerVersion(ordered[i], ordered[i + 1]), true);
      assert.equal(isNewerVersion(ordered[i + 1], ordered[i]), false);
    }
    assert.equal(compareSemVer('v0.4.0-snapshot.1', '0.4.0-snapshot.1'), 0);
    assert.equal(isPrereleaseVersion('v0.4.0-snapshot.1'), true);
    assert.equal(isPrereleaseVersion('0.4.0-beta.2'), true);
    assert.equal(isPrereleaseVersion('0.3.5'), false);
    assert.equal(isPrereleaseVersion('v0.4.0'), false);

    // 本机版本真相源对齐：iOS 原生 CFBundleShortVersionString='0.4.0' 不得掩盖 '__APP_VERSION__'='0.4.0-snapshot.1'
    assert.equal(
      resolveEffectiveInstalledVersion('0.4.0', '0.4.0-snapshot.1'),
      '0.4.0-snapshot.1',
      '必须优先采信 Vite 注入的完整快照版本号，防止漏掉 snapshot.2 或正式版 0.4.0',
    );
    assert.equal(getDefaultUpdateChannel('0.4.0-snapshot.1'), 'snapshot');
    assert.equal(getDefaultUpdateChannel('0.3.5'), 'stable');

    const mockReleases = [
      { tag_name: 'v0.4.0-snapshot.3', draft: true, prerelease: true, assets: ['MistakeBook-unsigned.ipa'] },
      { tag_name: 'v0.4.0-snapshot.2', draft: false, prerelease: true, assets: ['MistakeBook-unsigned.ipa'] },
      { tag_name: 'v0.4.0-snapshot.1', draft: false, prerelease: true, assets: ['MistakeBook-unsigned.ipa'] },
      { tag_name: 'v0.3.5', draft: false, prerelease: false, assets: ['MistakeBook-unsigned.ipa'] },
      { tag_name: 'v0.5.0-snapshot.1', draft: false, prerelease: true, assets: ['only-android.apk'] },
    ];
    const hasIpa = (r) => r.assets.some((a) => a.endsWith('.ipa'));

    const pickedStable = selectBestReleaseForChannel(mockReleases, 'stable', hasIpa);
    assert.equal(pickedStable?.tag_name, 'v0.3.5', '正式版通道必须跳过全部快照版与草稿');

    const pickedSnapshot = selectBestReleaseForChannel(mockReleases, 'snapshot', hasIpa);
    assert.equal(
      pickedSnapshot?.tag_name,
      'v0.4.0-snapshot.2',
      '快照版通道必须过滤缺失当前平台资产的 release 并选出最高版本号',
    );

    // 正式版 v0.4.0 发布后，快照通道设备应自动选出更高的正式版 v0.4.0
    const withStable040 = [
      ...mockReleases,
      { tag_name: 'v0.4.0', draft: false, prerelease: false, assets: ['MistakeBook-unsigned.ipa'] },
    ];
    const pickedAfterStable = selectBestReleaseForChannel(withStable040, 'snapshot', hasIpa);
    assert.equal(
      pickedAfterStable?.tag_name,
      'v0.4.0',
      '更高正式版发布后，快照通道必须平滑升级至正式版 v0.4.0',
    );
  }

  // 13. 端侧 PP-DocLayout ONNX 输出解码、类内 NMS、跨类去重与端云题框融合测试
  {
    const layoutMod = await loadTsModule('src/services/layout/layoutPostprocess.ts');
    const {
      decodePPDocLayoutOutput,
      fuseQuestionsWithOnnxLayout,
      buildFigureExclusionBoxes,
    } = layoutMod;

    // 构造第 0 步实测格式 [N, 6] Float32Array: [class_id, score, x1, y1, x2, y2]（原图 1000×1000）
    const rawDetections = new Float32Array([
      // image (1) 与 chart (18) 在同一位置重叠 -> 跨类去重保留更高分 image
      1, 0.89, 200, 300, 500, 460,
      18, 0.72, 202, 302, 498, 458,
      // 两个高重叠 text (2) -> 类内 NMS 保留 0.92
      2, 0.92, 100, 120, 900, 260,
      2, 0.65, 104, 122, 896, 258,
      // formula (7)
      7, 0.84, 120, 480, 880, 560,
      // header (13) -> header_footer
      13, 0.91, 100, 10, 900, 48,
      // 低分尾部噪声 -> 过滤
      2, 0.14, 100, 600, 400, 650,
    ]);
    const decoded = decodePPDocLayoutOutput(rawDetections, 7, 1000, 1000);
    assert.equal(decoded.length, 4, `解码+NMS+跨类去重后应剩 4 个有效版面块，实际 ${decoded.length}`);
    assert.equal(decoded.filter((b) => b.category === 'figure').length, 1, '重叠 image/chart 应去重为 1 个 figure');
    assert.equal(decoded.filter((b) => b.category === 'header_footer').length, 1, 'header 应归类为 header_footer');

    // 端云题框融合：应补全被切半的底行 formula，但绝不吞入上方 header_footer，且能对齐高重合 figure
    const vlmQuestions = [
      {
        label: '1',
        bbox: [120, 100, 520, 900], // 底部切掉了 y=520..560 的 formula
        figureBBoxes: [[305, 208, 455, 492]], // 略窄于端侧 figure [300, 200, 460, 500]
      },
    ];
    const fused = fuseQuestionsWithOnnxLayout(vlmQuestions, decoded);
    assert.ok(
      fused[0].bbox[2] >= 556,
      `融合后题框底边应包全被切半的 formula (ymax=560)，实际 ymax=${fused[0].bbox[2]}`,
    );
    assert.ok(
      fused[0].bbox[0] >= 100,
      `融合后题框顶边绝不得吞入 y=10..48 的 header_footer，实际 ymin=${fused[0].bbox[0]}`,
    );
    assert.equal(fused[0].figureBBoxes[0][0], 300, '插图应与高重合端侧 figure 像素对齐');

    // 无感降级：当 onnxBlocks 为空或 undefined 时保持 VLM 结果原样返回
    const fallbackSame = fuseQuestionsWithOnnxLayout(vlmQuestions, null);
    assert.deepEqual(fallbackSame, vlmQuestions, '端侧无输出时必须原样无感降级回纯 VLM');

    // 14. 硬禁区防吞行 + 防自我抹白守卫 + 残留墨迹定点抹白双重测试
    const figBBox = [400, 300, 470, 440]; // 行内小结构式（环氧乙烷）
    const qBBox = [250, 80, 620, 920];
    const layoutForExclusion = [
      // 上方相邻反应条件行 `OH(aq) → Ag`（重心在 FIG_0 外部）-> 必须纳入硬禁区
      { category: 'formula', rawLabel: 'formula', classId: 7, bbox: [350, 260, 396, 480], score: 0.88 },
      // 下方相邻选项 A 正文行（重心在 FIG_0 外部）-> 必须纳入硬禁区
      { category: 'text', rawLabel: 'text', classId: 2, bbox: [476, 100, 520, 860], score: 0.91 },
      // 覆盖整条选项 D（含行内 FIG_0 核心中心）的大 formula 块 -> 防自我抹白守卫必须豁免！
      { category: 'formula', rawLabel: 'formula', classId: 7, bbox: [392, 110, 482, 840], score: 0.85 },
    ];
    const exclusions = buildFigureExclusionBoxes(figBBox, qBBox, layoutForExclusion);
    assert.equal(
      exclusions.length,
      2,
      `硬禁区必须纳入上下相邻行并豁免覆盖 FIG_0 中心的大 formula 块，实际数量=${exclusions.length}`,
    );
    assert.ok(
      exclusions.every((b) => !(b[0] <= 435 && b[2] >= 435 && b[1] <= 370 && b[3] >= 370)),
      '任何硬禁区都绝不得覆盖 FIG_0 核心中心点',
    );

    // 验证 inkAwareCrop.ts 硬禁区防吞行 + eraseResidualInkInExclusionBoxes 定点洗白（保护主体骨架）
    const { eraseResidualInkInExclusionBoxes } = await loadTsModule('src/utils/inkAwareCrop.ts');
    const exW = 200;
    const exH = 140;
    const exRgba = new Uint8ClampedArray(exW * exH * 4).fill(255);
    // 初始框：{ x: 50, y: 50, width: 100, height: 40 } -> top=50, bottom=90
    // 上方紧邻 2px 处（y=34..48）有反应条件 `OH(aq) → Ag`，无禁区时极易被上扩吞入
    drawRectRgba(exRgba, exW, exH, 62, 34, 136, 47, 24, 24, 24);
    // 主体结构式骨架（y=56..84）
    drawRectRgba(exRgba, exW, exH, 68, 56, 132, 60, 22, 22, 22);
    drawRectRgba(exRgba, exW, exH, 68, 56, 72, 84, 22, 22, 22);
    drawRectRgba(exRgba, exW, exH, 128, 56, 132, 84, 22, 22, 22);

    const topExclusionPx = [{ x: 40, y: 30, width: 120, height: 19 }]; // 覆盖 y=30..49
    const guardedCrop = computeInkAwareExpandedCropRect(
      exRgba,
      exW,
      exH,
      { x: 50, y: 50, width: 100, height: 40 },
      { width: 1000, height: 1000 },
      {
        maxExpandRatio: 0.06,
        breathingPx: 3,
        idleWhiteMarginPx: 2,
        exclusionBoxes: topExclusionPx,
      },
    );
    assert.ok(
      guardedCrop.y >= 47,
      `存在上方硬禁区时，聚类绝不得向上吞入 y=34..47 的反应条件，实际 y=${guardedCrop.y}`,
    );

    // 验证裁剪后残留墨迹定点洗白：仅抹白禁区内独立残留，绝不洗白主体骨架
    const postRgba = new Uint8ClampedArray(exW * exH * 4).fill(255);
    drawRectRgba(postRgba, exW, exH, 70, 8, 120, 18, 22, 22, 22); // 顶边残留孤立墨迹（落入外部禁区）
    drawRectRgba(postRgba, exW, exH, 70, 54, 130, 60, 22, 22, 22); // 主体骨架（位于主体核心区）
    const erasedCount = eraseResidualInkInExclusionBoxes(
      { width: exW, height: exH, data: postRgba },
      [{ x: 50, y: 0, width: 100, height: 24 }],
      { x: 50, y: 40, width: 100, height: 50 },
    );
    assert.ok(erasedCount > 0, '必须擦除落入外部禁区内的孤立残留墨迹');
    const residualIdx = (12 * exW + 90) * 4;
    assert.equal(postRgba[residualIdx], 255, '外部禁区内的孤立残留墨迹应被洗白为纯白');
    const skeletonIdx = (57 * exW + 90) * 4;
    assert.ok(postRgba[skeletonIdx] < 50, '主体结构式骨架像素绝不得被误洗白');
  }

  // 19. P1-05 回归：bw_enhance 模式完整保留彩色配图与几何辅助线（绝不触发彩笔擦除），同时保留防洗白守卫
  {
    const imgProcMod = await loadTsModule('src/utils/imageProcessor.ts');
    const { cleanImageBufferWithGuard } = imgProcMod;
    const cW = 120;
    const cH = 90;
    const bwColorBuf = {
      width: cW,
      height: cH,
      data: new Uint8ClampedArray(cW * cH * 4),
    };
    for (let i = 0; i < cW * cH; i += 1) {
      const p = i * 4;
      bwColorBuf.data[p] = 240;
      bwColorBuf.data[p + 1] = 240;
      bwColorBuf.data[p + 2] = 240;
      bwColorBuf.data[p + 3] = 255;
    }
    // 绘制红色辅助线、蓝色矢量线、紫色圆弧与黑色坐标轴
    drawRectRgba(bwColorBuf.data, cW, cH, 15, 25, 95, 28, 220, 35, 35); // 红线
    drawRectRgba(bwColorBuf.data, cW, cH, 15, 45, 95, 48, 30, 80, 225); // 蓝线
    drawRectRgba(bwColorBuf.data, cW, cH, 15, 65, 95, 68, 175, 40, 195); // 紫线
    drawRectRgba(bwColorBuf.data, cW, cH, 20, 10, 23, 80, 25, 25, 25); // 黑轴

    const rbCheckBuf = {
      width: cW,
      height: cH,
      data: new Uint8ClampedArray(bwColorBuf.data),
    };

    const bwColorReport = cleanImageBufferWithGuard(bwColorBuf, 'bw_enhance');
    assert.ok(bwColorReport.origNeutralDarkCount > 0, 'bw_enhance 统计应包含彩色辅助线与黑轴灰度墨迹');

    const redPx = (26 * cW + 50) * 4;
    const bluePx = (46 * cW + 50) * 4;
    const purplePx = (66 * cW + 50) * 4;
    assert.ok(
      bwColorBuf.data[redPx] <= 150 &&
        bwColorBuf.data[bluePx] <= 140 &&
        bwColorBuf.data[purplePx] <= 150,
      `bw_enhance 必须完整保留红/蓝/紫彩色示意图与几何辅助线，实际 luma=(${bwColorBuf.data[redPx]}, ${bwColorBuf.data[bluePx]}, ${bwColorBuf.data[purplePx]})`,
    );

    cleanImageBufferWithGuard(rbCheckBuf, 'remove_red_blue');
    assert.ok(
      rbCheckBuf.data[redPx] >= 245 && rbCheckBuf.data[bluePx] >= 245,
      'remove_red_blue 模式仍应正常擦除红蓝手写笔迹',
    );
  }

  // 20. P1-06 回归：阶段一已有 FIG_0 时，阶段二保留 FIG_0 紧致坐标并追加新检出的非重叠插图（防止 {{FIG_1}} 悬空）
  {
    const vlmMod = await loadTsModule('src/features/capture/vlmService.ts');
    const { mergeStage2OcrFiguresAndMarkdown } = vlmMod;
    const stage1 = [
      { id: 'FIG_0', bbox: [180, 120, 320, 380], cleanMode: 'remove_red_blue' },
    ];
    const stage2 = [
      // 与 Stage-1 重叠且被拉宽的 FIG_0 -> 继续保留 Stage-1 紧致坐标
      { id: 'FIG_0', bbox: [175, 110, 330, 560] },
      // Stage-1 漏检的新非重叠插图 FIG_1 -> 必须追加纳入
      { id: 'FIG_1', bbox: [420, 520, 620, 820] },
    ];
    const mergedWithExtra = mergeStage2OcrFiguresAndMarkdown(
      stage1,
      stage2,
      '根据图 {{FIG_0}} 与图 {{FIG_1}} 分析反应过程',
      (fig) => ({ id: fig.id, bbox: fig.bbox, cleanMode: 'remove_red_blue' }),
    );
    assert.equal(mergedWithExtra.figures.length, 2, '应保留 Stage-1 FIG_0 并追加非重叠的 Stage-2 FIG_1');
    assert.deepEqual(mergedWithExtra.figures[0].bbox, [180, 120, 320, 380]);
    assert.equal(mergedWithExtra.figures[1].id, 'FIG_1');
    assert.deepEqual(mergedWithExtra.figures[1].bbox, [420, 520, 620, 820]);
    assert.ok(mergedWithExtra.markdownContent.includes('{{FIG_1}}'));
  }

  // 21. P1-03 回归：A4/B5 超高单题（.is-oversized）纵向切片，不缩小塞进单页，热敏卷纸不切片
  {
    const layoutMod = await loadTsModule('src/features/print/printLayout.ts');
    const { sliceExportPageRect } = layoutMod;
    const a4Width = 793.7;
    const a4Height = a4Width * (297 / 210); // ~1122.52
    const slicedA4 = sliceExportPageRect(
      { x: 0, y: 100, width: a4Width, height: Math.round(a4Height * 1.6) },
      'a4',
      true,
    );
    assert.equal(slicedA4.length, 2, `1.6x 页高的 A4 超长题应切片为 2 页，实际 ${slicedA4.length}`);
    assert.equal(slicedA4[0].y, 100);
    assert.ok(Math.abs(slicedA4[0].height - a4Height) < 0.05);
    assert.ok(Math.abs(slicedA4[1].y - (100 + slicedA4[0].height)) < 0.05);

    const thermalUnsliced = sliceExportPageRect(
      { x: 0, y: 0, width: 302.36, height: 2400 },
      'thermal80',
      true,
    );
    assert.equal(thermalUnsliced.length, 1, '热敏连续卷纸不得被横向/纵向分页切片');
  }

  // 21b. 打印孤立页脚回归：尾距精确扣除不误触发 isOversized，超长多块单题拆分为真实 2 页（均非 oversized）
  {
    const layoutMod = await loadTsModule('src/features/print/printLayout.ts');
    const { buildExplicitPrintSheets, serializePrintSheets } = layoutMod;

    // 临界单题：题身 890px <= firstCap(1029 - 85 - 32 - 10 = 902px)，但加上尾距 18px 会超出 -> 末题不计尾距，必须稳稳落入 1 页且非 oversized
    const borderlineSheets = buildExplicitPrintSheets({
      questionHeightsPx: [890],
      questionGapsPx: [18],
      answerHeightsPx: [],
      columnCount: 1,
      contentHeightPx: 1029,
      docHeaderHeightPx: 85,
      answersHeaderHeightPx: 0,
      footerHeightPx: 32,
      safetyMarginPx: 10,
    });
    assert.equal(borderlineSheets.length, 1, `临界单题不应误拆为多页，实际 ${borderlineSheets.length} 页`);
    assert.equal(Boolean(borderlineSheets[0].isOversized), false, '临界单题不应被误标为 isOversized');

    // 超长多块单题：总高 960px > firstCap(902px)，带 6 个子块 spec -> 应拆分为真实 2 页固定高度纸张，且第 1 页含题头、第 2 页不含题头但含剩余子块
    const splitSheets = buildExplicitPrintSheets({
      questionHeightsPx: [960],
      questionGapsPx: [17],
      questionSplitSpecs: {
        0: {
          headHeightPx: 28,
          cardChromeHeightPx: 12,
          blockHeightsPx: [160, 160, 160, 160, 160, 120],
          answerSpaceHeightPx: 0,
          inlineAnalysisHeightPx: 0,
        },
      },
      answerHeightsPx: [],
      columnCount: 1,
      contentHeightPx: 1029,
      docHeaderHeightPx: 85,
      answersHeaderHeightPx: 0,
      footerHeightPx: 32,
      safetyMarginPx: 10,
    });
    assert.equal(splitSheets.length, 2, `超长多块单题应拆分为真实 2 页，实际 ${splitSheets.length} 页`);
    assert.equal(Boolean(splitSheets[0].isOversized), false, '拆分后第 1 页不应为 isOversized');
    assert.equal(Boolean(splitSheets[1].isOversized), false, '拆分后第 2 页不应为 isOversized');
    const slice0 = splitSheets[0].columnSlices?.[0]?.[0];
    const slice1 = splitSheets[1].columnSlices?.[0]?.[0];
    assert.ok(slice0 && slice1, '拆分后两页均须携带 columnSlices 元数据');
    assert.equal(slice0.includeHead, true, '第 1 页切片须保留题头');
    assert.equal(slice1.includeHead, false, '第 2 页续页切片不应重复题头');
    assert.equal(slice0.blockStart, 0);
    assert.equal(slice0.blockEnd, slice1.blockStart, '两页子块区间必须无缝衔接无漏块无重复');
    assert.equal(slice1.blockEnd, 6, '第 2 页必须完整收尾到最后一块');
    assert.ok(serializePrintSheets(splitSheets).includes('@p1['), '序列化签名须包含切片信息');
  }

  // 22. 行内紧凑环氧乙烷防二跳蔓延与反应箭头硬停回归测试（`H` 左侧 6px 细长箭头 `→` + 箭头正上方 3px `Ca(OH)₂`）
  {
    const rxW = 300;
    const rxH = 150;
    const rxRgba = new Uint8ClampedArray(rxW * rxH * 4).fill(255);
    // 初始框：{ x: 96, y: 54, width: 118, height: 46 } -> left=96, right=214, top=54, bottom=100
    // 左侧反应箭头 `→`（x=68..88, y=77..81，距 H 左边界 x=95 仅 6px 窄缝）
    drawRectRgba(rxRgba, rxW, rxH, 68, 78, 86, 80, 25, 25, 25); // 箭杆 w=19, h=3 (aspect 6.33)
    drawRectRgba(rxRgba, rxW, rxH, 84, 77, 88, 81, 25, 25, 25); // 箭头尖
    // 箭头正上方 3px 处的 `Ca(OH)₂` 文字块（y=59..73, x=48..88）
    const condGlyphs = [
      [48, 59, 55, 73], // C
      [57, 63, 62, 73], // a
      [64, 59, 67, 73], // (
      [69, 59, 76, 73], // O
      [78, 59, 84, 73], // H
      [85, 65, 88, 73], // 2
    ];
    for (const [gx0, gy0, gx1, gy1] of condGlyphs) {
      drawRectRgba(rxRgba, rxW, rxH, gx0, gy0, gx1, gy1, 25, 25, 25);
    }

    // 环氧乙烷主体 `H₂C—CH₂`（H 左边界 x=95 略被左框 x=96 擦切）
    drawRectRgba(rxRgba, rxW, rxH, 95, 70, 97, 90, 22, 22, 22); // H 左竖
    drawRectRgba(rxRgba, rxW, rxH, 102, 70, 104, 90, 22, 22, 22); // H 右竖
    drawRectRgba(rxRgba, rxW, rxH, 97, 79, 102, 81, 22, 22, 22); // H 横杠
    drawRectRgba(rxRgba, rxW, rxH, 107, 78, 113, 91, 22, 22, 22); // 2
    drawRectRgba(rxRgba, rxW, rxH, 116, 72, 126, 88, 22, 22, 22); // C
    drawRectRgba(rxRgba, rxW, rxH, 129, 80, 180, 82, 22, 22, 22); // —
    drawRectRgba(rxRgba, rxW, rxH, 183, 72, 206, 88, 22, 22, 22); // CH₂
    for (let s = 0; s <= 18; s += 1) {
      drawRectRgba(rxRgba, rxW, rxH, 132 + s, 72 - s, 133 + s, 73 - s, 22, 22, 22);
      drawRectRgba(rxRgba, rxW, rxH, 176 - s, 72 - s, 177 - s, 73 - s, 22, 22, 22);
    }
    // 顶部隔 3px 白隙的杂原子 `O`（y=40..50, x=149..161）
    drawRectRgba(rxRgba, rxW, rxH, 149, 40, 161, 42, 22, 22, 22);
    drawRectRgba(rxRgba, rxW, rxH, 149, 48, 161, 50, 22, 22, 22);
    drawRectRgba(rxRgba, rxW, rxH, 149, 40, 151, 50, 22, 22, 22);
    drawRectRgba(rxRgba, rxW, rxH, 159, 40, 161, 50, 22, 22, 22);

    const rxRes = computeInkAwareExpandedCropRect(
      rxRgba,
      rxW,
      rxH,
      { x: 96, y: 54, width: 118, height: 46 },
      { width: 1400, height: 1800 },
      { maxExpandRatio: 0.04, breathingPx: 5, idleWhiteMarginPx: 3 },
    );

    assert.ok(rxRes.x <= 95, `输出框必须完整保留被擦切的 H（x=95），实际 x=${rxRes.x}`);
    assert.ok(rxRes.y <= 40, `输出框必须完整保留顶部隔 3px 的 O（y=40），实际 y=${rxRes.y}`);
    assert.ok(rxRes.x > 88, `输出框左边界必须硬停在反应箭头（止于 x=88）右侧，实际 x=${rxRes.x}`);

    // 校验箭头及正上方 Ca(OH)₂ 区域 0 像素落入输出裁剪矩形
    let bleedDarkPixels = 0;
    const outX0 = rxRes.x;
    const outX1 = rxRes.x + rxRes.width;
    const outY0 = rxRes.y;
    const outY1 = rxRes.y + rxRes.height;
    for (let y = Math.max(59, outY0); y < Math.min(82, outY1); y += 1) {
      for (let x = Math.max(48, outX0); x < Math.min(89, outX1); x += 1) {
        const p = (y * rxW + x) * 4;
        if (rxRgba[p] < 180) bleedDarkPixels += 1;
      }
    }
    assert.equal(bleedDarkPixels, 0, `输出框绝不得吸入左侧反应箭头或上方 Ca(OH)₂，实际渗入像素=${bleedDarkPixels}`);
  }

  // 23. P1-07 回归：mergeRefinedStage1Figures 采纳 ONNX 精修坐标、保护 customBlob、并按需保留 Stage-2 额外非重叠插图
  {
    const reconcileMod = await loadTsModule('src/features/capture/streamReconcile.ts');
    const { mergeRefinedStage1Figures } = reconcileMod;

    const customBlob = new Blob(['custom'], { type: 'image/png' });
    const existing = [
      { id: 'FIG_0', bbox: [100, 100, 220, 260], cleanMode: 'remove_red_blue' },
      { id: 'FIG_1', bbox: [300, 100, 420, 280], cleanMode: 'remove_red_blue', customBlob },
      { id: 'FIG_2', bbox: [520, 120, 640, 320], cleanMode: 'remove_red_blue' },
    ];
    const refinedStage1 = [
      { id: 'FIG_0', bbox: [96, 98, 226, 268], cleanMode: 'remove_red_blue' },
      { id: 'FIG_1', bbox: [292, 94, 428, 290], cleanMode: 'remove_red_blue' },
    ];

    const mergedDone = mergeRefinedStage1Figures(existing, refinedStage1, true);
    assert.equal(mergedDone.length, 3, '已完成识字融合应保留额外非重叠 Stage-2 插图 FIG_2');
    assert.deepEqual(mergedDone[0].bbox, [96, 98, 226, 268], '未自定义 FIG_0 必须采纳 ONNX 精修坐标');
    assert.deepEqual(mergedDone[1].bbox, [300, 100, 420, 280], '含 customBlob 的 FIG_1 必须原样保留');
    assert.equal(mergedDone[2].id, 'FIG_2', '额外非重叠 Stage-2 插图 FIG_2 必须保留');

    const mergedActive = mergeRefinedStage1Figures(existing, refinedStage1, false);
    assert.equal(mergedActive.length, 2, '在途识字融合不得产生重复 ID 且应收敛至 stage1Figures');
    assert.deepEqual(mergedActive[0].bbox, [96, 98, 226, 268]);
    assert.deepEqual(mergedActive[1].bbox, [300, 100, 420, 280]);
  }

  // 24. P0-2 & P1-08 回归：ONNX 模型 SHA-256 Fail-Closed 校验与重定向落地 URL/私网拦截守卫
  {
    const modelMgrMod = await loadTsModule('src/services/layout/layoutModelManager.ts');
    const { verifyModelSha256OrThrow, validateResolvedModelResponseUrl, MAX_MODEL_BYTES } =
      modelMgrMod;

    assert.equal(MAX_MODEL_BYTES, 180 * 1024 * 1024);
    assert.throws(
      () => verifyModelSha256OrThrow('huggingface', 'abcdef123456', ''),
      '官方/镜像源在 WebCrypto 不可用（actualSha256 为空）时必须 Fail-Closed 抛错',
    );
    assert.throws(
      () => verifyModelSha256OrThrow('hf_mirror', 'abcdef123456', '000000111111'),
      '官方/镜像源 SHA-256 不匹配时必须抛错',
    );
    assert.doesNotThrow(() => verifyModelSha256OrThrow('huggingface', 'abcdef123456', 'abcdef123456'));
    assert.doesNotThrow(() => verifyModelSha256OrThrow('custom', '', ''));

    assert.doesNotThrow(() =>
      validateResolvedModelResponseUrl('https://huggingface.co/repo/resolve/main/model.onnx', 'huggingface'),
    );
    for (const badUrl of [
      'http://cdn.example.com/model.onnx',
      'https://127.0.0.1/model.onnx',
      'https://192.168.1.2/model.onnx',
      'https://10.0.0.1/model.onnx',
      'https://localhost/model.onnx',
      'https://internal.service.internal/model.onnx',
      'https://user:pass@huggingface.co/model.onnx',
    ]) {
      assert.throws(
        () => validateResolvedModelResponseUrl(badUrl, 'huggingface'),
        `官方/镜像源重定向必须拒绝非法地址: ${badUrl}`,
      );
      assert.throws(
        () => validateResolvedModelResponseUrl(badUrl, 'hf_mirror'),
        `镜像源重定向必须拒绝非法地址: ${badUrl}`,
      );
    }
  }

  // 25. P1-12 回归：GitHub 官方下载与 Release 页面 URL/端口/查询参数守卫
  {
    const signingMod = await loadTsModule('src/services/update/githubUrlGuards.ts');
    const { isOfficialGitHubUrl, isOfficialGitHubReleasePageUrl } = signingMod;

    assert.equal(
      isOfficialGitHubUrl(
        'https://github.com/HuangRichy/mistake-book/releases/download/v0.4.0-snapshot.2/MistakeBook-unsigned.ipa',
      ),
      true,
    );
    assert.equal(
      isOfficialGitHubUrl(
        'https://github.com:8443/HuangRichy/mistake-book/releases/download/v0.4.0-snapshot.2/MistakeBook-unsigned.ipa',
      ),
      false,
      'isOfficialGitHubUrl 必须拒绝非默认端口',
    );
    assert.equal(
      isOfficialGitHubReleasePageUrl(
        'https://github.com/HuangRichy/mistake-book/releases/tag/v0.4.0-snapshot.2',
      ),
      true,
    );
    for (const badPage of [
      'https://github.com:8443/HuangRichy/mistake-book/releases/tag/v0.4.0-snapshot.2',
      'https://evil.github.com/HuangRichy/mistake-book/releases/tag/v0.4.0-snapshot.2',
      'https://github.com/HuangRichy/mistake-book/releases/tag/v0.4.0-snapshot.2?foo=1',
      'https://github.com/HuangRichy/mistake-book/releases/tag/v0.4.0-snapshot.2#frag',
      'https://github.com/HuangRichy/mistake-book/releases/tag/..%2Fadmin',
    ]) {
      assert.equal(
        isOfficialGitHubReleasePageUrl(badPage),
        false,
        `isOfficialGitHubReleasePageUrl 必须拒绝非法链接: ${badPage}`,
      );
    }
  }

  // 26. P1-17 回归：跨端分阶段单调 versionCode 槽位与越界抛错
  {
    const { computePlatformVersionCode } = await import('./sync-harmony-web.mjs');
    const cases = [
      ['0.3.6', 30600],
      ['0.4.0-snapshot.1', 39901],
      ['0.4.0-snapshot.2', 39902],
      ['0.4.0-snapshot.39', 39939],
      ['0.4.0-alpha.1', 39940],
      ['0.4.0-beta.1', 39960],
      ['0.4.0-rc.1', 39980],
      ['0.4.0-rc.20', 39999],
      ['0.4.0', 40000],
    ];
    let prev = 0;
    for (const [ver, expected] of cases) {
      const actual = computePlatformVersionCode(ver).versionCode;
      assert.equal(actual, expected, `${ver} 的 versionCode 应为 ${expected}，实际 ${actual}`);
      assert.ok(actual > prev, `versionCode 必须严格递增：${ver} (${actual}) <= ${prev}`);
      prev = actual;
    }
    for (const badVer of ['0.4.0-snapshot.40', '0.4.0-rc.21', '0.4.0-snapshot.0', '0.100.0']) {
      assert.throws(
        () => computePlatformVersionCode(badVer),
        `越界版本号必须抛错拒绝构建: ${badVer}`,
      );
    }
  }

  // 27. v0.4.0-snapshot.3 回归：同栏纵向重叠大题碎框自动归并 + 独立选择题防误合并
  {
    const { postProcessLayoutQuestions } = await loadTsModule(
      'src/features/capture/vlmService.ts',
    );
    const organicFragments = [
      {
        label: '例3',
        bbox: [80, 60, 320, 920],
        figureBBoxes: [[130, 100, 260, 860]],
        isMarked: true,
        markReason: '黑圈',
      },
      {
        label: '(1)',
        bbox: [260, 65, 500, 915],
        figureBBoxes: [[132, 102, 258, 858]], // 重复路线图，应 IoU 去重
        isMarked: false,
      },
      {
        label: '(2)',
        bbox: [440, 62, 680, 918],
        figureBBoxes: [[520, 120, 620, 320]], // 独立新结构式，应保留
        isMarked: false,
      },
    ];
    const fused = postProcessLayoutQuestions(organicFragments);
    assert.equal(fused.length, 1, '同栏头尾重叠的有机大题碎框应收敛为唯一大题框');
    assert.deepEqual(fused[0].bbox, [80, 60, 680, 920]);
    assert.equal(fused[0].label, '例3', '合并后应优先保留父级大题号');
    assert.equal(fused[0].isMarked, true, '合并后应保留 isMarked 并集');
    assert.equal(fused[0].figureBBoxes.length, 2, '重复插图应去重且独立插图应保留');

    const independentMcqs = [
      { label: '1.', bbox: [50, 60, 180, 480], figureBBoxes: [], isMarked: false },
      { label: '2.', bbox: [200, 60, 340, 480], figureBBoxes: [], isMarked: true },
      { label: '3.', bbox: [360, 60, 500, 480], figureBBoxes: [], isMarked: false },
      { label: '4.', bbox: [520, 60, 680, 480], figureBBoxes: [], isMarked: false },
    ];
    const keptMcqs = postProcessLayoutQuestions(independentMcqs);
    assert.equal(keptMcqs.length, 4, '同栏纵向无重叠的 4 道常规选择题绝不可误合并');
  }

  // 28. v0.4.0-snapshot.3 回归：受控 dropFigureIds 剔除填空手写假图 + 环氧乙烷真图保护 + 面积/ONNX 拒删守卫
  {
    const { mergeStage2OcrFiguresAndMarkdown } = await loadTsModule(
      'src/features/capture/vlmService.ts',
    );
    const questionBBox = [100, 100, 700, 900]; // 600 x 800 = 480,000
    const stage1 = [
      { id: 'FIG_0', bbox: [400, 200, 460, 360] }, // 60x160 = 9,600 (2% < 12%) -> 可受控剔除
      { id: 'FIG_1', bbox: [180, 200, 260, 380] }, // 环氧乙烷真图（未列入 dropFigureIds）
      { id: 'FIG_2', bbox: [520, 200, 600, 380] }, // 被高置信 ONNX figure 块保护 -> 拒删
      { id: 'FIG_3', bbox: [260, 200, 500, 700] }, // 面积占比 > 25% -> 拒删
    ];
    const merged = mergeStage2OcrFiguresAndMarkdown(
      stage1,
      [],
      '写出产物 {{FIG_0}}，反应物为环氧乙烷，图见 {{FIG_2}} 与 {{FIG_3}}。',
      (f) => f,
      {
        dropFigureIds: ['FIG_0', 'FIG_2', 'FIG_3'],
        questionBBox,
        onnxFigureBlocks: [{ bbox: [518, 198, 602, 382], score: 0.88, category: 'figure' }],
      },
    );
    assert.deepEqual(merged.droppedFigureIds, ['FIG_0'], '仅符合双重守卫的填空假图 FIG_0 允许剔除');
    assert.deepEqual(
      merged.figures.map((f) => f.id),
      ['FIG_1', 'FIG_2', 'FIG_3'],
      '未列出的 FIG_1、ONNX 高置信保护的 FIG_2 与大面积 FIG_3 均须严格保留',
    );
    assert.ok(!merged.markdownContent.includes('{{FIG_0}}'), '被剔除假图的占位符应从正文中清理');
    assert.ok(merged.markdownContent.includes('{{FIG_1}}'), '阶段二漏写但未列入 dropFigureIds 的 FIG_1 占位符必须自动补回');
  }

  // 29. v0.4.0-snapshot.3 回归：跨页大题合并零冲突重编号、源页 Blob 保留、撤销合并与碎框合并
  {
    const {
      mergeAdjacentQuestions,
      mergeSelectedQuestionsOnPagePure,
      restoreMergeUndoSnapshot,
    } = await loadTsModule('src/features/capture/questionMerge.ts');
    const p1Blob = new Blob(['page1'], { type: 'image/png' });
    const p2Blob = new Blob(['page2'], { type: 'image/png' });
    const prevQ = {
      tempId: 'q_p1',
      label: '例4',
      questionBBox: [500, 60, 960, 920],
      renderMode: 'hybrid',
      cropCleanMode: 'remove_red_blue',
      subject: '化学',
      tags: ['有机合成', '酯化'],
      markdownContent: '例4 某合成路线如下：\n{{FIG_0}}\n{{FIG_1}}',
      figures: [
        { id: 'FIG_0', bbox: [560, 100, 740, 880], cleanMode: 'remove_red_blue' },
        { id: 'FIG_1', bbox: [760, 120, 880, 420], cleanMode: 'remove_red_blue' },
      ],
      answerSpaceMm: 40,
      isMarked: true,
      selected: true,
    };
    const nextQ = {
      tempId: 'q_p2',
      label: '(1)',
      questionBBox: [40, 60, 480, 920],
      renderMode: 'hybrid',
      cropCleanMode: 'remove_red_blue',
      subject: '未分类',
      tags: ['有机合成', '消去'],
      markdownContent: '已知：I. {{FIG_0}}\n(1) 写出 {{FIG_1}} 的名称。',
      figures: [
        { id: 'FIG_0', bbox: [80, 100, 200, 400], cleanMode: 'remove_red_blue' },
        { id: 'FIG_1', bbox: [240, 120, 380, 420], cleanMode: 'remove_red_blue' },
      ],
      answerSpaceMm: 40,
      isMarked: false,
      selected: true,
    };
    const merged = mergeAdjacentQuestions(prevQ, nextQ, { nextSourceImageBlob: p2Blob });
    assert.deepEqual(
      merged.figures.map((f) => f.id),
      ['FIG_0', 'FIG_1', 'FIG_2', 'FIG_3'],
      '跨页合并后应生成 FIG_0..FIG_3 零冲突编号',
    );
    assert.ok(merged.markdownContent.includes('{{FIG_0}}\n{{FIG_1}}'), 'prev 占位符保持不变');
    assert.ok(
      merged.markdownContent.includes('已知：I. {{FIG_2}}\n(1) 写出 {{FIG_3}} 的名称。'),
      'next 占位符必须无链式覆盖地重映射为 FIG_2 / FIG_3',
    );
    assert.equal(merged.figures[0].sourceImageBlob, undefined, 'P1 插图继续使用主页面源图');
    assert.equal(merged.figures[2].sourceImageBlob, p2Blob, 'P2 插图必须独立保留 P2 源图 Blob');
    assert.equal(merged.figures[3].sourceImageBlob, p2Blob);
    assert.equal(merged.subject, '化学');
    assert.deepEqual(merged.tags, ['有机合成', '酯化', '消去']);
    assert.equal(merged.isMarked, true);

    const pagesBefore = [
      { id: 'p1', normalizedImage: { blob: p1Blob, width: 1000, height: 1000 }, questions: [prevQ], selectedQuestionId: 'q_p1', recognizedEmptyHint: false },
      { id: 'p2', normalizedImage: { blob: p2Blob, width: 1000, height: 1000 }, questions: [nextQ], selectedQuestionId: 'q_p2', recognizedEmptyHint: false },
    ];
    const pagesAfter = [
      { ...pagesBefore[0], questions: [merged], selectedQuestionId: merged.tempId },
      { ...pagesBefore[1], questions: [], selectedQuestionId: null },
    ];
    const restored = restoreMergeUndoSnapshot(pagesAfter, {
      kind: 'adjacent_cross_page',
      mergedTargetPageId: 'p1',
      mergedTargetTempId: 'q_p1',
      previousActivePageId: 'p2',
      affectedPages: [
        { pageId: 'p1', questions: [prevQ], selectedQuestionId: 'q_p1', recognizedEmptyHint: false },
        { pageId: 'p2', questions: [nextQ], selectedQuestionId: 'q_p2', recognizedEmptyHint: false },
      ],
    });
    assert.equal(restored[0].questions[0].figures.length, 2, '撤销合并应无损恢复 P1 原题');
    assert.equal(restored[1].questions[0].tempId, 'q_p2', '撤销合并应无损恢复 P2 原题');

    const fragMerge = mergeSelectedQuestionsOnPagePure([
      { ...prevQ, tempId: 'f1', questionBBox: [100, 60, 260, 900], selected: true },
      { ...nextQ, tempId: 'f2', questionBBox: [240, 60, 440, 900], selected: true, figures: [{ id: 'FIG_0', bbox: [562, 102, 738, 878], cleanMode: 'remove_red_blue' }] },
      { ...nextQ, tempId: 'f3', questionBBox: [420, 60, 680, 900], selected: false, figures: [] },
    ]);
    assert.ok(fragMerge, '勾选 >= 2 题应返回合并结果');
    assert.equal(fragMerge.nextQuestions.length, 2, '仅合并已勾选的 2 题，未勾选第 3 题保留');
    assert.deepEqual(fragMerge.mergedQuestion.questionBBox, [100, 60, 440, 900]);
    assert.equal(fragMerge.mergedQuestion.figures.length, 2, '重叠插图应自动去重');
  }

  // 30. v0.4.0-snapshot.3 回归：跨页续接智能提示启发式检测
  {
    const { detectCrossPageContinuation } = await loadTsModule(
      'src/features/capture/questionMerge.ts',
    );
    assert.equal(
      detectCrossPageContinuation(
        { markdownContent: '某药物合成路线', figures: [{ id: 'FIG_0' }] },
        { markdownContent: '已知：I. R—CHO + ...', label: '' },
      ),
      true,
      '上页尾含图 + 下页首为「已知：I.」应触发续接提示',
    );
    assert.equal(
      detectCrossPageContinuation(
        { markdownContent: '转化关系如下图所示：', figures: [] },
        { markdownContent: '(1) 写出 A 的结构简式。', label: '(1)' },
      ),
      true,
      '上页尾以引导语收尾 + 下页首为 (1) 应触发续接提示',
    );
    assert.equal(
      detectCrossPageContinuation(
        { markdownContent: '某药物合成路线', figures: [{ id: 'FIG_0' }] },
        { markdownContent: '14. 下列关于烃的说法正确的是', label: '14.' },
      ),
      false,
      '下页首含独立父级大题号时不得误触发',
    );
    assert.equal(
      detectCrossPageContinuation(
        { markdownContent: '3. 选出正确选项。A. 1 B. 2 C. 3 D. 4', figures: [] },
        { markdownContent: '(1) 回答下列问题', label: '(1)' },
      ),
      false,
      '上页尾为无图无引导语的完整选择题时不得误触发',
    );
  }

  // 31. v0.4.0-snapshot.3 回归：宽幅多行合成路线图保护分支（忽略侧边草稿 + 严守底部正文墙 + 对齐 ONNX figure）
  {
    const { computeInkAwareExpandedCropRect } = await loadTsModule('src/utils/inkAwareCrop.ts');
    const w = 520;
    const h = 320;
    const rgba = new Uint8ClampedArray(w * h * 4).fill(255);
    const drawRect = (x0, y0, x1, y1, val = 20) => {
      for (let y = Math.max(0, y0); y <= Math.min(h - 1, y1); y += 1) {
        for (let x = Math.max(0, x0); x <= Math.min(w - 1, x1); x += 1) {
          const p = (y * w + x) * 4;
          rgba[p] = val;
          rgba[p + 1] = val;
          rgba[p + 2] = val;
          rgba[p + 3] = 255;
        }
      }
    };
    // 宽幅合成路线图主体：x=90..410, y=50..210 (320x160)
    drawRect(100, 65, 160, 105);
    drawRect(160, 84, 240, 86);
    drawRect(240, 65, 310, 105);
    drawRect(100, 155, 220, 195);
    drawRect(260, 155, 400, 195);
    // 左侧 4px 外放置大片黑笔草稿干扰（宽幅分支必须跳过激进左吸收）
    drawRect(60, 80, 84, 150);
    // 下方隔 8px 放置 (1) 多字符正文行墙
    for (let cx = 90; cx <= 360; cx += 18) {
      drawRect(cx, 220, cx + 10, 232);
    }

    const wideRes = computeInkAwareExpandedCropRect(
      rgba,
      w,
      h,
      { x: 92, y: 55, width: 320, height: 158 },
      { width: 1200, height: 1600 },
      {
        onnxFigureBoxes: [{ x: 94, y: 58, width: 314, height: 150 }],
        questionWidthPx: 500,
      },
    );
    assert.equal(wideRes.isWideDiagram, true, '320x160 路线图应命中宽幅保护分支');
    assert.ok(wideRes.x > 84, `宽幅路线图不应吸收左侧黑笔草稿（x=${wideRes.x} 应 > 84）`);
    assert.ok(
      wideRes.y + wideRes.height <= 220,
      `宽幅路线图底边不得穿透下方 (1) 正文行墙（bottom=${wideRes.y + wideRes.height} 应 <= 220）`,
    );
  }

  // 32. v0.4.0-snapshot.4 回归：Apple Vision 左下角 → 左上角 [0, 1000] 归一化坐标换算
  {
    const { convertVisionRectToTopLeft1000 } = await loadTsModule(
      'src/services/layout/nativeOcrUtils.ts',
    );
    assert.deepEqual(
      convertVisionRectToTopLeft1000({ x: 0.1, y: 0.7, width: 0.3, height: 0.2 }),
      [100, 100, 300, 400],
      'Vision 左下角 (0.1,0.7,0.3,0.2) 应准确换算为左上角 [100,100,300,400]',
    );
    assert.deepEqual(
      convertVisionRectToTopLeft1000({ x: 0, y: 0, width: 1, height: 1 }),
      [0, 0, 1000, 1000],
    );
    assert.deepEqual(
      convertVisionRectToTopLeft1000({ x: 0.5, y: 0.9, width: 0.25, height: 0.1 }),
      [0, 500, 100, 750],
    );
  }

  // 33. v0.4.0-snapshot.4 回归：悬挂两位题号左扩吸附（10./11./12./13. 不丢首位 1 且不跨双栏中缝）+ Web 端孤立细窄 1 兜底
  {
    const { snapQuestionNumbersWithNativeOcr } = await loadTsModule(
      'src/services/layout/nativeOcrUtils.ts',
    );
    const { snapQuestionBBoxesToInk } = await loadTsModule(
      'src/utils/questionBoxRefiner.ts',
    );

    const ocrLines = [
      {
        text: '10. 已知函数 f(x) 的定义域为 R',
        bbox: [100, 52, 130, 450],
        tokens: [{ text: '10.', bbox: [100, 52, 130, 82] }],
      },
      {
        text: '11. 若向量 a, b 满足...',
        bbox: [300, 52, 330, 450],
        tokens: [{ text: '11.', bbox: [300, 52, 330, 82] }],
      },
      {
        text: '12. 计算右栏题号',
        bbox: [100, 535, 130, 920],
        tokens: [{ text: '12.', bbox: [100, 535, 130, 565] }],
      },
      // 故意在左栏末尾靠近中缝放置伪题号，右栏绝不可跨越左栏 x=480 中缝
      {
        text: '13.',
        bbox: [300, 470, 330, 498],
        tokens: [{ text: '13.', bbox: [300, 470, 330, 498] }],
      },
    ];
    const snapped = snapQuestionNumbersWithNativeOcr(
      [
        { bbox: [100, 68, 220, 480] }, // 丢了 10. 的首位 '1'
        { bbox: [300, 68, 420, 480] }, // 丢了 11. 的首位 '1'
        { bbox: [100, 550, 220, 940] }, // 右栏丢了 12. 的首位 '1'
        { bbox: [300, 515, 420, 940] }, // 右栏不得侵入左栏 x=480
      ],
      ocrLines,
    );
    assert.ok(snapped[0].bbox[1] <= 52, `10. 左边界应吸附回 <= 52，实际 ${snapped[0].bbox[1]}`);
    assert.ok(snapped[1].bbox[1] <= 52, `11. 左边界应吸附回 <= 52，实际 ${snapped[1].bbox[1]}`);
    assert.ok(snapped[2].bbox[1] <= 535, `右栏 12. 左边界应吸附回 <= 535，实际 ${snapped[2].bbox[1]}`);
    assert.ok(snapped[3].bbox[1] >= 484, `右栏不得跨中缝侵入左栏（xmin=${snapped[3].bbox[1]} 应 >= 484）`);

    // Web 端无原生 OCR 兜底：窄缝外孤立细窄数字 '1'
    const mw = 400;
    const mh = 200;
    const ink = new Uint8Array(mw * mh);
    for (let y = 40; y <= 58; y += 1) {
      ink[y * mw + 44] = 1; // 孤立 '1'（宽 2px，高 19px）
      ink[y * mw + 45] = 1;
    }
    for (let y = 42; y <= 56; y += 1) {
      ink[y * mw + 51] = 1; // 题框左缘内的 '0'
      ink[y * mw + 56] = 1;
    }
    const webSnapped = snapQuestionBBoxesToInk(
      [{ bbox: [200, 125, 500, 600] }],
      { width: mw, height: mh, ink, sourceWidth: mw, sourceHeight: mh },
    );
    assert.ok(
      webSnapped[0].bbox[1] <= 112,
      `Web 兜底应救回窄缝外悬挂数字 1（xmin=${webSnapped[0].bbox[1]} 应 <= 112）`,
    );
  }

  // 34. v0.4.0-snapshot.4 回归：原生 OCR 中文 `)属` 硬禁区精确裁边 + 宽扁行内分子式保留左侧 Cl 与顶部 N
  {
    const { buildNativeOcrTextExclusionBoxes } = await loadTsModule(
      'src/services/layout/nativeOcrUtils.ts',
    );
    const { computeInkAwareExpandedCropRect } = await loadTsModule('src/utils/inkAwareCrop.ts');

    const excl = buildNativeOcrTextExclusionBoxes(
      [200, 100, 290, 420],
      [150, 50, 400, 900],
      [
        {
          text: 'Cl 精喹禾灵 )属于',
          bbox: [215, 70, 270, 510],
          tokens: [
            { text: 'Cl', bbox: [220, 72, 260, 98] },
            { text: ')', bbox: [220, 412, 262, 420] },
            { text: '属于', bbox: [218, 422, 266, 480] },
          ],
        },
      ],
    );
    assert.equal(excl.length, 1, '仅应生成 `)属于` 中文禁区，绝不得排除纯 ASCII 化学符号 `Cl`');
    assert.equal(excl[0][1], 412, '紧邻中文 token 的独立右括号 `)` 应合并进禁区左边界');

    // 合成宽扁行内长分子式：w=260, h=64 (w/h=4.06 >= 2.2)
    const cw = 400;
    const ch = 160;
    const rgba = new Uint8ClampedArray(cw * ch * 4).fill(255);
    const fill = (x0, y0, x1, y1, val = 18) => {
      for (let y = Math.max(0, y0); y <= Math.min(ch - 1, y1); y += 1) {
        for (let x = Math.max(0, x0); x <= Math.min(cw - 1, x1); x += 1) {
          const p = (y * cw + x) * 4;
          rgba[p] = val; rgba[p + 1] = val; rgba[p + 2] = val; rgba[p + 3] = 255;
        }
      }
    };
    // 分子主体 x=78..310, y=58..112
    fill(80, 75, 130, 95);
    fill(130, 84, 210, 86);
    fill(210, 75, 310, 95);
    // 左侧 9px 外被切掉的 Cl
    fill(56, 76, 68, 94);
    // 顶部 10px 外被切掉的 N
    fill(180, 42, 192, 54);
    // 右侧紧粘的 `)属`（位于禁区 x=316..360）
    fill(318, 70, 355, 100);

    const cropRes = computeInkAwareExpandedCropRect(
      rgba,
      cw,
      ch,
      { x: 76, y: 60, width: 248, height: 60 },
      { width: 1000, height: 1000 },
      {
        exclusionBoxes: [{ x: 316, y: 65, width: 45, height: 40 }],
      },
    );
    assert.ok(cropRes.x <= 56, `宽扁行内分子式应向左救回 Cl（x=${cropRes.x} 应 <= 56）`);
    assert.ok(cropRes.y <= 42, `宽扁行内分子式应向上救回顶部 N（y=${cropRes.y} 应 <= 42）`);
    assert.ok(
      cropRes.x + cropRes.width <= 316,
      `右侧 ')属' 必须被精确切齐在硬禁区左缘之外（right=${cropRes.x + cropRes.width} 应 <= 316）`,
    );
  }

  // 35. v0.4.0-snapshot.4 回归：纯路线图+无题头(1)-(6)小问自动粘合 + 二阶段边沿薄残片/正文重合假 FIG 拦截
  {
    const { mergePureDiagramWithSubQuestions, isSuspiciousStage2NewFigure } = await loadTsModule(
      'src/services/layout/nativeOcrUtils.ts',
    );
    const { mergeStage2OcrFiguresAndMarkdown } = await loadTsModule(
      'src/features/capture/vlmService.ts',
    );

    const fused = mergePureDiagramWithSubQuestions(
      [
        { bbox: [100, 80, 320, 900], figureBBoxes: [[120, 100, 300, 880]], isMarked: true, label: '' },
        { bbox: [340, 80, 620, 900], figureBBoxes: [], isMarked: false, label: '(1)' },
        { bbox: [680, 80, 820, 900], figureBBoxes: [], isMarked: false, label: '15.' },
      ],
      [
        { text: '(1) A 中含氧官能团的名称是______。', bbox: [350, 90, 385, 760] },
        { text: '15. 下列叙述正确的是', bbox: [690, 90, 725, 620] },
      ],
    );
    assert.equal(fused.length, 2, '纯路线图框 + 无父题头 (1) 小问框应自动合并，独立题 15. 绝不误并');
    assert.deepEqual(fused[0].bbox, [100, 80, 620, 900]);
    assert.equal(fused[1].label, '15.');

    // 顶/底边薄残片假图（例如半截 "重排"）
    assert.equal(
      isSuspiciousStage2NewFigure([102, 200, 130, 320], [100, 100, 500, 900], []),
      true,
      '紧贴顶边且高度 < 16% 的薄残片假图应被拦截',
    );
    // 与原生 OCR 常规中文小问行高度重合
    assert.equal(
      isSuspiciousStage2NewFigure([400, 120, 445, 700], [100, 100, 800, 900], [
        { text: '(1) A 中含氧官能团的名称是什么', bbox: [402, 115, 444, 710] },
      ]),
      true,
      '与原生 OCR 中文小问行重合度 >= 0.40 的新造 FIG 应被拦截',
    );

    const mergeGuard = mergeStage2OcrFiguresAndMarkdown(
      [],
      [
        { id: 'FIG_0', bbox: [102, 200, 130, 320] }, // 顶边薄残片假图
        { id: 'FIG_1', bbox: [240, 180, 420, 620] }, // 正常印刷结构图
      ],
      '{{FIG_0}}\n(1) 如图所示 {{FIG_1}}',
      (f) => ({ id: f.id, bbox: f.bbox }),
      { questionBBox: [100, 100, 700, 900], nativeOcrLines: [] },
    );
    assert.equal(mergeGuard.figures.length, 1, '仅应保留正常 FIG_1，顶边薄残片假 FIG_0 必须被拦截');
    assert.equal(mergeGuard.figures[0].id, 'FIG_1');
    assert.ok(!mergeGuard.markdownContent.includes('{{FIG_0}}'), '被拦截假图占位符应被剥离');
    assert.ok(mergeGuard.markdownContent.includes('{{FIG_1}}'));
  }

  // 36. v0.4.0-snapshot.4 回归：一键删图 `removeFigureFromQuestion` 与占位符无冲突重排 + 撤销
  {
    const { removeFigureFromQuestion, restoreMergeUndoSnapshot } = await loadTsModule(
      'src/features/capture/questionMerge.ts',
    );
    const orig = {
      tempId: 'q_del',
      questionBBox: [0, 0, 500, 500],
      renderMode: 'hybrid',
      cropCleanMode: 'remove_red_blue',
      subject: '化学',
      tags: [],
      markdownContent: '草图 {{FIG_0}}\n\n真实图1 {{FIG_1}}\n\n真实图2 {{FIG_2}}',
      figures: [
        { id: 'FIG_0', bbox: [10, 10, 50, 50], cleanMode: 'remove_red_blue' },
        { id: 'FIG_1', bbox: [100, 100, 200, 200], cleanMode: 'remove_red_blue' },
        { id: 'FIG_2', bbox: [250, 100, 350, 200], cleanMode: 'remove_red_blue' },
      ],
      answerSpaceMm: 40,
      isMarked: true,
      selected: true,
    };
    const res = removeFigureFromQuestion(orig, 0);
    assert.ok(res);
    assert.equal(res.nextQuestion.figures.length, 2);
    assert.deepEqual(res.nextQuestion.figures.map((f) => f.id), ['FIG_0', 'FIG_1']);
    assert.ok(
      res.nextQuestion.markdownContent.includes('真实图1 {{FIG_0}}') &&
        res.nextQuestion.markdownContent.includes('真实图2 {{FIG_1}}') &&
        !res.nextQuestion.markdownContent.includes('{{FIG_2}}'),
      `删除 FIG_0 后应无链式覆盖顺延重编号，实际: ${res.nextQuestion.markdownContent}`,
    );
    const restored = restoreMergeUndoSnapshot(
      [{ id: 'p1', questions: [res.nextQuestion], selectedQuestionId: 'q_del', recognizedEmptyHint: false }],
      {
        kind: 'remove_figure',
        mergedTargetPageId: 'p1',
        mergedTargetTempId: 'q_del',
        previousActivePageId: 'p1',
        affectedPages: [{ pageId: 'p1', questions: [orig], selectedQuestionId: 'q_del', recognizedEmptyHint: false }],
      },
    );
    assert.equal(restored[0].questions[0].figures.length, 3, '撤销删图应无损还原全部 3 张图');
  }

  // 37. v0.4.0-snapshot.4 回归：smiles-drawer 单分子 C1CO1 生成有效 <svg>，畸形/反应 SMILES 回退 null
  {
    const { validateAndRenderSmilesSvg } = await loadTsModule('src/utils/smilesRenderer.ts');
    const validSvg = await validateAndRenderSmilesSvg('C1CO1');
    assert.ok(
      typeof validSvg === 'string' && validSvg.includes('<svg') && /<(?:path|line|polygon)\b/i.test(validSvg),
      `C1CO1 环氧乙烷应渲染出有效矢量 SVG，实际: ${String(validSvg).slice(0, 120)}`,
    );
    assert.equal(await validateAndRenderSmilesSvg(''), null, '空 SMILES 必须返回 null');
    assert.equal(await validateAndRenderSmilesSvg('C1((('), null, '畸形 SMILES 必须安全回退 null');
    assert.equal(await validateAndRenderSmilesSvg('C>O>C'), null, '反应 SMILES 必须被拒绝返回 null');
  }

  // 38. v0.4.0-snapshot.5 回归：宽幅多步有机合成路线图防腰斩（内部中文 token 跳过 + 窄 ONNX 拒锚 + (1) 底部硬停 + 10%/78% 安全锁）
  {
    const {
      buildNativeOcrTextExclusionBoxes,
      findSubQuestionBottomHardStopNormY,
      isWideOrLargeFigureBBox,
    } = await loadTsModule('src/services/layout/nativeOcrUtils.ts');
    const { buildFigureExclusionBoxes } = await loadTsModule('src/services/layout/layoutPostprocess.ts');
    const { computeInkAwareExpandedCropRect } = await loadTsModule('src/utils/inkAwareCrop.ts');

    const qBBox = [80, 50, 700, 950]; // w = 900
    const figBBox = [120, 100, 380, 775]; // w = 675 (占题框 75%)
    assert.equal(isWideOrLargeFigureBBox(figBBox, qBBox), true);

    const routeOcrLines = [
      {
        text: '催化剂 一定条件 已知：i.',
        bbox: [190, 220, 225, 360],
        tokens: [
          { text: '催化剂', bbox: [190, 220, 215, 295] },
          { text: '一定条件', bbox: [200, 300, 225, 360] },
        ],
      },
      {
        text: '去保护 一定条件',
        bbox: [240, 610, 270, 740],
        tokens: [
          { text: '去保护', bbox: [240, 610, 265, 680] },
          { text: '一定条件', bbox: [245, 685, 270, 740] },
        ],
      },
      { text: '(1) A 中含氧官能团的名称是______。', bbox: [392, 80, 420, 760] },
    ];

    const routeExcl = buildNativeOcrTextExclusionBoxes(figBBox, qBBox, routeOcrLines, {
      imageSize: { width: 1000, height: 1000 },
    });
    assert.equal(routeExcl.length, 0, '宽幅合成路线图内部中文条件 token 绝不得生成硬禁区');

    // ONNX 内部碎片块也不得进入宽幅路线图禁区
    const onnxRouteExcl = buildFigureExclusionBoxes(figBBox, qBBox, [
      { classId: 1, category: 'text', score: 0.9, bbox: [185, 160, 230, 310] },
      { classId: 1, category: 'text', score: 0.9, bbox: [220, 580, 265, 760] },
      { classId: 1, category: 'text', score: 0.9, bbox: [395, 80, 425, 760] }, // 外部下方小问
    ]);
    assert.equal(onnxRouteExcl.length, 1, '宽幅路线图应忽略内部碎片块，仅保留外部下方 (1) 小问块');
    assert.deepEqual(onnxRouteExcl[0], [395, 80, 425, 760]);

    const bottomStopNormY = findSubQuestionBottomHardStopNormY(figBBox, qBBox, routeOcrLines);
    assert.equal(bottomStopNormY, 389, '应在下方 `(1)` 小问顶缘 392 处留 3‰ 白边返回 389');

    // 合成 1000×520 宽幅多步有机合成路线图画布
    const cw = 1000;
    const ch = 520;
    const rgba = new Uint8ClampedArray(cw * ch * 4).fill(255);
    const fill = (x0, y0, x1, y1, val = 18) => {
      for (let y = Math.max(0, y0); y <= Math.min(ch - 1, y1); y += 1) {
        for (let x = Math.max(0, x0); x <= Math.min(cw - 1, x1); x += 1) {
          const p = (y * cw + x) * 4;
          rgba[p] = val; rgba[p + 1] = val; rgba[p + 2] = val; rgba[p + 3] = 255;
        }
      }
    };
    // 完整左右跨度路线图 x=110..765, y=130..360
    fill(115, 160, 200, 240); // 左侧起始苯环
    fill(200, 198, 430, 202); // 中间反应箭杆
    fill(430, 155, 535, 245); // 中间产物
    fill(535, 198, 660, 202); // 右侧反应箭杆
    fill(660, 160, 760, 240); // 右侧最终产物
    fill(150, 285, 720, 345); // 图内下方已知 i./ii.
    // 下方 (1) 小问行与手写笔迹 y=392..420
    fill(100, 392, 740, 418);

    const cropRes = computeInkAwareExpandedCropRect(
      rgba,
      cw,
      ch,
      { x: 100, y: 120, width: 675, height: 260 },
      { width: cw, height: ch },
      {
        questionWidthPx: 900,
        // 故意传入局部窄 ONNX figure 框（宽度仅 55%）与内部恶意禁区，验证绝不腰斩
        onnxFigureBoxes: [{ x: 250, y: 125, width: 370, height: 250 }],
        exclusionBoxes: [
          { x: 220, y: 160, width: 90, height: 70 },
          { x: 580, y: 160, width: 90, height: 70 },
        ],
        bottomHardStopY: 389,
      },
    );
    const widthRetention = cropRes.width / 675;
    assert.ok(
      widthRetention >= 0.92,
      `宽幅合成路线图严禁腰斩，宽度保留率应 >= 92%，实际 ${(widthRetention * 100).toFixed(1)}% (x=${cropRes.x}, w=${cropRes.width})`,
    );
    assert.ok(
      cropRes.y + cropRes.height <= 390,
      `宽幅路线图底边不得渗入下方 (1) 小问行（bottom=${cropRes.y + cropRes.height} 应 <= 390）`,
    );
  }

  // 39. P1-07 回归：Stage-2 新增非重叠插图与 Stage-1 ID 冲突重命名时同步改写正文占位符
  {
    const { mergeStage2OcrFiguresAndMarkdown } = await loadTsModule(
      'src/features/capture/vlmService.ts',
    );
    const stage1 = [{ id: 'FIG_0', bbox: [100, 100, 260, 400] }];
    const stage2 = [
      { id: 'FIG_0', bbox: [420, 100, 620, 450] }, // 非重叠新图但与 Stage-1 同名 FIG_0
      { id: 'FIG_0', bbox: [660, 100, 820, 450] }, // 第二个冲突新图 -> FIG_2
    ];
    const res = mergeStage2OcrFiguresAndMarkdown(
      stage1,
      stage2,
      '题图一 {{FIG_0}}，题图二 {{FIG_0}}，题图三 {{FIG_0}}。',
      (f) => f,
      { questionBBox: [50, 50, 900, 900] },
    );
    assert.deepEqual(
      res.figures.map((f) => f.id),
      ['FIG_0', 'FIG_1', 'FIG_2'],
      'Stage-1 FIG_0 应保留，两个冲突 Stage-2 新图应重命名为 FIG_1 / FIG_2',
    );
    assert.equal(
      res.markdownContent,
      '题图一 {{FIG_0}}，题图二 {{FIG_1}}，题图三 {{FIG_2}}。',
      '两阶段哨兵替换应将冲突占位符逐一同步改写且不覆盖 Stage-1 占位符',
    );
  }

  // 40. Phase 2 回归：PP-DocLayout-L INT8 与 PP-DocLayout_plus-L 四档模型规格、归一化、20 类标签解码与硬件推荐
  {
    const layoutTypes = await loadTsModule('src/services/layout/layoutTypes.ts');
    const layoutPost = await loadTsModule('src/services/layout/layoutPostprocess.ts');
    const {
      ONNX_LAYOUT_MODEL_SPECS,
      PP_DOCLAYOUT_PLUS_L_LABELS,
      PP_DOCLAYOUT_ZERO_MEAN,
      PP_DOCLAYOUT_UNIT_STD,
      mapRawLabelToCategory,
      recommendOnnxLayoutModel,
      isNarrowPhoneViewport,
    } = layoutTypes;
    assert.equal(ONNX_LAYOUT_MODEL_SPECS.pp_doclayout_l_int8.inputSize, 640);
    assert.equal(ONNX_LAYOUT_MODEL_SPECS.pp_doclayout_l_int8.license, 'Apache-2.0');
    assert.equal(ONNX_LAYOUT_MODEL_SPECS.pp_doclayout_plus_l.inputSize, 800);
    assert.equal(ONNX_LAYOUT_MODEL_SPECS.pp_doclayout_plus_l.license, 'Apache-2.0');
    assert.equal(PP_DOCLAYOUT_PLUS_L_LABELS.length, 20);
    assert.equal(mapRawLabelToCategory('reference_content'), 'text');
    assert.equal(mapRawLabelToCategory('display_formula'), 'formula');
    assert.equal(mapRawLabelToCategory('inline_formula'), 'formula');
    assert.equal(mapRawLabelToCategory('vision_footnote'), 'header_footer');

    // 验证 mean=0, std=1 仅执行 [0, 1] 归一化
    const rgba = new Uint8Array([255, 127, 0, 255]);
    const chw = layoutPost.preprocessRgbaToChwTensor(
      rgba,
      1,
      1,
      PP_DOCLAYOUT_ZERO_MEAN,
      PP_DOCLAYOUT_UNIT_STD,
    );
    assert.ok(Math.abs(chw[0] - 1) < 1e-5);
    assert.ok(Math.abs(chw[1] - 127 / 255) < 1e-5);
    assert.ok(Math.abs(chw[2] - 0) < 1e-5);

    // 验证 PP-DocLayout_plus-L 第 16 类 chart 与第 19 类 reference_content 解码
    const dets = new Float32Array([
      16, 0.92, 100, 100, 500, 400, // chart -> figure
      19, 0.85, 100, 450, 700, 550, // reference_content -> text
    ]);
    const blocks = layoutPost.decodePPDocLayoutOutput(dets, 2, 1000, 1000, {
      labels: PP_DOCLAYOUT_PLUS_L_LABELS,
    });
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].rawLabel, 'chart');
    assert.equal(blocks[0].category, 'figure');
    assert.equal(blocks[1].rawLabel, 'reference_content');
    assert.equal(blocks[1].category, 'text');

    assert.equal(recommendOnnxLayoutModel({ viewportWidth: 390, userAgent: 'iPhone' }), 'pp_doclayout_l_int8');
    assert.equal(recommendOnnxLayoutModel({ viewportWidth: 820, userAgent: 'Mozilla/5.0 (iPad)' }), 'pp_doclayout_plus_l');
    assert.equal(recommendOnnxLayoutModel({ viewportWidth: 1280 }), 'pp_doclayout_plus_l');
    assert.equal(recommendOnnxLayoutModel({ viewportWidth: 390, deviceMemoryGb: 2 }), 'pp_doclayout_s');
    assert.equal(isNarrowPhoneViewport(390), true);
    assert.equal(isNarrowPhoneViewport(1024), false);
  }

  // 41. Phase 3 回归：useViewportMode 三态自适应与折叠屏折痕保护判定
  {
    const { computeViewportState } = await loadTsModule('src/hooks/useViewportMode.ts');
    const phone = computeViewportState(390, 844);
    assert.equal(phone.mode, 'portrait-phone');
    assert.equal(phone.navLayout, 'bottom-tab');
    assert.equal(phone.dualPaneRatio, null);
    assert.equal(phone.creaseGapPx, 0);

    const duoOuter = computeViewportState(560, 720);
    assert.equal(duoOuter.mode, 'compact-wide');
    assert.equal(duoOuter.navLayout, 'side-rail');
    assert.equal(duoOuter.dualPaneRatio, null);

    const duoExpanded = computeViewportState(880, 860);
    assert.equal(duoExpanded.mode, 'expanded-dual');
    assert.equal(duoExpanded.isFoldSquareExpanded, true);
    assert.deepEqual(duoExpanded.dualPaneRatio, [50, 50]);
    assert.equal(duoExpanded.creaseGapPx, 28);

    const ipadSplit = computeViewportState(820, 1180);
    assert.equal(ipadSplit.mode, 'expanded-dual');
    assert.equal(ipadSplit.isFoldSquareExpanded, false);
    assert.equal(ipadSplit.navLayout, 'side-rail');
    assert.deepEqual(ipadSplit.dualPaneRatio, [42, 58]);
    assert.equal(ipadSplit.creaseGapPx, 16);

    const ipadFull = computeViewportState(1194, 834);
    assert.equal(ipadFull.mode, 'expanded-dual');
    assert.equal(ipadFull.navLayout, 'collapsible-sidebar');
    assert.deepEqual(ipadFull.dualPaneRatio, [42, 58]);
    assert.equal(ipadFull.creaseGapPx, 16);

    const fallback = computeViewportState(0, NaN);
    assert.equal(fallback.mode, 'portrait-phone');
    assert.equal(fallback.navLayout, 'bottom-tab');
  }

  // 42. Phase 4 回归：src/utils/friendlyError.ts 脱敏与跨上下文防串台
  {
    const { formatFriendlyError, redactSensitiveErrorText } = await loadTsModule(
      'src/utils/friendlyError.ts',
    );
    const secretSample = [
      'Authorization: Bearer abcdef123456.jwt.token',
      'Basic dXNlcjpwYXNz',
      'key=sk-test1234567890abcdef',
      '{"api_key":"my-super-secret","password":"pw123","token":"tok999"}',
      'data:image/png;base64,AAAA1111BBBB2222',
      'https://alice:s3cr3tpass@example.com/dav',
      'X-Apple-GS-Token: super-gs-token-123',
      'Set-Cookie: myacinfo=abc123; HttpOnly',
      'dsid=1234567890',
      'secret="top-secret-val"',
      'password=my pass with spaces',
      'user@example.org',
      '/Users/alice/Documents/file.txt',
      'C:\\Users\\Bob\\AppData\\Local\\app.log',
      '/Users/runner/work/mistake-book/mistake-book/src/index.ts:10:2',
      'A'.repeat(140),
    ].join('\n');
    const redacted = redactSensitiveErrorText(secretSample);
    assert.ok(!redacted.includes('sk-test1234567890abcdef'), 'sk key must be redacted');
    assert.ok(!redacted.includes('abcdef123456.jwt.token'), 'Bearer token must be redacted');
    assert.ok(!redacted.includes('dXNlcjpwYXNz'), 'Basic auth must be redacted');
    assert.ok(!redacted.includes('my-super-secret'), 'JSON api_key must be redacted');
    assert.ok(!redacted.includes('pw123'), 'JSON password must be redacted');
    assert.ok(!redacted.includes('tok999'), 'JSON token must be redacted');
    assert.ok(!redacted.includes('AAAA1111BBBB2222'), 'data URL base64 must be redacted');
    assert.ok(!redacted.includes('s3cr3tpass'), 'URL password must be redacted');
    assert.ok(!redacted.includes('super-gs-token-123'), 'x-apple header must be redacted');
    assert.ok(!redacted.includes('myacinfo=abc123'), 'cookie must be redacted');
    assert.ok(!redacted.includes('1234567890'), 'dsid must be redacted');
    assert.ok(!redacted.includes('top-secret-val'), 'secret must be redacted');
    assert.ok(!redacted.includes('my pass with spaces'), 'password with spaces must be redacted');
    assert.ok(!redacted.includes('user@example.org'), 'email must be redacted');
    assert.ok(!redacted.includes('/Users/alice/'), 'macOS home dir must be redacted');
    assert.ok(!redacted.includes('C:\\Users\\Bob\\'), 'Windows home dir must be redacted');
    assert.ok(!redacted.includes('/Users/runner/work'), 'CI build path must be folded');
    assert.ok(redacted.includes('[BUILD_PATH]/index.ts:10:2'));
    assert.ok(redacted.includes('[REDACTED_BASE64]'));

    const sync401 = formatFriendlyError('HTTP 401 Unauthorized', 'sync');
    assert.equal(sync401.category, 'sync');
    assert.notEqual(sync401.i18nKey, 'friendlyError.errors.aiKeyInvalid');

    const anisette502 = formatFriendlyError('HTTP 502 Bad Gateway', 'anisette');
    assert.equal(anisette502.category, 'anisette');
    assert.equal(anisette502.i18nKey, 'friendlyError.errors.anisetteBusy');

    const ocr401 = formatFriendlyError('HTTP 401 invalid_api_key', 'ocr');
    assert.equal(ocr401.category, 'auth');
    assert.equal(ocr401.i18nKey, 'friendlyError.errors.aiKeyInvalid');

    const sync412 = formatFriendlyError('412 Precondition Failed', 'sync');
    assert.equal(sync412.i18nKey, 'friendlyError.errors.syncConflict');
  }

  // 43. Phase 4 回归：setup/src/utils/friendlyError.ts 规则与脱敏
  {
    const { formatSetupFriendlyError } = await loadTsModule(
      'setup/src/utils/friendlyError.ts',
    );
    const ani524 = formatSetupFriendlyError('Anisette HTTP 524 C:\\Users\\runneradmin\\repo\\src\\main.rs:42');
    assert.equal(ani524.category, 'anisette');
    assert.equal(ani524.i18nKey, 'friendlyError.errors.anisetteBusy');
    assert.ok(ani524.technicalDetail.includes('[BUILD_PATH]/main.rs:42'));

    const badPass = formatSetupFriendlyError('Apple login failed code -20101');
    assert.equal(badPass.i18nKey, 'friendlyError.errors.appleLoginFailed');

    const untrusted = formatSetupFriendlyError('Pairing rejected: trust this computer');
    assert.equal(untrusted.i18nKey, 'friendlyError.errors.deviceNotTrusted');

    const driver = formatSetupFriendlyError('usbmuxd not running');
    assert.equal(driver.category, 'signing');

    const usb = formatSetupFriendlyError('USB disconnect broken pipe');
    assert.equal(usb.category, 'signing');
  }

  // 44. Phase 4 回归：autoUpdatePolicy.ts SemVer、冷却与 channel 透传
  {
    const {
      compareSemver,
      shouldRunSilentCheck,
      evaluateUpdateNotification,
      evaluateSetupDualUpdate,
    } = await loadTsModule('src/services/update/autoUpdatePolicy.ts');

    assert.equal(compareSemver('0.4.0-snapshot.5', '0.4.0-snapshot.6'), -1);
    assert.equal(compareSemver('0.4.0-snapshot.6', '0.4.0-alpha.1'), -1);
    assert.equal(compareSemver('0.4.0-alpha.1', '0.4.0-beta.1'), -1);
    assert.equal(compareSemver('0.4.0-beta.1', '0.4.0-rc.1'), -1);
    assert.equal(compareSemver('0.4.0-rc.1', '0.4.0'), -1);
    assert.equal(compareSemver('0.4.0-snapshot.6', '0.4.0'), -1);
    assert.equal(compareSemver('v0.3.6', '0.3.6'), 0);

    const { compareSemVer: compareSemVerCore } = await loadTsModule(
      'src/services/update/versionCompare.ts',
    );
    assert.ok(compareSemVerCore('0.4.0-snapshot.6', '0.4.0-rc.1') < 0);
    assert.ok(compareSemVerCore('0.4.0-rc.1', '0.4.0') < 0);

    assert.equal(
      shouldRunSilentCheck({ enabled: false, trigger: 'launch', lastSuccessCheckAt: null, now: 1000 }),
      false,
    );
    assert.equal(
      shouldRunSilentCheck({ enabled: true, trigger: 'launch', lastSuccessCheckAt: null, now: 1000 }),
      true,
    );
    assert.equal(
      shouldRunSilentCheck({ enabled: true, trigger: 'launch', lastSuccessCheckAt: 1000, now: 1000 + 60_000 }),
      false,
    );
    assert.equal(
      shouldRunSilentCheck({
        enabled: true,
        trigger: 'launch',
        lastSuccessCheckAt: 1000,
        now: 1000 + 6 * 60 * 60 * 1000,
      }),
      true,
    );
    assert.equal(
      shouldRunSilentCheck({ enabled: false, trigger: 'manual', lastSuccessCheckAt: 1000, now: 1001 }),
      true,
    );
    assert.equal(
      shouldRunSilentCheck({ enabled: true, trigger: 'resume', lastSuccessCheckAt: 1000, now: 1000 + 60_000 }),
      false,
    );
    assert.equal(
      shouldRunSilentCheck({
        enabled: true,
        trigger: 'resume',
        lastSuccessCheckAt: 1000,
        now: 1000 + 6 * 60 * 60 * 1000,
      }),
      true,
    );

    const stableRejectPre = evaluateUpdateNotification({
      currentVersion: '0.3.6',
      remoteVersion: '0.4.0-snapshot.6',
      ignoredVersion: null,
      channel: 'stable',
    });
    assert.equal(stableRejectPre.hasUpdate, false);
    assert.equal(stableRejectPre.shouldPrompt, false);

    const snapAcceptPre = evaluateUpdateNotification({
      currentVersion: '0.4.0-snapshot.5',
      remoteVersion: '0.4.0-snapshot.6',
      ignoredVersion: null,
      channel: 'snapshot',
    });
    assert.equal(snapAcceptPre.hasUpdate, true);
    assert.equal(snapAcceptPre.shouldPrompt, true);

    const ignored = evaluateUpdateNotification({
      currentVersion: '0.4.0-snapshot.5',
      remoteVersion: '0.4.0-snapshot.6',
      ignoredVersion: '0.4.0-snapshot.6',
      channel: 'snapshot',
    });
    assert.equal(ignored.shouldPrompt, false);
    assert.equal(ignored.reason, 'ignored');

    const manualOverridesIgnore = evaluateUpdateNotification({
      currentVersion: '0.4.0-snapshot.5',
      remoteVersion: '0.4.0-snapshot.6',
      ignoredVersion: '0.4.0-snapshot.6',
      isManual: true,
      channel: 'snapshot',
    });
    assert.equal(manualOverridesIgnore.shouldPrompt, true);

    const dualStable = evaluateSetupDualUpdate({
      currentSetupVersion: '0.3.6',
      remoteSetupVersion: '0.4.0-snapshot.6',
      ignoredSetupVersion: null,
      deviceOrCachedMobileVersion: '0.3.6',
      remoteMobileVersion: '0.4.0-snapshot.6',
      channel: 'stable',
    });
    assert.equal(dualStable.setupUpdate.hasUpdate, false);
    assert.equal(dualStable.mobileUpdate.hasUpdate, false);

    const dualSnap = evaluateSetupDualUpdate({
      currentSetupVersion: '0.4.0-snapshot.5',
      remoteSetupVersion: '0.4.0-snapshot.6',
      ignoredSetupVersion: null,
      deviceOrCachedMobileVersion: '0.4.0-snapshot.5',
      remoteMobileVersion: '0.4.0-snapshot.6',
      channel: 'snapshot',
    });
    assert.equal(dualSnap.setupUpdate.shouldPrompt, true);
    assert.equal(dualSnap.mobileUpdate.shouldPrompt, true);
  }

  // 36. nativePhotoPicker 状态分流、多图保序、取消静默与 Web/HarmonyOS/UNIMPLEMENTED 自动回退
  {
    const pickerMod = await loadTsModule('src/services/media/nativePhotoPicker.ts');
    const { pickPhotosWithAdapters } = pickerMod;

    const makeAdapters = (overrides = {}) => ({
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      pickIOS: async () => ({
        cancelled: false,
        images: [
          { filePath: '/tmp/p1.jpg', mimeType: 'image/jpeg', fileName: 'photo_01.jpg' },
          { filePath: '/tmp/p2.png', mimeType: 'image/png', fileName: 'photo_02.png' },
          { filePath: '/tmp/p3.jpg', mimeType: 'image/jpeg', fileName: 'photo_03.jpg' },
        ],
      }),
      pickAndroid: async () => ({
        cancelled: false,
        images: [
          { filePath: '/cache/a1.jpg', mimeType: 'image/jpeg', fileName: 'a1.jpg' },
          { filePath: '/cache/a2.png', mimeType: 'image/png', fileName: 'a2.png' },
        ],
      }),
      convertFileSrc: (p) => `capacitor://localhost/_capacitor_file_${p}`,
      fetchBlob: async (url) => new Blob([url], { type: url.endsWith('.png') ? 'image/png' : 'image/jpeg' }),
      ...overrides,
    });

    // iOS 保序 P1 -> P2 -> P3
    const iosRes = await pickPhotosWithAdapters({ multiple: true, maxCount: 20 }, makeAdapters());
    assert.equal(iosRes.supported, true);
    assert.equal(iosRes.cancelled, false);
    assert.deepEqual(
      iosRes.files.map((f) => f.name),
      ['photo_01.jpg', 'photo_02.png', 'photo_03.jpg'],
      'iOS 原生选图必须严格保持用户点选顺序',
    );

    // Android 保序
    const andRes = await pickPhotosWithAdapters(
      { multiple: true, maxCount: 10 },
      makeAdapters({ getPlatform: () => 'android' }),
    );
    assert.equal(andRes.supported, true);
    assert.equal(andRes.cancelled, false);
    assert.deepEqual(
      andRes.files.map((f) => f.name),
      ['a1.jpg', 'a2.png'],
      'Android 原生选图必须严格保持用户点选顺序',
    );

    // 取消静默
    const cancelRes = await pickPhotosWithAdapters(
      undefined,
      makeAdapters({ pickIOS: async () => ({ cancelled: true, images: [] }) }),
    );
    assert.equal(cancelRes.supported, true);
    assert.equal(cancelRes.cancelled, true);
    assert.equal(cancelRes.files.length, 0);

    // Web 回退
    const webRes = await pickPhotosWithAdapters(
      undefined,
      makeAdapters({ isNativePlatform: () => false, getPlatform: () => 'web' }),
    );
    assert.equal(webRes.supported, false);
    assert.equal(webRes.cancelled, false);
    assert.equal(webRes.files.length, 0);

    // HarmonyOS 回退
    const hmRes = await pickPhotosWithAdapters(
      undefined,
      makeAdapters({ isNativePlatform: () => true, getPlatform: () => 'harmonyos' }),
    );
    assert.equal(hmRes.supported, false);
    assert.equal(hmRes.files.length, 0);

    // 原生 UNIMPLEMENTED 自动回退
    const unimplRes = await pickPhotosWithAdapters(
      undefined,
      makeAdapters({
        pickIOS: async () => {
          const e = new Error('not implemented');
          e.code = 'UNIMPLEMENTED';
          throw e;
        },
      }),
    );
    assert.equal(unimplRes.supported, false);
    assert.equal(unimplRes.cancelled, false);

    // 运行时/繁忙错误不得回退到旧三选一菜单（supported 保持 true 并附带 error）
    const busyRes = await pickPhotosWithAdapters(
      undefined,
      makeAdapters({
        pickIOS: async () => {
          throw new Error('相册选择器已在打开中');
        },
      }),
    );
    assert.equal(busyRes.supported, true);
    assert.equal(busyRes.cancelled, false);
    assert.equal(busyRes.files.length, 0);
    assert.ok(busyRes.error && busyRes.error.includes('相册选择器'));

    // MIME 过滤与文件名路径清洗
    const { sanitizePickedFileName, isValidPickedImageMime } = pickerMod;
    assert.equal(isValidPickedImageMime('image/jpeg'), true);
    assert.equal(isValidPickedImageMime('image/heic; charset=binary'), true);
    assert.equal(isValidPickedImageMime('text/html'), false);
    assert.equal(sanitizePickedFileName('../../etc/passwd.png', 0, 'image/png'), '_._etc_passwd.png');
    assert.equal(sanitizePickedFileName('   ', 1, 'image/webp'), 'photo_02.webp');
  }

  // 45. Worker C 回归：SSE finalizeStreamReader 清理顺序、Cookie/Windows 路径脱敏、Keychain 锁定规则与 KaTeX 分阶段批读写
  {
    const { finalizeStreamReader } = await loadTsModule(
      'src/features/capture/vlmService.ts',
    );
    const events = [];
    const neverResolvingReader = {
      cancel: () => {
        events.push('cancel-called');
        return new Promise(() => {});
      },
      releaseLock: () => {
        events.push('release-called');
      },
    };
    finalizeStreamReader(() => {
      events.push('cleanup-called');
    }, neverResolvingReader);
    assert.deepEqual(
      events,
      ['cleanup-called', 'cancel-called', 'release-called'],
      'finalizeStreamReader 必须先同步执行 cleanup()，再非阻塞调用 cancel() 和 releaseLock()',
    );

    // 即使 cancel() reject 且 releaseLock() 抛错，finalizeStreamReader 也绝不能抛出
    const rejectingReader = {
      cancel: () => Promise.reject(new Error('stream already closed')),
      releaseLock: () => {
        throw new Error('cannot release locked reader');
      },
    };
    let cleanupRan = false;
    finalizeStreamReader(() => {
      cleanupRan = true;
    }, rejectingReader);
    assert.equal(cleanupRan, true);
    await new Promise((r) => setTimeout(r, 0));

    // 多键值对 Cookie / Set-Cookie 整行脱敏与 Windows 正斜杠/双反斜杠路径脱敏
    const cookieAndWinSample = [
      'Cookie: a=1; session=super_secret_cookie_val; dslang=US',
      'Set-Cookie: myacinfo=tok_xyz; HttpOnly; Secure; Path=/',
      'path1=C:\\Users\\Alice\\Documents\\a.png',
      'path2=C:/Users/Alice/Pictures/b.png',
      'path3=C:\\\\Users\\\\Alice\\\\AppData\\\\c.log',
    ].join('\n');

    const { formatFriendlyError, redactSensitiveErrorText } = await loadTsModule(
      'src/utils/friendlyError.ts',
    );
    const redactedMain = redactSensitiveErrorText(cookieAndWinSample);
    assert.ok(!redactedMain.includes('super_secret_cookie_val'), 'src Cookie 中间字段必须被脱敏');
    assert.ok(!redactedMain.includes('dslang=US'), 'src Cookie 末尾字段必须被整行脱敏');
    assert.ok(!redactedMain.includes('HttpOnly'), 'src Set-Cookie 必须被整行脱敏');
    assert.ok(!redactedMain.includes('Alice'), 'src Windows 路径三种分隔符必须全部脱敏');
    assert.ok(redactedMain.includes('C:\\Users\\***'));
    assert.ok(redactedMain.includes('C:/Users/***'));
    assert.ok(redactedMain.includes('C:\\\\Users\\\\***'));

    const kc1 = formatFriendlyError('KEYCHAIN_LOCKED: cannot read credentials', 'signing');
    assert.equal(kc1.category, 'signing');
    const kc2 = formatFriendlyError('errSecInteractionNotAllowed (-25308)', 'signing');
    assert.equal(kc2.category, 'signing');

    const { redactSensitiveErrorText: redactSetupSensitiveErrorText } = await loadTsModule(
      'setup/src/utils/friendlyError.ts',
    );
    const redactedSetup = redactSetupSensitiveErrorText(cookieAndWinSample);
    assert.ok(!redactedSetup.includes('super_secret_cookie_val'), 'setup Cookie 中间字段必须被脱敏');
    assert.ok(!redactedSetup.includes('dslang=US'), 'setup Cookie 末尾字段必须被整行脱敏');
    assert.ok(!redactedSetup.includes('HttpOnly'), 'setup Set-Cookie 必须被整行脱敏');
    assert.ok(!redactedSetup.includes('Alice'), 'setup Windows 路径三种分隔符必须全部脱敏');

    // fitCardOverflowingKatex 严格分阶段 Read / Write，零交替 Write→Read
    const { fitCardOverflowingKatex } = await loadTsModule('src/utils/markdown.ts');
    const ops = [];
    const prevWindow = globalThis.window;
    globalThis.window = {
      getComputedStyle: (el) => {
        ops.push(`R:computedStyle:${el._name}`);
        return { paddingLeft: '0', paddingRight: '0' };
      },
    };
    try {
      const makeMockStyle = (name) => {
        const state = {
          fontSize: '',
          transform: '',
          transformOrigin: '',
          display: '',
          height: '',
          marginBottom: '',
        };
        return new Proxy(state, {
          set(target, prop, value) {
            ops.push(`W:style.${String(prop)}:${name}`);
            target[prop] = value;
            return true;
          },
        });
      };
      const makeBlock = (name, clientWidth) => ({
        _name: name,
        get clientWidth() {
          ops.push(`R:clientWidth:${name}`);
          return clientWidth;
        },
        getBoundingClientRect() {
          ops.push(`R:rect:${name}`);
          return { width: clientWidth, right: clientWidth, left: 0 };
        },
      });
      const makeWrapper = (idx, naturalW, fittedW, blockName, isBlock) => {
        const block = makeBlock(blockName, 200);
        const innerKatex = {
          _name: `k${idx}`,
          style: makeMockStyle(`k${idx}`),
          get scrollWidth() {
            ops.push(`R:scrollWidth:k${idx}`);
            return innerKatex.style.fontSize ? fittedW : naturalW;
          },
          get offsetHeight() {
            ops.push(`R:offsetHeight:k${idx}`);
            return 40;
          },
          getBoundingClientRect() {
            ops.push(`R:rect:k${idx}`);
            const w = innerKatex.style.fontSize ? fittedW : naturalW;
            return { width: w, right: w, left: 0 };
          },
        };
        const attrs = new Map();
        return {
          _name: `w${idx}`,
          style: makeMockStyle(`w${idx}`),
          scrollLeft: 0,
          classList: {
            contains: (cls) =>
              isBlock ? cls === 'mistake-math-block' : cls === 'mistake-math-inline',
          },
          querySelector: (sel) => (sel === '.katex' ? innerKatex : null),
          closest: (sel) => {
            if (sel.includes('.mistake-choice-body')) return block;
            return null;
          },
          getBoundingClientRect() {
            ops.push(`R:rect:w${idx}`);
            return { width: naturalW, right: naturalW + 20, left: 20 };
          },
          removeAttribute: (k) => {
            ops.push(`W:removeAttr.${k}:w${idx}`);
            attrs.delete(k);
          },
          setAttribute: (k, v) => {
            ops.push(`W:setAttr.${k}:w${idx}`);
            attrs.set(k, v);
          },
          getAttribute: (k) => attrs.get(k),
        };
      };

      const w0 = makeWrapper(0, 320, 280, 'choice0', false);
      const w1 = makeWrapper(1, 300, 260, 'subq1', true);
      const mockRoot = {
        clientWidth: 200,
        querySelectorAll: () => [w0, w1],
      };

      fitCardOverflowingKatex(mockRoot);

      // 统计读写阶段切换次数：Phase1(W) -> Phase2(R) -> Phase3(W) -> Phase4a(R) -> Phase4b(W) = 最多 4 次切换
      const phases = [];
      for (const op of ops) {
        const kind = op[0];
        if (phases.length === 0 || phases[phases.length - 1] !== kind) {
          phases.push(kind);
        }
      }
      assert.deepEqual(
        phases,
        ['W', 'R', 'W', 'R', 'W'],
        `fitCardOverflowingKatex 必须严格按 W→R→W→R→W 批处理，实际阶段=${phases.join('→')}`,
      );
      assert.ok(w0.style.marginBottom !== '', '行内公式 transform 后应修正 marginBottom');
      assert.ok(w1.style.height !== '', '块级公式 transform 后应修正 height');
    } finally {
      if (prevWindow === undefined) {
        delete globalThis.window;
      } else {
        globalThis.window = prevWindow;
      }
    }
  }

  // 47. v0.4.2 回归：Gemma 4 模型规格目录、verticalBarEdge/foldCreaseRect 避让、secureSecretStore Verify-Before-Wipe 无损迁移
  {
    const { GEMMA4_MODEL_CATALOG } = await loadTsModule('src/types/schema.ts');
    assert.equal(GEMMA4_MODEL_CATALOG.length, 5);
    const byId = Object.fromEntries(GEMMA4_MODEL_CATALOG.map((m) => [m.id, m]));
    assert.equal(byId['gemma-4-e2b'].contextLabel, '128K');
    assert.equal(byId['gemma-4-e4b'].contextLabel, '128K');
    assert.equal(byId['gemma-4-12b'].contextLabel, '256K');
    assert.equal(byId['gemma-4-26b-a4b'].activeParameterLabel, '4B active');
    assert.equal(byId['gemma-4-26b-a4b'].contextLabel, '256K');
    assert.equal(byId['gemma-4-31b'].contextLabel, '256K');

    const { computeViewportState } = await loadTsModule('src/hooks/useViewportMode.ts');
    const duoDock = computeViewportState(390, 844, {
      verticalBarEdge: 'right',
      verticalBarInsetPt: 56,
    });
    assert.equal(duoDock.verticalBarEdge, 'right');
    assert.equal(duoDock.verticalBarInsetPt, 56);
    assert.equal(duoDock.navLayout, 'side-rail');

    const folded = computeViewportState(880, 860, {
      foldCreaseRect: { x: 422, y: 0, width: 36, height: 860 },
    });
    assert.equal(folded.isFoldSquareExpanded, true);
    assert.equal(folded.creaseGapPx, 36);
    assert.deepEqual(folded.foldCreaseRect, { x: 422, y: 0, width: 36, height: 860 });

    const {
      migrateSecretVerifyBeforeWipe,
      __setVaultAdapterForTesting,
      isValidSecretKey,
    } = await loadTsModule('src/services/security/secureSecretStore.ts');

    assert.equal(isValidSecretKey('ai:provider:openai-1'), true);
    assert.equal(isValidSecretKey('bad key with spaces'), false);

    // 1) 无原生保险箱 -> migrated=false，不得清空明文
    __setVaultAdapterForTesting(null);
    const noVault = await migrateSecretVerifyBeforeWipe('sync:webdav:password', 'secret-1');
    assert.equal(noVault.migrated, false);
    assert.equal(noVault.reason, 'native_vault_unavailable');

    // 2) 回读不一致 -> migrated=false，不得清空明文
    const store = new Map();
    __setVaultAdapterForTesting({
      backend: 'ios-keychain',
      async setSecureSecret({ key, value }) {
        store.set(key, `${value}-corrupted`);
        return { supported: true, ok: true };
      },
      async getSecureSecret({ key }) {
        return { supported: true, ok: true, value: store.get(key) };
      },
      async deleteSecureSecret({ key }) {
        store.delete(key);
        return { supported: true, ok: true };
      },
    });
    const mismatch = await migrateSecretVerifyBeforeWipe('sync:webdav:password', 'sk-test-123');
    assert.equal(mismatch.migrated, false);
    assert.equal(mismatch.reason, 'readback_mismatch');

    // 3) 写入 + 回读 100% 相等 -> migrated=true，允许清空 IndexedDB 明文
    __setVaultAdapterForTesting({
      backend: 'ios-keychain',
      async setSecureSecret({ key, value }) {
        store.set(key, value);
        return { supported: true, ok: true };
      },
      async getSecureSecret({ key }) {
        return { supported: true, ok: true, value: store.get(key) };
      },
      async deleteSecureSecret({ key }) {
        store.delete(key);
        return { supported: true, ok: true };
      },
    });
    const verified = await migrateSecretVerifyBeforeWipe('sync:webdav:password', 'sk-test-123');
    assert.equal(verified.migrated, true);
    assert.equal(verified.storedInVault, true);
    assert.equal(verified.reason, 'verified');
    __setVaultAdapterForTesting(undefined);
  }

  // 48. v0.4.2 回归：Capacitor Android APK 资产筛选（排除 *-android-native-*.apk）与应用内更新 SHA-256 Fail-Closed 门禁
  {
    const {
      isCapacitorAndroidApkAssetName,
      selectPlatformAssetFromList,
    } = await loadTsModule('src/services/update/selfSigningService.ts');
    const {
      getAndroidUpdateState,
      hasValidOfficialSha256,
      isReleaseReadyForAndroidInAppUpdate,
      resetAndroidUpdateState,
      startAndroidInAppUpdate,
    } = await loadTsModule('src/services/update/androidAutoUpdater.ts');

    assert.equal(isCapacitorAndroidApkAssetName('MistakeBook-v0.4.2-android.apk'), true);
    assert.equal(isCapacitorAndroidApkAssetName('MistakeBook-v0.4.2-android-native-arm64.apk'), false);
    assert.equal(isCapacitorAndroidApkAssetName('MistakeBook-v0.4.2-native-arm64.apk'), false);
    assert.equal(isCapacitorAndroidApkAssetName('MistakeBook-v0.4.2-android-native.apk'), false);
    assert.equal(isCapacitorAndroidApkAssetName('MistakeBook-v0.4.2-android.ipa'), false);

    // 原生 APK 排在前面时仍必须优先选择 Capacitor Android 包
    const selected = selectPlatformAssetFromList(
      [
        { name: 'MistakeBook-v0.4.2-android-native-arm64.apk' },
        { name: 'MistakeBook-v0.4.2-native-arm64.apk' },
        { name: 'MistakeBook-v0.4.2-android-debug.apk' },
        { name: 'MistakeBook-v0.4.2-android.apk' },
        { name: 'MistakeBook-unsigned.ipa' },
      ],
      'android',
    );
    assert.equal(selected?.name, 'MistakeBook-v0.4.2-android.apk');

    // 仅存在原生 Android 包时必须返回 null，绝不误装错架构/原生包
    const onlyNative = selectPlatformAssetFromList(
      [
        { name: 'MistakeBook-v0.4.2-android-native-arm64.apk' },
        { name: 'MistakeBook-v0.4.2-native-arm64.apk' },
        { name: 'MistakeBook-unsigned.ipa' },
      ],
      'android',
    );
    assert.equal(onlyNative, null);

    // Fail-Closed SHA-256 校验
    const validSha = 'a'.repeat(64);
    const baseRelease = {
      tag: 'v0.4.2',
      version: '0.4.2',
      name: 'MistakeBook v0.4.2',
      assetName: 'MistakeBook-v0.4.2-android.apk',
      downloadUrl: 'https://github.com/HuangRichy/mistake-book/releases/download/v0.4.2/MistakeBook-v0.4.2-android.apk',
      releaseUrl: 'https://github.com/HuangRichy/mistake-book/releases/tag/v0.4.2',
      size: 25 * 1024 * 1024,
      publishedAt: '2026-12-27T00:00:00Z',
      sha256: validSha,
      sha256Official: true,
      sha256SumsUrl: 'https://github.com/HuangRichy/mistake-book/releases/download/v0.4.2/SHA256SUMS.txt',
      checkedAt: Date.now(),
      isPrerelease: false,
      channel: 'stable',
    };
    assert.equal(hasValidOfficialSha256(baseRelease), true);
    assert.equal(hasValidOfficialSha256({ sha256: null, sha256Official: true }), false);
    assert.equal(hasValidOfficialSha256({ sha256: validSha, sha256Official: false }), false);
    assert.equal(hasValidOfficialSha256({ sha256: 'abc123', sha256Official: true }), false);
    assert.equal(hasValidOfficialSha256({ sha256: 'z'.repeat(64), sha256Official: true }), false);
    assert.equal(isReleaseReadyForAndroidInAppUpdate(baseRelease), true);
    assert.equal(
      isReleaseReadyForAndroidInAppUpdate({
        ...baseRelease,
        assetName: 'MistakeBook-v0.4.2-android-native-arm64.apk',
      }),
      false,
    );
    assert.equal(
      isReleaseReadyForAndroidInAppUpdate({
        ...baseRelease,
        downloadUrl: 'https://evil.example.com/MistakeBook-v0.4.2-android.apk',
      }),
      false,
    );

    // 缺乏官方 SHA-256 时 startAndroidInAppUpdate 必须 Fail-Closed 直接进入 error 状态
    resetAndroidUpdateState();
    await startAndroidInAppUpdate({ ...baseRelease, sha256: null, sha256Official: false });
    const rejectedState = getAndroidUpdateState();
    assert.equal(rejectedState.phase, 'error');
    assert.ok(rejectedState.errorMessage && rejectedState.errorMessage.includes('SHA-256'));
    resetAndroidUpdateState();
    assert.equal(getAndroidUpdateState().phase, 'idle');
  }

  // 46. v0.4.3 回归：原型键插图 ID 重映射、未闭合数学定界符线性时间、answerSpaceMm 钳制与 setup- 前缀 SemVer 解析
  {
    const { recognizeSingleQuestionCrop } = await loadTsModule('src/features/capture/vlmService.ts');
    const { validateBackupQuestion } = await loadTsModule('src/services/sync/zipBackup.ts');
    const { isValidSemver, compareSemver } = await loadTsModule(
      'setup/src/utils/autoUpdatePolicy.ts',
    );

    // 46a. NEW-P1-18: 原型键 figure.id 重映射且同步改写 {{id}} 占位符
    const originalFetch = globalThis.fetch;
    const hadWindow = 'window' in globalThis;
    const originalWindow = globalThis.window;
    let parsedResult;
    if (!hadWindow || !globalThis.window) {
      globalThis.window = {
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
      };
    }
    globalThis.fetch = async () =>
      new globalThis.Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  subject: '数学',
                  markdown_content: '见 {{__proto__}} 与 {{constructor}} 以及 {{prototype}}。',
                  figures: [
                    { id: '__proto__', bbox: [100, 100, 260, 400] },
                    { id: 'constructor', bbox: [300, 100, 460, 400] },
                    { id: 'prototype', bbox: [300, 450, 460, 750] },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    try {
      parsedResult = await recognizeSingleQuestionCrop(
        'data:image/png;base64,iVBORw0KGgo=',
        [0, 0, 1000, 1000],
        {
          provider: 'openai',
          baseUrl: 'https://mock.example.com/v1',
          apiKey: 'sk-test',
          model: 'gpt-4o-mini',
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
      if (hadWindow) {
        globalThis.window = originalWindow;
      } else {
        delete globalThis.window;
      }
    }
    assert.equal(parsedResult.ok, true, parsedResult.ok ? '' : parsedResult.error);
    assert.ok(parsedResult.questions.length >= 1);
    const unsafeIds = new Set(['__proto__', 'constructor', 'prototype']);
    for (const fig of parsedResult.questions[0].figures) {
      assert.ok(!unsafeIds.has(fig.id), `unsafe figure id leaked: ${fig.id}`);
    }
    assert.ok(!parsedResult.questions[0].markdown_content.includes('{{__proto__}}'));
    assert.ok(!parsedResult.questions[0].markdown_content.includes('{{constructor}}'));
    assert.ok(!parsedResult.questions[0].markdown_content.includes('{{prototype}}'));

    // 46b. NEW-P2-13: 未闭合 \[ 与 \( 在 20k 文本上必须保持线性时间 (< 250ms)
    const mdAbs = path.join(rootDir, 'src/utils/markdown.ts');
    const mdSrc = fs.readFileSync(mdAbs, 'utf8') + '\nexport { extractAndRenderMath };\n';
    const mdTranspiled = ts
      .transpileModule(mdSrc, {
        fileName: mdAbs,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          esModuleInterop: true,
        },
      })
      .outputText.replace(/^\s*import\s+['"][^'"]+\.css['"];?\s*$/gm, '')
      .replace(/from\s+['"]\.\.\/i18n['"]/g, `from '${pathToFileURL(transpileGraph(path.join(rootDir, 'src/i18n/index.ts'))).href}'`);
    const mdTestOut = path.join(tmpDir, 'src_out', 'markdown_math_bench.mjs');
    fs.mkdirSync(path.dirname(mdTestOut), { recursive: true });
    fs.writeFileSync(mdTestOut, mdTranspiled, 'utf8');
    const { extractAndRenderMath } = await import(pathToFileURL(mdTestOut).href);
    const nastyUnclosed = '\\[' + 'x '.repeat(5000) + '\\(' + 'y '.repeat(5000);
    const t0 = Date.now();
    const mathOut = extractAndRenderMath(nastyUnclosed, 'bench');
    const elapsedMs = Date.now() - t0;
    assert.ok(mathOut.protectedText.length >= nastyUnclosed.length);
    assert.equal(mathOut.blockMathMap.size, 0);
    assert.equal(mathOut.inlineMathMap.size, 0);
    assert.ok(elapsedMs < 250, `unclosed math delimiters took too long: ${elapsedMs}ms`);

    // 46c. NEW-P2-09: answerSpaceMm 导入钳制 0..300
    const clampedHigh = validateBackupQuestion(
      {
        id: 'q_clamp_hi',
        sourceBlobKey: 'src.png',
        renderMode: 'hybrid',
        questionBBox: [0, 0, 100, 100],
        markdownContent: 'hi',
        figures: [],
        subject: '数学',
        tags: [],
        answerSpaceMm: 9999,
        createdAt: 1000,
        updatedAt: 1000,
      },
      0,
    );
    assert.equal(clampedHigh.answerSpaceMm, 300);
    const clampedLow = validateBackupQuestion(
      {
        id: 'q_clamp_lo',
        sourceBlobKey: 'src.png',
        renderMode: 'hybrid',
        questionBBox: [0, 0, 100, 100],
        markdownContent: 'lo',
        figures: [],
        subject: '数学',
        tags: [],
        answerSpaceMm: -50,
        createdAt: 1000,
        updatedAt: 1000,
      },
      0,
    );
    assert.equal(clampedLow.answerSpaceMm, 0);

    // 46d. NEW-P2-35: setup- 前缀 SemVer 解析与比较
    assert.equal(isValidSemver('setup-v0.4.3'), true);
    assert.equal(compareSemver('setup-v0.4.3', '0.4.2'), 1);
    assert.equal(compareSemver('setup-v0.4.3', 'v0.4.3'), 0);
  }

  console.log(
    '✅ Core algorithm verification passed (filename template/UTF-8/Windows, Markdown prototype guard, Seeded CC Grouping ROI-whitened crop/Otsu/bridge/ruled-line/white-gap wall/inward option trim/heteroatom & reaction-arrow hard-stop/2-hop cap, local background division white-paper cleaner & bw_enhance color diagram guard, print layout anti-collapse & oversized page vertical slicing, Stage-1/2 non-overlapping figures merge protection, choice anti-split, i18n ICU plural, question bbox ink snap & dangling digit 1 rescue, XY-Cut sort & edge-stub filter, dual-page seam split & merge, SemVer 2.0 prerelease & channel selection, ONNX PP-DocLayout decode/NMS/fusion, hard exclusion zone & anti-self-whitening guardrail, stream reconcile ONNX preserve, SHA-256 Fail-Closed & redirect guard, official GitHub URL/port guard, staged prerelease versionCode slots, same-col overlap capstone fusion, guarded dropFigureIds, cross-page question merge & undo, continuation heuristic, wide synthesis-route diagram protection, Vision coord convert, native OCR snap/CJK edge trim, pure diagram+subquestion fusion, Stage-2 thin edge-stub fake FIG rejection, removeFigureFromQuestion renumber/undo, smiles-drawer SVG validation, wide diagram anti-truncation & (1) bottom hard-stop, Stage-2 ID collision sentinel rename, 4-tier ONNX plus-L/L-INT8 decode & hardware recommend, tri-state viewport & fold crease protection, nativePhotoPicker routing/ordering/cancel/fallback, SSE finalizeStreamReader ordering, Cookie/Windows path redaction & Keychain locked rule, KaTeX batched read/write phases, v0.4.2 Gemma 4 catalog/verticalBarEdge/foldCreaseRect/Verify-Before-Wipe vault, Capacitor Android APK selection & Fail-Closed SHA-256 updater, v0.4.3 proto-key remap/linear math/answerSpaceMm clamp/setup SemVer).',
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

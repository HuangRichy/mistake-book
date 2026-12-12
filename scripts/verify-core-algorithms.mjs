#!/usr/bin/env node
/**
 * 轻量自动化单测脚本：校验 v0.3.4 新增与加固的核心纯算法模块
 * 1. PDF 自定义文件名模板引擎（空变量折叠、非法字符净化、多语言格式）
 * 2. Ink-Aware CCA 防切边算法（印刷墨迹追踪、红/蓝彩笔过滤、最大扩边上限、紧凑结构式分类）
 * 3. 显式打印分页高度预算与全端唯一零外部页边距真相源
 * 4. 阶段一检测框后处理（高 IoU 去重、教辅总结框过滤、纵排选择题选项碎片归并）
 * 5. i18n 单遍 ICU plural 安全插值（防二次递归、空串不强转 0、缺参不泄漏原始语法）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mistake-book-algo-test-'));

async function bundleTsModule(relEntry, outName) {
  const outfile = path.join(tmpDir, outName);
  await build({
    entryPoints: [path.join(rootDir, relEntry)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    outfile,
    logLevel: 'silent',
  });
  return import(pathToFileURL(outfile).href);
}

try {
  // 1. PDF 文件名模板引擎测试
  const filenameMod = await bundleTsModule('src/features/print/printFilename.ts', 'printFilename.mjs');
  const { buildPdfExportFilename, DEFAULT_PDF_FILENAME_TEMPLATE } = filenameMod;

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
    folder: 'A/B:C*D?E',
    title: 'Test<1>|2"3',
    date: '2026-12-12',
    locale: 'en-US',
  });
  assert.ok(!/[\\/:*?"<>|]/.test(sanitized), `非法字符未净化: ${sanitized}`);
  assert.ok(sanitized.endsWith('.pdf') && !sanitized.endsWith('.pdf.pdf'));

  const noExt = buildPdfExportFilename('{folder}-{title}-{date}', {
    folder: '',
    title: '错题卷',
    date: '2026-12-12',
    locale: 'zh-CN',
  }, { includeExtension: false });
  assert.equal(noExt, '错题卷-2026-12-12');

  // 2. Ink-Aware CCA 防切边算法测试
  const cropMod = await bundleTsModule('src/utils/inkAwareCrop.ts', 'inkAwareCrop.mjs');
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

  // 构造 200x100 合成图像：初始裁剪框 [50..150, 20..80]（经 1.5% 默认扩边为 [47..153, 18..82]），
  // 左侧放置黑色印刷笔画穿过 x=47 向左延伸至 x=42（模拟 HO- 的 H 被压边），
  // 右侧放置红色手写笔画穿过 x=153 向右延伸至 x=165（模拟红笔圈画）。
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
  for (let x = 42; x <= 52; x += 1) {
    setPx(x, 50, 15, 15, 15);
    setPx(x, 51, 15, 15, 15);
  }
  for (let x = 148; x <= 165; x += 1) {
    setPx(x, 50, 225, 20, 20); // 红笔干扰
    setPx(x, 51, 225, 20, 20);
  }

  const expanded = computeInkAwareExpandedCropRect(
    rgba,
    W,
    H,
    { x: 50, y: 20, width: 100, height: 60 },
    { width: 200, height: 100 },
    { defaultPadRatio: 0.015, maxExpandRatio: 0.05, breathingPx: 2 },
  );
  assert.equal(expanded.expandedEdges.left, true, '左边界黑色印刷笔画应触发 CCA 向左扩边');
  assert.ok(expanded.x <= 42, `左边界应完整包住 x=42 的印刷笔画，实际 x=${expanded.x}`);
  assert.equal(expanded.expandedEdges.right, false, '右边界红笔手写干扰不得触发 CCA 扩边');

  assert.equal(isCompactFigureBBox([100, 100, 180, 320]), true, '矮小有机环应识别为紧凑插图');
  assert.equal(isCompactFigureBBox([100, 100, 480, 620]), false, '大图不应被限高');
  assert.deepEqual(expandQuestionBBoxForOcr([10, 5, 995, 990], 18, 14), [0, 0, 1000, 1000]);

  // 3. 打印纸张唯一页边距与显式分页预算测试
  const layoutMod = await bundleTsModule('src/features/print/printLayout.ts', 'printLayout.mjs');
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

  // 4. 阶段一检测框后处理测试（总结框过滤 + 高 IoU 去重 + 纵排选择题碎片归并）
  const vlmMod = await bundleTsModule('src/features/capture/vlmService.ts', 'vlmService.mjs');
  const { postProcessLayoutQuestions } = vlmMod;

  const processed = postProcessLayoutQuestions([
    // 纵排多选题被拆成题干 + A + B + C + D 碎片
    { label: '7', bbox: [100, 50, 210, 900], figureBBoxes: [], isMarked: true, markReason: '黑圈' },
    { label: 'A.', bbox: [220, 60, 265, 880], figureBBoxes: [], isMarked: false },
    { label: 'B.', bbox: [272, 60, 318, 880], figureBBoxes: [], isMarked: false },
    { label: 'C.', bbox: [325, 60, 370, 880], figureBBoxes: [], isMarked: false },
    { label: 'D.', bbox: [378, 60, 425, 880], figureBBoxes: [], isMarked: false },
    // 重复嵌套框
    { label: '7', bbox: [105, 55, 420, 895], figureBBoxes: [[140, 200, 200, 350]], isMarked: false },
    // 教辅知识点总结框误检
    { label: '【感悟进阶】', bbox: [460, 50, 620, 920], figureBBoxes: [], isMarked: false },
    { label: '判断途径', bbox: [640, 50, 740, 920], figureBBoxes: [], isMarked: false },
  ]);
  assert.equal(processed.length, 1, `纵排拆碎题与总结框应合并/过滤为 1 道完整题，实际 ${processed.length}`);
  assert.equal(processed[0].bbox[0], 100);
  assert.equal(processed[0].bbox[2], 425, '合并后应完整包住至选项 D 底部');
  assert.equal(processed[0].isMarked, true, '应保留原题标记状态');
  assert.equal(processed[0].figureBBoxes.length, 1, '合并重复框时应保留插图框');

  // 5. i18n 单遍 ICU plural 安全插值测试
  const i18nMod = await bundleTsModule('src/i18n/index.ts', 'i18n.mjs');
  const { translateForLocale } = i18nMod;

  const singlePageEn = translateForLocale('en-US', 'print.pagesUnit', { count: 1 });
  const multiPageEn = translateForLocale('en-US', 'print.pagesUnit', { count: 3 });
  assert.equal(singlePageEn, '1 page');
  assert.equal(multiPageEn, '3 pages');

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

  console.log('✅ Core algorithm verification passed (filename template, ink-aware CCA, print layout, choice anti-split, i18n ICU plural).');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

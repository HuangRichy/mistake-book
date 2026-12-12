#!/usr/bin/env node
/**
 * 校验 src/i18n/locales/{zh-CN,zh-HK,zh-TW,en-US}.ts 四个词典：
 * 1. key 集合完全对齐，无缺失、无多余、无重复；
 * 2. 所有文案均为非空字符串；
 * 3. `{param}` 与 `{param, plural, one {...} other {...}}` 占位符语法合法且集合在四个语言间 100% 一致；
 * 4. 透传给 Swift 原生层的 Live Activity 模板不得使用 JS 端 ICU plural 语法；
 * 5. `en-US.ts` 不得残留中文汉字或全角标点（仅允许语言自称 `locale.zhCN` / `locale.zhHK` / `locale.zhTW`）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOCALES_DIR = path.resolve(__dirname, '../src/i18n/locales');
const LOCALE_NAMES = ['zh-CN', 'zh-HK', 'zh-TW', 'en-US'];

// 允许保留中文原名的语言选项自称白名单
const EN_CJK_ALLOWLIST = new Set(['locale.zhCN', 'locale.zhHK', 'locale.zhTW']);

// 直接透传给 iOS Swift 原生侧（仅做简单 {param} 替换）的键，严禁使用 ICU plural 块
const NATIVE_PLAIN_TEMPLATE_KEYS = new Set([
  'captureStore.liveActivity.singleTitle',
  'captureStore.liveActivity.batchTitle',
  'captureStore.liveActivity.runningSingle',
  'captureStore.liveActivity.runningBatch',
  'captureStore.liveActivity.progressSummary',
  'captureStore.liveActivity.completedSummary',
  'captureStore.liveActivity.failedSummary',
  'captureStore.liveActivity.endedSummary',
  'captureStore.liveActivity.badgeCompleted',
  'captureStore.liveActivity.badgeFailed',
  'captureStore.liveActivity.badgePages',
  'captureStore.liveActivity.compactCount',
  'captureStore.liveActivity.lockScreenCount',
  'captureStore.liveActivity.expandedCount',
]);

// 检测 CJK 汉字与中文/全角标点（[\u3000-\u303F]、[\u3400-\u4DBF]、[\u4E00-\u9FFF]、[\uF900-\uFAFF]、[\uFF00-\uFFEF]）
const CJK_OR_FULLWIDTH_RE = /[\u3000-\u303F\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;

const VALID_PLURAL_SELECTORS = new Set(['zero', 'one', 'two', 'few', 'many', 'other']);

function loadLocaleObject(filePath) {
  const source = fs.readFileSync(filePath, 'utf8');
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const map = new Map();

  function visit(node) {
    if (ts.isObjectLiteralExpression(node) && node.properties.length > 50) {
      for (const prop of node.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        let key = null;
        if (ts.isStringLiteral(prop.name) || ts.isNoSubstitutionTemplateLiteral(prop.name)) {
          key = prop.name.text;
        } else if (ts.isIdentifier(prop.name)) {
          key = prop.name.text;
        }
        if (!key) continue;

        let val = null;
        if (ts.isStringLiteral(prop.initializer) || ts.isNoSubstitutionTemplateLiteral(prop.initializer)) {
          val = prop.initializer.text;
        }
        if (map.has(key)) {
          throw new Error(`Duplicate key "${key}" in ${path.basename(filePath)}`);
        }
        map.set(key, val);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return map;
}

function findMatchingBrace(input, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < input.length; i += 1) {
    if (input[i] === '{') depth += 1;
    else if (input[i] === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * 解析并校验字符串中的所有占位符与 ICU plural 块，返回排序后的参数名列表、语法错误及是否含 plural 语法。
 */
function inspectPlaceholders(str) {
  const params = new Set();
  const errors = [];
  let hasPlural = false;

  function parseSegment(segment) {
    let i = 0;
    while (i < segment.length) {
      const ch = segment[i];
      if (ch === '}') {
        errors.push(`Unmatched closing brace "}" near index ${i}`);
        i += 1;
        continue;
      }
      if (ch !== '{') {
        i += 1;
        continue;
      }

      // 允许示例文本中的双花括号插图占位符（如 {{FIG_1}}）原样通过
      if (segment[i + 1] === '{') {
        const doubleClose = segment.indexOf('}}', i + 2);
        if (doubleClose !== -1 && /^[A-Za-z0-9_-]+$/.test(segment.slice(i + 2, doubleClose))) {
          i = doubleClose + 2;
          continue;
        }
      }

      const closeIdx = findMatchingBrace(segment, i);
      if (closeIdx === -1) {
        errors.push(`Unclosed opening brace "{" near index ${i}`);
        break;
      }

      const inner = segment.slice(i + 1, closeIdx).trim();
      if (/^[a-zA-Z0-9_]+$/.test(inner)) {
        params.add(inner);
        i = closeIdx + 1;
        continue;
      }

      const pluralMatch = inner.match(/^([a-zA-Z0-9_]+)\s*,\s*plural\s*,\s*([\s\S]+)$/);
      if (pluralMatch) {
        hasPlural = true;
        params.add(pluralMatch[1]);
        const body = pluralMatch[2];
        let cursor = 0;
        let hasOther = false;
        const seenSelectors = new Set();
        while (cursor < body.length) {
          while (cursor < body.length && /\s/.test(body[cursor])) cursor += 1;
          if (cursor >= body.length) break;

          const selStart = cursor;
          while (cursor < body.length && !/\s|\{/.test(body[cursor])) cursor += 1;
          const selector = body.slice(selStart, cursor);
          if (!selector || (!VALID_PLURAL_SELECTORS.has(selector) && !/^=\d+$/.test(selector))) {
            errors.push(`Invalid plural selector "${selector}"`);
            break;
          }
          if (seenSelectors.has(selector)) {
            errors.push(`Duplicate plural selector "${selector}" in "${pluralMatch[1]}" block`);
          }
          seenSelectors.add(selector);
          if (selector === 'other') hasOther = true;

          while (cursor < body.length && /\s/.test(body[cursor])) cursor += 1;
          if (cursor >= body.length || body[cursor] !== '{') {
            errors.push(`Missing "{" after plural selector "${selector}"`);
            break;
          }
          const branchClose = findMatchingBrace(body, cursor);
          if (branchClose === -1) {
            errors.push(`Unclosed plural branch "${selector}"`);
            break;
          }
          const branchContent = body.slice(cursor + 1, branchClose);
          parseSegment(branchContent);
          cursor = branchClose + 1;
        }
        if (!hasOther) {
          errors.push(`Plural block for "${pluralMatch[1]}" is missing required "other {...}" branch`);
        }
        i = closeIdx + 1;
        continue;
      }

      errors.push(`Malformed placeholder expression "{${inner}}"`);
      i = closeIdx + 1;
    }
  }

  parseSegment(str);
  return {
    placeholders: Array.from(params).sort(),
    errors,
    hasPlural,
  };
}

const dicts = {};
for (const name of LOCALE_NAMES) {
  const fullPath = path.join(LOCALES_DIR, `${name}.ts`);
  if (!fs.existsSync(fullPath)) {
    console.error(`❌ Missing locale file: ${fullPath}`);
    process.exit(1);
  }
  dicts[name] = loadLocaleObject(fullPath);
}

const baseName = 'zh-CN';
const baseMap = dicts[baseName];
const baseKeys = Array.from(baseMap.keys());

let hasError = false;
let pluralKeyCount = 0;

if (baseKeys.length === 0) {
  console.error(`❌ Failed to parse keys from ${baseName}.ts`);
  process.exit(1);
}

const basePlaceholderMap = new Map();
for (const [k, v] of baseMap.entries()) {
  if (typeof v !== 'string' || v.trim().length === 0) continue;
  const info = inspectPlaceholders(v);
  basePlaceholderMap.set(k, info);
}

for (const name of LOCALE_NAMES) {
  const currentMap = dicts[name];
  const currentKeys = new Set(currentMap.keys());
  const missing = baseKeys.filter((k) => !currentKeys.has(k));
  const extra = Array.from(currentKeys).filter((k) => !baseMap.has(k));

  if (missing.length > 0) {
    hasError = true;
    console.error(`❌ [${name}] Missing ${missing.length} key(s): ${missing.slice(0, 10).join(', ')}`);
  }
  if (extra.length > 0) {
    hasError = true;
    console.error(`❌ [${name}] Extra ${extra.length} key(s): ${extra.slice(0, 10).join(', ')}`);
  }

  for (const [k, v] of currentMap.entries()) {
    if (typeof v !== 'string' || v.trim().length === 0) {
      hasError = true;
      console.error(`❌ [${name}] Empty or non-string value for key "${k}"`);
      continue;
    }

    const curInfo = inspectPlaceholders(v);
    if (curInfo.errors.length > 0) {
      hasError = true;
      console.error(`❌ [${name}] Invalid placeholder syntax in "${k}": ${curInfo.errors.join('; ')}`);
    }

    if (curInfo.hasPlural) {
      if (name === 'en-US') pluralKeyCount += 1;
      if (NATIVE_PLAIN_TEMPLATE_KEYS.has(k)) {
        hasError = true;
        console.error(
          `❌ [${name}] Key "${k}" is forwarded directly to Swift native Live Activity and must not use ICU plural syntax.`,
        );
      }
    }

    if (name !== baseName && basePlaceholderMap.has(k)) {
      const basePh = basePlaceholderMap.get(k).placeholders;
      const curPh = curInfo.placeholders;
      if (basePh.join(',') !== curPh.join(',')) {
        hasError = true;
        console.error(
          `❌ [${name}] Placeholder mismatch for "${k}": expected {${basePh.join(', ')}} got {${curPh.join(', ')}}`,
        );
      }
    }

    if (name === 'en-US' && !EN_CJK_ALLOWLIST.has(k)) {
      const cjkMatch = v.match(CJK_OR_FULLWIDTH_RE);
      if (cjkMatch) {
        hasError = true;
        console.error(
          `❌ [en-US] Residual CJK / full-width character "${cjkMatch[0]}" found in "${k}": ${v}`,
        );
      }
    }
  }
}

if (hasError) {
  process.exit(1);
}

console.log(
  `✅ i18n verification passed: ${LOCALES_DIR} (${LOCALE_NAMES.join(', ')}) — ${baseKeys.length} keys 100% aligned, 0 missing, 0 placeholder mismatches, 0 residual CJK in en-US (${pluralKeyCount} en-US pluralized keys).`,
);

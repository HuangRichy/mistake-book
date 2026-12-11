#!/usr/bin/env node
/**
 * 校验 src/i18n/locales/{zh-CN,zh-HK,zh-TW,en-US}.ts 四个词典：
 * 1. key 集合完全对齐，无缺失、无多余；
 * 2. 所有文案均为非空字符串；
 * 3. `{param}` 插值占位符集合在四个语言间 100% 一致。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOCALES_DIR = path.resolve(__dirname, '../src/i18n/locales');
const LOCALE_NAMES = ['zh-CN', 'zh-HK', 'zh-TW', 'en-US'];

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

function extractPlaceholders(str) {
  const set = new Set();
  const re = /\{([a-zA-Z0-9_]+)\}/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    set.add(m[1]);
  }
  return Array.from(set).sort();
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

if (baseKeys.length === 0) {
  console.error(`❌ Failed to parse keys from ${baseName}.ts`);
  process.exit(1);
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
    if (name !== baseName && baseMap.has(k)) {
      const basePh = extractPlaceholders(baseMap.get(k));
      const curPh = extractPlaceholders(v);
      if (basePh.join(',') !== curPh.join(',')) {
        hasError = true;
        console.error(
          `❌ [${name}] Placeholder mismatch for "${k}": expected {${basePh.join(', ')}} got {${curPh.join(', ')}}`,
        );
      }
    }
  }
}

if (hasError) {
  process.exit(1);
}

console.log(
  `✅ i18n verification passed: ${LOCALES_DIR} (${LOCALE_NAMES.join(', ')}) — ${baseKeys.length} keys 100% aligned, 0 missing, 0 placeholder mismatches.`,
);

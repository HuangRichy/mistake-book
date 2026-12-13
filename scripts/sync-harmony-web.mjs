import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const distDir = resolve(repoRoot, 'dist');
const targetDir = resolve(
  repoRoot,
  'harmony',
  'entry',
  'src',
  'main',
  'resources',
  'rawfile',
  'web',
);

if (!existsSync(distDir) || !existsSync(resolve(distDir, 'index.html'))) {
  console.error('[harmony:sync] 未找到有效的 dist/index.html，请先执行 npm run build');
  process.exit(1);
}

// 1. 同步 package.json 版本号到鸿蒙 app.json5 与 entry/oh-package.json5
const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'));
const versionName = String(pkg.version || '').trim().replace(/^v/i, '');
const match = versionName.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/);
if (!match) {
  throw new Error(`[harmony:sync] 无效的语义化版本号: "${versionName}"`);
}
const major = Number(match[1]);
const minor = Number(match[2]);
const patch = Number(match[3]);
const preRelease = match[4] ?? '';
if (minor >= 100 || patch >= 100) {
  throw new Error(
    `[harmony:sync] 版本号次版本或修订号超出 versionCode 编码上限 (< 100): "${versionName}"`,
  );
}
const baseVersionCode = major * 1000000 + minor * 10000 + patch * 100;
let versionCode = baseVersionCode;
if (preRelease) {
  const numMatch = preRelease.match(/(\d+)(?!.*\d)/);
  const preNum = numMatch ? Math.min(99, Math.max(1, Number(numMatch[1]))) : 1;
  versionCode = Math.max(1, baseVersionCode - 100 + preNum);
}
if (!Number.isSafeInteger(versionCode) || versionCode <= 0) {
  throw new Error(`[harmony:sync] 生成了非法的 versionCode: ${versionCode}`);
}
// 鸿蒙 AppScope/app.json5 规范要求 versionName 为纯数字点分格式（前端完整版本号由 Vite __APP_VERSION__ 提供）
const harmonyAppVersionName = `${major}.${minor}.${patch}`;

const appJsonPath = resolve(repoRoot, 'harmony', 'AppScope', 'app.json5');
if (existsSync(appJsonPath)) {
  let appJson = readFileSync(appJsonPath, 'utf8');
  appJson = appJson
    .replace(/"versionCode"\s*:\s*\d+/, `"versionCode": ${versionCode}`)
    .replace(/"versionName"\s*:\s*"[^"]+"/, `"versionName": "${harmonyAppVersionName}"`);
  writeFileSync(appJsonPath, appJson, 'utf8');
}

const entryOhPkgPath = resolve(repoRoot, 'harmony', 'entry', 'oh-package.json5');
if (existsSync(entryOhPkgPath)) {
  let entryPkg = readFileSync(entryOhPkgPath, 'utf8');
  entryPkg = entryPkg.replace(/"version"\s*:\s*"[^"]+"/, `"version": "${versionName}"`);
  writeFileSync(entryOhPkgPath, entryPkg, 'utf8');
}

// 2. 清空并同步 Vite 离线产物到 rawfile/web/（过滤 sourcemap 与隐藏文件）
rmSync(targetDir, { recursive: true, force: true });
mkdirSync(targetDir, { recursive: true });
cpSync(distDir, targetDir, {
  recursive: true,
  filter: (src) => {
    if (src === distDir) return true;
    const name = basename(src);
    if (name.startsWith('.')) return false;
    if (name.endsWith('.map')) return false;
    return true;
  },
});

console.log(
  `[harmony:sync] 已同步版本 ${versionName} (${versionCode}) 及 dist/ -> ${targetDir}`,
);

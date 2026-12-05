import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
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

if (!existsSync(distDir)) {
  console.error('[harmony:sync] 未找到 dist/ 目录，请先执行 npm run build');
  process.exit(1);
}

// 1. 同步 package.json 版本号到鸿蒙 app.json5 与 entry/oh-package.json5
const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'));
const versionName = String(pkg.version || '0.3.0').trim();
const match = versionName.match(/^(\d+)\.(\d+)\.(\d+)/);
const versionCode = match
  ? Number(match[1]) * 1000000 + Number(match[2]) * 10000 + Number(match[3]) * 100
  : 30000;

const appJsonPath = resolve(repoRoot, 'harmony', 'AppScope', 'app.json5');
if (existsSync(appJsonPath)) {
  let appJson = readFileSync(appJsonPath, 'utf8');
  appJson = appJson
    .replace(/"versionCode"\s*:\s*\d+/, `"versionCode": ${versionCode}`)
    .replace(/"versionName"\s*:\s*"[^"]+"/, `"versionName": "${versionName}"`);
  writeFileSync(appJsonPath, appJson, 'utf8');
}

const entryOhPkgPath = resolve(repoRoot, 'harmony', 'entry', 'oh-package.json5');
if (existsSync(entryOhPkgPath)) {
  let entryPkg = readFileSync(entryOhPkgPath, 'utf8');
  entryPkg = entryPkg.replace(/"version"\s*:\s*"[^"]+"/, `"version": "${versionName}"`);
  writeFileSync(entryOhPkgPath, entryPkg, 'utf8');
}

// 2. 清空并同步 Vite 离线产物到 rawfile/web/
rmSync(targetDir, { recursive: true, force: true });
mkdirSync(targetDir, { recursive: true });
cpSync(distDir, targetDir, { recursive: true });

console.log(
  `[harmony:sync] 已同步版本 ${versionName} (${versionCode}) 及 dist/ -> ${targetDir}`,
);

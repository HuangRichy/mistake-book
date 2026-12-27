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

import { computePlatformVersionCode } from './version-code.mjs';

export { computePlatformVersionCode };

function runSyncHarmonyWeb() {
  if (!existsSync(distDir) || !existsSync(resolve(distDir, 'index.html'))) {
    console.error('[harmony:sync] 未找到有效的 dist/index.html，请先执行 npm run build');
    process.exit(1);
  }

  // 1. 同步 package.json 版本号到鸿蒙 app.json5 与 entry/oh-package.json5
  const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'));
  const { versionName, harmonyAppVersionName, versionCode } = computePlatformVersionCode(
    pkg.version,
  );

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
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runSyncHarmonyWeb();
}

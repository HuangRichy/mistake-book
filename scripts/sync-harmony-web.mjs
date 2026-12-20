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

/**
 * 跨端统一分阶段单调 versionCode 编码（与 iOS/Android CI 严格对齐）：
 * - minor < 100, patch < 100，baseCode = major * 1_000_000 + minor * 10_000 + patch * 100
 * - 正式版：baseCode（0.3.6 -> 30600, 0.4.0 -> 40000）
 * - 预发布：baseCode - 100 + stageOffset
 *   - snapshot（含未知默认）：1..39（snapshot.1 = 39901, snapshot.2 = 39902）
 *   - alpha：40..59（alpha.1 = 39940）
 *   - beta：60..79（beta.1 = 39960）
 *   - rc：80..99（rc.1 = 39980, rc.20 = 39999）
 * - 序号越界（< 1 或超出阶段槽位）直接抛错，严禁截断导致版本倒退或撞号
 */
export function computePlatformVersionCode(rawVersion) {
  const versionName = String(rawVersion || '').trim().replace(/^v/i, '');
  const match = versionName.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/);
  if (!match) {
    throw new Error(`[versionCode] 无效的语义化版本号: "${versionName}"`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const preRelease = match[4] ?? '';
  if (minor >= 100 || patch >= 100) {
    throw new Error(
      `[versionCode] 版本号次版本或修订号超出 versionCode 编码上限 (< 100): "${versionName}"`,
    );
  }
  const baseVersionCode = major * 1000000 + minor * 10000 + patch * 100;
  let versionCode = baseVersionCode;
  if (preRelease) {
    const stage = preRelease.split('.')[0].toLowerCase().replace(/\d+$/, '');
    const numMatch = preRelease.match(/(\d+)(?!.*\d)/);
    const seq = numMatch ? Number(numMatch[1]) : 1;
    let baseOffset = 0;
    let maxSeq = 39;
    if (stage === 'alpha') {
      baseOffset = 39;
      maxSeq = 20;
    } else if (stage === 'beta') {
      baseOffset = 59;
      maxSeq = 20;
    } else if (stage === 'rc') {
      baseOffset = 79;
      maxSeq = 20;
    }
    if (!Number.isInteger(seq) || seq < 1 || seq > maxSeq) {
      throw new Error(
        `[versionCode] 预发布阶段 "${stage || 'snapshot'}" 序号越界（允许 1..${maxSeq}，实际 ${seq}）: "${versionName}"`,
      );
    }
    versionCode = baseVersionCode - 100 + baseOffset + seq;
  }
  if (!Number.isSafeInteger(versionCode) || versionCode <= 0) {
    throw new Error(`[versionCode] 生成了非法的 versionCode: ${versionCode} ("${versionName}")`);
  }
  return {
    versionName,
    harmonyAppVersionName: `${major}.${minor}.${patch}`,
    versionCode,
  };
}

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

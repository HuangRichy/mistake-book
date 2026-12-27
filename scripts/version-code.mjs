import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

/**
 * 跨端统一分阶段单调 versionCode 编码（Android / iOS / HarmonyOS 单一事实源）：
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

function runCli() {
  const args = process.argv.slice(2);
  let format = 'json';
  let rawVersion;

  for (const arg of args) {
    if (arg.startsWith('--format=')) {
      format = arg.slice('--format='.length).trim().toLowerCase();
    } else if (arg.startsWith('-')) {
      throw new Error(`[versionCode] 未知参数: "${arg}"`);
    } else if (rawVersion === undefined) {
      rawVersion = arg;
    } else {
      throw new Error(`[versionCode] 多余的位置参数: "${arg}"`);
    }
  }

  if (rawVersion === undefined) {
    const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'));
    rawVersion = pkg.version;
  }

  const result = computePlatformVersionCode(rawVersion);
  if (format === 'json') {
    console.log(JSON.stringify(result));
  } else if (format === 'android') {
    console.log(String(result.versionCode));
  } else if (format === 'ios') {
    console.log(`${result.harmonyAppVersionName} ${result.versionCode}`);
  } else {
    throw new Error(`[versionCode] 不支持的输出格式: "${format}"（可选 json|android|ios）`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    runCli();
  } catch (err) {
    console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

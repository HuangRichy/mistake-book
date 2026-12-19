#!/usr/bin/env node
/**
 * 云端同步引擎纯内存 Mock 集成测试：
 * 1. 首次同步（上传全部图片与 manifest，载荷绝不含 API Key / 密码 / 凭据）
 * 2. 增量同步（双向 LWW 合并，仅传输缺失图片）
 * 3. 软删除跨设备传播
 * 4. 双设备并发修改不同题目的 ETag / 412 冲突重试最终一致，以及持续冲突超过 3 次明确抛出 SyncConflictError
 * 5. 首轮图片上传失败重传（进入第二轮补传队列恢复 success）与永久失败判定（严格返回 partial 及缺失数量）
 * 6. 重复同步幂等性（零多余 manifest 推送与零多余图片传输）
 * 7. gcOrphanBlobs 并发互斥守卫与未同步/保护期内软删除题图保护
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
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mistake-book-sync-test-'));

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
  code = code.replace(/^\s*import\s+['"][^'"]+\.css['"];?\s*$/gm, '');
  const rewriteSpecifier = (spec) => {
    if (!spec.startsWith('.')) return spec;
    const resolved = resolveLocalTsFile(absEntryPath, spec);
    if (!resolved) return spec;
    const targetOut = transpileGraph(resolved);
    let rel = path.relative(path.dirname(outPath), targetOut).replace(/\\/g, '/');
    if (!rel.startsWith('.')) rel = `./${rel}`;
    return rel;
  };
  code = code.replace(
    /((?:import|export)\s+(?:[\s\S]*?\s+from\s+)?)(['"])(\.[^'"]+)\2/g,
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

function makeQuestion(id, updatedAt, opts = {}) {
  return {
    id,
    sourceBlobKey: opts.sourceBlobKey ?? `src_${id}.png`,
    renderMode: 'hybrid',
    questionBBox: [10, 10, 500, 900],
    markdownContent: opts.markdownContent ?? `Question ${id}`,
    figures: opts.figures ?? [],
    subject: opts.subject ?? '数学',
    tags: opts.tags ?? [],
    answerSpaceMm: 30,
    createdAt: opts.createdAt ?? updatedAt,
    updatedAt,
    ...(opts.deleted ? { deleted: true } : {}),
  };
}

class MemoryLocalStore {
  constructor(questions = [], folders = [], blobs = {}, gcHooks = null) {
    this.questions = new Map(questions.map((q) => [q.id, structuredClone(q)]));
    this.folders = new Map(folders.map((f) => [f.id, structuredClone(f)]));
    this.blobs = new Map(Object.entries(blobs));
    this.gcHooks = gcHooks;
    this.gcSuspendedDuringSync = false;
  }
  async getQuestions() {
    return Array.from(this.questions.values()).map((q) => structuredClone(q));
  }
  async getFolders() {
    return Array.from(this.folders.values()).map((f) => structuredClone(f));
  }
  async listBlobKeys() {
    return Array.from(this.blobs.keys());
  }
  async getBlob(key) {
    return this.blobs.get(key);
  }
  async saveBlob(key, blob) {
    this.blobs.set(key, blob);
  }
  async applyUpdates(questionCandidates, folderCandidates) {
    let appliedQuestions = 0;
    let appliedFolders = 0;
    for (const f of folderCandidates) {
      const cur = this.folders.get(f.id);
      if (!cur || f.updatedAt > cur.updatedAt || (f.updatedAt === cur.updatedAt && !cur.deleted && f.deleted)) {
        this.folders.set(f.id, structuredClone(f));
        appliedFolders += 1;
      }
    }
    for (const q of questionCandidates) {
      const cur = this.questions.get(q.id);
      if (!cur || q.updatedAt > cur.updatedAt || (q.updatedAt === cur.updatedAt && !cur.deleted && q.deleted)) {
        this.questions.set(q.id, structuredClone(q));
        appliedQuestions += 1;
      }
    }
    return { appliedQuestions, appliedFolders };
  }
  async withGcSuspended(fn) {
    if (!this.gcHooks) return fn();
    return this.gcHooks.withBlobGcSuspended(async () => {
      this.gcSuspendedDuringSync = this.gcHooks.isBlobGcSuspended();
      return fn();
    });
  }
}

class MockRemoteProvider {
  constructor(SyncConflictError) {
    this.id = 'mock-remote';
    this.SyncConflictError = SyncConflictError;
    this.manifest = null;
    this.etagCounter = 0;
    this.etag = null;
    this.blobs = new Map();
    this.pushCount = 0;
    this.uploadAttempts = new Map();
    this.downloadAttempts = new Map();
    this.onBeforePush = null;
    this.onUploadBlob = null;
    this.onDownloadBlob = null;
  }
  async testConnection() {
    return { ok: true, message: 'ok' };
  }
  async pullManifestWithMeta() {
    if (!this.manifest) return null;
    return {
      manifest: structuredClone(this.manifest),
      etag: this.etag,
      revision: this.manifest.revision ?? 0,
    };
  }
  async pullManifest() {
    return this.manifest ? structuredClone(this.manifest) : null;
  }
  async pushManifest(manifest, options) {
    this.pushCount += 1;
    if (this.onBeforePush) {
      await this.onBeforePush(this, manifest, options);
    }
    if (options?.createOnly && this.manifest) {
      throw new this.SyncConflictError('mock createOnly conflict');
    }
    if (this.manifest && options?.expectedEtag && options.expectedEtag !== this.etag) {
      throw new this.SyncConflictError('mock ETag mismatch (412)');
    }
    this.manifest = structuredClone(manifest);
    this.etagCounter += 1;
    this.etag = `"etag-${this.etagCounter}"`;
    return { etag: this.etag };
  }
  async listRemoteBlobs() {
    return new Set(this.blobs.keys());
  }
  async uploadBlob(key, blob) {
    const attempt = (this.uploadAttempts.get(key) ?? 0) + 1;
    this.uploadAttempts.set(key, attempt);
    if (this.onUploadBlob) {
      await this.onUploadBlob(key, attempt);
    }
    this.blobs.set(key, blob);
  }
  async downloadBlob(key) {
    const attempt = (this.downloadAttempts.get(key) ?? 0) + 1;
    this.downloadAttempts.set(key, attempt);
    if (this.onDownloadBlob) {
      await this.onDownloadBlob(key, attempt);
    }
    return this.blobs.get(key) ?? null;
  }
}

try {
  const syncMod = await loadTsModule('src/services/sync/syncEngine.ts');
  const dbMod = await loadTsModule('src/db/index.ts');
  const { runIncrementalSyncWithStore, SyncConflictError } = syncMod;
  const {
    withBlobGcSuspended,
    isBlobGcSuspended,
    gcOrphanBlobs,
    collectProtectedBlobKeysForGc,
  } = dbMod;

  const opts = { retryBaseDelayMs: 0, maxConflictRetries: 3, maxBlobRetries: 2 };
  const fakeImg = (tag) => new Blob([`img-${tag}`], { type: 'image/png' });

  // 1. 首次同步 & 载荷零凭据检查
  {
    const remote = new MockRemoteProvider(SyncConflictError);
    const local = new MemoryLocalStore(
      [makeQuestion('q1', 1000, { sourceBlobKey: 'src_q1.png' })],
      [{ id: 'f1', name: '高一数学', createdAt: 900, updatedAt: 900 }],
      { 'src_q1.png': fakeImg('q1') },
      { withBlobGcSuspended, isBlobGcSuspended },
    );
    const res = await runIncrementalSyncWithStore(remote, local, undefined, opts);
    assert.equal(res.status, 'success');
    assert.equal(res.uploadedBlobs, 1);
    assert.equal(res.downloadedBlobs, 0);
    assert.equal(remote.manifest.revision, 1);
    assert.equal(local.gcSuspendedDuringSync, true, '同步执行期间 GC 必须处于挂起互斥状态');
    const serialized = JSON.stringify(remote.manifest);
    assert.ok(!serialized.includes('apiKey') && !serialized.includes('password') && !serialized.includes('anonKey'));
  }

  // 2. 增量同步 & 6. 重复同步幂等性
  {
    const remote = new MockRemoteProvider(SyncConflictError);
    const devA = new MemoryLocalStore(
      [makeQuestion('q1', 1000, { sourceBlobKey: 'src_q1.png' })],
      [],
      { 'src_q1.png': fakeImg('q1') },
    );
    await runIncrementalSyncWithStore(remote, devA, undefined, opts);

    const devB = new MemoryLocalStore(
      [makeQuestion('q2', 1100, { sourceBlobKey: 'src_q2.png' })],
      [],
      { 'src_q2.png': fakeImg('q2') },
    );
    const resB = await runIncrementalSyncWithStore(remote, devB, undefined, opts);
    assert.equal(resB.status, 'success');
    assert.equal(resB.downloadedBlobs, 1, '设备 B 仅应下载缺失的 q1 图片');
    assert.equal(resB.uploadedBlobs, 1, '设备 B 仅应上传新增的 q2 图片');
    assert.equal(resB.activeQuestions, 2);

    const pushesBefore = remote.pushCount;
    const resIdempotent = await runIncrementalSyncWithStore(remote, devB, undefined, opts);
    assert.equal(resIdempotent.status, 'success');
    assert.equal(resIdempotent.uploadedBlobs, 0);
    assert.equal(resIdempotent.downloadedBlobs, 0);
    assert.equal(remote.pushCount, pushesBefore, '重复同步应保持幂等，不重复推送 manifest');
  }

  // 3. 软删除跨设备传播
  {
    const remote = new MockRemoteProvider(SyncConflictError);
    const devA = new MemoryLocalStore(
      [makeQuestion('q1', 1000, { sourceBlobKey: 'src_q1.png' })],
      [],
      { 'src_q1.png': fakeImg('q1') },
    );
    await runIncrementalSyncWithStore(remote, devA, undefined, opts);
    const devB = new MemoryLocalStore([], [], {});
    await runIncrementalSyncWithStore(remote, devB, undefined, opts);

    // 设备 A 软删除 q1
    devA.questions.set('q1', makeQuestion('q1', 2000, { sourceBlobKey: 'src_q1.png', deleted: true }));
    await runIncrementalSyncWithStore(remote, devA, undefined, opts);

    const resB = await runIncrementalSyncWithStore(remote, devB, undefined, opts);
    assert.equal(resB.status, 'success');
    assert.equal(devB.questions.get('q1').deleted, true, '软删除墓碑必须传播至设备 B');
    assert.equal(resB.activeQuestions, 0);
  }

  // 4. 双设备并发修改不同题目 -> 412 冲突重试最终一致 + 持续冲突明确抛错
  {
    const remote = new MockRemoteProvider(SyncConflictError);
    const seed = makeQuestion('q1', 1000, { sourceBlobKey: 'src_q1.png' });
    remote.manifest = { version: 1, updatedAt: 1000, revision: 1, questions: [seed], folders: [] };
    remote.etag = '"etag-seed"';
    remote.blobs.set('src_q1.png', fakeImg('q1'));

    let injectedConflict = false;
    remote.onBeforePush = async (srv) => {
      if (!injectedConflict) {
        injectedConflict = true;
        // 模拟另一台设备在推送瞬间先写入了新题 q_other
        const other = makeQuestion('q_other', 1500, { sourceBlobKey: 'src_other.png' });
        srv.manifest = {
          version: 1,
          updatedAt: 1500,
          revision: 2,
          questions: [seed, other],
          folders: [],
        };
        srv.etag = '"etag-concurrent"';
        srv.blobs.set('src_other.png', fakeImg('other'));
      }
    };

    const devA = new MemoryLocalStore(
      [seed, makeQuestion('q_local', 1600, { sourceBlobKey: 'src_local.png' })],
      [],
      { 'src_q1.png': fakeImg('q1'), 'src_local.png': fakeImg('local') },
    );
    const res = await runIncrementalSyncWithStore(remote, devA, undefined, opts);
    assert.equal(res.status, 'success');
    assert.equal(remote.pushCount, 2, '遇到 412 冲突后应重新拉取合并并重试成功');
    const finalIds = new Set(remote.manifest.questions.map((q) => q.id));
    assert.ok(finalIds.has('q1') && finalIds.has('q_other') && finalIds.has('q_local'), '并发修改双方题目均须保留');
    assert.ok(devA.blobs.has('src_other.png'), '冲突重试期间发现的远端新增图片也应补下');

    // 持续冲突超过 maxConflictRetries 应明确抛 SyncConflictError
    remote.onBeforePush = async () => {
      throw new SyncConflictError('persistent 412');
    };
    devA.questions.set('q_local2', makeQuestion('q_local2', 2000, { sourceBlobKey: 'src_local2.png' }));
    devA.blobs.set('src_local2.png', fakeImg('local2'));
    await assert.rejects(
      () => runIncrementalSyncWithStore(remote, devA, undefined, opts),
      (err) => err instanceof SyncConflictError && err.status === 412,
      '持续冲突超过 3 次必须抛出 SyncConflictError 而非静默覆盖或误报成功',
    );
  }

  // 5. 首轮图片上传失败 -> 二次补传恢复 success；永久失败 -> 严格判定 partial
  {
    const remote = new MockRemoteProvider(SyncConflictError);
    let failRound1 = true;
    remote.onUploadBlob = async (key, attempt) => {
      // 前 3 次（第 1 轮首次 + 2 次退避重试）全部失败，第 4 次（第二轮 extraKeysToUpload 补传）成功
      if (key === 'src_retry.png' && failRound1 && attempt <= 3) {
        throw new Error('simulated transient upload failure');
      }
      if (key === 'src_retry.png' && attempt >= 4) {
        failRound1 = false;
      }
    };
    const local = new MemoryLocalStore(
      [makeQuestion('qr', 1000, { sourceBlobKey: 'src_retry.png' })],
      [],
      { 'src_retry.png': fakeImg('retry') },
    );
    const resRecovered = await runIncrementalSyncWithStore(remote, local, undefined, opts);
    assert.equal(resRecovered.status, 'success', '首轮失败图片在二轮补传成功后应返回 success');
    assert.equal(resRecovered.failedUploadBlobs.length, 0);
    assert.ok(remote.blobs.has('src_retry.png'));

    // 永久上传失败场景 -> 必须返回 partial
    const remotePerm = new MockRemoteProvider(SyncConflictError);
    remotePerm.onUploadBlob = async () => {
      throw new Error('permanent storage failure');
    };
    const resPartial = await runIncrementalSyncWithStore(remotePerm, local, undefined, opts);
    assert.equal(resPartial.status, 'partial', '存在未成功上传的图片绝不能误报 success');
    assert.deepEqual(resPartial.failedUploadBlobs, ['src_retry.png']);
  }

  // 7. gcOrphanBlobs 并发互斥守卫 + 未同步/保护期内软删除题图保护
  {
    const skipped = await withBlobGcSuspended(async () => gcOrphanBlobs());
    assert.equal(skipped.skippedBecauseBusy, true, '同步/备份期间调用 gcOrphanBlobs 必须安全跳过');
    assert.equal(skipped.deletedCount, 0);

    const now = 10_000_000_000;
    const protectedKeys = collectProtectedBlobKeysForGc(
      [
        makeQuestion('active', now - 1000, { sourceBlobKey: 'k_active.png' }),
        // 未同步的软删除（即使超过保护期）必须保护
        makeQuestion('del_unsynced', now - 10 * 86_400_000, {
          sourceBlobKey: 'k_unsynced_del.png',
          deleted: true,
        }),
        // 已同步但仍在 24h 保护期内的软删除必须保护
        makeQuestion('del_grace', now - 3600_000, {
          sourceBlobKey: 'k_grace_del.png',
          deleted: true,
        }),
        // 已同步且超出保护期的软删除允许回收
        makeQuestion('del_expired', now - 3 * 86_400_000, {
          sourceBlobKey: 'k_expired_del.png',
          deleted: true,
        }),
      ],
      { now, gracePeriodMs: 24 * 3600_000, lastSyncAt: now - 2 * 86_400_000 },
    );
    // 注意：del_unsynced updatedAt < lastSyncAt，此处改为 updatedAt > lastSyncAt 验证未同步保护
    const protectedKeys2 = collectProtectedBlobKeysForGc(
      [
        makeQuestion('active', now - 1000, { sourceBlobKey: 'k_active.png' }),
        makeQuestion('del_unsynced', now - 30 * 3600_000, {
          sourceBlobKey: 'k_unsynced_del.png',
          deleted: true,
        }),
        makeQuestion('del_grace', now - 3600_000, {
          sourceBlobKey: 'k_grace_del.png',
          deleted: true,
        }),
        makeQuestion('del_expired', now - 5 * 86_400_000, {
          sourceBlobKey: 'k_expired_del.png',
          deleted: true,
        }),
      ],
      { now, gracePeriodMs: 24 * 3600_000, lastSyncAt: now - 2 * 86_400_000 },
    );
    assert.ok(protectedKeys2.has('k_active.png'));
    assert.ok(protectedKeys2.has('k_unsynced_del.png'), '未同步软删除题图必须受保护');
    assert.ok(protectedKeys2.has('k_grace_del.png'), '保护期内软删除题图必须受保护');
    assert.ok(!protectedKeys2.has('k_expired_del.png'), '已同步且超保护期软删除题图应允许清理');
    assert.ok(protectedKeys.has('k_active.png'));
  }

  console.log(
    '✅ Sync engine mock integration tests passed (first sync/zero secrets, incremental sync & idempotency, soft-delete propagation, 412 conflict retry & exhaustion, round-1 failed upload retry & partial status, GC mutex guard & soft-delete protection).',
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

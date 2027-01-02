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
    if (!rel.startsWith('.')) rel = `./${rel}`;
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
    ...(opts.userNote !== undefined ? { userNote: opts.userNote } : {}),
    ...(opts.aiAnalysis !== undefined ? { aiAnalysis: opts.aiAnalysis } : {}),
    ...(opts.folderId !== undefined ? { folderId: opts.folderId } : {}),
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
      if (
        !cur ||
        f.updatedAt > cur.updatedAt ||
        (f.updatedAt === cur.updatedAt && !cur.deleted && f.deleted) ||
        (f.updatedAt === cur.updatedAt &&
          !cur.deleted &&
          !f.deleted &&
          this.canonicalFolderFp &&
          this.canonicalFolderFp(f) > this.canonicalFolderFp(cur))
      ) {
        this.folders.set(f.id, structuredClone(f));
        appliedFolders += 1;
      }
    }
    for (const q of questionCandidates) {
      const cur = this.questions.get(q.id);
      if (
        !cur ||
        q.updatedAt > cur.updatedAt ||
        (q.updatedAt === cur.updatedAt && !cur.deleted && q.deleted) ||
        (q.updatedAt === cur.updatedAt &&
          !cur.deleted &&
          !q.deleted &&
          this.canonicalQuestionFp &&
          this.canonicalQuestionFp(q) > this.canonicalQuestionFp(cur))
      ) {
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
  const zipMod = await loadTsModule('src/services/sync/zipBackup.ts');
  const dbMod = await loadTsModule('src/db/index.ts');
  const { default: JSZip } = await import(pathToFileURL(path.join(rootDir, 'node_modules/jszip/lib/index.js')).href);
  const {
    runIncrementalSyncWithStore,
    SyncConflictError,
    mergeQuestionLists,
    mergeFolderLists,
    canonicalQuestionFingerprint,
    canonicalFolderFingerprint,
    validateImageBlobBytes,
    computeSha256Hex,
  } = syncMod;
  const webdavMod = await loadTsModule('src/services/sync/webdavAdapter.ts');
  const { isAllowedWebDavUrl } = webdavMod;
  const {
    importBackupZipWithStore,
    validateBackupQuestion,
    readZipEntryBounded,
    MAX_ZIP_ENTRIES,
    MAX_ZIP_ARCHIVE_BYTES,
    MAX_MANIFEST_BYTES,
    MAX_SINGLE_BLOB_BYTES,
    MAX_TOTAL_UNCOMPRESSED_BYTES,
  } = zipMod;
  const {
    withBlobGcSuspended,
    isBlobGcSuspended,
    gcOrphanBlobs,
    collectProtectedBlobKeysForGc,
    isBlobWithinNewGracePeriod,
    DEFAULT_NEW_BLOB_GRACE_MS,
  } = dbMod;

  const opts = { retryBaseDelayMs: 0, maxConflictRetries: 3, maxBlobRetries: 2 };
  const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const fakeImg = (tag) => {
    const body = new TextEncoder().encode(`img-${tag}`);
    const out = new Uint8Array(PNG_SIG.length + body.length);
    out.set(PNG_SIG, 0);
    out.set(body, PNG_SIG.length);
    return new Blob([out], { type: 'image/png' });
  };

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
    assert.equal(
      remotePerm.manifest?.questions?.some((q) => q.sourceBlobKey === 'src_retry.png') ?? false,
      false,
      '上传失败的图片绝不能被写入远端 manifest 造成悬空引用',
    );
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

  // 8. ZIP 导入缺失 / 0 字节图片预检阻断、本地已有图无感通过与用户确认后部分恢复
  {
    const makeMemoryZipStore = (questions = [], folders = [], blobs = {}, hooks = {}) => {
      const qMap = new Map(questions.map((q) => [q.id, structuredClone(q)]));
      const fMap = new Map(folders.map((f) => [f.id, structuredClone(f)]));
      const bMap = new Map(Object.entries(blobs));
      return {
        qMap,
        fMap,
        bMap,
        async getQuestions() {
          const list = Array.from(qMap.values()).map((q) => structuredClone(q));
          if (hooks.onAfterSnapshot) await hooks.onAfterSnapshot(this);
          return list;
        },
        async getFolders() {
          return Array.from(fMap.values()).map((f) => structuredClone(f));
        },
        async getBlob(key) {
          return bMap.get(key);
        },
        async runRestoreTransaction(fn) {
          if (hooks.onBeforeTx) await hooks.onBeforeTx(this);
          return fn({
            getQuestions: async () => Array.from(qMap.values()).map((q) => structuredClone(q)),
            getFolders: async () => Array.from(fMap.values()).map((f) => structuredClone(f)),
            getBlob: async (key) => bMap.get(key),
            saveBlob: async (key, blob) => {
              bMap.set(key, blob);
            },
            putFolders: async (list) => {
              for (const item of list) fMap.set(item.id, structuredClone(item));
            },
            putQuestions: async (list) => {
              for (const item of list) qMap.set(item.id, structuredClone(item));
            },
          });
        },
      };
    };

    const qMissing = makeQuestion('qm_1', 2000, { sourceBlobKey: 'missing_src.png' });
    const qZero = makeQuestion('qm_2', 2000, { sourceBlobKey: 'zero_src.png' });
    const qGood = makeQuestion('qm_3', 2000, { sourceBlobKey: 'good_src.png' });
    const badZip = new JSZip();
    badZip.file('manifest.json', JSON.stringify({
      version: 1,
      updatedAt: 2000,
      questions: [qMissing, qZero, qGood],
      folders: [],
    }));
    badZip.file('blobs/zero_src.png', new Uint8Array(0));
    badZip.file('blobs/good_src.png', new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
    const badZipBytes = await badZip.generateAsync({ type: 'uint8array' });

    // 8a. 未允许部分恢复时必须阻断并零写入，且准确列出受影响题号与缺失/0 字节图片
    const emptyStore = makeMemoryZipStore();
    const blockedRes = await importBackupZipWithStore(badZipBytes, emptyStore);
    assert.equal(blockedRes.status, 'needs_confirmation', '存在缺失或 0 字节图片时必须暂停等待用户确认');
    assert.equal(emptyStore.qMap.size, 0, '确认前绝不能向本地写入任何题目');
    assert.equal(emptyStore.bMap.size, 0, '确认前绝不能向本地写入任何图片');
    assert.equal(blockedRes.preflight.affectedQuestions.length, 2);
    assert.deepEqual(
      blockedRes.preflight.affectedQuestions.map((x) => x.questionIndex),
      [1, 2],
    );
    assert.deepEqual(blockedRes.preflight.missingBlobKeys, ['missing_src.png']);
    assert.deepEqual(blockedRes.preflight.zeroByteBlobKeys, ['zero_src.png']);

    // 8b. 本地已存在有效 blob 时自动排除缺图告警并无感完整恢复
    const storeWithLocal = makeMemoryZipStore([], [], {
      'missing_src.png': fakeImg('local-ok-1'),
      'zero_src.png': fakeImg('local-ok-2'),
    });
    const okRes = await importBackupZipWithStore(badZipBytes, storeWithLocal);
    assert.equal(okRes.status, 'completed', '本地已有有效图片时应直接通过预检无感恢复');
    assert.equal(okRes.addedQuestions, 3);
    assert.equal(okRes.importedBlobs, 1);
    assert.equal(okRes.skippedBlobs, 2);
    assert.equal(okRes.missingReferencedBlobs.length, 0);

    // 8c. 用户明确确认忽略缺图继续部分恢复
    const partialStore = makeMemoryZipStore();
    const partialRes = await importBackupZipWithStore(badZipBytes, partialStore, {
      allowPartialMissingBlobs: true,
    });
    assert.equal(partialRes.status, 'completed');
    assert.equal(partialRes.addedQuestions, 3);
    assert.equal(partialRes.importedBlobs, 1);
    assert.deepEqual(partialRes.missingReferencedBlobs.sort(), ['missing_src.png', 'zero_src.png']);
  }

  // 9. ZIP 导入解压期间本地记录被更新 -> 事务内重读保护，绝不被旧快照覆盖，且统计准确
  {
    const oldQ = makeQuestion('q_race', 1000, { sourceBlobKey: 'race_old.png', userNote: '初始' });
    const backupQ = makeQuestion('q_race', 2000, { sourceBlobKey: 'race_bak.png', userNote: '旧备份' });
    const backupNew = makeQuestion('q_new', 2000, { sourceBlobKey: 'race_new.png', userNote: '新题' });
    const oldF = { id: 'f_race', name: '旧名', createdAt: 100, updatedAt: 1000 };
    const backupF = { id: 'f_race', name: '备份名', createdAt: 100, updatedAt: 2000 };

    const raceZip = new JSZip();
    raceZip.file('manifest.json', JSON.stringify({
      version: 1,
      updatedAt: 2000,
      questions: [backupQ, backupNew],
      folders: [backupF],
    }));
    raceZip.file('blobs/race_bak.png', new Uint8Array([...PNG_SIG, 1, 2, 3, 4]));
    raceZip.file('blobs/race_new.png', new Uint8Array([...PNG_SIG, 5, 6, 7, 8]));
    const raceZipBytes = await raceZip.generateAsync({ type: 'uint8array' });

    const qMap = new Map([[oldQ.id, structuredClone(oldQ)]]);
    const fMap = new Map([[oldF.id, structuredClone(oldF)]]);
    const bMap = new Map([['race_old.png', fakeImg('old')]]);
    const raceStore = {
      async getQuestions() {
        return Array.from(qMap.values()).map((q) => structuredClone(q));
      },
      async getFolders() {
        return Array.from(fMap.values()).map((f) => structuredClone(f));
      },
      async getBlob(key) {
        return bMap.get(key);
      },
      async runRestoreTransaction(fn) {
        // 模拟解压校验完毕、进入写入事务前，用户已在本地把 q_race 和 f_race 更新到 updatedAt=5000
        qMap.set('q_race', makeQuestion('q_race', 5000, { sourceBlobKey: 'race_old.png', userNote: '用户最新笔记' }));
        fMap.set('f_race', { id: 'f_race', name: '用户最新文件夹', createdAt: 100, updatedAt: 5000 });
        return fn({
          getQuestions: async () => Array.from(qMap.values()).map((q) => structuredClone(q)),
          getFolders: async () => Array.from(fMap.values()).map((f) => structuredClone(f)),
          getBlob: async (key) => bMap.get(key),
          saveBlob: async (key, blob) => { bMap.set(key, blob); },
          putFolders: async (list) => { for (const item of list) fMap.set(item.id, structuredClone(item)); },
          putQuestions: async (list) => { for (const item of list) qMap.set(item.id, structuredClone(item)); },
        });
      },
    };

    const raceRes = await importBackupZipWithStore(raceZipBytes, raceStore);
    assert.equal(raceRes.status, 'completed');
    assert.equal(qMap.get('q_race').userNote, '用户最新笔记', '事务内重读保护必须阻止旧备份覆盖更新的本地题目');
    assert.equal(fMap.get('f_race').name, '用户最新文件夹', '事务内重读保护必须阻止旧备份覆盖更新的本地文件夹');
    assert.ok(qMap.has('q_new'), '未冲突的新题仍须正常导入');
    assert.equal(raceRes.addedQuestions, 1, '实际新增题数必须为 1');
    assert.equal(raceRes.updatedQuestions, 0, '被跳过的冲突题绝不能计入更新数');
    assert.equal(raceRes.importedBlobs, 1, '被跳过题目的备份图片不应作为孤儿图写入');
    assert.ok(!bMap.has('race_bak.png'), 'race_bak.png 不应落盘');
  }

  // 10. 相同 ID、相同 updatedAt、不同笔记的确定性收敛与双份笔记保留（含文件夹对称收敛）
  {
    const qA = makeQuestion('same_id', 3000, {
      sourceBlobKey: 'shared.png',
      markdownContent: '题目正文',
      userNote: '设备 A 的笔记内容',
    });
    const qB = makeQuestion('same_id', 3000, {
      sourceBlobKey: 'shared.png',
      markdownContent: '题目正文',
      userNote: '设备 B 的笔记内容',
    });

    const mergeAB = mergeQuestionLists([qA], [qB]);
    const mergeBA = mergeQuestionLists([qB], [qA]);

    assert.equal(mergeAB.merged.length, 2, '应保留主版本与确定性冲突副本');
    assert.equal(mergeBA.merged.length, 2, '交换输入顺序后记录数必须完全一致');

    const mainAB = mergeAB.merged.find((q) => q.id === 'same_id');
    const mainBA = mergeBA.merged.find((q) => q.id === 'same_id');
    assert.equal(
      canonicalQuestionFingerprint(mainAB),
      canonicalQuestionFingerprint(mainBA),
      '交换 local/remote 输入顺序后主版本必须完全一致',
    );

    const allNotesAB = new Set(mergeAB.merged.map((q) => q.userNote));
    const allNotesBA = new Set(mergeBA.merged.map((q) => q.userNote));
    assert.ok(allNotesAB.has('设备 A 的笔记内容') && allNotesAB.has('设备 B 的笔记内容'), 'AB 方向两份笔记均可找回');
    assert.ok(allNotesBA.has('设备 A 的笔记内容') && allNotesBA.has('设备 B 的笔记内容'), 'BA 方向两份笔记均可找回');

    // 再执行一次合并必须 100% 幂等（0 推送、0 本地更新、无重复冲突副本）
    const idempotent = mergeQuestionLists(mergeAB.merged, mergeBA.merged);
    assert.equal(idempotent.merged.length, 2);
    assert.equal(idempotent.toUpdateLocal.length, 0);
    assert.equal(idempotent.pushedToRemote, 0);

    // 文件夹同时间戳对称收敛
    const fA = { id: 'f_eq', name: '文件夹甲', createdAt: 100, updatedAt: 3000 };
    const fB = { id: 'f_eq', name: '文件夹乙', createdAt: 100, updatedAt: 3000 };
    const fmAB = mergeFolderLists([fA], [fB]);
    const fmBA = mergeFolderLists([fB], [fA]);
    assert.equal(
      canonicalFolderFingerprint(fmAB.merged[0]),
      canonicalFolderFingerprint(fmBA.merged[0]),
      '文件夹同时间戳合并交换输入顺序后必须选出完全一致的版本',
    );
  }

  // 11. Zip Bomb 硬限额（条目数上限 / 单文件上限）与 validateBackupQuestion 白名单剥离未知字段
  {
    const cleaned = validateBackupQuestion(
      {
        ...makeQuestion('q_wl', 1000),
        __injectedEvil: 'drop-me',
        extraField: 123,
        figures: [
          {
            id: 'FIG_0',
            bbox: [1, 2, 30, 40],
            cleanMode: 'original',
            blobKey: 'fig_ok.png',
            unexpectedFigKey: 'drop-fig',
          },
        ],
      },
      0,
    );
    assert.equal('__injectedEvil' in cleaned, false, '未知顶层字段必须被白名单剥离');
    assert.equal('extraField' in cleaned, false, '多余顶层字段必须被白名单剥离');
    assert.equal('unexpectedFigKey' in cleaned.figures[0], false, 'figure 多余字段必须被白名单剥离');

    const bombZip = new JSZip();
    bombZip.file('manifest.json', JSON.stringify({ version: 1, updatedAt: 1, questions: [] }));
    for (let i = 0; i <= MAX_ZIP_ENTRIES; i += 1) {
      bombZip.file(`spam/${i}.txt`, 'x');
    }
    const bombBytes = await bombZip.generateAsync({ type: 'uint8array' });
    const dummyStore = {
      getQuestions: async () => [],
      getFolders: async () => [],
      getBlob: async () => undefined,
      runRestoreTransaction: async (fn) => fn({
        getQuestions: async () => [],
        getFolders: async () => [],
        getBlob: async () => undefined,
        saveBlob: async () => {},
        putFolders: async () => {},
        putQuestions: async () => {},
      }),
    };
    await assert.rejects(
      () => importBackupZipWithStore(bombBytes, dummyStore),
      /文件过多/,
      '超过条目上限的 ZIP 必须被拒收',
    );
    assert.ok(MAX_SINGLE_BLOB_BYTES === 25 * 1024 * 1024);
  }

  // 12. ZIP 恢复事务内检测到缺失 Blob 且 !allowPartialMissingBlobs -> 抛错回滚（0 题写入、0 Blob 残留）
  {
    const q1 = makeQuestion('q_tx1', 2000, { sourceBlobKey: 'ok_tx.png' });
    const q2 = makeQuestion('q_tx2', 2000, { sourceBlobKey: 'vanished_tx.png' });
    const zipTx = new JSZip();
    zipTx.file('manifest.json', JSON.stringify({ version: 1, updatedAt: 2000, questions: [q1, q2] }));
    zipTx.file('blobs/ok_tx.png', new Uint8Array([...PNG_SIG, 1, 2, 3]));
    const zipTxBytes = await zipTx.generateAsync({ type: 'uint8array' });

    const committedQuestions = new Map();
    const committedBlobs = new Map();
    let preflightCalls = 0;
    const txRollbackStore = {
      getQuestions: async () => Array.from(committedQuestions.values()),
      getFolders: async () => [],
      getBlob: async (key) => {
        // 模拟预检时 vanished_tx.png 在本地存在，但在进入事务时已被删除
        if (key === 'vanished_tx.png' && preflightCalls === 0) {
          preflightCalls += 1;
          return fakeImg('temp');
        }
        return committedBlobs.get(key);
      },
      runRestoreTransaction: async (fn) => {
        const snapQ = new Map(committedQuestions);
        const snapB = new Map(committedBlobs);
        try {
          return await fn({
            getQuestions: async () => Array.from(committedQuestions.values()),
            getFolders: async () => [],
            getBlob: async (key) => committedBlobs.get(key),
            saveBlob: async (key, blob) => { committedBlobs.set(key, blob); },
            putFolders: async () => {},
            putQuestions: async (list) => {
              for (const item of list) committedQuestions.set(item.id, item);
            },
          });
        } catch (err) {
          committedQuestions.clear();
          snapQ.forEach((v, k) => committedQuestions.set(k, v));
          committedBlobs.clear();
          snapB.forEach((v, k) => committedBlobs.set(k, v));
          throw err;
        }
      },
    };
    const rollbackRes = await importBackupZipWithStore(zipTxBytes, txRollbackStore);
    assert.equal(rollbackRes.status, 'needs_confirmation');
    assert.equal(committedQuestions.size, 0, '事务内缺图回滚后不得写入任何题目');
    assert.equal(committedBlobs.size, 0, '事务内缺图回滚后不得残留已写 Blob');
  }

  // 13. 同步下载拒绝 Captive Portal HTML 假响应与 SHA-256 不匹配
  {
    const htmlBytes = new TextEncoder().encode('<!DOCTYPE html><html><body>Login WiFi</body></html>');
    assert.equal(validateImageBlobBytes(htmlBytes).valid, false);
    assert.equal(validateImageBlobBytes(new Uint8Array([...PNG_SIG, 9, 9])).valid, true);

    const remoteHtml = new MockRemoteProvider(SyncConflictError);
    remoteHtml.manifest = {
      version: 1,
      updatedAt: 5000,
      revision: 1,
      questions: [makeQuestion('q_html', 5000, { sourceBlobKey: 'portal.png' })],
    };
    remoteHtml.blobs.set('portal.png', new Blob([htmlBytes], { type: 'image/png' }));
    const localEmpty = new MemoryLocalStore([], [], {});
    const htmlRes = await runIncrementalSyncWithStore(remoteHtml, localEmpty, undefined, opts);
    assert.equal(htmlRes.status, 'partial');
    assert.ok(htmlRes.failedDownloadBlobs.includes('portal.png'));
    assert.equal(localEmpty.blobs.has('portal.png'), false, 'HTML 假图片绝不能落盘');

    const realPng = fakeImg('real-sha');
    const goodSha = await computeSha256Hex(new Uint8Array(await realPng.arrayBuffer()));
    const badSha = '0'.repeat(64);
    assert.notEqual(goodSha, badSha);
    const remoteBadSha = new MockRemoteProvider(SyncConflictError);
    remoteBadSha.manifest = {
      version: 1,
      updatedAt: 5000,
      revision: 1,
      questions: [makeQuestion('q_sha', 5000, { sourceBlobKey: 'sha.png' })],
      blobSha256: { 'sha.png': badSha },
    };
    remoteBadSha.blobs.set('sha.png', realPng);
    const localSha = new MemoryLocalStore([], [], {});
    const shaRes = await runIncrementalSyncWithStore(remoteBadSha, localSha, undefined, opts);
    assert.equal(shaRes.status, 'partial');
    assert.ok(shaRes.failedDownloadBlobs.includes('sha.png'));
    assert.equal(localSha.blobs.has('sha.png'), false, 'SHA-256 不匹配的图片绝不能落盘');
  }

  // 14. 新建未关联 Blob 的 10 分钟 GC 保护宽限期
  {
    const nowMs = 1_000_000_000;
    assert.equal(isBlobWithinNewGracePeriod(nowMs - 60_000, nowMs, DEFAULT_NEW_BLOB_GRACE_MS), true);
    assert.equal(isBlobWithinNewGracePeriod(nowMs - 11 * 60_000, nowMs, DEFAULT_NEW_BLOB_GRACE_MS), false);
    assert.equal(isBlobWithinNewGracePeriod(undefined, nowMs, DEFAULT_NEW_BLOB_GRACE_MS), false);
  }

  // 15. WebDAV 默认拒绝明文 HTTP（仅放行 HTTPS 与本地 localhost/127.0.0.1/[::1]）
  {
    assert.equal(isAllowedWebDavUrl('https://dav.jianguoyun.com/dav/'), true);
    assert.equal(isAllowedWebDavUrl('http://localhost:8080/dav'), true);
    assert.equal(isAllowedWebDavUrl('http://127.0.0.1:8080/dav'), true);
    assert.equal(isAllowedWebDavUrl('http://[::1]:8080/dav'), true);
    assert.equal(isAllowedWebDavUrl('http://example.com/dav'), false);
    assert.equal(isAllowedWebDavUrl('ftp://example.com/dav'), false);
  }

  // 16. P1-01 流式 Zip Bomb 防护：原始包 > 256MB 在 loadAsync 前阻断；伪造 _data.uncompressedSize = 10 时通过 internalStream 中止
  {
    const dummyStore = {
      getQuestions: async () => [],
      getFolders: async () => [],
      getBlob: async () => undefined,
      runRestoreTransaction: async (fn) => fn({
        getQuestions: async () => [],
        getFolders: async () => [],
        getBlob: async () => undefined,
        saveBlob: async () => {},
        putFolders: async () => {},
        putQuestions: async () => {},
      }),
    };

    // 16a. 原始输入 > MAX_ZIP_ARCHIVE_BYTES (256 MB) 必须在 JSZip.loadAsync 调用前拒绝
    const origLoadAsync = JSZip.loadAsync;
    let loadAsyncCalled = false;
    JSZip.loadAsync = async (...args) => {
      loadAsyncCalled = true;
      return origLoadAsync.apply(JSZip, args);
    };
    try {
      const oversizedBlob = Object.create(Blob.prototype);
      Object.defineProperty(oversizedBlob, 'size', { value: MAX_ZIP_ARCHIVE_BYTES + 1 });
      await assert.rejects(
        () => importBackupZipWithStore(oversizedBlob, dummyStore),
        /256 MB/,
        '超过 256 MB 的原始 ZIP 必须在 JSZip.loadAsync 前直接拒绝',
      );
      assert.equal(loadAsyncCalled, false, '超过 256 MB 时严禁调用 JSZip.loadAsync');
    } finally {
      JSZip.loadAsync = origLoadAsync;
    }

    // Helper: 构造带 internalStream 的伪造压缩炸弹条目（header 声称 uncompressedSize = 10）
    const makeSpoofedEntry = (name, chunkSizes) => {
      let paused = false;
      let emittedChunks = 0;
      return {
        name,
        _data: { uncompressedSize: 10 },
        get paused() {
          return paused;
        },
        get emittedChunks() {
          return emittedChunks;
        },
        internalStream() {
          const handlers = {};
          const helper = {
            on(ev, cb) {
              handlers[ev] = cb;
              return helper;
            },
            pause() {
              paused = true;
              return helper;
            },
            resume() {
              queueMicrotask(() => {
                for (const sz of chunkSizes) {
                  if (paused) break;
                  emittedChunks += 1;
                  handlers.data?.(new Uint8Array(sz));
                }
                if (!paused) {
                  handlers.end?.();
                }
              });
              return helper;
            },
          };
          return helper;
        },
        async() {
          throw new Error('严禁回退到非流式 entry.async()');
        },
      };
    };

    // 16b. readZipEntryBounded 单文件 manifest 超过 MAX_MANIFEST_BYTES 立即 pause() 并拒绝
    const manifestBomb = makeSpoofedEntry('manifest.json', [
      12 * 1024 * 1024,
      10 * 1024 * 1024,
      4 * 1024 * 1024,
    ]);
    await assert.rejects(
      () =>
        readZipEntryBounded(
          manifestBomb,
          MAX_MANIFEST_BYTES,
          { bytes: 0 },
          MAX_TOTAL_UNCOMPRESSED_BYTES,
          'manifest.json',
        ),
      /manifest\.json.*20 MB/,
      '伪造 uncompressedSize 的超限 manifest.json 必须被流式中止',
    );
    assert.equal(manifestBomb.paused, true, '超限后必须立即 pause() 流');
    assert.equal(manifestBomb.emittedChunks, 2, '超限后的第 3 个分片不得继续读取');

    // 16c. readZipEntryBounded 单张图片超过 MAX_SINGLE_BLOB_BYTES 立即 pause() 并拒绝
    const blobBomb = makeSpoofedEntry('blobs/evil.png', [
      15 * 1024 * 1024,
      11 * 1024 * 1024,
      5 * 1024 * 1024,
    ]);
    await assert.rejects(
      () =>
        readZipEntryBounded(
          blobBomb,
          MAX_SINGLE_BLOB_BYTES,
          { bytes: 0 },
          MAX_TOTAL_UNCOMPRESSED_BYTES,
          'evil.png',
        ),
      /evil\.png.*25 MB/,
      '伪造 uncompressedSize 的超限图片必须被流式中止',
    );
    assert.equal(blobBomb.paused, true, '图片超限后必须立即 pause() 流');
    assert.equal(blobBomb.emittedChunks, 2, '图片超限后的第 3 个分片不得继续读取');

    // 16d. readZipEntryBounded 累计体积超过 MAX_TOTAL_UNCOMPRESSED_BYTES 立即 pause() 并拒绝
    const totalTracker = { bytes: MAX_TOTAL_UNCOMPRESSED_BYTES - 1024 };
    const totalBomb = makeSpoofedEntry('blobs/overflow.png', [2048, 2048]);
    await assert.rejects(
      () =>
        readZipEntryBounded(
          totalBomb,
          MAX_SINGLE_BLOB_BYTES,
          totalTracker,
          MAX_TOTAL_UNCOMPRESSED_BYTES,
          'overflow.png',
        ),
      /512 MB/,
      '累计解压体积超限时必须立即流式中止',
    );
    assert.equal(totalBomb.paused, true);
    assert.equal(totalBomb.emittedChunks, 1);

    // 16e. 通过 importBackupZipWithStore 端到端验证伪造 _data.uncompressedSize = 10 的 manifest.json 走 internalStream 并被拦截
    const origLoadAsync2 = JSZip.loadAsync;
    try {
      const spoofedManifest = makeSpoofedEntry('manifest.json', [
        15 * 1024 * 1024,
        10 * 1024 * 1024,
      ]);
      JSZip.loadAsync = async () => ({
        files: { 'manifest.json': spoofedManifest },
        file: (q) => (q === 'manifest.json' ? spoofedManifest : null),
      });
      await assert.rejects(
        () => importBackupZipWithStore(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), dummyStore),
        /manifest\.json.*20 MB/,
      );
      assert.equal(spoofedManifest.paused, true);
    } finally {
      JSZip.loadAsync = origLoadAsync2;
    }

    // 16f. 端到端验证伪造 _data.uncompressedSize = 10 的图片 blob 走 internalStream 并被拦截
    const qSpoof = makeQuestion('q_spoof', 2000, { sourceBlobKey: 'spoof.png' });
    const goodManifestBytes = new TextEncoder().encode(
      JSON.stringify({ version: 1, updatedAt: 2000, questions: [qSpoof], folders: [] }),
    );
    const origLoadAsync3 = JSZip.loadAsync;
    try {
      const okManifestEntry = makeSpoofedEntry('manifest.json', [goodManifestBytes.byteLength]);
      okManifestEntry.internalStream = () => {
        const handlers = {};
        const helper = {
          on(ev, cb) { handlers[ev] = cb; return helper; },
          pause() { return helper; },
          resume() {
            queueMicrotask(() => {
              handlers.data?.(goodManifestBytes);
              handlers.end?.();
            });
            return helper;
          },
        };
        return helper;
      };
      const spoofedBlobEntry = makeSpoofedEntry('blobs/spoof.png', [
        16 * 1024 * 1024,
        12 * 1024 * 1024,
      ]);
      JSZip.loadAsync = async () => ({
        files: { 'manifest.json': okManifestEntry, 'blobs/spoof.png': spoofedBlobEntry },
        file: (q) => {
          if (q === 'manifest.json') return okManifestEntry;
          if (q === 'blobs/spoof.png') return spoofedBlobEntry;
          return null;
        },
      });
      await assert.rejects(
        () => importBackupZipWithStore(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), dummyStore),
        /spoof\.png.*25 MB/,
      );
      assert.equal(spoofedBlobEntry.paused, true);
    } finally {
      JSZip.loadAsync = origLoadAsync3;
    }
  }

  // 17. v0.4.2 回归：SVG/XML 拒绝、远端 SHA-256 严格校验、等时间戳墓碑不递增、指纹确定性、备份字段限长、LAN/HTTPS 校验、独立新建宽限期、Retry-After 解析、上传魔数拦截
  {
    const { isAllowedSyncUrl } = webdavMod;
    const { resolveNewBlobGracePeriodMs } = dbMod;
    const vlmMod = await loadTsModule('src/features/capture/vlmService.ts');
    const { parseRetryAfterHeaderMs } = vlmMod;

    // 17a. SVG 与 XML 必须被 validateImageBlobBytes 拒绝，常见位图放行
    const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const xmlSvgBytes = new TextEncoder().encode('<?xml version="1.0"?><svg></svg>');
    assert.equal(validateImageBlobBytes(svgBytes).valid, false);
    assert.equal(validateImageBlobBytes(svgBytes).reason, 'svg_not_allowed');
    assert.equal(validateImageBlobBytes(xmlSvgBytes).valid, false);
    assert.equal(validateImageBlobBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])).valid, true, 'JPEG 应放行');
    assert.equal(validateImageBlobBytes(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])).valid, true, 'GIF 应放行');

    // 17b. 远端非法 blobSha256 格式应拒绝落盘
    const badShaRemote = new MockRemoteProvider();
    badShaRemote.blobs.set('badsha.png', fakeImg('good-png'));
    badShaRemote.manifest = {
      version: 1,
      updatedAt: 5000,
      revision: 1,
      questions: [makeQuestion('q_bad_sha', 5000, { sourceBlobKey: 'badsha.png' })],
      blobSha256: { 'badsha.png': 'not-a-valid-sha256' },
    };
    const badShaLocal = new MemoryLocalStore();
    const badShaRes = await runIncrementalSyncWithStore(badShaRemote, badShaLocal, undefined, opts);
    assert.equal(badShaRes.status, 'partial');
    assert.deepEqual(badShaRes.failedDownloadBlobs, ['badsha.png']);
    assert.equal(badShaLocal.blobs.has('badsha.png'), false);

    // 17c. 上传前强制魔数校验（非位图拒绝上传）
    const svgRemote = new MockRemoteProvider();
    const svgLocal = new MemoryLocalStore(
      [makeQuestion('q_bad_up', 6000, { sourceBlobKey: 'evil.png' })],
      [],
      { 'evil.png': new Blob([svgBytes], { type: 'image/png' }) },
    );
    const svgUpRes = await runIncrementalSyncWithStore(svgRemote, svgLocal, undefined, opts);
    assert.equal(svgUpRes.status, 'partial');
    assert.deepEqual(svgUpRes.failedUploadBlobs, ['evil.png']);
    assert.equal(svgRemote.blobs.has('evil.png'), false);

    // 17d. 等时间戳墓碑在事务写入时不得调用 nextUpdatedAt（避免 ping-pong）
    const syncSource = fs.readFileSync(path.join(rootDir, 'src/services/sync/syncEngine.ts'), 'utf8');
    const txFnMatch = syncSource.match(/async function applyLocalUpdatesInTransaction[\s\S]*?\n\}/);
    assert.ok(txFnMatch, '应存在 applyLocalUpdatesInTransaction');
    assert.equal(
      /nextUpdatedAt\(/.test(txFnMatch[0]),
      false,
      'applyLocalUpdatesInTransaction 处理等时间戳墓碑时不得递增 updatedAt',
    );

    // 17e. canonicalQuestionFingerprint 键顺序与数组顺序无关
    const qFpA = makeQuestion('q_fp', 1000, {
      tags: ['b', 'a'],
      figures: [
        { id: 'FIG_2', bbox: [0, 0, 10, 10], cleanMode: 'original', blobKey: 'f2.png' },
        { id: 'FIG_1', bbox: [0, 0, 10, 10], cleanMode: 'original', blobKey: 'f1.png' },
      ],
    });
    const qFpB = makeQuestion('q_fp', 1000, {
      tags: ['a', 'b', 'a'],
      figures: [
        { id: 'FIG_1', bbox: [0, 0, 10, 10], cleanMode: 'original', blobKey: 'f1.png' },
        { id: 'FIG_2', bbox: [0, 0, 10, 10], cleanMode: 'original', blobKey: 'f2.png' },
      ],
    });
    assert.equal(canonicalQuestionFingerprint(qFpA), canonicalQuestionFingerprint(qFpB));

    // 17f. validateBackupQuestion 字段长度上限防御
    const baseValid = makeQuestion('q_len', 1000);
    assert.throws(() => validateBackupQuestion({ ...baseValid, id: 'x'.repeat(129) }, 0), /id/);
    assert.throws(() => validateBackupQuestion({ ...baseValid, subject: 's'.repeat(65) }, 0), /subject/);
    assert.throws(() => validateBackupQuestion({ ...baseValid, tags: Array.from({ length: 51 }, (_, i) => `t${i}`) }, 0), /tags/);
    assert.throws(() => validateBackupQuestion({ ...baseValid, tags: ['t'.repeat(65)] }, 0), /标签/);
    assert.throws(() => validateBackupQuestion({ ...baseValid, markdownContent: 'm'.repeat(200_001) }, 0), /markdownContent/);
    assert.throws(() => validateBackupQuestion({ ...baseValid, userNote: 'n'.repeat(50_001) }, 0), /userNote/);
    assert.throws(() => validateBackupQuestion({ ...baseValid, aiAnalysis: 'a'.repeat(100_001) }, 0), /aiAnalysis/);

    // 17g. isAllowedSyncUrl：允许 HTTPS 与 localhost / LAN，拒绝公网 HTTP 与非 HTTP 协议
    assert.equal(isAllowedSyncUrl('https://api.openai.com/v1'), true);
    assert.equal(isAllowedSyncUrl('http://localhost:11434/v1'), true);
    assert.equal(isAllowedSyncUrl('http://127.0.0.1:8080/dav'), true);
    assert.equal(isAllowedSyncUrl('http://[::1]:8080/dav'), true);
    assert.equal(isAllowedSyncUrl('http://192.168.1.25:5005/dav'), true);
    assert.equal(isAllowedSyncUrl('http://10.0.0.8:8000/v1'), true);
    assert.equal(isAllowedSyncUrl('http://172.16.4.2:8080'), true);
    assert.equal(isAllowedSyncUrl('http://nas.local:5005/dav'), true);
    assert.equal(isAllowedSyncUrl('http://public.example.com/dav'), false);
    assert.equal(isAllowedSyncUrl('ftp://public.example.com/dav'), false);

    // 17h. 独立 newBlobGracePeriodMs 不被 { gracePeriodMs: 0 } 禁用
    assert.equal(resolveNewBlobGracePeriodMs({ gracePeriodMs: 0 }), DEFAULT_NEW_BLOB_GRACE_MS);
    assert.equal(resolveNewBlobGracePeriodMs({ gracePeriodMs: 0, newBlobGracePeriodMs: 1234 }), 1234);
    assert.equal(resolveNewBlobGracePeriodMs({ newBlobGracePeriodMs: 0 }), 0);

    // 17i. Retry-After 解析（数字秒数 / HTTP-date / 上限钳制 / 非法值）
    assert.equal(parseRetryAfterHeaderMs('2'), 2000);
    assert.equal(parseRetryAfterHeaderMs('999'), 30_000);
    const now = Date.parse('2026-12-27T10:00:00.000Z');
    assert.equal(parseRetryAfterHeaderMs('Sun, 27 Dec 2026 10:00:05 GMT', now), 5000);
    assert.equal(parseRetryAfterHeaderMs('Sun, 27 Dec 2026 09:59:00 GMT', now), 0);
    assert.equal(parseRetryAfterHeaderMs('invalid-value', now), null);
    assert.equal(parseRetryAfterHeaderMs(null, now), null);
  }

  // 18. v0.4.3 安全与稳定性回归测试
  {
    const { assertAllowedVlmBaseUrl } = await loadTsModule('src/features/capture/vlmService.ts');
    const { generateQuestionAnalysis } = await loadTsModule('src/features/print/analysisService.ts');
    const { testVlmConnection } = await loadTsModule('src/features/settings/vlmTester.ts');
    const { withSyncOperationLock } = await loadTsModule('src/services/sync/syncMutex.ts');
    const { redactSensitiveErrorText } = await loadTsModule('src/utils/friendlyError.ts');
    const {
      __setVaultAdapterForTesting,
      migrateSecretVerifyBeforeWipe,
      setSecureSecret,
      getSecureSecret,
      deleteSecureSecret,
    } = await loadTsModule('src/services/security/secureSecretStore.ts');
    const { isOfficialGitHubUrl } = await loadTsModule('src/services/update/githubUrlGuards.ts');
    const { validateResolvedModelResponseUrl } = await loadTsModule(
      'src/services/layout/layoutModelManager.ts',
    );
    const { importBackupZipWithStore } = await loadTsModule('src/services/sync/zipBackup.ts');

    // 18a. P1-01 / NEW-P1-01 / NEW-P2-02: 公网明文 HTTP 与内嵌凭据拦截
    assert.throws(() => assertAllowedVlmBaseUrl('http://public.example.com/v1'));
    assert.throws(() => assertAllowedVlmBaseUrl('https://user:pass@api.openai.com/v1'));
    assert.equal(assertAllowedVlmBaseUrl('https://api.openai.com/v1'), 'https://api.openai.com/v1');
    assert.equal(assertAllowedVlmBaseUrl('http://localhost:11434/v1'), 'http://localhost:11434/v1');
    await assert.rejects(
      () =>
        generateQuestionAnalysis(
          makeQuestion('q_http', 1000),
          {
            provider: 'openai',
            baseUrl: 'http://public-vlm.example.com/v1',
            apiKey: 'sk-123',
            model: 'gpt-4o-mini',
          },
        ),
    );
    await assert.rejects(
      () =>
        generateQuestionAnalysis(
          makeQuestion('q_gem_http', 1000),
          {
            provider: 'gemini',
            baseUrl: 'http://public-gemini.example.com',
            apiKey: 'AIzaSy' + 'A'.repeat(33),
            model: 'gemini-2.5-flash',
          },
        ),
    );
    const testerRes = await testVlmConnection({
      provider: 'openai',
      baseUrl: 'http://public-tester.example.com/v1',
      apiKey: 'sk-123',
      model: 'gpt-4o-mini',
    });
    assert.equal(testerRes.ok, false);

    // 18b. P1-03: 等待前序挂起任务的互斥锁超时后不破坏队列链，前序释放后后续任务可正常执行
    const origLocks = Object.getOwnPropertyDescriptor(globalThis.navigator ?? {}, 'locks');
    let unlockHang;
    const hangPromise = new Promise((resolve) => {
      unlockHang = resolve;
    });
    const holderTask = withSyncOperationLock(async () => {
      await hangPromise;
      return 'holder-done';
    });
    await assert.rejects(
      () => withSyncOperationLock(async () => 'should-timeout', { timeoutMs: 25 }),
      /timeout|超时/i,
    );
    unlockHang?.();
    assert.equal(await holderTask, 'holder-done');
    const nextVal = await withSyncOperationLock(async () => 'recovered', { timeoutMs: 500 });
    assert.equal(nextVal, 'recovered');
    if (origLocks && globalThis.navigator) {
      Object.defineProperty(globalThis.navigator, 'locks', origLocks);
    }

    // 18c. P2-03 / NEW-P2-14: Gemini Key、x-goog-api-key、JWT、anon_key、敏感查询参数脱敏
    const fakeGoogleKey = `AIza${'B1c2D3e4F5g6H7i8J9k0L1m2N3o4P5q6R7s'.slice(0, 35)}`;
    const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123_456-xyz';
    const rawErr = [
      `key=${fakeGoogleKey}`,
      `x-goog-api-key: ${fakeGoogleKey}`,
      `anon_key=super-anon-secret`,
      `jwt=${fakeJwt}`,
      `https://example.com/api?key=secretQ&token=tokQ&access_token=accQ`,
    ].join(' | ');
    const redacted = redactSensitiveErrorText(rawErr);
    assert.ok(!redacted.includes(fakeGoogleKey), 'Gemini AIza key must be redacted');
    assert.ok(!redacted.includes('super-anon-secret'), 'anon_key must be redacted');
    assert.ok(!redacted.includes(fakeJwt), 'JWT must be redacted');
    assert.ok(!redacted.includes('secretQ'), '?key= must be redacted');
    assert.ok(!redacted.includes('tokQ'), '?token= must be redacted');
    assert.ok(!redacted.includes('accQ'), '?access_token= must be redacted');

    // 18d. P3-01: 空归档魔数 PK\x05\x06 必须被拒绝
    const emptyZipBytes = new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0]);
    const emptyZipStore = new MemoryLocalStore([], [], {});
    await assert.rejects(
      () => importBackupZipWithStore(new Blob([emptyZipBytes]), emptyZipStore, {}),
      /ZIP/,
    );

    // 18e. P2-10: vault 回读失败/不匹配时执行尽力而为删除，异常收敛固定错误码
    let deletedKeys = [];
    __setVaultAdapterForTesting({
      backend: 'ios-keychain',
      async setSecureSecret() {
        return { supported: true, ok: true };
      },
      async getSecureSecret() {
        return { supported: true, ok: true, value: 'wrong-value' };
      },
      async deleteSecureSecret({ key }) {
        deletedKeys.push(key);
        return { supported: true, ok: true };
      },
    });
    const migRes = await migrateSecretVerifyBeforeWipe('api_key_test', 'expected-secret');
    assert.equal(migRes.migrated, false);
    assert.equal(migRes.storedInVault, false);
    assert.equal(migRes.reason, 'readback_mismatch');
    assert.ok(deletedKeys.includes('api_key_test'), 'mismatch readback must attempt delete cleanup');

    __setVaultAdapterForTesting({
      backend: 'ios-keychain',
      async setSecureSecret() {
        throw new Error('secret-leak-write-err');
      },
      async getSecureSecret() {
        throw new Error('secret-leak-read-err');
      },
      async deleteSecureSecret() {
        throw new Error('secret-leak-del-err');
      },
    });
    assert.equal((await setSecureSecret('k1', 'v1')).error, 'vault_write_failed');
    assert.equal((await getSecureSecret('k1', { bypassCache: true })).error, 'vault_read_failed');
    assert.equal((await deleteSecureSecret('k1')).error, 'vault_delete_failed');
    __setVaultAdapterForTesting(undefined);

    // 18f. NEW-P1-04: isOfficialGitHubUrl 拒绝查询参数、锚点、多级路径与穿越
    assert.equal(
      isOfficialGitHubUrl(
        'https://github.com/HuangRichy/mistake-book/releases/download/v0.4.3/app.apk',
      ),
      true,
    );
    assert.equal(
      isOfficialGitHubUrl(
        'https://github.com/HuangRichy/mistake-book/releases/download/v0.4.3/app.apk?foo=1',
      ),
      false,
    );
    assert.equal(
      isOfficialGitHubUrl(
        'https://github.com/HuangRichy/mistake-book/releases/download/v0.4.3/app.apk#frag',
      ),
      false,
    );
    assert.equal(
      isOfficialGitHubUrl(
        'https://github.com/HuangRichy/mistake-book/releases/download/v0.4.3/sub/app.apk',
      ),
      false,
    );
    assert.equal(
      isOfficialGitHubUrl(
        'https://github.com/HuangRichy/mistake-book/releases/download/v0.4.3/..%2fapp.apk',
      ),
      false,
    );

    // 18g. NEW-P1-15 / NEW-P2-11: 远端畸形 manifest 与原型键防御
    const protoProvider = new MockRemoteProvider(SyncConflictError);
    protoProvider.manifest = {
      schemaVersion: 1,
      revision: 1,
      updatedAt: 1000,
      questions: [
        {
          id: 'q_bad_proto',
          subject: 123,
          markdownContent: 'ok',
          tags: ['ok', 456],
          answerSpaceMm: 9999,
          figures: [
            { id: '__proto__', bbox: [0, 0, 10, 10], cleanMode: 'original', blobKey: 'b.png' },
            { id: 'constructor', bbox: [0, 0, 10, 10], cleanMode: 'original', blobKey: 'c.png' },
          ],
          createdAt: 1000,
          updatedAt: 1000,
        },
        { id: '', markdownContent: 'drop-me' },
      ],
      folders: [{ id: 'f_ok', name: 789, createdAt: 1000, updatedAt: 1000 }],
      blobSha256: {},
    };
    const protoLocal = new MemoryLocalStore([], [], {});
    const protoSync = await runIncrementalSyncWithStore(protoProvider, protoLocal, undefined, opts);
    assert.equal(protoSync.status, 'success');
    const savedQ = protoLocal.questions.get('q_bad_proto');
    assert.ok(savedQ);
    assert.equal(savedQ.answerSpaceMm, 300);
    assert.equal(savedQ.figures.length, 0);
    assert.deepEqual(savedQ.tags, ['ok']);
    assert.equal(protoLocal.questions.has(''), false);

    // 18h. NEW-P2-16: layoutModelManager IPv6 ULA 锚定校验
    assert.throws(() => validateResolvedModelResponseUrl('https://[fd00::1]/model.onnx'));
    assert.throws(() => validateResolvedModelResponseUrl('https://[fe80::1]/model.onnx'));
    assert.throws(() => validateResolvedModelResponseUrl('https://[::ffff:127.0.0.1]/model.onnx'));

    // 18i. P2-07 / NEW-P2-15: Node 纯净 mock native-ios-kit 校验 base64 预检上限与损坏 ZIP 拒绝恢复
    const mockKitPath = path.join(tmpDir, 'src_out', 'mock-native-ios-kit.mjs');
    fs.mkdirSync(path.dirname(mockKitPath), { recursive: true });
    let consumeCalled = false;
    globalThis.__mbTestNativeBridge = {
      checkPendingRestore: async () => ({ exists: true, sizeBytes: 1024 }),
      readPendingRestore: async () => ({
        ok: true,
        exists: true,
        zipBase64: 'ABCDE',
      }),
      consumePendingRestore: async () => {
        consumeCalled = true;
        return { ok: true };
      },
    };
    fs.writeFileSync(
      mockKitPath,
      [
        'export const isNativeIOSPlatform = () => true;',
        'export const NativeIOSKit = {',
        '  checkPendingRestore: (...a) => globalThis.__mbTestNativeBridge.checkPendingRestore(...a),',
        '  readPendingRestore: (...a) => globalThis.__mbTestNativeBridge.readPendingRestore(...a),',
        '  consumePendingRestore: (...a) => globalThis.__mbTestNativeBridge.consumePendingRestore(...a),',
        '};',
      ].join('\n'),
      'utf8',
    );
    const albAbs = path.join(rootDir, 'src/services/sync/autoLocalBackup.ts');
    const albSrc = fs.readFileSync(albAbs, 'utf8') + '\nexport { base64ToUint8Array };\n';
    let albCode = ts.transpileModule(albSrc, {
      fileName: albAbs,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        esModuleInterop: true,
      },
    }).outputText;
    albCode = albCode.replace(
      /from\s+['"]native-ios-kit['"]/,
      `from '${pathToFileURL(mockKitPath).href}'`,
    );
    albCode = albCode.replace(
      /((?:import|export)\s+(?:[\s\S]*?\s+from\s+)?)(['"])(\.[^'"]+)\2/g,
      (_m, prefix, quote, spec) => {
        const resolved = resolveLocalTsFile(albAbs, spec);
        if (!resolved) return `${prefix}${quote}${spec}${quote}`;
        const targetOut = transpileGraph(resolved);
        return `${prefix}${quote}${pathToFileURL(targetOut).href}${quote}`;
      },
    );
    const albMockOut = path.join(tmpDir, 'src_out', 'autoLocalBackup_mock.mjs');
    fs.writeFileSync(albMockOut, albCode, 'utf8');
    const albMockMod = await import(pathToFileURL(albMockOut).href);

    // (a) base64ToUint8Array: 非法长度 %4===1 与超限载荷在调用 atob 前拒绝
    const origAtob = globalThis.atob;
    let atobCalls = 0;
    globalThis.atob = (...args) => {
      atobCalls += 1;
      return origAtob(...args);
    };
    try {
      assert.throws(() => albMockMod.base64ToUint8Array('ABCDE'), /Invalid base64/);
      // 模拟超过 MAX_ZIP_ARCHIVE_BYTES 的长度（不分配真实巨量字符串）
      const fakeOversized = {
        length: 400_000_000,
        replace: () => ({ length: 400_000_000 }),
      };
      assert.throws(() => albMockMod.base64ToUint8Array(fakeOversized), /exceeds maximum/);
      assert.equal(atobCalls, 0, 'atob must not be invoked on invalid/oversized base64');
    } finally {
      globalThis.atob = origAtob;
    }

    // (b) checkAndPromptPendingRestore: 非法 base64 / 损坏 ZIP 仅触发 onError，绝不触发 onRestored 或 consumePendingRestore
    let restoredCalled = false;
    let errorCalled = false;
    await albMockMod.checkAndPromptPendingRestore({
      confirmRestore: async () => true,
      onRestored: () => {
        restoredCalled = true;
      },
      onError: () => {
        errorCalled = true;
      },
    });
    assert.equal(restoredCalled, false);
    assert.equal(errorCalled, true);
    assert.equal(consumeCalled, false);

    // (c) 无效 ZIP 魔数同样拒绝恢复
    restoredCalled = false;
    errorCalled = false;
    globalThis.__mbTestNativeBridge.readPendingRestore = async () => ({
      ok: true,
      exists: true,
      zipBase64: 'bm90LWEtemlw', // "not-a-zip"
    });
    await albMockMod.checkAndPromptPendingRestore({
      confirmRestore: async () => true,
      onRestored: () => {
        restoredCalled = true;
      },
      onError: () => {
        errorCalled = true;
      },
    });
    assert.equal(restoredCalled, false);
    assert.equal(errorCalled, true);
    assert.equal(consumeCalled, false);
    delete globalThis.__mbTestNativeBridge;
  }

  console.log(
    '✅ Sync engine & ZIP backup integration tests passed (first sync/zero secrets, incremental sync & idempotency, soft-delete propagation, 412 conflict retry & exhaustion, round-1 failed upload retry & partial status, GC mutex guard & soft-delete protection, ZIP missing/zero-byte preflight, ZIP in-tx re-read protection, equal-timestamp deterministic convergence, Zip Bomb & whitelist, atomic tx rollback, Captive Portal & SHA-256 guard, GC 10-min grace period, WebDAV HTTPS guard, streaming Zip Bomb >256MB & spoofed header guard, v0.4.2 SVG/SHA-256/tombstone/fingerprint/limits/LAN/newBlobGrace/Retry-After, v0.4.3 security/stability regressions).',
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

import { db, getBlob, saveBlob, saveSyncConfig } from '../../db';
import type {
  MistakeQuestion,
  SyncConfig,
  SyncManifest,
  SyncProvider,
} from '../../types/schema';
import { SupabaseSyncProvider } from './supabaseAdapter';
import { type ExtendedSyncProvider, WebDavSyncProvider } from './webdavAdapter';

export type SyncLogLevel = 'info' | 'success' | 'warn' | 'error';

export interface SyncLogEntry {
  time: number;
  level: SyncLogLevel;
  message: string;
}

export type SyncProgressCallback = (entry: SyncLogEntry) => void;

export interface QuestionMergeResult {
  merged: MistakeQuestion[];
  toUpdateLocal: MistakeQuestion[];
  addedFromRemote: number;
  updatedFromRemote: number;
  pushedToRemote: number;
  unchangedCount: number;
}

export interface SyncResult {
  syncedAt: number;
  totalQuestions: number;
  activeQuestions: number;
  addedFromRemote: number;
  updatedFromRemote: number;
  pushedToRemote: number;
  downloadedBlobs: number;
  uploadedBlobs: number;
  skippedBlobs: number;
  missingRemoteBlobs: string[];
}

/**
 * 收集题目列表中所有未软删除题目引用的全部图片 blobKey（去重）
 */
export function collectReferencedBlobKeys(
  questions: MistakeQuestion[],
): Set<string> {
  const keys = new Set<string>();
  for (const q of questions) {
    if (q.deleted) {
      continue;
    }
    if (q.sourceBlobKey && q.sourceBlobKey.trim()) {
      keys.add(q.sourceBlobKey.trim());
    }
    if (q.croppedQuestionBlobKey && q.croppedQuestionBlobKey.trim()) {
      keys.add(q.croppedQuestionBlobKey.trim());
    }
    if (Array.isArray(q.figures)) {
      for (const fig of q.figures) {
        if (fig?.blobKey && fig.blobKey.trim()) {
          keys.add(fig.blobKey.trim());
        }
      }
    }
  }
  return keys;
}

/**
 * 按每道题的 updatedAt 执行 Last-Write-Wins（LWW）双向合并
 * 完整保留 deleted: true 软删除标记以保证删除状态在多端正确传播
 */
export function mergeQuestionLists(
  localQuestions: MistakeQuestion[],
  remoteQuestions: MistakeQuestion[],
): QuestionMergeResult {
  const localMap = new Map<string, MistakeQuestion>();
  for (const q of localQuestions) {
    localMap.set(q.id, q);
  }

  const remoteMap = new Map<string, MistakeQuestion>();
  for (const q of remoteQuestions) {
    remoteMap.set(q.id, q);
  }

  const allIds = new Set<string>([...localMap.keys(), ...remoteMap.keys()]);
  const merged: MistakeQuestion[] = [];
  const toUpdateLocal: MistakeQuestion[] = [];

  let addedFromRemote = 0;
  let updatedFromRemote = 0;
  let pushedToRemote = 0;
  let unchangedCount = 0;

  for (const id of allIds) {
    const local = localMap.get(id);
    const remote = remoteMap.get(id);

    if (local && !remote) {
      merged.push(local);
      pushedToRemote += 1;
      continue;
    }

    if (!local && remote) {
      merged.push(remote);
      toUpdateLocal.push(remote);
      addedFromRemote += 1;
      continue;
    }

    if (local && remote) {
      const localTs = Number(local.updatedAt) || 0;
      const remoteTs = Number(remote.updatedAt) || 0;

      if (remoteTs > localTs) {
        merged.push(remote);
        toUpdateLocal.push(remote);
        updatedFromRemote += 1;
      } else if (localTs > remoteTs) {
        merged.push(local);
        pushedToRemote += 1;
      } else {
        // 时间戳一致时若仅一方标记软删除，优先保留删除标记以避免已删条目回弹
        if (!local.deleted && remote.deleted) {
          merged.push(remote);
          toUpdateLocal.push(remote);
          updatedFromRemote += 1;
        } else if (local.deleted && !remote.deleted) {
          merged.push(local);
          pushedToRemote += 1;
        } else {
          merged.push(local);
          unchangedCount += 1;
        }
      }
    }
  }

  // 按创建时间/更新时间保持稳定顺序
  merged.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  return {
    merged,
    toUpdateLocal,
    addedFromRemote,
    updatedFromRemote,
    pushedToRemote,
    unchangedCount,
  };
}

/**
 * 根据同步配置实例化对应的 SyncProvider
 */
export function createSyncProvider(
  config: SyncConfig,
): ExtendedSyncProvider | null {
  if (config.activeProvider === 'webdav' && config.webdav) {
    return new WebDavSyncProvider(config.webdav);
  }
  if (config.activeProvider === 'supabase' && config.supabase) {
    return new SupabaseSyncProvider(config.supabase);
  }
  return null;
}

/**
 * 执行增量双向同步引擎：
 * 1. 拉取远端 manifest.json，按 updatedAt 与本地题目进行 Last-Write-Wins 双向合并（保留软删除标记）
 * 2. 严格增量下载本地缺失的 blobKey
 * 3. 严格增量上传远端缺失的 blobKey（绝不每次全量重传）
 * 4. 落盘本地变更并推送最新 manifest.json
 */
export async function runIncrementalSync(
  provider: SyncProvider,
  onProgress?: SyncProgressCallback,
): Promise<SyncResult> {
  const extendedProvider = provider as ExtendedSyncProvider;
  const emit = (level: SyncLogLevel, message: string) => {
    onProgress?.({ time: Date.now(), level, message });
  };

  emit('info', `开始同步（提供方：${provider.id}），正在拉取远端清单...`);
  const remoteManifest = await provider.pullManifest();
  const remoteQuestions = remoteManifest?.questions ?? [];

  if (!remoteManifest) {
    emit('info', '远端尚无 manifest.json，将作为首次初始化同步。');
  } else {
    emit('info', `已拉取远端清单，包含 ${remoteQuestions.length} 条记录。`);
  }

  // 读取本地全部题目（含软删除标记）和本地 Blob 索引（仅取主键，不把图片读入内存）
  const localQuestions = await db.questions.toArray();
  const localBlobPrimaryKeys = await db.blobs.toCollection().primaryKeys();
  const localBlobKeySet = new Set<string>(localBlobPrimaryKeys);

  emit(
    'info',
    `本地共 ${localQuestions.length} 条题目记录、${localBlobKeySet.size} 份本地图片资源，正在执行 LWW 合并...`,
  );

  const mergeResult = mergeQuestionLists(localQuestions, remoteQuestions);
  const {
    merged,
    toUpdateLocal,
    addedFromRemote,
    updatedFromRemote,
    pushedToRemote,
  } = mergeResult;

  emit(
    'info',
    `合并完成：新增拉取 ${addedFromRemote} 题、远端覆盖 ${updatedFromRemote} 题、待推送至云端 ${pushedToRemote} 题。`,
  );

  // 计算合并后所有有效（未软删除）题目引用的图片集合
  const referencedKeys = collectReferencedBlobKeys(merged);
  const referencedKeyList = Array.from(referencedKeys);

  // 1) 严格增量下载：仅下载本地缺失的 blobKey
  const missingLocalKeys = referencedKeyList.filter(
    (key) => !localBlobKeySet.has(key),
  );
  let downloadedBlobs = 0;
  const missingRemoteBlobs: string[] = [];

  if (missingLocalKeys.length > 0) {
    emit(
      'info',
      `检测到本地缺失 ${missingLocalKeys.length} 张图片，开始增量下载...`,
    );
    for (let i = 0; i < missingLocalKeys.length; i += 1) {
      const key = missingLocalKeys[i];
      emit('info', `正在下载图片 (${i + 1}/${missingLocalKeys.length})：${key}`);
      const blob = await provider.downloadBlob(key);
      if (blob) {
        await saveBlob(key, blob);
        localBlobKeySet.add(key);
        downloadedBlobs += 1;
      } else {
        missingRemoteBlobs.push(key);
        emit('warn', `远端未找到图片 ${key}，已跳过。`);
      }
    }
  } else {
    emit('info', '本地图片资源完整，无需下载。');
  }

  // 先落盘合并后的本地题目数据
  if (toUpdateLocal.length > 0) {
    await db.questions.bulkPut(toUpdateLocal);
    emit('info', `已向本地数据库写入 ${toUpdateLocal.length} 条题目更新。`);
  }

  // 2) 严格增量上传：仅上传远端缺失的 blobKey
  emit('info', '正在比对远端已有图片列表以计算增量上传集合...');
  let remoteBlobSet: Set<string> | null = null;
  if (extendedProvider.listRemoteBlobs) {
    remoteBlobSet = await extendedProvider.listRemoteBlobs();
  }

  const keysToUpload: string[] = [];
  let skippedBlobs = 0;

  if (remoteBlobSet !== null) {
    // 拿到远端真实目录列表，精确计算差集
    for (const key of referencedKeyList) {
      if (!localBlobKeySet.has(key)) {
        continue;
      }
      if (remoteBlobSet.has(key)) {
        skippedBlobs += 1;
      } else {
        keysToUpload.push(key);
      }
    }
  } else {
    // 兜底策略：结合远端既有 manifest 与 HEAD 存在性探测，避免全量重传
    const remoteManifestKeys = collectReferencedBlobKeys(remoteQuestions);
    for (const key of referencedKeyList) {
      if (!localBlobKeySet.has(key)) {
        continue;
      }
      if (remoteManifestKeys.has(key)) {
        skippedBlobs += 1;
        continue;
      }
      if (extendedProvider.hasBlob) {
        const exists = await extendedProvider.hasBlob(key);
        if (exists) {
          skippedBlobs += 1;
          continue;
        }
      }
      keysToUpload.push(key);
    }
  }

  let uploadedBlobs = 0;
  if (keysToUpload.length > 0) {
    emit(
      'info',
      `检测到远端缺失 ${keysToUpload.length} 张图片（跳过已存在 ${skippedBlobs} 张），开始增量上传...`,
    );
    for (let i = 0; i < keysToUpload.length; i += 1) {
      const key = keysToUpload[i];
      const blob = await getBlob(key);
      if (!blob) {
        emit('warn', `本地未能读取图片 ${key}，已跳过上传。`);
        continue;
      }
      emit('info', `正在上传图片 (${i + 1}/${keysToUpload.length})：${key}`);
      await provider.uploadBlob(key, blob);
      uploadedBlobs += 1;
    }
  } else {
    emit('info', `远端图片均为最新（跳过 ${skippedBlobs} 张），无需上传。`);
  }

  // 3) 仅在有变更或远端尚无清单时推送最新 manifest.json
  const syncedAt = Date.now();
  const shouldPushManifest =
    !remoteManifest || pushedToRemote > 0 || uploadedBlobs > 0;

  if (shouldPushManifest) {
    const nextManifest: SyncManifest = {
      version: 1,
      updatedAt: syncedAt,
      questions: merged,
    };
    emit('info', '正在推送最新 manifest.json 至云端...');
    await provider.pushManifest(nextManifest);
  } else {
    emit('info', '云端清单与本地完全一致，无需重复上传 manifest.json。');
  }

  const activeQuestions = merged.filter((q) => !q.deleted).length;
  emit(
    'success',
    `同步完成！当前有效题目 ${activeQuestions} 题（下载图片 ${downloadedBlobs} 张，上传图片 ${uploadedBlobs} 张）。`,
  );

  return {
    syncedAt,
    totalQuestions: merged.length,
    activeQuestions,
    addedFromRemote,
    updatedFromRemote,
    pushedToRemote,
    downloadedBlobs,
    uploadedBlobs,
    skippedBlobs,
    missingRemoteBlobs,
  };
}

/**
 * 基于当前 SyncConfig 执行完整同步，并在成功后自动更新 lastSyncAt
 */
export async function runSyncWithConfig(
  config: SyncConfig,
  onProgress?: SyncProgressCallback,
): Promise<SyncResult> {
  const provider = createSyncProvider(config);
  if (!provider) {
    throw new Error('当前为「仅本地」模式或同步配置不完整，请先完成云端同步配置');
  }

  const result = await runIncrementalSync(provider, onProgress);
  await saveSyncConfig({
    ...config,
    lastSyncAt: result.syncedAt,
  });

  return result;
}

import {
  db,
  getBlob,
  getSyncConfig,
  nextUpdatedAt,
  saveBlob,
  saveSyncConfig,
} from '../../db';
import type {
  FolderItem,
  MistakeQuestion,
  SyncConfig,
  SyncManifest,
  SyncProvider,
} from '../../types/schema';
import { appLogger } from '../../utils/appLogger';
import { isValidBlobKey } from '../../utils/id';
import { SupabaseSyncProvider } from './supabaseAdapter';
import { type ExtendedSyncProvider, WebDavSyncProvider } from './webdavAdapter';

type SyncLogLevel = 'info' | 'success' | 'warn' | 'error';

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

export interface FolderMergeResult {
  merged: FolderItem[];
  toUpdateLocal: FolderItem[];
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

// 模块级单飞锁：防止多处触发或切页重入并发同步导致数据竞争
let activeSyncPromise: Promise<SyncResult> | null = null;

/**
 * 收集题目列表中所有未软删除题目引用的全部合法图片 blobKey（去重）
 */
export function collectReferencedBlobKeys(
  questions: MistakeQuestion[],
): Set<string> {
  const keys = new Set<string>();
  for (const q of questions) {
    if (q.deleted) {
      continue;
    }
    const sourceKey = q.sourceBlobKey?.trim();
    if (sourceKey && isValidBlobKey(sourceKey)) {
      keys.add(sourceKey);
    }
    const cropKey = q.croppedQuestionBlobKey?.trim();
    if (cropKey && isValidBlobKey(cropKey)) {
      keys.add(cropKey);
    }
    if (Array.isArray(q.figures)) {
      for (const fig of q.figures) {
        const figKey = fig?.blobKey?.trim();
        if (figKey && isValidBlobKey(figKey)) {
          keys.add(figKey);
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

  // 按更新时间保持稳定顺序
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
 * 按文件夹 updatedAt 执行 Last-Write-Wins（LWW）双向合并，完整保留 deleted: true 软删除墓碑
 */
export function mergeFolderLists(
  localFolders: FolderItem[],
  remoteFolders: FolderItem[],
): FolderMergeResult {
  const localMap = new Map<string, FolderItem>();
  for (const f of localFolders) {
    localMap.set(f.id, f);
  }

  const remoteMap = new Map<string, FolderItem>();
  for (const f of remoteFolders) {
    remoteMap.set(f.id, f);
  }

  const allIds = new Set<string>([...localMap.keys(), ...remoteMap.keys()]);
  const merged: FolderItem[] = [];
  const toUpdateLocal: FolderItem[] = [];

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

  merged.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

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
 * 在 Dexie 事务内逐条比对 updatedAt 后落盘远端题目与文件夹，防止同步期间用户的本地编辑被旧快照覆盖
 */
async function applyLocalUpdatesInTransaction(
  questionCandidates: MistakeQuestion[],
  folderCandidates: FolderItem[] = [],
): Promise<{ appliedQuestions: number; appliedFolders: number }> {
  if (questionCandidates.length === 0 && folderCandidates.length === 0) {
    return { appliedQuestions: 0, appliedFolders: 0 };
  }

  let appliedQuestions = 0;
  let appliedFolders = 0;
  await db.transaction('rw', [db.questions, db.folders], async () => {
    for (const incoming of folderCandidates) {
      const current = await db.folders.get(incoming.id);
      if (!current) {
        await db.folders.put(incoming);
        appliedFolders += 1;
        continue;
      }

      const currentTs = Number(current.updatedAt) || 0;
      const incomingTs = Number(incoming.updatedAt) || 0;

      if (
        incomingTs > currentTs ||
        (incomingTs === currentTs && !current.deleted && incoming.deleted)
      ) {
        await db.folders.put({
          ...incoming,
          updatedAt: incomingTs > currentTs ? incomingTs : nextUpdatedAt(currentTs),
        });
        appliedFolders += 1;
      }
    }

    for (const incoming of questionCandidates) {
      const current = await db.questions.get(incoming.id);
      if (!current) {
        await db.questions.put(incoming);
        appliedQuestions += 1;
        continue;
      }

      const currentTs = Number(current.updatedAt) || 0;
      const incomingTs = Number(incoming.updatedAt) || 0;

      if (
        incomingTs > currentTs ||
        (incomingTs === currentTs && !current.deleted && incoming.deleted)
      ) {
        await db.questions.put({
          ...incoming,
          updatedAt: incomingTs > currentTs ? incomingTs : nextUpdatedAt(currentTs),
        });
        appliedQuestions += 1;
      }
    }
  });

  return { appliedQuestions, appliedFolders };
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
 * 内部增量同步实现（由模块级单飞锁保护）
 */
async function runIncrementalSyncInternal(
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
  const remoteFolders = Array.isArray(remoteManifest?.folders) ? remoteManifest.folders : [];

  if (!remoteManifest) {
    emit('info', '远端尚无 manifest.json，将作为首次初始化同步。');
  } else {
    emit(
      'info',
      `已拉取远端清单，包含 ${remoteQuestions.length} 条题目记录、${remoteFolders.length} 个来源文件夹。`,
    );
  }

  // 读取本地全部题目与文件夹（含软删除标记）和本地 Blob 索引（仅取主键，不把图片读入内存）
  const localQuestions = await db.questions.toArray();
  const localFolders = await db.folders.toArray();
  const localBlobPrimaryKeys = await db.blobs.toCollection().primaryKeys();
  const localBlobKeySet = new Set<string>(localBlobPrimaryKeys);

  emit(
    'info',
    `本地共 ${localQuestions.length} 条题目记录、${localFolders.length} 个文件夹、${localBlobKeySet.size} 份本地图片资源，正在执行 LWW 合并...`,
  );

  const mergeResult = mergeQuestionLists(localQuestions, remoteQuestions);
  const folderMergeResult = mergeFolderLists(localFolders, remoteFolders);
  let totalAddedFromRemote = mergeResult.addedFromRemote;
  let totalUpdatedFromRemote = mergeResult.updatedFromRemote;

  emit(
    'info',
    `合并完成：题目新增拉取 ${mergeResult.addedFromRemote}、远端覆盖 ${mergeResult.updatedFromRemote}、待推送 ${mergeResult.pushedToRemote}；文件夹拉取 ${folderMergeResult.toUpdateLocal.length}、待推送 ${folderMergeResult.pushedToRemote}。`,
  );

  // 计算合并后所有有效（未软删除）题目引用的图片集合
  const referencedKeys = collectReferencedBlobKeys(mergeResult.merged);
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
      if (blob && blob.size > 0) {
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

  // 在 Dexie 事务内比对 updatedAt 后落盘远端题目与文件夹
  if (mergeResult.toUpdateLocal.length > 0 || folderMergeResult.toUpdateLocal.length > 0) {
    const { appliedQuestions, appliedFolders } = await applyLocalUpdatesInTransaction(
      mergeResult.toUpdateLocal,
      folderMergeResult.toUpdateLocal,
    );
    emit(
      'info',
      `已向本地数据库事务写入 ${appliedQuestions} 条题目与 ${appliedFolders} 个文件夹更新。`,
    );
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
  const uploadedKeySet = new Set<string>();
  if (keysToUpload.length > 0) {
    emit(
      'info',
      `检测到远端缺失 ${keysToUpload.length} 张图片（跳过已存在 ${skippedBlobs} 张），开始增量上传...`,
    );
    for (let i = 0; i < keysToUpload.length; i += 1) {
      const key = keysToUpload[i];
      const blob = await getBlob(key);
      if (!blob || blob.size === 0) {
        emit('warn', `本地未能读取有效图片 ${key}，已跳过上传。`);
        continue;
      }
      emit('info', `正在上传图片 (${i + 1}/${keysToUpload.length})：${key}`);
      await provider.uploadBlob(key, blob);
      uploadedBlobs += 1;
      uploadedKeySet.add(key);
      remoteBlobSet?.add(key);
    }
  } else {
    emit('info', `远端图片均为最新（跳过 ${skippedBlobs} 张），无需上传。`);
  }

  // 3) 图片传输结束后、推送 manifest.json 前再拉取一次远端清单做二次合并，防止覆盖他端并发修改
  emit('info', '正在复核远端最新清单以执行二次合并...');
  const latestRemoteManifest = await provider.pullManifest();
  const latestRemoteQuestions = latestRemoteManifest?.questions ?? [];
  const latestRemoteFolders = Array.isArray(latestRemoteManifest?.folders)
    ? latestRemoteManifest.folders
    : [];
  const freshLocalQuestions = await db.questions.toArray();
  const freshLocalFolders = await db.folders.toArray();
  const finalMerge = mergeQuestionLists(freshLocalQuestions, latestRemoteQuestions);
  const finalFolderMerge = mergeFolderLists(freshLocalFolders, latestRemoteFolders);

  if (finalMerge.toUpdateLocal.length > 0 || finalFolderMerge.toUpdateLocal.length > 0) {
    // 补充下载二次合并新发现的本地缺失图片
    const extraNeededKeys = Array.from(
      collectReferencedBlobKeys(finalMerge.toUpdateLocal),
    ).filter((key) => !localBlobKeySet.has(key));

    for (const key of extraNeededKeys) {
      emit('info', `补充下载二次合并新增图片：${key}`);
      const blob = await provider.downloadBlob(key);
      if (blob && blob.size > 0) {
        await saveBlob(key, blob);
        localBlobKeySet.add(key);
        downloadedBlobs += 1;
      } else {
        missingRemoteBlobs.push(key);
        emit('warn', `远端未找到图片 ${key}，已跳过。`);
      }
    }

    const { appliedQuestions, appliedFolders } = await applyLocalUpdatesInTransaction(
      finalMerge.toUpdateLocal,
      finalFolderMerge.toUpdateLocal,
    );
    totalAddedFromRemote += finalMerge.addedFromRemote;
    totalUpdatedFromRemote += finalMerge.updatedFromRemote;
    emit(
      'info',
      `二次合并已向本地补充写入 ${appliedQuestions} 条题目与 ${appliedFolders} 个文件夹新变更。`,
    );
  }

  // 若二次合并纳入了同步期间本地新拍的题目，推送清单前再比对并补传缺失的本地图片
  const finalReferencedKeys = Array.from(collectReferencedBlobKeys(finalMerge.merged));
  const latestRemoteManifestKeys = collectReferencedBlobKeys(latestRemoteQuestions);
  const extraKeysToUpload: string[] = [];

  for (const key of finalReferencedKeys) {
    if (uploadedKeySet.has(key)) {
      continue;
    }
    if (remoteBlobSet !== null) {
      if (remoteBlobSet.has(key)) continue;
    } else if (latestRemoteManifestKeys.has(key)) {
      continue;
    }

    // 仅补传第一轮未处理的或同步期间本地新写入的图片
    if (!referencedKeys.has(key)) {
      if (remoteBlobSet === null && extendedProvider.hasBlob) {
        const exists = await extendedProvider.hasBlob(key);
        if (exists) continue;
      }
      extraKeysToUpload.push(key);
    }
  }

  if (extraKeysToUpload.length > 0) {
    emit(
      'info',
      `检测到同步期间本地新增 ${extraKeysToUpload.length} 张图片，推送清单前先补传...`,
    );
    for (let i = 0; i < extraKeysToUpload.length; i += 1) {
      const key = extraKeysToUpload[i];
      const blob = await getBlob(key);
      if (!blob || blob.size === 0) {
        emit('warn', `本地未能读取新增图片 ${key}，已跳过补传。`);
        continue;
      }
      emit('info', `正在补传图片 (${i + 1}/${extraKeysToUpload.length})：${key}`);
      await provider.uploadBlob(key, blob);
      uploadedBlobs += 1;
      uploadedKeySet.add(key);
      remoteBlobSet?.add(key);
    }
  }

  // 仅当远端尚无清单、或确有题目/文件夹本地新变更需要上推时才推送 manifest.json
  const syncedAt = nextUpdatedAt(latestRemoteManifest?.updatedAt);
  const shouldPushManifest =
    !latestRemoteManifest ||
    finalMerge.pushedToRemote > 0 ||
    finalFolderMerge.pushedToRemote > 0 ||
    (finalFolderMerge.merged.length > 0 && !Array.isArray(latestRemoteManifest.folders));

  if (shouldPushManifest) {
    const nextManifest: SyncManifest = {
      version: 1,
      updatedAt: syncedAt,
      questions: finalMerge.merged,
      folders: finalFolderMerge.merged,
    };
    emit('info', '正在推送最新 manifest.json 至云端...');
    await provider.pushManifest(nextManifest);
  } else {
    emit('info', '云端清单与本地完全一致，无需重复上传 manifest.json。');
  }

  const activeQuestions = finalMerge.merged.filter((q) => !q.deleted).length;
  emit(
    'success',
    `同步完成！当前有效题目 ${activeQuestions} 题（下载图片 ${downloadedBlobs} 张，上传图片 ${uploadedBlobs} 张）。`,
  );

  return {
    syncedAt,
    totalQuestions: finalMerge.merged.length,
    activeQuestions,
    addedFromRemote: totalAddedFromRemote,
    updatedFromRemote: totalUpdatedFromRemote,
    pushedToRemote: finalMerge.pushedToRemote,
    downloadedBlobs,
    uploadedBlobs,
    skippedBlobs,
    missingRemoteBlobs,
  };
}

/**
 * 执行增量双向同步引擎（带模块级单飞锁防止并发重入）：
 * 1. 拉取远端 manifest.json，按 updatedAt 与本地题目进行 Last-Write-Wins 双向合并（保留软删除标记）
 * 2. 严格增量下载本地缺失的 blobKey 并通过 Dexie 事务落盘
 * 3. 严格增量上传远端缺失的 blobKey
 * 4. 推送前二次拉取远端清单合并，仅确有变更时推送 manifest.json
 */
async function runIncrementalSync(
  provider: SyncProvider,
  onProgress?: SyncProgressCallback,
): Promise<SyncResult> {
  if (activeSyncPromise) {
    throw new Error('同步正在进行中，请等待当前任务完成后再试');
  }

  const task = runIncrementalSyncInternal(provider, onProgress);
  activeSyncPromise = task;
  try {
    return await task;
  } finally {
    activeSyncPromise = null;
  }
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

  const startedAt = performance.now();
  try {
    const result = await runIncrementalSync(provider, onProgress);
    const latestConfig = await getSyncConfig();
    await saveSyncConfig({
      ...latestConfig,
      lastSyncAt: result.syncedAt,
    });
    const durationMs = Math.round(performance.now() - startedAt);
    appLogger.info(
      'sync',
      `云同步完成 (${(durationMs / 1000).toFixed(1)}s)`,
      {
        provider: provider.id,
        durationMs,
        activeQuestions: result.activeQuestions,
        addedFromRemote: result.addedFromRemote,
        updatedFromRemote: result.updatedFromRemote,
        pushedToRemote: result.pushedToRemote,
        downloadedBlobs: result.downloadedBlobs,
        uploadedBlobs: result.uploadedBlobs,
        missingRemoteBlobs: result.missingRemoteBlobs.length,
      },
      { alwaysRecord: true },
    );
    return result;
  } catch (err) {
    const durationMs = Math.round(performance.now() - startedAt);
    appLogger.error('sync', '云同步失败', {
      provider: provider.id,
      durationMs,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

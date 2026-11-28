import { useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../db';
import type { BlobRecord } from '../types/schema';

interface PoolEntry {
  url: string;
  updatedAt: number;
  refs: number;
}

interface HeldEntry {
  url: string;
  updatedAt: number;
}

// 全局引用计数 Blob ObjectURL 缓存池：跨页面/跨卡片共享同一份 ObjectURL，避免重复创建与闪图
const activePool = new Map<string, PoolEntry>();
// 记录已被新版本替代但仍有旧组件尚未完成重绘的 URL 引用计数，待归零后再延迟释放
const retiredUrlRefs = new Map<string, number>();

function deferRevokeObjectUrl(url: string): void {
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      URL.revokeObjectURL(url);
    });
  } else {
    window.setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 16);
  }
}

function acquireBlobUrl(key: string, blob: Blob, updatedAt: number): string {
  const existing = activePool.get(key);
  if (existing && existing.updatedAt === updatedAt) {
    existing.refs += 1;
    return existing.url;
  }

  if (existing) {
    // 将旧版本 URL 移入待退休表，等持有它的组件释放完再于下一动画帧 revoke
    if (existing.refs > 0) {
      retiredUrlRefs.set(
        existing.url,
        (retiredUrlRefs.get(existing.url) ?? 0) + existing.refs,
      );
    } else {
      deferRevokeObjectUrl(existing.url);
    }
  }

  const nextUrl = URL.createObjectURL(blob);
  activePool.set(key, { url: nextUrl, updatedAt, refs: 1 });
  return nextUrl;
}

function releaseBlobUrl(key: string, url: string): void {
  const active = activePool.get(key);
  if (active && active.url === url) {
    active.refs -= 1;
    if (active.refs <= 0) {
      activePool.delete(key);
      deferRevokeObjectUrl(active.url);
    }
    return;
  }

  const retiredCount = retiredUrlRefs.get(url);
  if (retiredCount !== undefined) {
    if (retiredCount <= 1) {
      retiredUrlRefs.delete(url);
      deferRevokeObjectUrl(url);
    } else {
      retiredUrlRefs.set(url, retiredCount - 1);
    }
  }
}

/**
 * 统一的响应式 Blob ObjectURL Hook（基于全局引用计数池）：
 * - useLiveQuery 默认值为 undefined 并带守卫，防止键集变化时误清空并 revoke 仍在展示的 URL
 * - 旧 URL 延迟到下一动画帧（requestAnimationFrame）释放，杜绝重渲染期间闪图
 */
export function useBlobUrls(keys: string[]): Record<string, string> {
  const normalizedKeys = useMemo(() => {
    const unique = new Set<string>();
    for (const key of keys) {
      if (key) {
        unique.add(key);
      }
    }
    return Array.from(unique).sort();
  }, [keys]);

  const querySignature = normalizedKeys.join('\u0000');

  const records = useLiveQuery<BlobRecord[], undefined>(
    async () => {
      if (normalizedKeys.length === 0) {
        return [];
      }
      const list = await db.blobs.bulkGet(normalizedKeys);
      return list.filter(
        (item): item is BlobRecord => Boolean(item && item.blob instanceof Blob),
      );
    },
    [querySignature],
    undefined,
  );

  const heldRef = useRef<Map<string, HeldEntry>>(new Map());
  const [urlMap, setUrlMap] = useState<Record<string, string>>({});

  useEffect(() => {
    // 键集变动查询尚未返回时直接跳过，避免把仍在显示的 ObjectURL 全量清空导致闪图
    if (records === undefined) {
      return;
    }

    const held = heldRef.current;
    const activeKeys = new Set<string>();
    const toRelease: Array<[string, string]> = [];
    let changed = false;

    // 1. 先为新出现或已更新的记录获取引用，确保未变动的 URL 引用计数不会中途归零
    for (const record of records) {
      if (!(record.blob instanceof Blob)) {
        continue;
      }
      activeKeys.add(record.key);
      const prev = held.get(record.key);
      if (!prev || prev.updatedAt !== record.updatedAt) {
        const nextUrl = acquireBlobUrl(record.key, record.blob, record.updatedAt);
        if (prev) {
          toRelease.push([record.key, prev.url]);
        }
        held.set(record.key, { url: nextUrl, updatedAt: record.updatedAt });
        changed = true;
      }
    }

    // 2. 收集已离开当前键集的条目
    for (const [key, entry] of held.entries()) {
      if (!activeKeys.has(key)) {
        toRelease.push([key, entry.url]);
        held.delete(key);
        changed = true;
      }
    }

    // 3. 释放不再需要的引用（引用归零时会在下一动画帧 revoke）
    for (const [key, url] of toRelease) {
      releaseBlobUrl(key, url);
    }

    if (changed) {
      const nextMap: Record<string, string> = {};
      held.forEach((entry, key) => {
        nextMap[key] = entry.url;
      });
      setUrlMap(nextMap);
    }
  }, [records]);

  // 组件卸载时释放本组件持有的全部引用
  useEffect(() => {
    const held = heldRef.current;
    return () => {
      held.forEach((entry, key) => {
        releaseBlobUrl(key, entry.url);
      });
      held.clear();
    };
  }, []);

  return urlMap;
}

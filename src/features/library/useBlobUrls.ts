import { useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../../db';

interface CachedUrlEntry {
  updatedAt: number;
  url: string;
}

/**
 * 响应式读取指定 blobKeys 对应的本地图片 ObjectURL，并在变更或卸载时自动释放内存
 */
export function useBlobUrls(keys: string[]): Record<string, string> {
  // 对 key 列表去重排序，避免引用抖动触发多余查询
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

  const records = useLiveQuery(
    async () => {
      if (normalizedKeys.length === 0) {
        return [];
      }
      const list = await db.blobs.bulkGet(normalizedKeys);
      return list.filter((item): item is NonNullable<typeof item> => Boolean(item));
    },
    [querySignature],
    [],
  );

  const cacheRef = useRef<Map<string, CachedUrlEntry>>(new Map());
  const [urlMap, setUrlMap] = useState<Record<string, string>>({});

  useEffect(() => {
    const cache = cacheRef.current;
    const activeKeys = new Set<string>();
    let changed = false;

    for (const record of records) {
      activeKeys.add(record.key);
      const existing = cache.get(record.key);
      if (!existing || existing.updatedAt !== record.updatedAt) {
        if (existing) {
          URL.revokeObjectURL(existing.url);
        }
        const nextUrl = URL.createObjectURL(record.blob);
        cache.set(record.key, { updatedAt: record.updatedAt, url: nextUrl });
        changed = true;
      }
    }

    // 回收不再使用的 ObjectURL
    for (const [key, entry] of cache.entries()) {
      if (!activeKeys.has(key)) {
        URL.revokeObjectURL(entry.url);
        cache.delete(key);
        changed = true;
      }
    }

    if (changed) {
      const nextMap: Record<string, string> = {};
      cache.forEach((entry, key) => {
        nextMap[key] = entry.url;
      });
      setUrlMap(nextMap);
    }
  }, [records]);

  // 组件卸载时彻底释放全部 ObjectURL
  useEffect(() => {
    const cache = cacheRef.current;
    return () => {
      cache.forEach((entry) => URL.revokeObjectURL(entry.url));
      cache.clear();
    };
  }, []);

  return urlMap;
}

import { useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../../db';

interface CachedBlobEntry {
  updatedAt: number;
  url: string;
}

/**
 * 打印引擎专用的本地图片 Blob URL 响应式缓存 Hook
 */
export function usePrintBlobUrls(keys: string[]): Record<string, string> {
  const normalizedKeys = useMemo(() => {
    const unique = new Set<string>();
    for (const key of keys) {
      if (key) {
        unique.add(key);
      }
    }
    return Array.from(unique).sort();
  }, [keys]);

  const signature = normalizedKeys.join('\u0000');

  const records = useLiveQuery(
    async () => {
      if (normalizedKeys.length === 0) {
        return [];
      }
      const list = await db.blobs.bulkGet(normalizedKeys);
      return list.filter((item): item is NonNullable<typeof item> => Boolean(item));
    },
    [signature],
    [],
  );

  const cacheRef = useRef<Map<string, CachedBlobEntry>>(new Map());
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
        cache.set(record.key, {
          updatedAt: record.updatedAt,
          url: URL.createObjectURL(record.blob),
        });
        changed = true;
      }
    }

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

  useEffect(() => {
    const cache = cacheRef.current;
    return () => {
      cache.forEach((entry) => URL.revokeObjectURL(entry.url));
      cache.clear();
    };
  }, []);

  return urlMap;
}

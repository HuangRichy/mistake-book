/**
 * 进程内 + 跨标签页（Web Locks API）同步/备份恢复互斥锁
 * - 避免 ZIP 备份导入/导出与增量云同步在单标签或多标签间并发交错写库
 * - 带锁等待超时兜底，防止某个异常挂起的标签页永久阻塞同步流程
 */
const SYNC_WEB_LOCK_NAME = 'mistake-book:sync-operation-lock';
const DEFAULT_LOCK_TIMEOUT_MS = 60_000;

let mutexTail: Promise<void> = Promise.resolve();

async function runWithInProcessMutex<T>(
  task: () => Promise<T>,
  timeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
): Promise<T> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const previous = mutexTail;
  mutexTail = previous.then(() => gate);

  let timedOut = false;
  let acquired = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  try {
    if (timeoutMs > 0) {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          if (!acquired) {
            timedOut = true;
            // Release this waiter's gate so subsequent waiters are not wedged behind a skipped task.
            // Because mutexTail chains previous -> gate, later waiters still wait for `previous` to finish.
            release();
            reject(new Error('等待其他同步/备份操作超时，请稍后重试'));
          }
        }, timeoutMs);
      });
      await Promise.race([
        previous.then(() => {
          if (!timedOut) {
            acquired = true;
          }
        }),
        timeoutPromise,
      ]);
    } else {
      await previous;
      acquired = true;
    }
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  try {
    return await task();
  } finally {
    release();
  }
}

interface NavigatorLockManagerLike {
  request<T>(
    name: string,
    options: { mode: 'exclusive'; signal?: AbortSignal },
    callback: (lock: unknown) => Promise<T>,
  ): Promise<T>;
}

function getWebLocksApi(): NavigatorLockManagerLike | null {
  if (typeof navigator === 'undefined') return null;
  const locks = (navigator as unknown as { locks?: NavigatorLockManagerLike }).locks;
  if (!locks || typeof locks.request !== 'function') return null;
  return locks;
}

export interface SyncLockOptions {
  timeoutMs?: number;
}

export async function withSyncOperationLock<T>(
  task: () => Promise<T>,
  options?: SyncLockOptions,
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const locks = getWebLocksApi();

  if (!locks) {
    return runWithInProcessMutex(task, timeoutMs);
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let lockAcquired = false;
    const abortController =
      typeof AbortController !== 'undefined' ? new AbortController() : null;

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (!lockAcquired && !settled) {
              settled = true;
              abortController?.abort();
              reject(new Error('等待其他标签页完成同步/备份操作超时，请稍后重试'));
            }
          }, timeoutMs)
        : null;

    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
      }
    };

    locks
      .request(
        SYNC_WEB_LOCK_NAME,
        {
          mode: 'exclusive',
          ...(abortController ? { signal: abortController.signal } : {}),
        },
        async () => {
          lockAcquired = true;
          clearTimer();
          if (settled) {
            return;
          }
          try {
            const result = await runWithInProcessMutex(task, timeoutMs);
            if (!settled) {
              settled = true;
              resolve(result);
            }
          } catch (err) {
            if (!settled) {
              settled = true;
              reject(err);
            }
          }
        },
      )
      .catch((err) => {
        clearTimer();
        if (settled) return;
        // 部分 WebView 在隐私模式下可能存在 locks 对象但调用抛 SecurityError/NotSupportedError，安全回退为进程内互斥锁
        const name = err instanceof Error ? err.name : '';
        if (name === 'SecurityError' || name === 'NotSupportedError') {
          runWithInProcessMutex(task, timeoutMs).then(
            (val) => {
              if (!settled) {
                settled = true;
                resolve(val);
              }
            },
            (innerErr) => {
              if (!settled) {
                settled = true;
                reject(innerErr);
              }
            },
          );
          return;
        }
        settled = true;
        reject(err);
      });
  });
}

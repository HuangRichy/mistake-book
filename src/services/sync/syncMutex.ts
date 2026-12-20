/**
 * 进程内同步/备份恢复共享异步互斥锁，避免 ZIP 备份导入与增量云同步并发交错写库
 */
let mutexTail: Promise<void> = Promise.resolve();

export async function withSyncOperationLock<T>(task: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const previous = mutexTail;
  mutexTail = previous.then(() => gate);
  await previous;
  try {
    return await task();
  } finally {
    release();
  }
}

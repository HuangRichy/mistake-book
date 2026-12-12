import { useEffect } from 'react';
import { useIsTabActive } from './tabActive';

let lockCount = 0;
let savedOverflow = '';

export function acquireBodyScrollLock(): () => void {
  if (typeof document === 'undefined') {
    return () => undefined;
  }
  if (lockCount === 0) {
    savedOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  lockCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    lockCount = Math.max(0, lockCount - 1);
    if (lockCount === 0) {
      document.body.style.overflow = savedOverflow;
    }
  };
}

export function useBodyScrollLock(locked = true): void {
  const isTabActive = useIsTabActive();
  const effectiveLocked = locked && isTabActive;
  useEffect(() => {
    if (!effectiveLocked) return;
    return acquireBodyScrollLock();
  }, [effectiveLocked]);
}

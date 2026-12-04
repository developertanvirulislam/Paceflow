import { useEffect, useState } from 'react';

export function useWallClock(intervalMs = 30000): Date {
  const [now, setNow] = useState<Date>(() => new Date());

  useEffect(() => {
    const updateClock = () => setNow(new Date());
    const timer = setInterval(updateClock, intervalMs);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        updateClock();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [intervalMs]);

  return now;
}

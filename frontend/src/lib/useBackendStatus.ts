import { useCallback, useEffect, useState } from 'react';

export interface BackendStatus {
  isOnline: boolean;
  isBackendAvailable: boolean;
  reconnectCount: number;
  markBackendAvailable: () => void;
  markBackendUnavailable: () => void;
}

export function useBackendStatus(): BackendStatus {
  const [isOnline, setIsOnline] = useState(
    () => typeof navigator === 'undefined' || navigator.onLine,
  );
  const [isBackendAvailable, setIsBackendAvailable] = useState(true);
  const [reconnectCount, setReconnectCount] = useState(0);
  const markBackendAvailable = useCallback(() => setIsBackendAvailable(true), []);
  const markBackendUnavailable = useCallback(() => setIsBackendAvailable(false), []);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      setReconnectCount((count) => count + 1);
    };
    const handleOffline = () => {
      setIsOnline(false);
      setIsBackendAvailable(false);
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  return {
    isOnline,
    isBackendAvailable,
    reconnectCount,
    markBackendAvailable,
    markBackendUnavailable,
  };
}

import { useCallback, useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  clearCachedDriveToken,
  initGoogleAuth,
  reconnectGoogleDrive,
  signInWithGoogleDrive,
  signOutGoogleDrive,
  tryRefreshDriveTokenSilently,
} from '../services/googleAuth';
import { checkServerHealth } from '../services/geminiClient';

interface UseGoogleDriveAuthOptions {
  onError: (message: string | null) => void;
}

export function useGoogleDriveAuth({ onError }: UseGoogleDriveAuthOptions) {
  const [user, setUser] = useState<User | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [needsReconnect, setNeedsReconnect] = useState(false);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [geminiConfigured, setGeminiConfigured] = useState(true);
  const [cloudRenderConfigured, setCloudRenderConfigured] = useState(false);

  useEffect(() => {
    const unsubscribe = initGoogleAuth(
      (authedUser, token) => {
        setUser(authedUser);
        setAccessToken(token);
        setNeedsReconnect(false);
      },
      (reconnectUser) => {
        setUser(reconnectUser);
        setAccessToken(null);
        setNeedsReconnect(true);
      },
      () => {
        setUser(null);
        setAccessToken(null);
        setNeedsReconnect(false);
      }
    );

    checkServerHealth().then((health) => {
      setGeminiConfigured(health.geminiConfigured);
      setCloudRenderConfigured(health.cloudRenderConfigured);
    });

    return unsubscribe;
  }, []);

  const clearAuthSession = useCallback(() => {
    clearCachedDriveToken();
    setAccessToken(null);
    setNeedsReconnect(Boolean(user));
  }, [user]);

  const refreshDriveTokenSilently = useCallback(async (): Promise<string | null> => {
    const session = await tryRefreshDriveTokenSilently();
    if (!session) return null;
    setUser(session.user);
    setAccessToken(session.accessToken);
    setNeedsReconnect(false);
    return session.accessToken;
  }, []);

  const handleGoogleLogin = useCallback(async (): Promise<string | null> => {
    onError(null);
    setIsLoggingIn(true);
    try {
      const session = await signInWithGoogleDrive();
      setUser(session.user);
      setAccessToken(session.accessToken);
      setNeedsReconnect(false);
      return session.accessToken;
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'No se pudo iniciar sesión con Google Drive.';
      onError(message);
      return null;
    } finally {
      setIsLoggingIn(false);
    }
  }, [onError]);

  const handleReconnect = useCallback(async (): Promise<string | null> => {
    onError(null);
    setIsLoggingIn(true);
    try {
      const session = await reconnectGoogleDrive();
      setUser(session.user);
      setAccessToken(session.accessToken);
      setNeedsReconnect(false);
      return session.accessToken;
    } catch {
      onError('No se pudo reconectar con Google. Vuelve a intentarlo.');
      return null;
    } finally {
      setIsLoggingIn(false);
    }
  }, [onError]);

  const handleGoogleLogout = useCallback(async () => {
    await signOutGoogleDrive();
    setUser(null);
    setAccessToken(null);
    setNeedsReconnect(false);
  }, []);

  return {
    user,
    accessToken,
    needsReconnect,
    isLoggingIn,
    geminiConfigured,
    cloudRenderConfigured,
    isDriveConnected: Boolean(user && accessToken),
    handleGoogleLogin,
    handleReconnect,
    handleGoogleLogout,
    refreshDriveTokenSilently,
    clearAuthSession,
  };
}

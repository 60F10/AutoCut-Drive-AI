import { useCallback, useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  clearCachedDriveToken,
  initGoogleAuth,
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
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [geminiConfigured, setGeminiConfigured] = useState(true);
  const [cloudRenderConfigured, setCloudRenderConfigured] = useState(false);

  useEffect(() => {
    const unsubscribe = initGoogleAuth(
      (authedUser, token) => {
        setUser(authedUser);
        setAccessToken(token);
      },
      () => {
        setUser(null);
        setAccessToken(null);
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
    setUser(null);
    setAccessToken(null);
  }, []);

  const refreshDriveTokenSilently = useCallback(async (): Promise<string | null> => {
    const session = await tryRefreshDriveTokenSilently();
    if (!session) return null;
    setUser(session.user);
    setAccessToken(session.accessToken);
    return session.accessToken;
  }, []);

  const handleGoogleLogin = useCallback(async (): Promise<string | null> => {
    onError(null);
    setIsLoggingIn(true);
    try {
      const session = await signInWithGoogleDrive();
      setUser(session.user);
      setAccessToken(session.accessToken);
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

  const handleGoogleLogout = useCallback(async () => {
    await signOutGoogleDrive();
    setUser(null);
    setAccessToken(null);
  }, []);

  return {
    user,
    accessToken,
    isLoggingIn,
    geminiConfigured,
    cloudRenderConfigured,
    isDriveConnected: Boolean(user && accessToken),
    handleGoogleLogin,
    handleGoogleLogout,
    refreshDriveTokenSilently,
    clearAuthSession,
  };
}

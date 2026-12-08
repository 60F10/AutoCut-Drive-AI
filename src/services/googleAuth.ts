import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  reauthenticateWithPopup,
  signInWithPopup,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';
import {
  clearDriveSession,
  getSafeLocalStorage,
  loadDriveSession,
  loadLastEmail,
  saveDriveSession,
} from '../utils/driveTokenStore';

export const DRIVE_SCOPES = ['https://www.googleapis.com/auth/drive'] as const;

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
const auth = getAuth(app);

const provider = new GoogleAuthProvider();
for (const scope of DRIVE_SCOPES) {
  provider.addScope(scope);
}
provider.setCustomParameters({
  prompt: 'select_account',
});

// Access token de Drive en memoria y copia con caducidad (55 min) en localStorage para sobrevivir al cierre de la PWA. Nunca se guarda el refresh token.
let cachedAccessToken: string | null = null;
let isSigningIn = false;

export interface AuthSession {
  user: User;
  accessToken: string;
}

export function initGoogleAuth(
  onAuthenticated: (user: User, token: string) => void,
  onNeedsReconnect: (user: User) => void,
  onUnauthenticated: () => void
): () => void;
export function initGoogleAuth(
  onAuthenticated: (user: User, token: string) => void,
  onUnauthenticated: () => void
): () => void;
export function initGoogleAuth(
  onAuthenticated: (user: User, token: string) => void,
  onNeedsReconnectOrUnauthenticated: ((user: User) => void) | (() => void),
  maybeOnUnauthenticated?: () => void
): () => void {
  const onNeedsReconnect = maybeOnUnauthenticated
    ? (onNeedsReconnectOrUnauthenticated as (user: User) => void)
    : undefined;
  const onUnauthenticated =
    maybeOnUnauthenticated ?? (onNeedsReconnectOrUnauthenticated as () => void);

  return onAuthStateChanged(auth, (user) => {
    if (user && cachedAccessToken) {
      onAuthenticated(user, cachedAccessToken);
      return;
    }

    if (user) {
      if (isSigningIn) {
        return;
      }
      const storedSession = loadDriveSession(getSafeLocalStorage(), user.uid);
      if (storedSession) {
        cachedAccessToken = storedSession.accessToken;
        onAuthenticated(user, cachedAccessToken);
      } else if (onNeedsReconnect) {
        onNeedsReconnect(user);
      } else {
        onUnauthenticated();
      }
      return;
    }

    if (!isSigningIn) {
      cachedAccessToken = null;
      clearDriveSession(getSafeLocalStorage());
      onUnauthenticated();
    }
  });
}

export async function signInWithGoogleDrive(): Promise<AuthSession> {
  isSigningIn = true;
  try {
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('No se obtuvo el token de acceso de Google Drive.');
    }
    cachedAccessToken = credential.accessToken;
    saveDriveSession(getSafeLocalStorage(), {
      accessToken: cachedAccessToken,
      uid: result.user.uid,
      email: result.user.email,
    });
    return {
      user: result.user,
      accessToken: cachedAccessToken,
    };
  } finally {
    isSigningIn = false;
  }
}

/**
 * Reconnects Google Drive with a single tap using `login_hint` and without `prompt: 'select_account'`.
 * Must only be invoked directly from a user gesture (onClick) because iOS blocks popups opened without a gesture.
 */
export async function reconnectGoogleDrive(): Promise<AuthSession> {
  const reconnectProvider = new GoogleAuthProvider();
  for (const scope of DRIVE_SCOPES) {
    reconnectProvider.addScope(scope);
  }
  const loginHint = auth.currentUser?.email ?? loadLastEmail(getSafeLocalStorage()) ?? undefined;
  if (loginHint) {
    reconnectProvider.setCustomParameters({ login_hint: loginHint });
  }

  isSigningIn = true;
  try {
    const result = await signInWithPopup(auth, reconnectProvider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('No se obtuvo el token de acceso de Google Drive.');
    }
    cachedAccessToken = credential.accessToken;
    saveDriveSession(getSafeLocalStorage(), {
      accessToken: cachedAccessToken,
      uid: result.user.uid,
      email: result.user.email,
    });
    return {
      user: result.user,
      accessToken: cachedAccessToken,
    };
  } finally {
    isSigningIn = false;
  }
}

const SILENT_REFRESH_TIMEOUT_MS = 6_000;

/**
 * Attempts a single silent OAuth token refresh for Google Drive using `prompt: 'none'`.
 * Returns null cleanly if no user is signed in, the browser blocks popups, or interaction is required.
 */
export async function tryRefreshDriveTokenSilently(): Promise<AuthSession | null> {
  if (isSigningIn) return null;
  const currentUser = auth.currentUser;
  if (!currentUser) return null;

  const silentProvider = new GoogleAuthProvider();
  for (const scope of DRIVE_SCOPES) {
    silentProvider.addScope(scope);
  }
  silentProvider.setCustomParameters({
    prompt: 'none',
    ...(currentUser.email ? { login_hint: currentUser.email } : {}),
  });

  isSigningIn = true;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      reauthenticateWithPopup(currentUser, silentProvider),
      new Promise<null>((resolve) => {
        timeoutId = setTimeout(() => resolve(null), SILENT_REFRESH_TIMEOUT_MS);
      }),
    ]);

    if (!result) return null;
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) return null;

    cachedAccessToken = credential.accessToken;
    saveDriveSession(getSafeLocalStorage(), {
      accessToken: cachedAccessToken,
      uid: result.user.uid,
      email: result.user.email,
    });
    return {
      user: result.user,
      accessToken: cachedAccessToken,
    };
  } catch {
    return null;
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    isSigningIn = false;
  }
}

export function getCachedDriveToken(): string | null {
  return cachedAccessToken;
}

export function clearCachedDriveToken(): void {
  cachedAccessToken = null;
  clearDriveSession(getSafeLocalStorage());
}

export async function signOutGoogleDrive(): Promise<void> {
  cachedAccessToken = null;
  clearDriveSession(getSafeLocalStorage());
  await auth.signOut();
}

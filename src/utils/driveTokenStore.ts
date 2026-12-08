export const DRIVE_SESSION_STORAGE_KEY = 'autocut_drive_session_v1';
export const DRIVE_LAST_EMAIL_STORAGE_KEY = 'autocut_drive_last_email_v1';

export const TOKEN_LIFETIME_MS = 55 * 60 * 1000; // margen de 5 min sobre la hora que dura el token de Google
export const MIN_REMAINING_MS = 2 * 60 * 1000;

export interface StoredDriveSession {
  accessToken: string;
  expiresAt: number;
  uid: string;
  email: string | null;
}

export interface LoadedDriveSession {
  accessToken: string;
  expiresAt: number;
  email: string | null;
}

function safeRemoveItem(storage: Storage, key: string): void {
  try {
    storage.removeItem(key);
  } catch {
    // Ignore storage removal errors (e.g. restricted or private browsing mode)
  }
}

export function saveDriveSession(
  storage: Storage | null,
  data: { accessToken: string; uid: string; email: string | null },
  nowMs = Date.now()
): void {
  if (!storage) {
    return;
  }

  const email = typeof data.email === 'string' && data.email.trim().length > 0 ? data.email : null;
  const payload: StoredDriveSession = {
    accessToken: data.accessToken,
    expiresAt: nowMs + TOKEN_LIFETIME_MS,
    uid: data.uid,
    email,
  };

  try {
    storage.setItem(DRIVE_SESSION_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage write errors (e.g. Safari private mode or quota exceeded)
  }

  if (email !== null) {
    try {
      storage.setItem(DRIVE_LAST_EMAIL_STORAGE_KEY, email);
    } catch {
      // Ignore storage write errors
    }
  }
}

export function loadDriveSession(
  storage: Storage | null,
  expectedUid: string | null,
  nowMs = Date.now()
): LoadedDriveSession | null {
  if (!storage) {
    return null;
  }

  let raw: string | null;
  try {
    raw = storage.getItem(DRIVE_SESSION_STORAGE_KEY);
  } catch {
    return null;
  }

  if (raw === null) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    safeRemoveItem(storage, DRIVE_SESSION_STORAGE_KEY);
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    safeRemoveItem(storage, DRIVE_SESSION_STORAGE_KEY);
    return null;
  }

  const candidate = parsed as Record<string, unknown>;
  const accessToken = candidate.accessToken;
  const expiresAt = candidate.expiresAt;
  const uid = candidate.uid;
  const email = candidate.email;

  const isValidShape =
    typeof accessToken === 'string' &&
    accessToken.length > 0 &&
    typeof expiresAt === 'number' &&
    Number.isFinite(expiresAt) &&
    typeof uid === 'string' &&
    uid.length > 0 &&
    (email === null || typeof email === 'string');

  if (!isValidShape) {
    safeRemoveItem(storage, DRIVE_SESSION_STORAGE_KEY);
    return null;
  }

  if (expiresAt - nowMs < MIN_REMAINING_MS) {
    safeRemoveItem(storage, DRIVE_SESSION_STORAGE_KEY);
    return null;
  }

  if (!expectedUid || uid !== expectedUid) {
    return null;
  }

  return {
    accessToken,
    expiresAt,
    email,
  };
}

export function clearDriveSession(storage: Storage | null): void {
  if (!storage) {
    return;
  }

  safeRemoveItem(storage, DRIVE_SESSION_STORAGE_KEY);
  safeRemoveItem(storage, DRIVE_LAST_EMAIL_STORAGE_KEY);
}

export function loadLastEmail(storage: Storage | null): string | null {
  if (!storage) {
    return null;
  }

  try {
    const storedEmail = storage.getItem(DRIVE_LAST_EMAIL_STORAGE_KEY);
    if (typeof storedEmail === 'string' && storedEmail.trim().length > 0) {
      return storedEmail;
    }
  } catch {
    return null;
  }

  try {
    const rawSession = storage.getItem(DRIVE_SESSION_STORAGE_KEY);
    if (!rawSession) {
      return null;
    }
    const parsed = JSON.parse(rawSession) as Record<string, unknown> | null;
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.email === 'string' &&
      parsed.email.trim().length > 0
    ) {
      return parsed.email;
    }
  } catch {
    return null;
  }

  return null;
}

export function getSafeLocalStorage(): Storage | null {
  try {
    if (typeof window === 'undefined') {
      return null;
    }
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

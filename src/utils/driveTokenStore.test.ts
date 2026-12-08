import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DRIVE_LAST_EMAIL_STORAGE_KEY,
  DRIVE_SESSION_STORAGE_KEY,
  MIN_REMAINING_MS,
  TOKEN_LIFETIME_MS,
  clearDriveSession,
  getSafeLocalStorage,
  loadDriveSession,
  loadLastEmail,
  saveDriveSession,
} from './driveTokenStore';

class MemoryStorage implements Storage {
  private readonly store = new Map<string, string>();

  get length(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  getItem(key: string): string | null {
    return this.store.has(key) ? (this.store.get(key) ?? null) : null;
  }

  key(index: number): string | null {
    const keys = Array.from(this.store.keys());
    return index >= 0 && index < keys.length ? keys[index] : null;
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }
}

test('saveDriveSession and loadDriveSession store and read a valid session with expected expiry', () => {
  const storage = new MemoryStorage();
  const now = 1_700_000_000_000;

  saveDriveSession(
    storage,
    {
      accessToken: 'ya29.test-access-token',
      uid: 'uid-123',
      email: 'creator@example.com',
    },
    now
  );

  const raw = storage.getItem(DRIVE_SESSION_STORAGE_KEY);
  assert.ok(raw, 'session key should be written');
  assert.deepEqual(JSON.parse(raw), {
    accessToken: 'ya29.test-access-token',
    expiresAt: now + TOKEN_LIFETIME_MS,
    uid: 'uid-123',
    email: 'creator@example.com',
  });

  const loaded = loadDriveSession(storage, 'uid-123', now + 60_000);
  assert.deepEqual(loaded, {
    accessToken: 'ya29.test-access-token',
    expiresAt: now + TOKEN_LIFETIME_MS,
    email: 'creator@example.com',
  });

  // Still valid right at the MIN_REMAINING_MS threshold
  const atBoundary = loadDriveSession(
    storage,
    'uid-123',
    now + TOKEN_LIFETIME_MS - MIN_REMAINING_MS
  );
  assert.equal(atBoundary?.accessToken, 'ya29.test-access-token');
});

test('saveDriveSession never persists extra fields such as refreshToken or idToken', () => {
  const storage = new MemoryStorage();
  const now = 1_700_000_000_000;
  const inputWithSecrets = {
    accessToken: 'ya29.only-access',
    uid: 'uid-sec',
    email: 'sec@example.com',
    refreshToken: '1//should-not-be-saved',
    idToken: 'eyJ.should-not-be-saved',
  };

  saveDriveSession(storage, inputWithSecrets, now);

  const raw = storage.getItem(DRIVE_SESSION_STORAGE_KEY);
  assert.ok(raw);
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed).sort(), ['accessToken', 'email', 'expiresAt', 'uid']);
  assert.equal('refreshToken' in parsed, false);
  assert.equal('idToken' in parsed, false);
});

test('loadDriveSession returns null and removes the key when expired or under MIN_REMAINING_MS', () => {
  const storage = new MemoryStorage();
  const now = 1_700_000_000_000;

  saveDriveSession(
    storage,
    { accessToken: 'ya29.expiring', uid: 'uid-1', email: 'user@example.com' },
    now
  );

  // Remaining time is MIN_REMAINING_MS - 1ms -> treated as expired
  const nearExpiry = loadDriveSession(
    storage,
    'uid-1',
    now + TOKEN_LIFETIME_MS - MIN_REMAINING_MS + 1
  );
  assert.equal(nearExpiry, null);
  assert.equal(storage.getItem(DRIVE_SESSION_STORAGE_KEY), null);

  // Fully past expiresAt -> also returns null and removes key
  saveDriveSession(
    storage,
    { accessToken: 'ya29.expired', uid: 'uid-1', email: 'user@example.com' },
    now
  );
  const pastExpiry = loadDriveSession(storage, 'uid-1', now + TOKEN_LIFETIME_MS + 10_000);
  assert.equal(pastExpiry, null);
  assert.equal(storage.getItem(DRIVE_SESSION_STORAGE_KEY), null);
});

test('loadDriveSession returns null when uid differs or expectedUid is null', () => {
  const storage = new MemoryStorage();
  const now = 1_700_000_000_000;

  saveDriveSession(
    storage,
    { accessToken: 'ya29.uid-check', uid: 'uid-owner', email: 'owner@example.com' },
    now
  );

  assert.equal(loadDriveSession(storage, 'uid-other', now + 1000), null);
  assert.equal(loadDriveSession(storage, null, now + 1000), null);
  assert.equal(loadDriveSession(storage, 'uid-owner', now + 1000)?.accessToken, 'ya29.uid-check');
});

test('loadDriveSession returns null and removes the key on corrupted JSON or invalid shape', () => {
  const storage = new MemoryStorage();
  const now = 1_700_000_000_000;

  storage.setItem(DRIVE_SESSION_STORAGE_KEY, '{not-valid-json');
  assert.equal(loadDriveSession(storage, 'uid-1', now), null);
  assert.equal(storage.getItem(DRIVE_SESSION_STORAGE_KEY), null);

  storage.setItem(
    DRIVE_SESSION_STORAGE_KEY,
    JSON.stringify({ accessToken: 123, expiresAt: now + 999_999, uid: 'uid-1', email: null })
  );
  assert.equal(loadDriveSession(storage, 'uid-1', now), null);
  assert.equal(storage.getItem(DRIVE_SESSION_STORAGE_KEY), null);
});

test('storage throwing in setItem/getItem/removeItem or null storage never throws', () => {
  class ThrowingStorage extends MemoryStorage {
    override setItem(): void {
      throw new Error('QuotaExceededError: Safari private mode');
    }
    override getItem(): string | null {
      throw new Error('SecurityError');
    }
    override removeItem(): void {
      throw new Error('SecurityError');
    }
  }

  const broken = new ThrowingStorage();
  const now = 1_700_000_000_000;

  assert.doesNotThrow(() => {
    saveDriveSession(broken, { accessToken: 'ya29.x', uid: 'u1', email: 'a@b.com' }, now);
    assert.equal(loadDriveSession(broken, 'u1', now), null);
    assert.equal(loadLastEmail(broken), null);
    clearDriveSession(broken);
  });

  assert.doesNotThrow(() => {
    saveDriveSession(null, { accessToken: 'ya29.x', uid: 'u1', email: 'a@b.com' }, now);
    assert.equal(loadDriveSession(null, 'u1', now), null);
    assert.equal(loadLastEmail(null), null);
    clearDriveSession(null);
  });
});

test('loadLastEmail survives token expiration and is removed only by clearDriveSession', () => {
  const storage = new MemoryStorage();
  const now = 1_700_000_000_000;

  saveDriveSession(
    storage,
    { accessToken: 'ya29.short', uid: 'uid-1', email: 'hint@example.com' },
    now
  );
  assert.equal(storage.getItem(DRIVE_LAST_EMAIL_STORAGE_KEY), 'hint@example.com');
  assert.equal(loadLastEmail(storage), 'hint@example.com');

  // Expire and trigger cleanup via loadDriveSession
  const expired = loadDriveSession(storage, 'uid-1', now + TOKEN_LIFETIME_MS + 60_000);
  assert.equal(expired, null);
  assert.equal(storage.getItem(DRIVE_SESSION_STORAGE_KEY), null);

  // Email must still be available for login_hint
  assert.equal(loadLastEmail(storage), 'hint@example.com');

  // clearDriveSession removes both the session and the last email
  clearDriveSession(storage);
  assert.equal(loadLastEmail(storage), null);
  assert.equal(storage.getItem(DRIVE_LAST_EMAIL_STORAGE_KEY), null);
});

test('getSafeLocalStorage returns null in SSR / Node environment without window', () => {
  assert.equal(getSafeLocalStorage(), null);
});

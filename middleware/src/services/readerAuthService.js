
import {
  scryptSync,
  randomBytes,
  timingSafeEqual,
  createHmac,
  createHash
} from 'node:crypto';

import { db } from '../db.js';
import { config } from '../config.js';

const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000;
const REFRESH_TOKEN_TTL_PERSISTENT_MS = 30 * 24 * 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_SESSION_MS = 24 * 60 * 60 * 1000;
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000;

const JWT_SECRET =
  process.env.USER_TOKEN_SECRET ||
  config.operatorTokenSecret ||
  'bitbytes-reader-secret-key-32chars';

// -------------------------------------------------------------
// 1. Password Hashing
// -------------------------------------------------------------

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, 64).toString('hex');

  return `${salt}:${derived}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;

  const [salt, hash] = stored.split(':');
  const derived = scryptSync(password, salt, 64);
  const hashBuf = Buffer.from(hash, 'hex');

  if (derived.length !== hashBuf.length) return false;

  return timingSafeEqual(derived, hashBuf);
}

// -------------------------------------------------------------
// 2. Access Token Generation & Verification
// -------------------------------------------------------------

export function createAccessToken(user) {
  const payload = {
    sub: user.id,
    username: user.username,
    exp: Date.now() + ACCESS_TOKEN_TTL_MS
  };

  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');

  const sig = createHmac('sha256', JWT_SECRET)
    .update(body)
    .digest('base64url');

  return `${body}.${sig}`;
}

export function verifyAccessToken(token) {
  if (!token || typeof token !== 'string') return null;

  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [body, sig] = parts;

  const expectedSig = createHmac('sha256', JWT_SECRET)
    .update(body)
    .digest('base64url');

  if (sig.length !== expectedSig.length) return null;

  if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig))) {
    return null;
  }

  try {
    const payload = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf-8')
    );

    if (payload.exp && Date.now() > payload.exp) {
      return null;
    }

    return payload;
  } catch {
    return null;
  }
}

// -------------------------------------------------------------
// 3. Refresh Token Generation, Rotation & Reuse Detection
// -------------------------------------------------------------

export function generateRefreshToken() {
  return randomBytes(32).toString('hex');
}

export function hashRefreshToken(rawToken) {
  return createHash('sha256').update(rawToken).digest('hex');
}

export async function createSession(userId, rememberMe) {
  const rawToken = generateRefreshToken();
  const tokenHash = hashRefreshToken(rawToken);
  const sessionId = randomBytes(16).toString('hex');
  const familyId = randomBytes(16).toString('hex');

  const ttl = rememberMe
    ? REFRESH_TOKEN_TTL_PERSISTENT_MS
    : REFRESH_TOKEN_TTL_SESSION_MS;

  const expiresAt = new Date(Date.now() + ttl).toISOString();
  const now = new Date().toISOString();

  await db.run(
    `INSERT INTO reader_sessions
      (id, user_id, token_hash, family_id, is_revoked, expires_at, created_at)
     VALUES (?, ?, ?, ?, 0, ?, ?)`,
    sessionId,
    userId,
    tokenHash,
    familyId,
    expiresAt,
    now
  );

  return { rawToken, expiresAt, rememberMe };
}

export async function rotateSession(rawToken) {
  if (!rawToken) return null;

  const tokenHash = hashRefreshToken(rawToken);

  const session = await db.get(
    'SELECT * FROM reader_sessions WHERE token_hash = ?',
    tokenHash
  );

  if (!session) return null;

  // Detect refresh token reuse and revoke the entire token family.
  if (session.is_revoked === 1) {
    console.warn(
      `[Security Alert] Refresh token reuse detected for family ${session.family_id}. Revoking family.`
    );

    await db.run(
      'UPDATE reader_sessions SET is_revoked = 1 WHERE family_id = ?',
      session.family_id
    );

    return { reuseDetected: true };
  }

  // Check expiry.
  if (new Date(session.expires_at).getTime() < Date.now()) {
    await db.run(
      'UPDATE reader_sessions SET is_revoked = 1 WHERE id = ?',
      session.id
    );

    return null;
  }

  // Revoke the current token.
  await db.run(
    'UPDATE reader_sessions SET is_revoked = 1 WHERE id = ?',
    session.id
  );

  // Issue a new token in the same family.
  const newRawToken = generateRefreshToken();
  const newTokenHash = hashRefreshToken(newRawToken);
  const newSessionId = randomBytes(16).toString('hex');

  const ttl = REFRESH_TOKEN_TTL_PERSISTENT_MS;
  const newExpiresAt = new Date(Date.now() + ttl).toISOString();
  const now = new Date().toISOString();

  await db.run(
    `INSERT INTO reader_sessions
      (id, user_id, token_hash, family_id, is_revoked, expires_at, created_at)
     VALUES (?, ?, ?, ?, 0, ?, ?)`,
    newSessionId,
    session.user_id,
    newTokenHash,
    session.family_id,
    newExpiresAt,
    now
  );

  const user = await db.get(
    'SELECT id, username, created_at, preferences FROM readers WHERE id = ?',
    session.user_id
  );

  if (!user) return null;

  return {
    user,
    newRawToken,
    expiresAt: newExpiresAt
  };
}

export async function revokeSession(rawToken) {
  if (!rawToken) return;

  const tokenHash = hashRefreshToken(rawToken);

  await db.run(
    'UPDATE reader_sessions SET is_revoked = 1 WHERE token_hash = ?',
    tokenHash
  );
}

// -------------------------------------------------------------
// 4. Rate Limiting & Temporary Lockout
// -------------------------------------------------------------

export async function checkRateLimit(key) {
  const now = Date.now();

  const row = await db.get(
    'SELECT * FROM login_attempts WHERE key = ?',
    key
  );

  if (!row) {
    return {
      allowed: true,
      remaining: MAX_FAILED_ATTEMPTS
    };
  }

  if (row.locked_until) {
    const lockedUntilTime = new Date(row.locked_until).getTime();

    if (now < lockedUntilTime) {
      const waitMinutes = Math.ceil(
        (lockedUntilTime - now) / 60000
      );

      return {
        allowed: false,
        waitMinutes
      };
    }

    // Lockout expired. Reset the record.
    await db.run(
      'DELETE FROM login_attempts WHERE key = ?',
      key
    );

    return {
      allowed: true,
      remaining: MAX_FAILED_ATTEMPTS
    };
  }

  return {
    allowed: true,
    remaining: Math.max(
      0,
      MAX_FAILED_ATTEMPTS - row.failed_count
    )
  };
}

export async function recordFailedAttempt(key) {
  const now = new Date();

  const row = await db.get(
    'SELECT * FROM login_attempts WHERE key = ?',
    key
  );

  if (!row) {
    await db.run(
      `INSERT INTO login_attempts
        (key, failed_count, last_attempt)
       VALUES (?, 1, ?)`,
      key,
      now.toISOString()
    );

    return;
  }

  const newCount = row.failed_count + 1;

  let lockedUntil = null;

  if (newCount >= MAX_FAILED_ATTEMPTS) {
    lockedUntil = new Date(
      Date.now() + LOCKOUT_DURATION_MS
    ).toISOString();
  }

  await db.run(
    `UPDATE login_attempts
     SET failed_count = ?, locked_until = ?, last_attempt = ?
     WHERE key = ?`,
    newCount,
    lockedUntil,
    now.toISOString(),
    key
  );
}

export async function clearFailedAttempts(key) {
  await db.run(
    'DELETE FROM login_attempts WHERE key = ?',
    key
  );
}

// -------------------------------------------------------------
// 5. User Operations
// -------------------------------------------------------------

export async function findUserByUsername(username) {
  if (!username || typeof username !== 'string') {
    return undefined;
  }

  const clean = username.trim().toLowerCase();

  try {
    const row = await db.get(
      `SELECT id, username, password_hash, created_at,
              updated_at, preferences
       FROM readers
       WHERE LOWER(username) = ?`,
      clean
    );

    if (!row || typeof row !== 'object' || !row.id || !row.username) {
      return undefined;
    }

    if (String(row.username).toLowerCase() !== clean) {
      return undefined;
    }

    return row;
  } catch (err) {
    console.error(
      '[readerAuthService] findUserByUsername error:',
      err
    );

    return undefined;
  }
}

export async function findUserById(id) {
  if (!id || typeof id !== 'string') {
    return undefined;
  }

  try {
    const row = await db.get(
      `SELECT id, username, created_at, preferences
       FROM readers
       WHERE id = ?`,
      id.trim()
    );

    if (!row || typeof row !== 'object' || !row.id) {
      return undefined;
    }

    return row;
  } catch (err) {
    console.error(
      '[readerAuthService] findUserById error:',
      err
    );

    return undefined;
  }
}

export async function createUser(username, password) {
  if (!username || typeof username !== 'string') {
    throw new Error('Invalid username');
  }

  const clean = username.trim().toLowerCase();

  const existing = await findUserByUsername(clean);

  if (existing) {
    throw new Error('Username already taken');
  }

  const id = randomBytes(16).toString('hex');
  const passwordHash = hashPassword(password);
  const now = new Date().toISOString();

  const defaultPrefs = JSON.stringify({
    theme: 'dark',
    timezone: 'Asia/Kolkata'
  });

  await db.run(
    `INSERT INTO readers
      (id, username, password_hash, created_at, updated_at, preferences)
     VALUES (?, ?, ?, ?, ?, ?)`,
    id,
    clean,
    passwordHash,
    now,
    now,
    defaultPrefs
  );

  return {
    id,
    username: clean,
    created_at: now,
    preferences: defaultPrefs
  };
}

export async function deleteUserAccount(userId) {
  // Cascades to sessions and progress through foreign keys.
  await db.run(
    'DELETE FROM readers WHERE id = ?',
    userId
  );
}

export async function exportUserData(userId) {
  const user = await findUserById(userId);

  if (!user) return null;

  const progress = await db.all(
    `SELECT post_id, type, timestamp, tz, created_at
     FROM reader_progress
     WHERE user_id = ?`,
    userId
  );

  return {
    user: {
      id: user.id,
      username: user.username,
      created_at: user.created_at,
      preferences: JSON.parse(user.preferences || '{}')
    },
    activity_count: progress.length,
    activity_events: progress,
    export_generated_at: new Date().toISOString()
  };
}

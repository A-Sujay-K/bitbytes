import assert from 'node:assert';
import {
  createUser,
  findUserByUsername,
  verifyPassword,
  createAccessToken,
  verifyAccessToken,
  createSession,
  rotateSession,
  revokeSession,
  checkRateLimit,
  recordFailedAttempt,
  clearFailedAttempts,
  deleteUserAccount,
  exportUserData,
} from '../src/services/readerAuthService.js';
import { recordEvents, getUserProgress, updateUserPreferences, calculateStreaks } from '../src/services/readerProgressService.js';

console.log('Running Reader Auth & Progress Test Suite...');

// Clean up any test user leftover from previous runs
const existingAlice = findUserByUsername('test_alice');
if (existingAlice) {
  deleteUserAccount(existingAlice.id);
}

// 1. Password Hashing & Constant-time verification
{
  const testUser = createUser('test_alice', 'supersecretpass10');
  assert.ok(testUser.id, 'User created with ID');
  assert.strictEqual(testUser.username, 'test_alice');

  const found = findUserByUsername('TEST_ALICE'); // Case-insensitive
  assert.ok(found, 'User found case-insensitively');
  assert.ok(verifyPassword('supersecretpass10', found.password_hash), 'Correct password matches');
  assert.strictEqual(verifyPassword('wrongpassword99', found.password_hash), false, 'Wrong password rejected');

  // Attempting to signup again with different case should throw 'Username already taken'
  assert.throws(() => createUser('Test_Alice', 'anotherpassword10'), /Username already taken/);
  assert.throws(() => createUser('TEST_ALICE', 'anotherpassword10'), /Username already taken/);

  // Non-existent user returns undefined (not empty object or truthy)
  assert.strictEqual(findUserByUsername('non_existent_user_123'), undefined);
  assert.strictEqual(findUserByUsername(''), undefined);
  assert.strictEqual(findUserByUsername(null), undefined);

  console.log('✅ User creation and scrypt password hashing passed');
}

// 2. Access Token Generation & Expiry Verification
{
  const user = findUserByUsername('test_alice');
  const token = createAccessToken(user);
  assert.ok(typeof token === 'string' && token.includes('.'), 'Access token format valid');

  const payload = verifyAccessToken(token);
  assert.ok(payload, 'Access token verified');
  assert.strictEqual(payload.sub, user.id);
  assert.strictEqual(payload.username, 'test_alice');

  // Tampered token test
  const tampered = token.slice(0, -4) + 'abcd';
  assert.strictEqual(verifyAccessToken(tampered), null, 'Tampered token rejected');

  console.log('✅ Access token creation & HMAC signature verification passed');
}

// 3. Refresh Token Rotation & Reuse Detection
{
  const user = findUserByUsername('test_alice');
  const session1 = createSession(user.id, true); // Remember me: true
  assert.ok(session1.rawToken, 'Refresh token generated');

  // First rotation: valid
  const rot1 = rotateSession(session1.rawToken);
  assert.ok(rot1 && rot1.newRawToken, 'Session rotated successfully');
  assert.strictEqual(rot1.user.id, user.id);

  // Second rotation with old token (token reuse attack!)
  const reuseAttempt = rotateSession(session1.rawToken);
  assert.ok(reuseAttempt && reuseAttempt.reuseDetected, 'Token reuse detected');

  // The new token should now also be revoked due to family revocation
  const rotAfterRevoke = rotateSession(rot1.newRawToken);
  assert.ok(rotAfterRevoke && rotAfterRevoke.reuseDetected, 'Entire family revoked on reuse');

  // Non-remembered session must preserve rememberMe: false and 1-day TTL across rotation
  const shortSession = createSession(user.id, false);
  assert.strictEqual(shortSession.rememberMe, false);
  const shortRot = rotateSession(shortSession.rawToken);
  assert.strictEqual(shortRot.rememberMe, false, 'Rotation preserves rememberMe=false');
  const shortLifetimeMs = new Date(shortRot.expiresAt).getTime() - Date.now();
  assert.ok(shortLifetimeMs <= 24 * 60 * 60 * 1000 + 5000, 'Non-remembered rotation keeps 1-day TTL');

  console.log('✅ Refresh token rotation & family reuse revocation passed');
}

// 4. Rate Limiting & Temporary Lockout
{
  const rateKey = 'test_ip_127.0.0.1';
  clearFailedAttempts(rateKey);

  for (let i = 0; i < 4; i++) {
    recordFailedAttempt(rateKey);
    const check = checkRateLimit(rateKey);
    assert.strictEqual(check.allowed, true, `Attempt ${i + 1} still under limit`);
  }

  // 5th failed attempt triggers lockout
  recordFailedAttempt(rateKey);
  const locked = checkRateLimit(rateKey);
  assert.strictEqual(locked.allowed, false, '5th attempt triggered lockout');
  assert.ok(locked.waitMinutes > 0, 'Lockout duration reported');

  clearFailedAttempts(rateKey);
  const resetCheck = checkRateLimit(rateKey);
  assert.strictEqual(resetCheck.allowed, true, 'Rate limit cleared upon success');

  console.log('✅ Rate limiting & 15-minute temporary lockout passed');
}

// 5. Progress Sync, Idempotency & Streaks
{
  const user = findUserByUsername('test_alice');

  const events = [
    { postId: 'day_01', type: 'read', timestamp: '2026-11-20T10:00:00Z', tz: 'Asia/Kolkata' },
    { postId: 'day_01', type: 'like', timestamp: '2026-11-20T10:05:00Z', tz: 'Asia/Kolkata' },
    { postId: 'day_02', type: 'read', timestamp: '2026-11-21T14:00:00Z', tz: 'Asia/Kolkata' },
    { postId: 'day_03', type: 'read', timestamp: '2026-11-22T09:00:00Z', tz: 'Asia/Kolkata' },
    // Duplicate of day_01 read
    { postId: 'day_01', type: 'read', timestamp: '2026-11-20T10:00:00Z', tz: 'Asia/Kolkata' },
  ];

  const { inserted } = recordEvents(user.id, events);
  assert.strictEqual(inserted, 5, 'Events processed');

  const progress = getUserProgress(user.id);
  assert.strictEqual(progress.readPostIds.length, 3, 'Unique read posts tracked');
  assert.ok(progress.likes.includes('day_01'), 'Like tracked');
  assert.ok(progress.longestStreak >= 3, 'Longest streak computed from activity dates');

  // Update preferences
  updateUserPreferences(user.id, { theme: 'light', timezone: 'UTC' });
  const updatedProg = getUserProgress(user.id);
  assert.strictEqual(updatedProg.preferences.theme, 'light', 'Preference updated');

  // Unlike & unsave ordering: like -> unlike removes; save -> unsave -> save keeps
  recordEvents(user.id, [
    { postId: 'day_01', type: 'unlike', timestamp: '2026-11-22T10:00:00Z', tz: 'Asia/Kolkata' },
    { postId: 'day_02', type: 'save', timestamp: '2026-11-22T10:01:00Z', tz: 'Asia/Kolkata' },
    { postId: 'day_02', type: 'unsave', timestamp: '2026-11-22T10:02:00Z', tz: 'Asia/Kolkata' },
    { postId: 'day_03', type: 'save', timestamp: '2026-11-22T10:03:00Z', tz: 'Asia/Kolkata' },
    { postId: 'day_03', type: 'unsave', timestamp: '2026-11-22T10:04:00Z', tz: 'Asia/Kolkata' },
    { postId: 'day_03', type: 'save', timestamp: '2026-11-22T10:05:00Z', tz: 'Asia/Kolkata' },
  ]);
  const afterToggle = getUserProgress(user.id);
  assert.strictEqual(afterToggle.likes.includes('day_01'), false, 'Unlike removed day_01');
  assert.strictEqual(afterToggle.saves.includes('day_02'), false, 'Unsave removed day_02');
  assert.strictEqual(afterToggle.saves.includes('day_03'), true, 'Re-save kept day_03');

  // Re-reading an older post on a later date must NOT erase earlier calendar activity
  recordEvents(user.id, [
    { postId: 'day_01', type: 'read', timestamp: '2026-11-28T10:00:00Z', tz: 'Asia/Kolkata' },
  ]);
  const afterReread = getUserProgress(user.id);
  assert.ok(afterReread.activityByDate['2026-11-20'] >= 1, 'Earlier read date preserved on re-read');

  // Midnight Asia/Kolkata streak calculation
  const istMidnightNow = new Date('2026-11-22T18:35:00Z'); // 2026-11-23 00:05 IST
  const istStreaks = calculateStreaks(
    { '2026-11-21': 1, '2026-11-22': 2 },
    'Asia/Kolkata',
    istMidnightNow
  );
  assert.strictEqual(istStreaks.currentStreak, 2, 'IST midnight yesterday+day-before counts as 2-day streak');
  const istBroken = calculateStreaks(
    { '2026-11-20': 1 },
    'Asia/Kolkata',
    istMidnightNow
  );
  assert.strictEqual(istBroken.currentStreak, 0, 'Missed day resets currentStreak to 0');

  console.log('✅ Progress tracking, idempotency, and streak calculation passed');
}

// 6. Data Export & Account Deletion
{
  const user = findUserByUsername('test_alice');
  const exportData = exportUserData(user.id);
  assert.ok(exportData, 'Export data generated');
  assert.strictEqual(exportData.user.username, 'test_alice');
  assert.ok(exportData.activity_events.length > 0, 'Activity log exported');

  deleteUserAccount(user.id);
  const deletedCheck = findUserByUsername('test_alice');
  assert.strictEqual(deletedCheck, undefined, 'User account deleted completely');

  console.log('✅ Data export (DPDP) & account deletion passed');
}

console.log('\nAll 6 Reader Auth & Progress test suites passed successfully!\n');

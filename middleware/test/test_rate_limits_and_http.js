import assert from 'node:assert';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const tmpDb = path.join(os.tmpdir(), `bitbytes_rate_test_${Date.now()}.db`);
process.env.DATABASE_PATH = tmpDb;
process.env.PORT = '4102';
process.env.TRUST_PROXY = 'true';
process.env.OPERATOR_PASSCODE = 'test-op-pass';
process.env.OPERATOR_TOKEN_SECRET = 'test-op-secret-at-least-32-chars-long';
process.env.USER_TOKEN_SECRET = 'test-user-secret-at-least-32-chars-long';

await import('../src/server.js');
const BASE = 'http://127.0.0.1:4102/api';
const H = { 'Content-Type': 'application/json', 'X-Requested-With': '1' };

async function run() {
  try {
    // 1. Create a real user
    const s1 = await fetch(`${BASE}/auth/signup`, {
      method: 'POST',
      headers: { ...H, 'X-Forwarded-For': '10.0.0.1' },
      body: JSON.stringify({ username: 'realuser', password: 'password12345', consent: true, rememberMe: false }),
    });
    assert.strictEqual(s1.status, 201, 'realuser signup succeeds');
    const signupCookies = s1.headers.getSetCookie();
    const refreshCookieLine = signupCookies.find((c) => c.startsWith('bitbytes_refresh='));
    assert.ok(refreshCookieLine, 'Refresh cookie set on signup');
    assert.strictEqual(refreshCookieLine.includes('Max-Age='), false, 'rememberMe=false sets session cookie (no Max-Age)');

    // 2. Refresh preserves rememberMe=false (session cookie without Max-Age)
    const cookieHeader = signupCookies.map((c) => c.split(';')[0]).join('; ');
    const refRes = await fetch(`${BASE}/auth/refresh`, {
      method: 'POST',
      headers: { ...H, Cookie: cookieHeader },
    });
    assert.strictEqual(refRes.status, 200, 'Refresh succeeds');
    const refCookies = refRes.headers.getSetCookie();
    const refRefreshCookie = refCookies.find((c) => c.startsWith('bitbytes_refresh='));
    assert.ok(refRefreshCookie, 'New refresh cookie issued');
    assert.strictEqual(refRefreshCookie.includes('Max-Age='), false, 'Refresh preserves session cookie (no Max-Age)');

    // 3. 5 bad logins for fakeuser from 10.0.0.1 lock fakeuser, NOT realuser on same IP
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${BASE}/auth/login`, {
        method: 'POST',
        headers: { ...H, 'X-Forwarded-For': '10.0.0.1' },
        body: JSON.stringify({ username: 'fakeuser', password: 'wrongpassword' }),
      });
      assert.strictEqual(r.status, 401);
    }
    const fakeLocked = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { ...H, 'X-Forwarded-For': '10.0.0.1' },
      body: JSON.stringify({ username: 'fakeuser', password: 'wrongpassword' }),
    });
    assert.strictEqual(fakeLocked.status, 429, '6th attempt on fakeuser from same IP is 429');

    const realOk = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { ...H, 'X-Forwarded-For': '10.0.0.1' },
      body: JSON.stringify({ username: 'realuser', password: 'password12345' }),
    });
    assert.strictEqual(realOk.status, 200, 'realuser on same IP can still log in');

    // 4. Attacking realuser from 10 different IPs locks realuser (cross-IP protection)
    for (let i = 0; i < 10; i++) {
      const r = await fetch(`${BASE}/auth/login`, {
        method: 'POST',
        headers: { ...H, 'X-Forwarded-For': `10.0.1.${i + 10}` },
        body: JSON.stringify({ username: 'realuser', password: 'wrongpassword' }),
      });
      assert.strictEqual(r.status, 401);
    }
    const realLocked = await fetch(`${BASE}/auth/login`, {
      method: 'POST',
      headers: { ...H, 'X-Forwarded-For': '10.0.1.99' },
      body: JSON.stringify({ username: 'realuser', password: 'password12345' }),
    });
    assert.strictEqual(realLocked.status, 429, 'realuser locked across IPs after 10 bad attempts');

    // 5. Signup rate limit counts attempts (10 per IP)
    for (let i = 0; i < 10; i++) {
      const r = await fetch(`${BASE}/auth/signup`, {
        method: 'POST',
        headers: { ...H, 'X-Forwarded-For': '10.0.2.5' },
        body: JSON.stringify({ username: `suser_${i}`, password: 'password12345', consent: true }),
      });
      assert.strictEqual(r.status, 201);
    }
    const signupBlocked = await fetch(`${BASE}/auth/signup`, {
      method: 'POST',
      headers: { ...H, 'X-Forwarded-For': '10.0.2.5' },
      body: JSON.stringify({ username: 'suser_11', password: 'password12345', consent: true }),
    });
    assert.strictEqual(signupBlocked.status, 429, '11th signup from same IP is 429');

    console.log('✅ All HTTP rate-limit & rememberMe session tests passed!');
    process.exit(0);
  } catch (err) {
    console.error('❌ HTTP rate-limit test failed:', err);
    process.exit(1);
  } finally {
    try { fs.unlinkSync(tmpDb); } catch {}
  }
}

run();

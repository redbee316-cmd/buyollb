import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  ADMIN_IDLE_TIMEOUT_MS,
  ADMIN_LOCKOUT_MS,
  ADMIN_MAX_LOGIN_FAILURES,
  AdminLockoutTracker,
  DEFAULT_ADMIN_OWNER_EMAIL,
  hashAdminPasswordBcrypt,
  isMatchingOwnerEmail,
  isVerifiedOwnerSession,
  resolveAdminOwnerEmail,
  seedInitialAdminPasswordIfMissing,
  verifyAdminPasswordConstantTime,
  verifyGoogleClaimsForOwner,
} from './adminAuth.ts';
import { applyAdditiveMigrations, type MigratableServerDb } from './migrations.ts';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buyoll-admin-auth-test-'));
process.env.DATA_DIR = tmpDir;
process.env.ADMIN_OWNER_EMAIL = 'redbee316@gmail.com';
const TEST_INITIAL_ADMIN_PASS = 'TestInitAdmin!2026';
const TEST_UPDATED_ADMIN_PASS = 'RotatedOwnerPass#99';
process.env.ADMIN_INITIAL_PASSWORD = TEST_INITIAL_ADMIN_PASS;

let storeMod: typeof import('./store.ts');
let serverMod: typeof import('../server.ts');
let httpServer: http.Server;
let baseUrl = '';

async function apiReq(
  urlPath: string,
  options: {
    method?: string;
    token?: string;
    cookie?: string;
    body?: unknown;
    ip?: string;
  } = {}
): Promise<{ status: number; json: Record<string, unknown>; setCookie?: string }> {
  const headers: Record<string, string> = {
    'X-Requested-With': 'Buyoll-Client',
  };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.ip) headers['X-Forwarded-For'] = options.ip;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = { raw: text };
  }
  const setCookie = res.headers.get('set-cookie') || undefined;
  return { status: res.status, json, setCookie };
}

describe('Single-owner private Admin authentication, obfuscation & security controls', () => {
  before(async () => {
    storeMod = await import('./store.ts');
    serverMod = await import('../server.ts');
    const created = await serverMod.createBuyollApp({ attachFrontend: false });
    httpServer = created.httpServer;
    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => {
        const addr = httpServer.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise<void>((resolve) => {
      if (httpServer) httpServer.close(() => resolve());
      else resolve();
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('resolves ADMIN_OWNER_EMAIL strictly and denies invalid or empty values', () => {
    assert.equal(resolveAdminOwnerEmail({}), DEFAULT_ADMIN_OWNER_EMAIL);
    assert.equal(resolveAdminOwnerEmail({ ADMIN_OWNER_EMAIL: '  RedBee316@Gmail.COM ' }), 'redbee316@gmail.com');
    assert.equal(resolveAdminOwnerEmail({ ADMIN_OWNER_EMAIL: '' }), null);
    assert.equal(resolveAdminOwnerEmail({ ADMIN_OWNER_EMAIL: '   ' }), null);
    assert.equal(resolveAdminOwnerEmail({ ADMIN_OWNER_EMAIL: 'not-an-email' }), null);

    assert.equal(isMatchingOwnerEmail('REDBEE316@gmail.com', { ADMIN_OWNER_EMAIL: 'redbee316@gmail.com' }), true);
    assert.equal(isMatchingOwnerEmail('attacker@gmail.com', { ADMIN_OWNER_EMAIL: 'redbee316@gmail.com' }), false);
    assert.equal(isMatchingOwnerEmail('redbee316@gmail.com', { ADMIN_OWNER_EMAIL: '' }), false);
  });

  it('requires email_verified === true on Google OAuth claims for owner matching', () => {
    assert.equal(
      verifyGoogleClaimsForOwner({ email: 'redbee316@gmail.com', email_verified: true }).ok,
      true
    );
    assert.equal(
      verifyGoogleClaimsForOwner({ email: 'redbee316@gmail.com', email_verified: false }).ok,
      false
    );
    assert.equal(
      verifyGoogleClaimsForOwner({ email: 'other@gmail.com', email_verified: true }).ok,
      false
    );
    assert.equal(
      isVerifiedOwnerSession(
        {
          userId: 'u1',
          role: 'member',
          email: 'redbee316@gmail.com',
          emailVerified: false,
        },
        undefined
      ),
      false
    );
  });

  it('applies additive admin audit log migration idempotently', () => {
    const first = applyAdditiveMigrations({ v: 5 } as MigratableServerDb);
    assert.ok(first.appliedNow.includes('2026_12_04_01_add_admin_security_audit_log'));
    assert.ok(Array.isArray(first.db.adminAuditLog));
    const second = applyAdditiveMigrations(first.db);
    assert.equal(second.appliedNow.length, 0);
  });

  it('hashes ADMIN_INITIAL_PASSWORD once with bcrypt and never overwrites changed passwords on restart', () => {
    const db = storeMod.getDb();
    assert.ok(typeof db.adminCredential?.bcryptHash === 'string' && db.adminCredential.bcryptHash.startsWith('$2'));
    assert.equal(
      verifyAdminPasswordConstantTime(TEST_INITIAL_ADMIN_PASS, db.adminCredential, storeMod.verifyPassword),
      true
    );

    const changedHash = hashAdminPasswordBcrypt('CustomRestartSafe!1');
    const simulatedDb = {
      adminCredential: {
        bcryptHash: changedHash,
        updatedAt: new Date().toISOString(),
        source: 'changed' as const,
      },
    };
    seedInitialAdminPasswordIfMissing(
      simulatedDb,
      () => {},
      { ADMIN_INITIAL_PASSWORD: 'AnotherEnvPassword!9' }
    );
    assert.equal(simulatedDb.adminCredential.bcryptHash, changedHash);
    assert.equal(
      verifyAdminPasswordConstantTime('AnotherEnvPassword!9', simulatedDb.adminCredential, storeMod.verifyPassword),
      false
    );

    const initialEnvDb = {
      adminCredential: {
        bcryptHash: hashAdminPasswordBcrypt('OldInitPass!1'),
        updatedAt: new Date().toISOString(),
        source: 'initial_env' as const,
      },
    };
    const synced = seedInitialAdminPasswordIfMissing(
      initialEnvDb,
      () => {},
      { ADMIN_INITIAL_PASSWORD: TEST_INITIAL_ADMIN_PASS }
    );
    assert.equal(synced, true);
    assert.equal(
      verifyAdminPasswordConstantTime(TEST_INITIAL_ADMIN_PASS, initialEnvDb.adminCredential, storeMod.verifyPassword),
      true
    );
    assert.equal(
      verifyAdminPasswordConstantTime('OldInitPass!1', initialEnvDb.adminCredential, storeMod.verifyPassword),
      false
    );
  });

  it('returns identical standard 404 (no admin hint) to guests on every admin & removed claim route', async () => {
    const baseline = await apiReq('/api/nonexistent-probe');
    assert.equal(baseline.status, 404);
    assert.deepEqual(baseline.json, { error: 'Not found' });

    const targets: Array<{ path: string; method: string; body?: unknown }> = [
      { path: '/api/auth/admin-status', method: 'GET' },
      { path: '/api/auth/admin-claim', method: 'POST', body: { password: 'Password!123' } },
      { path: '/api/auth/admin-login', method: 'POST', body: { password: TEST_INITIAL_ADMIN_PASS } },
      { path: '/api/admin/settings', method: 'PUT', body: { till: '123456' } },
      { path: '/api/admin/campaigns', method: 'PUT', body: {} },
      { path: '/api/admin/ticker', method: 'GET' },
      { path: '/api/admin/audit-log', method: 'GET' },
      { path: '/api/admin/change-password', method: 'POST', body: {} },
      { path: '/api/admin/products/1', method: 'DELETE' },
      { path: '/api/deposits/1/decide', method: 'POST', body: { approve: true } },
    ];

    for (const target of targets) {
      const res = await apiReq(target.path, { method: target.method, body: target.body });
      assert.equal(res.status, 404, `Expected 404 for ${target.method} ${target.path}`);
      assert.deepEqual(res.json, baseline.json);
      assert.equal(JSON.stringify(res.json).toLowerCase().includes('admin'), false);
    }

    const shop = await apiReq('/api/shop');
    assert.equal(shop.status, 200);
    const shopState = shop.json.state as Record<string, unknown>;
    assert.equal(shopState.isAdminOwner, undefined);
    assert.equal(shopState.adminAuditLog, undefined);
  });

  it('blocks admin registration, rejects forged email/role claims, and returns 404 for non-owners', async () => {
    const adminReg = await apiReq('/api/auth/register', {
      method: 'POST',
      body: {
        username: 'forgedadmin',
        password: 'UniqueUserPass!1',
        repeatPassword: 'UniqueUserPass!1',
        role: 'admin',
      },
    });
    assert.equal(adminReg.status, 400);

    // Sign up with a different Gmail account while attempting to spoof owner claims in body
    const otherReg = await apiReq('/api/auth/register', {
      method: 'POST',
      body: {
        username: 'someoneelse@gmail.com',
        password: 'OtherGmailPass!22',
        repeatPassword: 'OtherGmailPass!22',
        role: 'member',
        email: 'redbee316@gmail.com',
        isAdminOwner: true,
        isAdmin: true,
      },
    });
    assert.equal(otherReg.status, 200);
    const otherToken = String(otherReg.json.token);
    const otherState = otherReg.json.state as Record<string, unknown>;
    assert.equal(otherState.role, 'member');
    assert.equal(otherState.isAdminOwner, undefined);

    // Non-owner probing admin login or admin routes always sees 404
    const probeAdminLogin = await apiReq('/api/auth/admin-login', {
      method: 'POST',
      token: otherToken,
      body: { password: TEST_INITIAL_ADMIN_PASS },
    });
    assert.equal(probeAdminLogin.status, 404);
    assert.deepEqual(probeAdminLogin.json, { error: 'Not found' });

    const probeAdminTicker = await apiReq('/api/admin/ticker', { token: otherToken });
    assert.equal(probeAdminTicker.status, 404);

    // Demo member, merchant, and lender also receive 404 and zero admin visibility
    const demoLogin = await apiReq('/api/auth/login', {
      method: 'POST',
      body: { username: 'amina', password: 'amina!2026', role: 'member', email: 'redbee316@gmail.com' },
    });
    assert.equal(demoLogin.status, 200);
    assert.equal((demoLogin.json.state as Record<string, unknown>).isAdminOwner, undefined);
    const aminaProbe = await apiReq('/api/admin/settings', {
      method: 'PUT',
      token: String(demoLogin.json.token),
      body: { banner: 'hijack' },
    });
    assert.equal(aminaProbe.status, 404);
  });

  it('allows verified owner redbee316@gmail.com to unlock, manage admin, change password, enforce idle expiry, and lock out brute force', async () => {
    const regOwner = await apiReq('/api/auth/register', {
      method: 'POST',
      body: {
        username: 'RedBee316@Gmail.COM',
        password: 'OwnerMemberPass!77',
        repeatPassword: 'OwnerMemberPass!77',
        role: 'member',
      },
    });
    assert.equal(regOwner.status, 200);
    const ownerMemberToken = String(regOwner.json.token);
    const ownerMemberState = regOwner.json.state as Record<string, unknown>;
    assert.equal(ownerMemberState.role, 'member');
    assert.equal(ownerMemberState.isAdminOwner, true);

    // Unlock admin dashboard using seeded initial password
    const adminLoginRes = await apiReq('/api/auth/admin-login', {
      method: 'POST',
      token: ownerMemberToken,
      body: { password: TEST_INITIAL_ADMIN_PASS },
      ip: '10.10.10.2',
    });
    assert.equal(adminLoginRes.status, 200);
    const adminToken = String(adminLoginRes.json.token);
    const adminState = adminLoginRes.json.state as Record<string, unknown>;
    assert.equal(adminState.role, 'admin');
    assert.equal(adminState.isAdminOwner, true);

    // Admin route succeeds for verified owner
    const tickerRes = await apiReq('/api/admin/ticker', { token: adminToken });
    assert.equal(tickerRes.status, 200);

    // Change admin password
    const changePwRes = await apiReq('/api/admin/change-password', {
      method: 'POST',
      token: adminToken,
      body: {
        currentPassword: TEST_INITIAL_ADMIN_PASS,
        newPassword: TEST_UPDATED_ADMIN_PASS,
        repeatPassword: TEST_UPDATED_ADMIN_PASS,
      },
    });
    assert.equal(changePwRes.status, 200);

    // Restart/reseed does NOT overwrite owner's updated password
    const db = storeMod.getDb();
    seedInitialAdminPasswordIfMissing(db, storeMod.saveDb, process.env);

    const oldPwLogin = await apiReq('/api/auth/admin-login', {
      method: 'POST',
      token: ownerMemberToken,
      body: { password: TEST_INITIAL_ADMIN_PASS },
      ip: '10.10.10.3',
    });
    assert.equal(oldPwLogin.status, 401);

    const newPwLogin = await apiReq('/api/auth/admin-login', {
      method: 'POST',
      token: ownerMemberToken,
      body: { password: TEST_UPDATED_ADMIN_PASS },
      ip: '10.10.10.4',
    });
    assert.equal(newPwLogin.status, 200);
    const freshAdminToken = String(newPwLogin.json.token);

    assert.equal(ADMIN_IDLE_TIMEOUT_MS, 60 * 60 * 1000);

    // Simulate >60m inactivity and verify stale admin session is invalidated & returns 404
    const freshJti = (
      JSON.parse(Buffer.from(freshAdminToken.split('.')[0], 'base64url').toString('utf8')) as {
        jti: string;
      }
    ).jti;
    const adminSessionRec = db.sessions[freshJti];
    assert.ok(adminSessionRec);
    adminSessionRec.lastActivityAt = Date.now() - ADMIN_IDLE_TIMEOUT_MS - 5000;
    const staleRes = await apiReq('/api/admin/audit-log', { token: freshAdminToken });
    assert.equal(staleRes.status, 404);

    // Re-unlock with new password and inspect audit log
    const relogin = await apiReq('/api/auth/admin-login', {
      method: 'POST',
      token: ownerMemberToken,
      body: { password: TEST_UPDATED_ADMIN_PASS },
      ip: '10.10.10.5',
    });
    assert.equal(relogin.status, 200);
    const reloginToken = String(relogin.json.token);
    const auditRes = await apiReq('/api/admin/audit-log', { token: reloginToken });
    assert.equal(auditRes.status, 200);
    const auditEvents = (auditRes.json.auditLog as Array<{ event: string }>).map((e) => e.event);
    assert.ok(auditEvents.includes('ADMIN_LOGIN_SUCCESS'));
    assert.ok(auditEvents.includes('ADMIN_PASSWORD_CHANGED'));
    assert.ok(auditEvents.includes('ADMIN_STALE_SESSION_INVALIDATED'));
    assert.ok(auditEvents.includes('ADMIN_ACCESS_DENIED'));

    // Enforce 5-failure 15-minute lockout on admin password attempts
    const tracker = new AdminLockoutTracker();
    for (let i = 1; i < ADMIN_MAX_LOGIN_FAILURES; i += 1) {
      const step = tracker.recordFailure('owner-1', '1.2.3.4');
      assert.equal(step.lockedNow, false);
    }
    const locked = tracker.recordFailure('owner-1', '1.2.3.4');
    assert.equal(locked.lockedNow, true);
    assert.equal(locked.retryAfterSec, Math.ceil(ADMIN_LOCKOUT_MS / 1000));
    assert.ok(tracker.getLockRemainingSec('owner-1', '9.9.9.9') > 0);

    // Live HTTP 429 lockout check (previous successful login cleared failure count, so send 5 consecutive bad attempts)
    for (let i = 0; i < 5; i += 1) {
      const failAttempt = await apiReq('/api/auth/admin-login', {
        method: 'POST',
        token: ownerMemberToken,
        body: { password: 'WrongPassword!1' },
        ip: '10.10.10.6',
      });
      assert.equal(failAttempt.status, i < 4 ? 401 : 429);
    }
    const lockoutRes = await apiReq('/api/auth/admin-login', {
      method: 'POST',
      token: ownerMemberToken,
      body: { password: TEST_UPDATED_ADMIN_PASS },
      ip: '10.10.10.6',
    });
    assert.equal(lockoutRes.status, 429);

    // Empty/invalid ADMIN_OWNER_EMAIL immediately revokes admin access even for existing admin token
    const prevOwnerEnv = process.env.ADMIN_OWNER_EMAIL;
    process.env.ADMIN_OWNER_EMAIL = '';
    const revokedByEnv = await apiReq('/api/admin/ticker', { token: reloginToken });
    assert.equal(revokedByEnv.status, 404);
    process.env.ADMIN_OWNER_EMAIL = prevOwnerEnv;
  });
});

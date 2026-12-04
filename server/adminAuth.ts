import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { AdminAuditEntry, AdminAuditEvent, Role } from '../src/types/buyoll.ts';

export const DEFAULT_ADMIN_OWNER_EMAIL = 'redbee316@gmail.com';
export const ADMIN_IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
export const ADMIN_MIN_PASSWORD_LENGTH = 8;
export const ADMIN_MAX_LOGIN_FAILURES = 5;
export const ADMIN_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes
const BCRYPT_ROUNDS = 12;

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface AdminCredentialRecord {
  bcryptHash?: string;
  salt?: string;
  hash?: string;
  canonicalHash?: string;
  updatedAt?: string;
  source?: 'initial_env' | 'changed';
}

export interface VerifiableSessionLike {
  userId: string;
  role: Role;
  email?: string;
  emailVerified?: boolean;
}

export interface VerifiableUserLike {
  id: string;
  email?: string;
  emailVerified?: boolean;
}

export function normalizeEmail(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase();
}

export function isValidEmailAddress(raw: string): boolean {
  const clean = normalizeEmail(raw);
  if (clean.length < 5 || clean.length > 254) return false;
  return EMAIL_REGEX.test(clean);
}

/**
 * Reads ADMIN_OWNER_EMAIL from env, defaulting to redbee316@gmail.com only when unset.
 * If ADMIN_OWNER_EMAIL is explicitly set to empty, whitespace, or an invalid email,
 * returns null so ALL admin access is denied rather than allowing it.
 */
export function resolveAdminOwnerEmail(env: NodeJS.ProcessEnv = process.env): string | null {
  if (Object.prototype.hasOwnProperty.call(env, 'ADMIN_OWNER_EMAIL')) {
    const raw = env.ADMIN_OWNER_EMAIL;
    const normalized = normalizeEmail(raw);
    if (!normalized || !isValidEmailAddress(normalized)) {
      return null;
    }
    return normalized;
  }
  return DEFAULT_ADMIN_OWNER_EMAIL;
}

export function isMatchingOwnerEmail(
  candidateEmail: unknown,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const ownerEmail = resolveAdminOwnerEmail(env);
  if (!ownerEmail) return false;
  const normalized = normalizeEmail(candidateEmail);
  if (!normalized || !isValidEmailAddress(normalized)) return false;

  const a = Buffer.from(normalized, 'utf8');
  const b = Buffer.from(ownerEmail, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Verifies third-party (e.g. Google OAuth) claims for owner identity.
 * Strictly requires provider-confirmed email_verified === true.
 */
export function verifyGoogleClaimsForOwner(
  claims: { email?: unknown; email_verified?: unknown } | null | undefined,
  env: NodeJS.ProcessEnv = process.env
): { ok: boolean; email?: string; reason?: string } {
  if (!claims || claims.email_verified !== true) {
    return { ok: false, reason: 'Email address is not verified by provider.' };
  }
  const normalized = normalizeEmail(claims.email);
  if (!isMatchingOwnerEmail(normalized, env)) {
    return { ok: false, reason: 'Account is not the configured owner.' };
  }
  return { ok: true, email: normalized };
}

/**
 * Checks whether a server-verified session belongs to the single verified owner account.
 * Never trusts client-supplied flags; validates against the user record if provided.
 */
export function isVerifiedOwnerSession(
  session: VerifiableSessionLike | null | undefined,
  userRecord?: VerifiableUserLike | null,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!session) return false;
  if (session.emailVerified !== true) return false;

  if (userRecord) {
    if (userRecord.emailVerified !== true) return false;
    if (normalizeEmail(userRecord.email) !== normalizeEmail(session.email)) {
      return false;
    }
  }

  return isMatchingOwnerEmail(session.email, env);
}

export function hashAdminPasswordBcrypt(plain: string): string {
  return bcrypt.hashSync(plain, BCRYPT_ROUNDS);
}

export function verifyAdminPasswordConstantTime(
  candidate: string,
  cred: AdminCredentialRecord | null | undefined,
  verifyLegacyScrypt?: (password: string, salt: string, expectedHash: string) => boolean
): boolean {
  if (typeof candidate !== 'string' || candidate.length === 0 || !cred) {
    return false;
  }
  if (typeof cred.bcryptHash === 'string' && cred.bcryptHash.length > 0) {
    try {
      return bcrypt.compareSync(candidate, cred.bcryptHash);
    } catch {
      return false;
    }
  }
  if (
    typeof cred.salt === 'string' &&
    typeof cred.hash === 'string' &&
    cred.salt.length > 0 &&
    cred.hash.length > 0 &&
    verifyLegacyScrypt
  ) {
    return verifyLegacyScrypt(candidate, cred.salt, cred.hash);
  }
  return false;
}

/**
 * Seeds the admin password hash ONCE from ADMIN_INITIAL_PASSWORD on first boot if no hash exists.
 * Never overwrites or resets an existing stored credential hash on restarts or redeploys.
 */
export function seedInitialAdminPasswordIfMissing(
  db: { adminCredential: AdminCredentialRecord | null },
  persist: () => void,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const existing = db.adminCredential;
  if (
    existing &&
    ((typeof existing.bcryptHash === 'string' && existing.bcryptHash.length > 0) ||
      (typeof existing.salt === 'string' &&
        existing.salt.length > 0 &&
        typeof existing.hash === 'string' &&
        existing.hash.length > 0))
  ) {
    return false;
  }

  const initialPassword = env.ADMIN_INITIAL_PASSWORD;
  if (typeof initialPassword !== 'string' || initialPassword.trim().length === 0) {
    return false;
  }

  db.adminCredential = {
    bcryptHash: hashAdminPasswordBcrypt(initialPassword),
    updatedAt: new Date().toISOString(),
    source: 'initial_env',
  };
  persist();
  return true;
}

interface FailureRecord {
  count: number;
  lockedUntil: number;
  lastSeen: number;
}

/**
 * Dual-key (per-account AND per-IP) rate limiter/lockout tracker for admin verification.
 * Default: 5 failures -> 15-minute lock.
 */
export class AdminLockoutTracker {
  private readonly records = new Map<string, FailureRecord>();
  private readonly maxFailures: number;
  private readonly lockoutMs: number;

  constructor(maxFailures = ADMIN_MAX_LOGIN_FAILURES, lockoutMs = ADMIN_LOCKOUT_MS) {
    this.maxFailures = maxFailures;
    this.lockoutMs = lockoutMs;
  }

  private keys(accountEmail: string, ip: string): string[] {
    const cleanEmail = normalizeEmail(accountEmail) || 'unknown';
    const cleanIp = (ip || 'unknown').trim() || 'unknown';
    return [`acct:${cleanEmail}`, `ip:${cleanIp}`];
  }

  getLockRemainingSec(accountEmail: string, ip: string, now = Date.now()): number {
    let maxRemaining = 0;
    for (const key of this.keys(accountEmail, ip)) {
      const rec = this.records.get(key);
      if (!rec) continue;
      if (rec.lockedUntil > now) {
        const rem = Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000));
        if (rem > maxRemaining) maxRemaining = rem;
      } else if (rec.lockedUntil && rec.lockedUntil <= now) {
        this.records.delete(key);
      }
    }
    return maxRemaining;
  }

  recordFailure(
    accountEmail: string,
    ip: string,
    now = Date.now()
  ): { lockedNow: boolean; retryAfterSec: number; count: number } {
    let lockedNow = false;
    let highestCount = 0;
    let retryAfterSec = 0;

    for (const key of this.keys(accountEmail, ip)) {
      const existing = this.records.get(key);
      const count =
        existing && now - existing.lastSeen < this.lockoutMs ? existing.count + 1 : 1;
      if (count > highestCount) highestCount = count;

      if (count >= this.maxFailures) {
        this.records.set(key, {
          count,
          lockedUntil: now + this.lockoutMs,
          lastSeen: now,
        });
        lockedNow = true;
        retryAfterSec = Math.ceil(this.lockoutMs / 1000);
      } else {
        this.records.set(key, {
          count,
          lockedUntil: 0,
          lastSeen: now,
        });
      }
    }

    return { lockedNow, retryAfterSec, count: highestCount };
  }

  clear(accountEmail: string, ip: string): void {
    for (const key of this.keys(accountEmail, ip)) {
      this.records.delete(key);
    }
  }
}

export function recordAdminSecurityAudit(
  db: { adminAuditLog?: AdminAuditEntry[] },
  entry: {
    event: AdminAuditEvent;
    email?: string;
    userId?: string;
    ip?: string;
    detail?: string;
  }
): void {
  db.adminAuditLog = db.adminAuditLog || [];
  db.adminAuditLog.unshift({
    id: `adm-aud-${crypto.randomUUID()}`,
    event: entry.event,
    email: entry.email,
    userId: entry.userId,
    ip: entry.ip,
    detail: entry.detail,
    timestamp: new Date().toISOString(),
  });
  if (db.adminAuditLog.length > 500) {
    db.adminAuditLog = db.adminAuditLog.slice(0, 500);
  }
}

import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import type {
  AiInquiry,
  CampaignSettings,
  CartItem,
  GiftCatalogItem,
  GroupMember,
  Product,
  PublicTickerPayload,
  Role,
} from './src/types/buyoll.ts';
import { askProductAdvisor } from './server/gemini.ts';
import {
  CheckoutError,
  executeDirectOrderCheckout,
  executeMultiMerchantCartCheckout,
  executeOrderDecision,
  lookupGuestOrderStatus,
} from './server/checkout.ts';
import { validateDirectBuyProductConfig } from './shared/directBuy.ts';
import { DisbursementError, executeDirectLoanDisbursement } from './server/disbursement.ts';
import {
  DEFAULT_CAMPAIGN_SETTINGS,
  DEFAULT_GIFT_CATALOG,
  getEffectiveProductPrice,
  isValidMonthDay,
  resolveProductCampaignPricing,
  validateAndNormalizeProductOptions,
} from './shared/promotions.ts';
import {
  DEFAULT_TICKER_SETTINGS,
  buildPublicTicker,
  validateAndNormalizeTickerItem,
  validateTickerSettings,
} from './shared/ticker.ts';
import {
  ADMIN_IDLE_TIMEOUT_MS,
  ADMIN_MIN_PASSWORD_LENGTH,
  AdminLockoutTracker,
  hashAdminPasswordBcrypt,
  isValidEmailAddress,
  isVerifiedOwnerSession,
  normalizeEmail,
  recordAdminSecurityAudit,
  resolveAdminOwnerEmail,
  seedInitialAdminPasswordIfMissing,
  verifyAdminPasswordConstantTime,
} from './server/adminAuth.ts';
import {
  AUTH_MAX_USERNAME,
  AUTH_MIN_PASSWORD,
  AUTH_MIN_USERNAME,
  BM,
  GIFT_UPLOADS_DIR,
  K,
  ME,
  PL,
  PROMO_TIERS,
  type PromoTierId,
  UPLOADS_DIR,
  advanceGroupRotations,
  buildClientState,
  buildPublicShopState,
  buildGroupsList,
  canViewProductInsights,
  checkUsernameAvailability,
  creditMemberDays,
  deleteAllUserSessions,
  deleteSessionRecord,
  enforceProductGroups,
  ensureDirs,
  findUserById,
  findUserByMemberName,
  findUserByMerchantName,
  generateMemberCode,
  getAllUsersAcrossDatabases,
  getDb,
  getGroupModerator,
  getLendersDb,
  getMemberTracking,
  getMembersDb,
  getMerchantPlan,
  getMerchantsDb,
  getPrivateNotificationsForSession,
  getRoleDb,
  getScopedAiHistory,
  getSessionRecord,
  getUserSettings,
  getVerifiedShops,
  hashPassword,
  inst,
  isGroupModerator,
  isPlanCurrentlyActive,
  pushPrivateNote,
  recordAdminRevenue,
  recordAuthAudit,
  resetDemoDb,
  saveDb,
  saveRoleDb,
  saveSessionRecord,
  validatePasswordReset,
  validateUniqueCredentials,
  verifyPassword,
} from './server/store.ts';

interface SessionPayload {
  jti: string;
  userId: string;
  role: Role;
  name: string;
  email?: string;
  emailVerified?: boolean;
  merchantName?: string;
  lenderId?: number;
  exp: number;
}

interface AuthedRequest extends Request {
  session?: SessionPayload;
}

const PORT = Number(process.env.PORT) || 3000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_COOKIE_NAME = 'buyoll_session';
const ENV_SESSION_SECRET = process.env.SESSION_SECRET?.trim();
if (!ENV_SESSION_SECRET && process.env.NODE_ENV === 'production') {
  console.warn(
    '[auth] SESSION_SECRET is not set in environment variables. Set SESSION_SECRET in Render Environment so sessions survive restarts.'
  );
}
const SESSION_SECRET = ENV_SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const adminLockoutTracker = new AdminLockoutTracker();

function signToken(
  payload: Omit<SessionPayload, 'jti' | 'exp'>,
  ttlMs = SESSION_TTL_MS
): string {
  const now = Date.now();
  const full: SessionPayload = {
    ...payload,
    jti: crypto.randomUUID(),
    exp: now + ttlMs,
  };
  const body = Buffer.from(JSON.stringify(full)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(body)
    .digest('base64url');
  saveSessionRecord({
    ...full,
    createdAt: now,
    adminVerifiedAt: payload.role === 'admin' ? now : undefined,
    lastActivityAt: now,
  });
  return `${body}.${sig}`;
}

function verifyToken(token: string): SessionPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(body)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expBuf)) return null;

  try {
    const now = Date.now();
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as SessionPayload;
    if (!parsed.exp) return null;
    const db = getDb();
    if (db.revokedTokens.includes(parsed.jti)) return null;
    const stored = getSessionRecord(parsed.jti);
    if (!stored || stored.userId !== parsed.userId || stored.role !== parsed.role) return null;
    const effectiveExp = parsed.role === 'admin' ? stored.exp : parsed.exp;
    if (!effectiveExp || effectiveExp < now) return null;

    if (parsed.role === 'admin') {
      const userRecord = findUserById(parsed.userId);
      const idleSince = stored.lastActivityAt ?? stored.createdAt;
      if (
        !isVerifiedOwnerSession(parsed, userRecord) ||
        now - idleSince > ADMIN_IDLE_TIMEOUT_MS
      ) {
        deleteSessionRecord(parsed.jti);
        recordAdminSecurityAudit(db, {
          event: 'ADMIN_STALE_SESSION_INVALIDATED',
          email: parsed.email,
          userId: parsed.userId,
          detail:
            now - idleSince > ADMIN_IDLE_TIMEOUT_MS
              ? 'Admin session expired due to idle timeout'
              : 'Admin session failed owner verification',
        });
        saveDb();
        return null;
      }
      if (now - idleSince > 30_000) {
        stored.lastActivityAt = now;
        stored.exp = now + ADMIN_IDLE_TIMEOUT_MS;
        saveDb();
      }
    }

    return parsed;
  } catch {
    return null;
  }
}

interface ResetPayload {
  typ: 'password-reset';
  jti: string;
  userId: string;
  role: Exclude<Role, 'admin'>;
  exp: number;
}

function signResetToken(userId: string, role: Exclude<Role, 'admin'>): string {
  const full: ResetPayload = {
    typ: 'password-reset',
    jti: crypto.randomUUID(),
    userId,
    role,
    exp: Date.now() + 10 * 60 * 1000,
  };
  const body = Buffer.from(JSON.stringify(full)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(`reset:${body}`)
    .digest('base64url');
  return `${body}.${sig}`;
}

function verifyResetToken(token: string): ResetPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(`reset:${body}`)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expBuf)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as ResetPayload;
    if (parsed.typ !== 'password-reset' || !parsed.exp || parsed.exp < Date.now()) return null;
    const db = getDb();
    if (db.revokedTokens.includes(parsed.jti)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function parseSessionCookie(req: Request): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === SESSION_COOKIE_NAME) {
      const val = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(val);
      } catch {
        return val;
      }
    }
  }
  return null;
}

function isHttpsRequest(req: Request): boolean {
  const xfProto = req.headers['x-forwarded-proto'];
  const rawProto = Array.isArray(xfProto) ? xfProto[0] : xfProto;
  const proto = typeof rawProto === 'string' ? rawProto.split(',')[0].trim().toLowerCase() : '';
  return Boolean(req.secure || proto === 'https' || process.env.NODE_ENV === 'production');
}

function setSessionCookie(
  req: Request,
  res: Response,
  token: string,
  ttlMs = SESSION_TTL_MS
) {
  const maxAgeSec = Math.max(60, Math.floor(ttlMs / 1000));
  const secure = isHttpsRequest(req);
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${maxAgeSec}`,
    'HttpOnly',
    secure ? 'Secure' : '',
    secure ? 'SameSite=None' : 'SameSite=Lax',
    secure ? 'Partitioned' : '',
  ]
    .filter(Boolean)
    .join('; ');
  res.setHeader('Set-Cookie', attrs);
}

function clearSessionCookie(req: Request, res: Response) {
  const secure = isHttpsRequest(req);
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'HttpOnly',
    secure ? 'Secure' : '',
    secure ? 'SameSite=None' : 'SameSite=Lax',
    secure ? 'Partitioned' : '',
  ]
    .filter(Boolean)
    .join('; ');
  res.setHeader('Set-Cookie', attrs);
}

function addOriginWithPreviewSibling(allowed: Set<string>, origin: string) {
  const clean = origin.trim().replace(/\/$/, '');
  if (!clean) return;
  allowed.add(clean);
  if (clean.startsWith('https://ais-dev-')) {
    allowed.add(`https://ais-pre-${clean.slice('https://ais-dev-'.length)}`);
  } else if (clean.startsWith('https://ais-pre-')) {
    allowed.add(`https://ais-dev-${clean.slice('https://ais-pre-'.length)}`);
  }
}

function buildAllowedOrigins(req: Request): Set<string> {
  const allowed = new Set<string>();
  const envList = `${process.env.CORS_ORIGINS || ''},${process.env.APP_URL || ''},${process.env.RENDER_EXTERNAL_URL || ''}`;
  for (const raw of envList.split(',')) {
    addOriginWithPreviewSibling(allowed, raw);
  }
  const hostCandidates: string[] = [];
  const xfHost = req.headers['x-forwarded-host'];
  if (Array.isArray(xfHost)) hostCandidates.push(...xfHost);
  else if (typeof xfHost === 'string') hostCandidates.push(xfHost);
  if (typeof req.headers.host === 'string') hostCandidates.push(req.headers.host);

  for (const rawList of hostCandidates) {
    for (const part of rawList.split(',')) {
      const host = part.trim();
      if (!host) continue;
      addOriginWithPreviewSibling(allowed, `https://${host}`);
      if (!isHttpsRequest(req) || process.env.NODE_ENV !== 'production') {
        allowed.add(`http://${host}`);
      }
    }
  }
  if (process.env.NODE_ENV !== 'production') {
    allowed.add('http://localhost:3000');
    allowed.add('http://localhost:5173');
    allowed.add('http://127.0.0.1:3000');
  }
  return allowed;
}

function isOriginAllowed(req: Request, origin: string): boolean {
  const cleanOrigin = origin.replace(/\/$/, '');
  return buildAllowedOrigins(req).has(cleanOrigin);
}

function sendNotFound(res: Response) {
  res.status(404).json({ error: 'Not found' });
}

function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  const auth = req.headers.authorization || '';
  const bearerToken = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const cookieToken = !bearerToken ? parseSessionCookie(req) : null;
  const token = bearerToken || cookieToken || '';

  if (!token) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  // CSRF defense on cookie-authenticated state-changing requests
  if (!bearerToken && cookieToken && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    const hasCustomHeader = req.headers['x-requested-with'] === 'Buyoll-Client';
    if (!hasCustomHeader && (!origin || !isOriginAllowed(req, origin))) {
      res.status(403).json({ error: 'Cross-site request blocked' });
      return;
    }
  }

  const payload = verifyToken(token);
  if (!payload) {
    if (cookieToken) clearSessionCookie(req, res);
    res.status(401).json({ error: 'Invalid or expired session' });
    return;
  }
  req.session = payload;
  next();
}

function requireRole(...roles: Role[]) {
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    if (!req.session || !roles.includes(req.session.role)) {
      res.status(403).json({ error: 'Forbidden for your role' });
      return;
    }
    if (
      req.session.role === 'admin' &&
      !isVerifiedOwnerSession(req.session, findUserById(req.session.userId))
    ) {
      deleteSessionRecord(req.session.jti);
      clearSessionCookie(req, res);
      sendNotFound(res);
      return;
    }
    next();
  };
}

/**
 * Single-owner protection middleware for every admin route.
 * Any unauthenticated caller, non-owner user, unverified email, or stale/idle admin session
 * receives a standard HTTP 404 identical to any non-existent route.
 */
function requireOwnerAdmin(req: AuthedRequest, res: Response, next: NextFunction) {
  const auth = req.headers.authorization || '';
  const bearerToken = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const cookieToken = !bearerToken ? parseSessionCookie(req) : null;
  const token = bearerToken || cookieToken || '';

  if (!token) {
    sendNotFound(res);
    return;
  }

  if (!bearerToken && cookieToken && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    const hasCustomHeader = req.headers['x-requested-with'] === 'Buyoll-Client';
    if (!hasCustomHeader && (!origin || !isOriginAllowed(req, origin))) {
      sendNotFound(res);
      return;
    }
  }

  const payload = verifyToken(token);
  const userRecord = payload ? findUserById(payload.userId) : undefined;

  if (
    !payload ||
    payload.role !== 'admin' ||
    !isVerifiedOwnerSession(payload, userRecord)
  ) {
    if (payload?.role === 'admin') {
      deleteSessionRecord(payload.jti);
    }
    if (cookieToken) {
      clearSessionCookie(req, res);
    }
    if (payload) {
      const db = getDb();
      recordAdminSecurityAudit(db, {
        event: 'ADMIN_ACCESS_DENIED',
        email: payload.email || userRecord?.email,
        userId: payload.userId,
        ip: getClientIp(req),
        detail: `${req.method} ${req.path}`,
      });
      saveDb();
    }
    sendNotFound(res);
    return;
  }

  req.session = payload;
  next();
}

function getOptionalSession(req: Request): SessionPayload | undefined {
  const auth = req.headers.authorization || '';
  const bearerToken = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const token = bearerToken || parseSessionCookie(req) || '';
  if (!token) return undefined;
  return verifyToken(token) || undefined;
}

type AuthFieldErrors = Partial<Record<'username' | 'password' | 'repeatPassword', string>>;

function authError(
  res: Response,
  status: number,
  code: string,
  message: string,
  fields?: AuthFieldErrors,
  retryAfterSeconds?: number
) {
  if (retryAfterSeconds && retryAfterSeconds > 0) {
    res.setHeader('Retry-After', String(retryAfterSeconds));
  }
  res.status(status).json({
    error: {
      code,
      message,
      ...(fields && Object.keys(fields).length > 0 ? { fields } : {}),
      ...(retryAfterSeconds && retryAfterSeconds > 0 ? { retryAfterSeconds } : {}),
    },
  });
}

function getClientIp(req: Request): string {
  const xf = req.headers['x-forwarded-for'];
  const first = Array.isArray(xf) ? xf[0] : typeof xf === 'string' ? xf.split(',')[0] : '';
  return (first || req.ip || 'unknown').trim();
}

const slidingWindowBuckets = new Map<string, number[]>();

function checkRateLimit(bucketKey: string, maxHits: number, windowMs: number): number {
  const now = Date.now();
  const cutoff = now - windowMs;
  const hits = (slidingWindowBuckets.get(bucketKey) || []).filter((ts) => ts > cutoff);
  if (hits.length >= maxHits) {
    const oldest = hits[0];
    slidingWindowBuckets.set(bucketKey, hits);
    return Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
  }
  hits.push(now);
  slidingWindowBuckets.set(bucketKey, hits);
  if (slidingWindowBuckets.size > 5000) {
    for (const [key, list] of slidingWindowBuckets.entries()) {
      if (list.every((ts) => ts <= cutoff)) slidingWindowBuckets.delete(key);
    }
  }
  return 0;
}

const MAX_LOGIN_FAILURES = 5;
const LOGIN_LOCKOUT_MS = 5 * 60 * 1000;
const loginFailures = new Map<string, { count: number; lockedUntil: number; lastSeen: number }>();

function getLockoutRemainingSec(lockKey: string): number {
  const rec = loginFailures.get(lockKey);
  if (!rec) return 0;
  const now = Date.now();
  if (rec.lockedUntil > now) {
    return Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000));
  }
  if (rec.lockedUntil && rec.lockedUntil <= now) {
    loginFailures.delete(lockKey);
  }
  return 0;
}

function recordFailedLoginAttempt(lockKey: string): { lockedNow: boolean; retryAfterSec: number } {
  const now = Date.now();
  const existing = loginFailures.get(lockKey);
  const count = existing && now - existing.lastSeen < LOGIN_LOCKOUT_MS ? existing.count + 1 : 1;
  if (count >= MAX_LOGIN_FAILURES) {
    loginFailures.set(lockKey, { count, lockedUntil: now + LOGIN_LOCKOUT_MS, lastSeen: now });
    return { lockedNow: true, retryAfterSec: Math.ceil(LOGIN_LOCKOUT_MS / 1000) };
  }
  loginFailures.set(lockKey, { count, lockedUntil: 0, lastSeen: now });
  return { lockedNow: false, retryAfterSec: 0 };
}

function clearFailedLoginAttempts(lockKey: string) {
  loginFailures.delete(lockKey);
}

const signupIdempotencyCache = new Map<
  string,
  { createdAt: number; userId: string; role: Exclude<Role, 'admin'> }
>();


export async function createBuyollApp(options?: { attachFrontend?: boolean }) {
  ensureDirs();
  const startupDb = getDb();
  seedInitialAdminPasswordIfMissing(startupDb, saveDb);

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    if (origin) {
      if (isOriginAllowed(req, origin)) {
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader(
          'Access-Control-Allow-Headers',
          'Content-Type, Authorization, X-Requested-With, Idempotency-Key'
        );
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      } else if (req.method === 'OPTIONS') {
        res.status(403).json({ error: 'Origin not allowed' });
        return;
      }
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });
  app.use(express.json({ limit: '8mb' }));

  // Serve uploaded product images safely
  app.use(
    '/uploads',
    (_req, res, next) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      next();
    },
    express.static(UPLOADS_DIR)
  );

  // ---------- HEALTH & AUTH ROUTES ----------

  app.get('/api/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, ts: Date.now() });
  });

  app.get('/api/auth/config', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json({
      minUsernameLength: AUTH_MIN_USERNAME,
      maxUsernameLength: AUTH_MAX_USERNAME,
      minPasswordLength: AUTH_MIN_PASSWORD,
      usernamePattern: '^(?:[a-zA-Z0-9._-]{3,40}|[^\\s@]+@[^\\s@]+\\.[^\\s@]+)$',
      usernameRuleText: 'Email address or letters, numbers, and . _ - (min 3 characters)',
      enableDemoFill: process.env.ENABLE_DEMO_FILL !== 'false',
    });
  });

  app.get('/api/auth/check-username', (req, res) => {
    const ip = getClientIp(req);
    const retryAfter = checkRateLimit(`check-user:${ip}`, 45, 60 * 1000);
    if (retryAfter > 0) {
      authError(
        res,
        429,
        'RATE_LIMITED',
        'Too many username checks. Please wait a moment and try again.',
        undefined,
        retryAfter
      );
      return;
    }
    const rawUsername = typeof req.query?.username === 'string' ? req.query.username : '';
    const result = checkUsernameAvailability(rawUsername);
    res.json(result);
  });

  // Single-owner Admin password unlock step: requires existing verified owner session;
  // anyone else receives standard HTTP 404 as if this endpoint does not exist.
  app.post('/api/auth/admin-login', (req, res) => {
    const authHeader = req.headers.authorization || '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const cookieToken = !bearerToken ? parseSessionCookie(req) : null;

    if (!bearerToken && cookieToken) {
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
      const hasCustomHeader = req.headers['x-requested-with'] === 'Buyoll-Client';
      if (!hasCustomHeader && (!origin || !isOriginAllowed(req, origin))) {
        sendNotFound(res);
        return;
      }
    }

    const baseSession = getOptionalSession(req);
    const userRecord = baseSession ? findUserById(baseSession.userId) : undefined;
    if (!baseSession || !isVerifiedOwnerSession(baseSession, userRecord)) {
      if (baseSession?.role === 'admin') {
        deleteSessionRecord(baseSession.jti);
      }
      if (cookieToken) {
        clearSessionCookie(req, res);
      }
      if (baseSession) {
        const db = getDb();
        recordAdminSecurityAudit(db, {
          event: 'ADMIN_ACCESS_DENIED',
          email: baseSession.email || userRecord?.email,
          userId: baseSession.userId,
          ip: getClientIp(req),
          detail: 'Non-owner attempted admin elevation',
        });
        saveDb();
      }
      sendNotFound(res);
      return;
    }

    const ownerEmail = resolveAdminOwnerEmail();
    if (!ownerEmail) {
      sendNotFound(res);
      return;
    }

    const ip = getClientIp(req);
    const retryAfter = checkRateLimit(`auth-admin:${ip}`, 25, 60 * 1000);
    if (retryAfter > 0) {
      authError(
        res,
        429,
        'RATE_LIMITED',
        'Too many verification attempts. Please wait a moment.',
        undefined,
        retryAfter
      );
      return;
    }

    const db = getDb();
    const lockRemaining = adminLockoutTracker.getLockRemainingSec(ownerEmail, ip);
    if (lockRemaining > 0) {
      recordAdminSecurityAudit(db, {
        event: 'ADMIN_LOGIN_LOCKOUT',
        email: ownerEmail,
        userId: baseSession.userId,
        ip,
        detail: `Locked for ${Math.ceil(lockRemaining / 60)}m`,
      });
      saveDb();
      authError(
        res,
        429,
        'ACCOUNT_LOCKED',
        `Too many failed attempts. Try again in ${Math.ceil(lockRemaining / 60)} minute(s).`,
        undefined,
        lockRemaining
      );
      return;
    }

    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!db.adminCredential || !verifyAdminPasswordConstantTime(password, db.adminCredential, verifyPassword)) {
      const fail = adminLockoutTracker.recordFailure(ownerEmail, ip);
      recordAdminSecurityAudit(db, {
        event: fail.lockedNow ? 'ADMIN_LOGIN_LOCKOUT' : 'ADMIN_LOGIN_FAILURE',
        email: ownerEmail,
        userId: baseSession.userId,
        ip,
        detail: !db.adminCredential ? 'Initial admin password not yet set' : `Attempt #${fail.count}`,
      });
      saveDb();
      if (fail.lockedNow) {
        authError(
          res,
          429,
          'ACCOUNT_LOCKED',
          'Too many failed attempts. Please wait 15 minutes before trying again.',
          undefined,
          fail.retryAfterSec
        );
        return;
      }
      authError(res, 401, 'INVALID_CREDENTIALS', 'Invalid admin password.', {
        password: 'Invalid admin password.',
      });
      return;
    }

    adminLockoutTracker.clear(ownerEmail, ip);
    recordAdminSecurityAudit(db, {
      event: 'ADMIN_LOGIN_SUCCESS',
      email: ownerEmail,
      userId: baseSession.userId,
      ip,
    });
    saveDb();

    const sessionInfo = {
      userId: baseSession.userId,
      role: 'admin' as Role,
      name: 'Admin',
      email: ownerEmail,
      emailVerified: true,
    };
    const token = signToken(sessionInfo, ADMIN_IDLE_TIMEOUT_MS);
    setSessionCookie(req, res, token, ADMIN_IDLE_TIMEOUT_MS);
    res.json({ token, state: buildClientState(db, sessionInfo) });
  });

  app.post('/api/auth/login', (req, res) => {
    const ip = getClientIp(req);
    const retryAfter = checkRateLimit(`auth-post:${ip}`, 30, 60 * 1000);
    if (retryAfter > 0) {
      authError(
        res,
        429,
        'RATE_LIMITED',
        'Too many sign-in attempts from this device. Please wait a moment.',
        undefined,
        retryAfter
      );
      return;
    }

    const rawUsername =
      typeof req.body?.username === 'string'
        ? req.body.username
        : typeof req.body?.phone === 'string'
          ? req.body.phone
          : '';
    const identifier = rawUsername.trim();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const role = req.body?.role as Exclude<Role, 'admin'>;

    if (!['member', 'merchant', 'lender'].includes(role)) {
      authError(res, 400, 'INVALID_ROLE', 'Choose Member, Merchant, or Lender to sign in.');
      return;
    }

    const fieldErrors: AuthFieldErrors = {};
    if (!identifier) fieldErrors.username = 'Enter your username.';
    if (!password) fieldErrors.password = 'Enter your password.';
    if (Object.keys(fieldErrors).length > 0) {
      authError(res, 400, 'VALIDATION_ERROR', 'Please enter your username and password.', fieldErrors);
      return;
    }

    const idLower = identifier.toLowerCase();
    const lockKey = `${ip}:${role}:${idLower}`;
    const lockRemaining = getLockoutRemainingSec(lockKey);
    if (lockRemaining > 0) {
      authError(
        res,
        429,
        'ACCOUNT_LOCKED',
        `Too many failed sign-in attempts. Please wait ${Math.ceil(lockRemaining / 60)} minute(s) or reset your password.`,
        undefined,
        lockRemaining
      );
      return;
    }

    const db = getDb();
    const roleDb = getRoleDb(role);
    const user = roleDb.users.find(
      (u) =>
        u.username.toLowerCase() === idLower ||
        u.name.toLowerCase() === idLower ||
        (u.email && normalizeEmail(u.email) === idLower) ||
        (u.phone && u.phone === identifier)
    );

    if (!user || !verifyPassword(password, user.salt, user.passwordHash)) {
      const fail = recordFailedLoginAttempt(lockKey);
      recordAuthAudit(db, {
        event: fail.lockedNow ? 'LOGIN_LOCKOUT' : 'LOGIN_FAILURE',
        role,
        identifier: idLower,
        userId: user?.id,
        ip,
      });
      saveDb();
      if (fail.lockedNow) {
        authError(
          res,
          429,
          'ACCOUNT_LOCKED',
          'Too many failed sign-in attempts. Please wait 5 minutes or reset your password.',
          undefined,
          fail.retryAfterSec
        );
        return;
      }
      authError(
        res,
        401,
        'INVALID_CREDENTIALS',
        'Invalid username or password for this account type.'
      );
      return;
    }

    clearFailedLoginAttempts(lockKey);
    recordAuthAudit(db, {
      event: 'LOGIN_SUCCESS',
      role: user.role,
      identifier: user.username,
      userId: user.id,
      ip,
    });
    saveDb();

    const sessionInfo = {
      userId: user.id,
      role: user.role,
      name: user.name,
      email: user.email,
      emailVerified: user.emailVerified,
      merchantName: user.merchantName,
      lenderId: user.lenderId,
    };
    const token = signToken(sessionInfo);
    setSessionCookie(req, res, token);
    res.json({ token, state: buildClientState(db, sessionInfo) });
  });

  app.post('/api/auth/register', (req, res) => {
    const ip = getClientIp(req);
    const retryAfter = checkRateLimit(`auth-register:${ip}`, 15, 60 * 1000);
    if (retryAfter > 0) {
      authError(
        res,
        429,
        'RATE_LIMITED',
        'Too many sign-up attempts. Please wait a moment and try again.',
        undefined,
        retryAfter
      );
      return;
    }

    const rawUsername =
      typeof req.body?.username === 'string'
        ? req.body.username
        : typeof req.body?.name === 'string'
          ? req.body.name
          : '';
    const username = rawUsername.trim();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const repeatPassword =
      typeof req.body?.repeatPassword === 'string' ? req.body.repeatPassword : password;
    const role = req.body?.role as Exclude<Role, 'admin'>;

    if (!['member', 'merchant', 'lender'].includes(role)) {
      authError(res, 400, 'INVALID_ROLE', 'Choose Member, Merchant, or Lender to create an account.');
      return;
    }

    // Server-side idempotency replay protection for accidental double-clicks
    const rawIdemKey =
      typeof req.headers['idempotency-key'] === 'string'
        ? req.headers['idempotency-key'].trim()
        : '';
    if (rawIdemKey) {
      const now = Date.now();
      for (const [k, v] of signupIdempotencyCache.entries()) {
        if (now - v.createdAt > 10 * 60 * 1000) signupIdempotencyCache.delete(k);
      }
      const cached = signupIdempotencyCache.get(`${role}:${rawIdemKey}`);
      if (cached) {
        const existingUser = getRoleDb(cached.role).users.find((u) => u.id === cached.userId);
        if (existingUser && existingUser.username.toLowerCase() === username.toLowerCase()) {
          const db = getDb();
          const sessionInfo = {
            userId: existingUser.id,
            role: existingUser.role,
            name: existingUser.name,
            email: existingUser.email,
            emailVerified: existingUser.emailVerified,
            merchantName: existingUser.merchantName,
            lenderId: existingUser.lenderId,
          };
          const token = signToken(sessionInfo);
          setSessionCookie(req, res, token);
          res.json({ token, state: buildClientState(db, sessionInfo) });
          return;
        }
      }
    }

    const fieldErrors: AuthFieldErrors = {};
    if (!username) {
      fieldErrors.username = 'Choose a username.';
    }
    if (!password) {
      fieldErrors.password = `Create a password (at least ${AUTH_MIN_PASSWORD} characters).`;
    } else if (password.length < AUTH_MIN_PASSWORD) {
      fieldErrors.password = `Password must be at least ${AUTH_MIN_PASSWORD} characters long.`;
    }
    if (!repeatPassword) {
      fieldErrors.repeatPassword = 'Repeat your password to confirm.';
    } else if (password && password !== repeatPassword) {
      fieldErrors.repeatPassword = 'Passwords do not match.';
    }
    if (Object.keys(fieldErrors).length > 0) {
      authError(res, 400, 'VALIDATION_ERROR', 'Please check the highlighted fields.', fieldErrors);
      return;
    }

    const db = getDb();
    const uniqueIssue = validateUniqueCredentials(username, password);
    if (uniqueIssue) {
      const status =
        uniqueIssue.code === 'USERNAME_INVALID' ||
        uniqueIssue.code === 'PASSWORD_INVALID' ||
        uniqueIssue.code === 'PASSWORD_SAME_AS_USERNAME'
          ? 400
          : 409;
      authError(res, status, uniqueIssue.code, uniqueIssue.message, {
        [uniqueIssue.field]: uniqueIssue.message,
      });
      return;
    }

    const { salt, hash, canonicalHash } = hashPassword(password);
    const id = `usr-${role}-${crypto.randomUUID()}`;
    const roleDb = getRoleDb(role);
    const nextLenderId =
      role === 'lender'
        ? Math.max(3, ...roleDb.users.map((u) => u.lenderId || 3)) + 1
        : undefined;
    const rawPhone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
    const hasEmailUsername = isValidEmailAddress(username);

    const newUser = {
      id,
      username,
      name: username,
      email: hasEmailUsername ? normalizeEmail(username) : undefined,
      emailVerified: hasEmailUsername ? true : undefined,
      phone: rawPhone || undefined,
      role,
      memberCode: role === 'member' ? generateMemberCode(roleDb) : undefined,
      merchantName: role === 'merchant' ? username : undefined,
      lenderId: nextLenderId,
      loc: role === 'lender' ? 'Nairobi' : undefined,
      range: role === 'lender' ? 'KSh 500 – 10,000' : undefined,
      wallet: 0,
      loanCredit: role === 'member' ? 0 : undefined,
      plan: role === 'merchant' ? { ...PL[0], active: false, exp: 'Not subscribed' } : undefined,
      salt,
      passwordHash: hash,
      canonicalPasswordHash: canonicalHash,
      createdAt: new Date().toISOString(),
    };
    roleDb.users.push(newUser);
    saveRoleDb(role);

    if (rawIdemKey) {
      signupIdempotencyCache.set(`${role}:${rawIdemKey}`, {
        createdAt: Date.now(),
        userId: newUser.id,
        role,
      });
    }

    pushPrivateNote(db, {
      r: role,
      userId: newUser.id,
      t: `Welcome ${newUser.name}! Your private ${role} account and notifications are active.`,
    });
    recordAuthAudit(db, {
      event: 'SIGNUP',
      role,
      identifier: newUser.username,
      userId: newUser.id,
      ip,
    });
    saveDb();

    const sessionInfo = {
      userId: newUser.id,
      role: newUser.role,
      name: newUser.name,
      email: newUser.email,
      emailVerified: newUser.emailVerified,
      merchantName: newUser.merchantName,
      lenderId: newUser.lenderId,
    };
    const token = signToken(sessionInfo);
    setSessionCookie(req, res, token);
    res.json({ token, state: buildClientState(db, sessionInfo) });
  });

  app.post('/api/auth/forgot-password/verify', (req, res) => {
    const ip = getClientIp(req);
    const retryAfter = checkRateLimit(`auth-forgot:${ip}`, 15, 60 * 1000);
    if (retryAfter > 0) {
      authError(res, 429, 'RATE_LIMITED', 'Too many requests. Please wait a moment.', undefined, retryAfter);
      return;
    }

    const rawUsername = typeof req.body?.username === 'string' ? req.body.username : '';
    const identifier = rawUsername.trim();
    const role = req.body?.role as Exclude<Role, 'admin'>;

    if (!identifier || !['member', 'merchant', 'lender'].includes(role)) {
      authError(res, 400, 'VALIDATION_ERROR', 'Enter your username to reset your password.', {
        username: 'Enter your username.',
      });
      return;
    }

    const roleDb = getRoleDb(role);
    const idLower = identifier.toLowerCase();
    const user = roleDb.users.find(
      (u) =>
        u.username.toLowerCase() === idLower ||
        u.name.toLowerCase() === idLower ||
        (u.email && normalizeEmail(u.email) === idLower)
    );
    if (!user) {
      authError(
        res,
        404,
        'USER_NOT_FOUND',
        `No ${role} account found with username "${identifier}".`,
        { username: `No ${role} account found for "${identifier}".` }
      );
      return;
    }

    const resetToken = signResetToken(user.id, user.role);
    res.json({ resetToken, username: user.username, role: user.role });
  });

  app.post('/api/auth/forgot-password/reset', (req, res) => {
    const ip = getClientIp(req);
    const retryAfter = checkRateLimit(`auth-reset:${ip}`, 15, 60 * 1000);
    if (retryAfter > 0) {
      authError(res, 429, 'RATE_LIMITED', 'Too many requests. Please wait a moment.', undefined, retryAfter);
      return;
    }

    const resetToken = typeof req.body?.resetToken === 'string' ? req.body.resetToken.trim() : '';
    const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    const repeatPassword =
      typeof req.body?.repeatPassword === 'string' ? req.body.repeatPassword : '';

    if (!resetToken) {
      authError(res, 400, 'RESET_TOKEN_MISSING', 'Password reset session is missing or expired. Please try again.');
      return;
    }
    const payload = verifyResetToken(resetToken);
    if (!payload) {
      authError(res, 401, 'RESET_TOKEN_EXPIRED', 'Password reset session expired or already used. Please start again.');
      return;
    }
    if (newPassword.length < AUTH_MIN_PASSWORD) {
      authError(res, 400, 'VALIDATION_ERROR', `New password must be at least ${AUTH_MIN_PASSWORD} characters long.`, {
        password: `Enter at least ${AUTH_MIN_PASSWORD} characters.`,
      });
      return;
    }
    if (newPassword !== repeatPassword) {
      authError(res, 400, 'PASSWORD_MISMATCH', 'Passwords do not match. Please repeat the exact same new password.', {
        repeatPassword: 'Passwords do not match.',
      });
      return;
    }

    const db = getDb();
    const roleDb = getRoleDb(payload.role);
    const user = roleDb.users.find((u) => u.id === payload.userId);
    if (!user) {
      authError(res, 404, 'USER_NOT_FOUND', 'Account not found.');
      return;
    }

    const validationError = validatePasswordReset(user, newPassword);
    if (validationError) {
      authError(res, 409, 'PASSWORD_INVALID', validationError, {
        password: validationError,
      });
      return;
    }

    const { salt, hash, canonicalHash } = hashPassword(newPassword);
    user.salt = salt;
    user.passwordHash = hash;
    user.canonicalPasswordHash = canonicalHash;
    saveRoleDb(payload.role);

    db.revokedTokens.push(payload.jti);
    if (db.revokedTokens.length > 500) {
      db.revokedTokens = db.revokedTokens.slice(-500);
    }
    recordAuthAudit(db, {
      event: 'PASSWORD_RESET',
      role: user.role,
      identifier: user.username,
      userId: user.id,
      ip,
    });
    saveDb();

    res.json({ ok: true, username: user.username, role: user.role });
  });

  app.get('/api/auth/session', requireAuth, (req: AuthedRequest, res) => {
    const db = getDb();
    res.json({ authenticated: true, state: buildClientState(db, req.session!) });
  });

  app.post('/api/auth/logout', (req: AuthedRequest, res) => {
    const authHeader = req.headers.authorization || '';
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const cookieToken = parseSessionCookie(req) || '';

    // CSRF protection when relying solely on cookie auth
    if (!bearerToken && cookieToken) {
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
      const hasCustomHeader = req.headers['x-requested-with'] === 'Buyoll-Client';
      if (!hasCustomHeader && (!origin || !isOriginAllowed(req, origin))) {
        res.status(403).json({ error: 'Cross-site request blocked' });
        return;
      }
    }

    const bearerSession = bearerToken ? verifyToken(bearerToken) : null;
    const cookieSession =
      cookieToken && cookieToken !== bearerToken ? verifyToken(cookieToken) : null;
    const primarySession = bearerSession || cookieSession;
    const allDevices = req.body?.allDevices === true || req.body?.everywhere === true;

    let revokedAll = false;
    const db = getDb();

    if (primarySession) {
      if (allDevices) {
        deleteAllUserSessions(primarySession.userId);
        revokedAll = true;
      } else {
        if (bearerSession) deleteSessionRecord(bearerSession.jti);
        if (cookieSession) deleteSessionRecord(cookieSession.jti);
      }

      if (primarySession.role === 'admin') {
        recordAdminSecurityAudit(db, {
          event: 'ADMIN_LOGOUT',
          email: primarySession.email,
          userId: primarySession.userId,
          ip: getClientIp(req),
          detail: revokedAll ? 'Logged out all devices' : 'Signed out',
        });
      }

      recordAuthAudit(db, {
        event: revokedAll ? 'LOGOUT_ALL' : 'LOGOUT',
        role: primarySession.role,
        identifier: primarySession.name,
        userId: primarySession.userId,
        ip: getClientIp(req),
      });
      saveDb();
    }

    clearSessionCookie(req, res);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, revokedAll, state: buildPublicShopState(db) });
  });

  // ---------- REAL-TIME SSE STREAM ----------

  const sseClients = new Set<Response>();

  function broadcastRealtimeUpdate(type: string, meta?: Record<string, unknown>) {
    const payload = `data: ${JSON.stringify({ type, ts: Date.now(), ...(meta || {}) })}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(`data: ${JSON.stringify({ type: 'connected', ts: Date.now() })}\n\n`);
    sseClients.add(res);

    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(keepAlive);
        sseClients.delete(res);
      }
    }, 25000);

    req.on('close', () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
  });

  // ---------- STATE SYNC ----------

  let publicTickerCache: { payload: PublicTickerPayload; expiresAt: number } | null = null;
  function invalidateTickerCache() {
    publicTickerCache = null;
  }

  app.get('/api/ticker', (_req, res) => {
    const now = Date.now();
    res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=30');
    if (publicTickerCache && publicTickerCache.expiresAt > now) {
      res.json(publicTickerCache.payload);
      return;
    }
    const db = getDb();
    const payload = buildPublicTicker({
      tickerItems: db.tickerItems,
      tickerSettings: db.tickerSettings,
      campaignSettings: db.campaignSettings,
      verifiedShops: getVerifiedShops(db),
      nowMs: now,
    });
    publicTickerCache = { payload, expiresAt: now + 60_000 };
    res.json(payload);
  });

  app.get('/api/shop', (_req, res) => {
    const db = getDb();
    res.json({ state: buildPublicShopState(db) });
  });

  app.get('/api/state', requireAuth, (req: AuthedRequest, res) => {
    const db = getDb();
    res.json({ state: buildClientState(db, req.session!) });
  });

  app.get('/api/notifications', requireAuth, (req: AuthedRequest, res) => {
    const db = getDb();
    const notifications = getPrivateNotificationsForSession(db, req.session!);
    const unreadCount = notifications.filter((n) => !n.s).length;
    res.json({ notifications, unreadCount });
  });

  app.post('/api/notifications/read', requireAuth, (req: AuthedRequest, res) => {
    const db = getDb();
    const session = req.session!;
    const targetId = typeof req.body?.id === 'string' ? req.body.id.trim() : '';

    db.nt = db.nt.map((n) => {
      const belongsToUser =
        session.role === 'admin'
          ? n.r === 'admin' && (!n.userId || n.userId === 'usr-admin')
          : n.userId === session.userId;
      if (!belongsToUser) return n;
      if (targetId && n.id !== targetId) return n;
      return { ...n, s: 1 };
    });
    saveDb();
    const notifications = getPrivateNotificationsForSession(db, session);
    res.json({
      notifications,
      unreadCount: notifications.filter((n) => !n.s).length,
      state: buildClientState(db, session),
    });
  });

  app.post('/api/notifications/clear', requireAuth, (req: AuthedRequest, res) => {
    const db = getDb();
    const session = req.session!;
    db.nt = db.nt.filter((n) => {
      const belongsToUser =
        session.role === 'admin'
          ? n.r === 'admin' && (!n.userId || n.userId === 'usr-admin')
          : n.userId === session.userId;
      if (!belongsToUser) return true;
      return n.s === 0;
    });
    saveDb();
    const notifications = getPrivateNotificationsForSession(db, session);
    res.json({
      notifications,
      unreadCount: notifications.filter((n) => !n.s).length,
      state: buildClientState(db, session),
    });
  });

  // ---------- USER SETTINGS (PRIVATE NOTIFICATIONS & 10-DAY CYCLE REMINDERS) ----------

  app.get('/api/settings', requireAuth, (req: AuthedRequest, res) => {
    const db = getDb();
    const session = req.session!;
    res.json({
      settings: getUserSettings(db, session.userId),
      state: buildClientState(db, session),
    });
  });

  app.put('/api/settings', requireAuth, (req: AuthedRequest, res) => {
    const db = getDb();
    const session = req.session!;
    const current = getUserSettings(db, session.userId);
    const hasPrivateAlerts = Object.prototype.hasOwnProperty.call(req.body || {}, 'privateAlerts');
    const hasGroupReminders = Object.prototype.hasOwnProperty.call(req.body || {}, 'groupReminders');

    if (!hasPrivateAlerts && !hasGroupReminders) {
      res.status(400).json({ error: 'Provide privateAlerts or groupReminders to update.' });
      return;
    }
    if (hasPrivateAlerts && typeof req.body.privateAlerts !== 'boolean') {
      res.status(400).json({ error: 'privateAlerts must be a boolean.' });
      return;
    }
    if (hasGroupReminders && typeof req.body.groupReminders !== 'boolean') {
      res.status(400).json({ error: 'groupReminders must be a boolean.' });
      return;
    }

    const updated = {
      privateAlerts: hasPrivateAlerts ? Boolean(req.body.privateAlerts) : current.privateAlerts,
      groupReminders: hasGroupReminders ? Boolean(req.body.groupReminders) : current.groupReminders,
      updatedAt: new Date().toISOString(),
    };

    db.userSettings = db.userSettings || {};
    db.userSettings[session.userId] = updated;
    saveDb();

    res.json({
      settings: updated,
      state: buildClientState(db, session),
    });
  });

  // ---------- PERSONALIZED WISHLIST ----------

  app.post('/api/wishlist/toggle', requireAuth, (req: AuthedRequest, res) => {
    const db = getDb();
    const session = req.session!;
    const pid = Number(req.body?.pid);

    if (!Number.isFinite(pid) || !db.products.some((p) => p.id === pid)) {
      res.status(404).json({ error: 'Product not found' });
      return;
    }

    db.wishlistByUser = db.wishlistByUser || {};
    const current = db.wishlistByUser[session.userId] || [];
    const exists = current.includes(pid);
    const updated = exists ? current.filter((id) => id !== pid) : [pid, ...current];
    db.wishlistByUser[session.userId] = updated;
    saveDb();

    res.json({ saved: !exists, state: buildClientState(db, session) });
  });

  // ---------- PRODUCT IMAGE UPLOAD ----------

  app.post(
    '/api/upload-image',
    requireAuth,
    requireRole('merchant', 'admin'),
    (req: AuthedRequest, res) => {
      const dataUrl = typeof req.body?.dataUrl === 'string' ? req.body.dataUrl : '';
      const match = dataUrl.match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
      if (!match) {
        res.status(400).json({ error: 'Invalid image format. Use PNG, JPEG, WebP, or GIF.' });
        return;
      }

      const mime = match[1];
      const extMap: Record<string, string> = {
        'image/png': 'png',
        'image/jpeg': 'jpg',
        'image/jpg': 'jpg',
        'image/webp': 'webp',
        'image/gif': 'gif',
      };
      const ext = extMap[mime];
      if (!ext) {
        res.status(400).json({ error: 'Unsupported image type' });
        return;
      }

      const buffer = Buffer.from(match[2], 'base64');
      if (buffer.length === 0 || buffer.length > 5 * 1024 * 1024) {
        res.status(400).json({ error: 'Image size must be between 1 byte and 5MB' });
        return;
      }

      const safeFilename = `${crypto.randomUUID()}.${ext}`;
      const resolvedPath = path.resolve(UPLOADS_DIR, safeFilename);
      if (!resolvedPath.startsWith(UPLOADS_DIR + path.sep)) {
        res.status(400).json({ error: 'Invalid file path' });
        return;
      }

      fs.writeFileSync(resolvedPath, buffer);
      res.json({ url: `/uploads/${safeFilename}` });
    }
  );

  // ---------- FREE GIFT IMAGE UPLOAD (JPG/PNG/WEBP <= 2MB + MAGIC BYTES) ----------

  app.post(
    '/api/upload-gift-image',
    requireAuth,
    requireRole('merchant', 'admin'),
    (req: AuthedRequest, res) => {
      const dataUrl = typeof req.body?.dataUrl === 'string' ? req.body.dataUrl : '';
      const match = dataUrl.match(/^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=]+)$/);
      if (!match) {
        res.status(400).json({ error: 'Invalid image format. Use JPG, PNG, or WebP only.' });
        return;
      }

      const mime = match[1];
      const extMap: Record<string, string> = {
        'image/png': 'png',
        'image/jpeg': 'jpg',
        'image/jpg': 'jpg',
        'image/webp': 'webp',
      };
      const ext = extMap[mime];
      if (!ext) {
        res.status(400).json({ error: 'Unsupported gift image type. Use JPG, PNG, or WebP.' });
        return;
      }

      const buffer = Buffer.from(match[2], 'base64');
      if (buffer.length === 0 || buffer.length > 2 * 1024 * 1024) {
        res.status(400).json({ error: 'Gift image size must be 2 MB or smaller.' });
        return;
      }

      const isPng =
        buffer.length >= 8 &&
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47;
      const isJpg =
        buffer.length >= 3 &&
        buffer[0] === 0xff &&
        buffer[1] === 0xd8 &&
        buffer[2] === 0xff;
      const isWebp =
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP';

      const validMagic =
        (ext === 'png' && isPng) ||
        (ext === 'jpg' && isJpg) ||
        (ext === 'webp' && isWebp);

      if (!validMagic) {
        res.status(400).json({ error: 'File content does not match a valid JPG, PNG, or WebP image.' });
        return;
      }

      ensureDirs();
      const safeFilename = `${crypto.randomUUID()}.${ext}`;
      const resolvedPath = path.resolve(GIFT_UPLOADS_DIR, safeFilename);
      if (!resolvedPath.startsWith(GIFT_UPLOADS_DIR + path.sep)) {
        res.status(400).json({ error: 'Invalid file path' });
        return;
      }

      fs.writeFileSync(resolvedPath, buffer);
      res.json({ url: `/uploads/gifts/${safeFilename}` });
    }
  );

  // ---------- PRODUCTS ----------

  app.post(
    '/api/products',
    requireAuth,
    requireRole('merchant', 'admin'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const merchantName = session.merchantName || session.name || BM;
      const merchantsDb = getMerchantsDb();
      const merchantUser =
        session.role === 'merchant'
          ? merchantsDb.users.find((u) => u.id === session.userId)
          : undefined;
      const merchantPlan =
        session.role === 'merchant' ? getMerchantPlan(merchantUser, db) : db.plan;

      if (session.role !== 'admin' && !isPlanCurrentlyActive(merchantPlan)) {
        res.status(403).json({
          error:
            'Subscription required: Deposit funds via M-Pesa, wait for Admin approval, and pay for a merchant subscription plan before uploading products.',
        });
        return;
      }

      const mineCount = db.products.filter((p) => p.m === merchantName).length;
      if (mineCount >= merchantPlan.max && session.role !== 'admin') {
        res.status(400).json({
          error: `${merchantPlan.n} limit: ${merchantPlan.max} products. Upgrade your plan.`,
        });
        return;
      }

      const n = typeof req.body?.n === 'string' ? req.body.n.trim() : '';
      const cat = typeof req.body?.cat === 'string' ? req.body.cat.trim() : 'Home';
      const p = Number(req.body?.p);
      const o = Number(req.body?.o) || p;
      const stock = Math.max(1, Number(req.body?.stock) || 10);
      const loc = typeof req.body?.loc === 'string' ? req.body.loc.trim() : 'Nairobi';
      const till = typeof req.body?.till === 'string' ? req.body.till.trim() : '';
      const desc = typeof req.body?.desc === 'string' ? req.body.desc.trim() : 'New product. Pay little by little.';
      const rawImg = typeof req.body?.img === 'string' ? req.body.img.trim() : '';
      const img =
        rawImg.startsWith('/uploads/') || rawImg.startsWith('data:image/')
          ? rawImg
          : undefined;

      const rawSpotlight = typeof req.body?.spotlightTier === 'string' ? req.body.spotlightTier : 'none';
      const validSpotlight = ['none', 'featured', 'promoted', 'both'].includes(rawSpotlight)
        ? (rawSpotlight as 'none' | PromoTierId)
        : 'none';

      if (!n || !Number.isFinite(p) || p <= 0) {
        res.status(400).json({ error: 'Enter a valid product name and price' });
        return;
      }
      if (!till) {
        res.status(400).json({ error: 'Enter your Till / Paybill number' });
        return;
      }

      const tierInfo = validSpotlight !== 'none' ? PROMO_TIERS[validSpotlight] : null;
      if (tierInfo && session.role === 'merchant') {
        if (!merchantUser || merchantUser.wallet < tierInfo.price) {
          res.status(400).json({
            error: `Insufficient merchant wallet balance for ${tierInfo.label} (${K(tierInfo.price)} required). Deposit via M-Pesa for Admin approval or uncheck the optional spotlight.`,
          });
          return;
        }
      }

      const newProductId = Date.now();
      const expiresAt = tierInfo ? Date.now() + tierInfo.days * 864e5 : undefined;
      const wantsFeat = validSpotlight === 'featured' || validSpotlight === 'both';
      const wantsPromo = validSpotlight === 'promoted' || validSpotlight === 'both';

      const hasPromoInput =
        req.body?.freeShipping !== undefined ||
        req.body?.freeGift !== undefined ||
        req.body?.campaigns !== undefined;
      const optRes = hasPromoInput
        ? validateAndNormalizeProductOptions(
            p,
            {
              freeShipping: req.body?.freeShipping,
              freeGift: req.body?.freeGift,
              campaigns: req.body?.campaigns,
            },
            db.campaignSettings || DEFAULT_CAMPAIGN_SETTINGS,
            db.giftCatalog || DEFAULT_GIFT_CATALOG
          )
        : {};
      if (optRes.error) {
        res.status(400).json({ error: optRes.error });
        return;
      }

      const directBuyRes = validateDirectBuyProductConfig(p, {
        bulkTiers: req.body?.bulkTiers,
        moq: req.body?.moq,
        maxOrderQty: req.body?.maxOrderQty,
        allowCampaignTierStack: req.body?.allowCampaignTierStack,
      });
      if (directBuyRes.error) {
        res.status(400).json({ error: directBuyRes.error });
        return;
      }

      const newProduct: Product = {
        id: newProductId,
        n,
        cat,
        p,
        o,
        m: merchantName,
        till,
        loc,
        stock,
        e: '📦',
        img,
        t: 'Just now',
        desc,
        featured: wantsFeat || undefined,
        promoted: wantsPromo || undefined,
        featuredUntil: wantsFeat ? expiresAt : undefined,
        promotedUntil: wantsPromo ? expiresAt : undefined,
        ...(optRes.freeShipping !== undefined ? { freeShipping: optRes.freeShipping } : {}),
        ...(optRes.freeGift !== undefined ? { freeGift: optRes.freeGift } : {}),
        ...(optRes.campaigns !== undefined ? { campaigns: optRes.campaigns } : {}),
        ...(directBuyRes.bulkTiers ? { bulkTiers: directBuyRes.bulkTiers } : {}),
        ...(directBuyRes.moq ? { moq: directBuyRes.moq } : {}),
        ...(directBuyRes.maxOrderQty ? { maxOrderQty: directBuyRes.maxOrderQty } : {}),
        ...(directBuyRes.allowCampaignTierStack
          ? { allowCampaignTierStack: directBuyRes.allowCampaignTierStack }
          : {}),
        g: buildGroupsList(),
      };

      if (tierInfo && session.role === 'merchant' && merchantUser) {
        merchantUser.wallet -= tierInfo.price;
        saveRoleDb('merchant');
        db.rev += tierInfo.price;
        db.promoRev = (db.promoRev || 0) + tierInfo.price;
        if (wantsFeat) {
          if (!db.feat.includes(newProductId)) db.feat.push(newProductId);
          recordAdminRevenue(db, {
            category: 'featured_spotlight',
            amount: 500,
            sourceUser: merchantName,
            description: `⭐ Featured Items (Paid Spotlight) · "${n}"`,
          });
        }
        if (wantsPromo) {
          db.promo = db.promo || [];
          if (!db.promo.includes(newProductId)) db.promo.push(newProductId);
          recordAdminRevenue(db, {
            category: 'promotional_deal',
            amount: 500,
            sourceUser: merchantName,
            description: `🔥 Promotional Items (Sponsored Deals) · "${n}"`,
          });
        }
        db.tx.unshift({
          userId: session.userId,
          t: `${tierInfo.label}: ${n}`,
          a: -tierInfo.price,
          d: 'Just now',
          k: 'p',
          r: 'merchant',
        });
        pushPrivateNote(db, {
          r: 'merchant',
          userId: session.userId,
          category: 'payment',
          t: `Paid ${K(tierInfo.price)} from wallet for ${tierInfo.label} on "${n}" (30 days).`,
        });
        pushPrivateNote(db, {
          r: 'admin',
          userId: 'usr-admin',
          category: 'moderation',
          t: `New paid spotlight: ${merchantName} paid ${K(tierInfo.price)} for ${tierInfo.label} on "${n}". Moderate in Admin Products.`,
        });
      }

      db.products.unshift(newProduct);
      saveDb();
      broadcastRealtimeUpdate('product_created', { productId: newProduct.id });
      res.json({ productId: newProduct.id, state: buildClientState(db, session) });
    }
  );

  // Optional Free Shipping, Free Gift & Black Friday / Cyber Monday settings per product
  app.patch(
    '/api/products/:id/promotions',
    requireAuth,
    requireRole('merchant', 'admin'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const pid = Number(req.params.id);
      const product = db.products.find((p) => p.id === pid);
      if (!product) {
        res.status(404).json({ error: 'Product not found' });
        return;
      }

      if (session.role === 'merchant') {
        const merchantName = session.merchantName || session.name;
        if (product.m !== merchantName) {
          res.status(403).json({ error: 'You can only configure offers for your own products.' });
          return;
        }
      }

      const optRes = validateAndNormalizeProductOptions(
        product.p,
        {
          freeShipping: req.body?.freeShipping,
          freeGift: req.body?.freeGift,
          campaigns: req.body?.campaigns,
        },
        db.campaignSettings || DEFAULT_CAMPAIGN_SETTINGS,
        db.giftCatalog || DEFAULT_GIFT_CATALOG,
        Date.now(),
        product
      );

      if (optRes.error) {
        res.status(400).json({ error: optRes.error });
        return;
      }

      const hasDirectBuyInput =
        req.body?.bulkTiers !== undefined ||
        req.body?.moq !== undefined ||
        req.body?.maxOrderQty !== undefined ||
        req.body?.allowCampaignTierStack !== undefined;
      const directBuyRes = hasDirectBuyInput
        ? validateDirectBuyProductConfig(product.p, {
            bulkTiers: req.body?.bulkTiers,
            moq: req.body?.moq !== undefined ? req.body.moq : product.moq,
            maxOrderQty:
              req.body?.maxOrderQty !== undefined ? req.body.maxOrderQty : product.maxOrderQty,
            allowCampaignTierStack: req.body?.allowCampaignTierStack,
          })
        : {};
      if (directBuyRes.error) {
        res.status(400).json({ error: directBuyRes.error });
        return;
      }

      if (optRes.freeShipping !== undefined) {
        product.freeShipping = optRes.freeShipping;
      }
      if (optRes.freeGift !== undefined) {
        product.freeGift = optRes.freeGift;
      }
      if (optRes.campaigns !== undefined) {
        product.campaigns = optRes.campaigns;
      }
      if (req.body?.bulkTiers !== undefined) {
        if (directBuyRes.bulkTiers && directBuyRes.bulkTiers.length > 0) {
          product.bulkTiers = directBuyRes.bulkTiers;
        } else {
          delete product.bulkTiers;
        }
      }
      if (req.body?.moq !== undefined) {
        if (directBuyRes.moq) {
          product.moq = directBuyRes.moq;
        } else {
          delete product.moq;
        }
      }
      if (req.body?.maxOrderQty !== undefined) {
        if (directBuyRes.maxOrderQty) {
          product.maxOrderQty = directBuyRes.maxOrderQty;
        } else {
          delete product.maxOrderQty;
        }
      }
      if (req.body?.allowCampaignTierStack !== undefined) {
        if (directBuyRes.allowCampaignTierStack) {
          product.allowCampaignTierStack = true;
        } else {
          delete product.allowCampaignTierStack;
        }
      }

      saveDb();
      broadcastRealtimeUpdate('product_updated', { productId: product.id });
      res.json({ state: buildClientState(db, session) });
    }
  );

  app.patch(
    '/api/products/:id/till',
    requireAuth,
    requireRole('merchant', 'admin'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const pid = Number(req.params.id);
      const till = typeof req.body?.till === 'string' ? req.body.till.trim() : '';
      if (!till) {
        res.status(400).json({ error: 'Till / Paybill cannot be empty' });
        return;
      }

      const product = db.products.find((p) => p.id === pid);
      if (!product) {
        res.status(404).json({ error: 'Product not found' });
        return;
      }

      product.till = till;
      db.groupPayments = db.groupPayments.map((gp) =>
        gp.pid === pid && gp.st === 'pending' ? { ...gp, till } : gp
      );
      saveDb();
      res.json({ state: buildClientState(db, req.session!) });
    }
  );

  // Paid Featured / Promotional hero placement for merchants
  app.post(
    '/api/products/:id/promote',
    requireAuth,
    requireRole('merchant'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const pid = Number(req.params.id);
      const tier = req.body?.tier as PromoTierId;
      const tierInfo = PROMO_TIERS[tier];

      if (!tierInfo) {
        res.status(400).json({ error: 'Choose a valid Featured or Promotional package' });
        return;
      }

      const product = db.products.find((p) => p.id === pid);
      if (!product) {
        res.status(404).json({ error: 'Product not found' });
        return;
      }

      const merchantName = session.merchantName || session.name || BM;
      if (product.m !== merchantName) {
        res.status(403).json({ error: 'You can only pay to feature or promote your own products' });
        return;
      }

      const merchantsDb = getMerchantsDb();
      const merchantUser = merchantsDb.users.find((u) => u.id === session.userId);
      if (!merchantUser || merchantUser.wallet < tierInfo.price) {
        res.status(400).json({
          error: `Insufficient merchant wallet balance (${K(tierInfo.price)} required). Deposit funds first.`,
        });
        return;
      }

      merchantUser.wallet -= tierInfo.price;
      saveRoleDb('merchant');

      db.rev += tierInfo.price;
      db.promoRev = (db.promoRev || 0) + tierInfo.price;

      const expiresAt = Date.now() + tierInfo.days * 864e5;
      if (tier === 'featured' || tier === 'both') {
        product.featured = true;
        product.featuredUntil = expiresAt;
        if (!db.feat.includes(pid)) db.feat.push(pid);
        recordAdminRevenue(db, {
          category: 'featured_spotlight',
          amount: 500,
          sourceUser: merchantName,
          description: `⭐ Featured Items (Paid Spotlight) · "${product.n}"`,
        });
      }
      if (tier === 'promoted' || tier === 'both') {
        product.promoted = true;
        product.promotedUntil = expiresAt;
        db.promo = db.promo || [];
        if (!db.promo.includes(pid)) db.promo.push(pid);
        recordAdminRevenue(db, {
          category: 'promotional_deal',
          amount: 500,
          sourceUser: merchantName,
          description: `🔥 Promotional Items (Sponsored Deals) · "${product.n}"`,
        });
      }

      db.tx.unshift({
        userId: session.userId,
        t: `${tierInfo.label}: ${product.n}`,
        a: -tierInfo.price,
        d: 'Just now',
        k: 'p',
        r: 'merchant',
      });
      pushPrivateNote(db, {
        r: 'merchant',
        userId: session.userId,
        category: 'payment',
        t: `Payment of ${K(tierInfo.price)} received: ${tierInfo.badge} active for ${product.n} (${tierInfo.days} days)!`,
      });
      pushPrivateNote(db, {
        r: 'admin',
        userId: 'usr-admin',
        category: 'payment',
        t: `Merchant ${merchantName} paid ${K(tierInfo.price)} for ${tierInfo.label} on ${product.n}.`,
      });

      saveDb();
      res.json({ state: buildClientState(db, session) });
    }
  );

  // ---------- BUYOLL.AI PER-PRODUCT SALES ADVISOR ----------

  app.get('/api/products/:id/ai-history', (req, res) => {
    const db = getDb();
    const pid = Number(req.params.id);
    const product = db.products.find((p) => p.id === pid);
    if (!product) {
      res.status(404).json({ error: 'Product not found' });
      return;
    }

    const session = getOptionalSession(req);
    const canViewInsights = canViewProductInsights(product, session);
    const history = getScopedAiHistory(product, session);
    res.json({ history, canViewInsights });
  });

  app.post('/api/products/:id/ai-chat', async (req, res) => {
    const db = getDb();
    const pid = Number(req.params.id);
    const product = db.products.find((p) => p.id === pid);
    if (!product) {
      res.status(404).json({ error: 'Product not found' });
      return;
    }

    const rawQuestion = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
    if (!rawQuestion) {
      res.status(400).json({ error: 'Please enter a question for Buyoll.AI' });
      return;
    }
    const question = rawQuestion.slice(0, 500);

    const session = getOptionalSession(req);
    const answer = await askProductAdvisor(product, question);

    const inquiry: AiInquiry = {
      id: `ai-${crypto.randomUUID()}`,
      userId: session?.userId || 'guest',
      userName: session?.name || 'Guest Shopper',
      question,
      answer,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };

    product.aiInquiries = product.aiInquiries || [];
    product.aiInquiries.push(inquiry);
    if (product.aiInquiries.length > 100) {
      product.aiInquiries = product.aiInquiries.slice(-100);
    }

    saveDb();

    const canViewInsights = canViewProductInsights(product, session);
    const history = getScopedAiHistory(product, session);
    res.json({ inquiry, history, canViewInsights });
  });

  // ---------- GROUPS, MODERATOR & REFERRAL ENFORCEMENT ----------

  app.post('/api/groups/join', requireAuth, requireRole('member'), (req: AuthedRequest, res) => {
    const db = getDb();
    const session = req.session!;
    const pid = Number(req.body?.pid);
    const gn = typeof req.body?.gn === 'string' ? req.body.gn.trim() : '';
    const referredBy = typeof req.body?.referredBy === 'string' ? req.body.referredBy.trim() : '';
    const referralCode =
      typeof req.body?.referralCode === 'string' ? req.body.referralCode.trim().toUpperCase() : '';
    const knowsMember = Boolean(req.body?.knowsMember);

    const product = db.products.find((p) => p.id === pid);
    const group = product?.g.find((g) => g.n === gn);
    if (!product || !group) {
      res.status(404).json({ error: 'Group not found' });
      return;
    }

    // Strict global 1..10 capacity enforcement
    if (group.j >= group.c || group.r.length >= group.c) {
      res.status(400).json({
        error: `Group ${group.n} is full (max ${group.c} member${group.c > 1 ? 's' : ''})`,
      });
      return;
    }

    const userMy = db.myByUser[session.userId] || [];
    if (userMy.some((m) => m.pid === pid && m.g === gn)) {
      res.status(400).json({ error: 'Already requested or joined' });
      return;
    }

    let joinedImmediately = false;
    const merchantUserId = findUserByMerchantName(product.m)?.id;

    if (group.r.length === 0) {
      // First member enters directly and assumes the Group Moderator role
      joinedImmediately = true;
      const memberRecord: GroupMember & { userId?: string } = {
        ...creditMemberDays(
          {
            n: session.name,
            d: 0,
            totalPaid: 0,
            rounds: Array(group.c).fill(0),
            mod: true,
            referredBy: 'Group Founder (First Member)',
          },
          group.c,
          0
        ),
        userId: session.userId,
      };
      group.r.push(memberRecord);
      group.j = group.r.length;
      if (!group.rules) {
        group.rules = 'Pay daily on time, respect rotation order, and only invite known, trusted members.';
      }
      userMy.push({ pid, g: gn, st: 'ok' });

      pushPrivateNote(db, {
        r: 'merchant',
        userId: merchantUserId,
        category: 'group',
        t: `${session.name} opened Group ${gn} of ${product.n} as Moderator (1/${group.c}).`,
      });
      pushPrivateNote(db, {
        r: 'member',
        userId: session.userId,
        category: 'moderation',
        t: `You joined Group ${gn} of ${product.n} as first member & Group Moderator (1/${group.c}).`,
      });
      if (group.c === 1) {
        pushPrivateNote(db, {
          r: 'merchant',
          userId: merchantUserId,
          category: 'group',
          t: `Group ${gn} of ${product.n} is now full (1/1).`,
        });
      }
    } else {
      // Non-empty group: enforce invitation/referral rules for the Moderator to review
      if (!referredBy || referredBy.length < 2) {
        res.status(400).json({
          error: 'Enter who referred you so the Group Moderator knows who invited you.',
        });
        return;
      }
      if (!knowsMember) {
        res.status(400).json({
          error: 'Confirm that a member in this group knows you before requesting to join.',
        });
        return;
      }

      const modRecord = getGroupModerator(group);
      const reqId = `jr-${crypto.randomUUID()}`;
      db.joinRequests = db.joinRequests || [];
      db.joinRequests.unshift({
        id: reqId,
        pid,
        gn,
        productName: product.n,
        userId: session.userId,
        memberName: session.name,
        referredBy,
        referralCode: referralCode || undefined,
        knowsMember,
        st: 'pending',
        createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      });

      userMy.push({ pid, g: gn, st: 'pending' });
      pushPrivateNote(db, {
        r: 'member',
        userId: session.userId,
        category: 'group',
        t: `Join request for Group ${gn} (${product.n}) sent to Moderator ${modRecord?.n || 'Group Mod'} (Referred by: ${referredBy}).`,
      });

      const modUserId =
        modRecord?.userId || (modRecord ? findUserByMemberName(modRecord.n)?.id : undefined);
      if (modUserId && modUserId !== session.userId) {
        pushPrivateNote(db, {
          r: 'member',
          userId: modUserId,
          category: 'moderation',
          t: `Moderator Action: ${session.name} wants to join Group ${gn} (${product.n}). Referred by: ${referredBy}${referralCode ? ` (Code: ${referralCode})` : ''}. Review & accept in Payment Tracking.`,
        });
      }
    }

    db.myByUser[session.userId] = userMy;
    product.g = enforceProductGroups(product.g);
    saveDb();
    res.json({ joinedImmediately, state: buildClientState(db, session) });
  });

  // Moderator (or Admin) accepts or declines a referred member's join request
  app.post(
    '/api/groups/join-requests/:id/decide',
    requireAuth,
    requireRole('member', 'admin'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const requestId = req.params.id;
      const approve = Boolean(req.body?.approve);
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';

      db.joinRequests = db.joinRequests || [];
      const jr = db.joinRequests.find((item) => item.id === requestId && item.st === 'pending');
      if (!jr) {
        res.status(404).json({ error: 'Pending join request not found' });
        return;
      }

      const product = db.products.find((p) => p.id === jr.pid);
      const group = product?.g.find((g) => g.n === jr.gn);
      if (!product || !group) {
        res.status(404).json({ error: 'Group not found' });
        return;
      }

      if (!isGroupModerator(group, session)) {
        res.status(403).json({
          error: 'Only the Group Moderator (or Admin) can accept or decline referred members.',
        });
        return;
      }

      const applicantUserId = jr.userId || findUserByMemberName(jr.memberName)?.id;

      if (!approve) {
        jr.st = 'declined';
        jr.decidedBy = session.name;
        jr.reason = reason;
        if (applicantUserId && db.myByUser[applicantUserId]) {
          db.myByUser[applicantUserId] = db.myByUser[applicantUserId].filter(
            (m) => !(m.pid === jr.pid && m.g === jr.gn && m.st === 'pending')
          );
        }
        pushPrivateNote(db, {
          r: 'member',
          userId: applicantUserId,
          category: 'moderation',
          t: `Moderator ${session.name} declined your request to join Group ${jr.gn} (${product.n})${reason ? `: ${reason}` : '.'}`,
        });
        saveDb();
        res.json({ state: buildClientState(db, session) });
        return;
      }

      if (group.j >= group.c || group.r.length >= group.c) {
        res.status(400).json({
          error: `Group ${group.n} is already full (max ${group.c} member${group.c > 1 ? 's' : ''})`,
        });
        return;
      }

      const alreadyMember = group.r.some((m) => {
        const typed = m as GroupMember & { userId?: string };
        return applicantUserId && typed.userId ? typed.userId === applicantUserId : m.n === jr.memberName;
      });
      if (!alreadyMember) {
        const memberRecord: GroupMember & { userId?: string } = {
          ...creditMemberDays(
            {
              n: jr.memberName,
              d: 0,
              totalPaid: 0,
              rounds: Array(group.c).fill(0),
              mod: group.r.length === 0,
              referredBy: jr.referredBy,
            },
            group.c,
            0
          ),
          userId: applicantUserId,
        };
        group.r.push(memberRecord);
        group.j = group.r.length;
      }

      jr.st = 'approved';
      jr.decidedBy = session.name;
      if (applicantUserId) {
        const applicantMy = db.myByUser[applicantUserId] || [];
        const existingEntry = applicantMy.find((m) => m.pid === jr.pid && m.g === jr.gn);
        if (existingEntry) {
          existingEntry.st = 'ok';
        } else {
          applicantMy.push({ pid: jr.pid, g: jr.gn, st: 'ok' });
        }
        db.myByUser[applicantUserId] = applicantMy;
      }

      product.g = enforceProductGroups(product.g);

      const merchantUserId = findUserByMerchantName(product.m)?.id;
      pushPrivateNote(db, {
        r: 'member',
        userId: applicantUserId,
        category: 'approval',
        t: `Approved by Moderator ${session.name}! You joined Group ${jr.gn} of ${product.n} (Referred by: ${jr.referredBy}).`,
      });
      pushPrivateNote(db, {
        r: 'member',
        userId: session.userId,
        category: 'moderation',
        t: `You accepted ${jr.memberName} (referred by ${jr.referredBy}) into Group ${jr.gn} of ${product.n}.`,
      });
      pushPrivateNote(db, {
        r: 'merchant',
        userId: merchantUserId,
        category: 'group',
        t: `${jr.memberName} joined Group ${jr.gn} of ${product.n} (${group.j}/${group.c}), approved by Moderator ${session.name}.`,
      });
      if (group.j === group.c) {
        pushPrivateNote(db, {
          r: 'merchant',
          userId: merchantUserId,
          category: 'group',
          t: `Group ${jr.gn} of ${product.n} is now full (${group.c}/${group.c})!`,
        });
      }

      saveDb();
      res.json({ state: buildClientState(db, session) });
    }
  );

  // Appoint or vote for a Group Moderator (members vote for majority OR current moderator / admin transfers)
  app.post(
    '/api/groups/appoint-moderator',
    requireAuth,
    requireRole('member', 'admin'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const pid = Number(req.body?.pid);
      const gn = typeof req.body?.gn === 'string' ? req.body.gn.trim() : '';
      const candidateName =
        typeof req.body?.candidateName === 'string' ? req.body.candidateName.trim() : '';
      const directTransfer = Boolean(req.body?.directTransfer);

      const product = db.products.find((p) => p.id === pid);
      const group = product?.g.find((g) => g.n === gn);
      if (!product || !group) {
        res.status(404).json({ error: 'Group not found' });
        return;
      }

      const callerIsMember = group.r.some((m) => {
        const typed = m as GroupMember & { userId?: string };
        return typed.userId ? typed.userId === session.userId : m.n === session.name;
      });
      if (session.role !== 'admin' && !callerIsMember) {
        res.status(403).json({ error: 'Only active members of this group can appoint a moderator.' });
        return;
      }

      const candidate = group.r.find((m) => m.n === candidateName) as
        | (GroupMember & { userId?: string })
        | undefined;
      if (!candidate) {
        res.status(404).json({ error: 'Selected member is not in this group.' });
        return;
      }

      const key = `${pid}:${gn}`;
      db.moderatorVotesByGroup = db.moderatorVotesByGroup || {};
      const votes = db.moderatorVotesByGroup[key] || {};
      votes[session.userId] = candidate.n;
      db.moderatorVotesByGroup[key] = votes;

      const candidateVotes = Object.values(votes).filter((v) => v === candidate.n).length;
      const majorityNeeded = Math.floor(group.r.length / 2) + 1;
      const canTransferNow =
        session.role === 'admin' ||
        (directTransfer && isGroupModerator(group, session)) ||
        candidateVotes >= majorityNeeded;

      if (canTransferNow) {
        group.r = group.r.map((m) => ({ ...m, mod: m.n === candidate.n }));
        delete db.moderatorVotesByGroup[key];
        product.g = enforceProductGroups(product.g);

        for (const m of group.r) {
          const typed = m as GroupMember & { userId?: string };
          const memberUid = typed.userId || findUserByMemberName(m.n)?.id;
          if (memberUid) {
            pushPrivateNote(db, {
              r: 'member',
              userId: memberUid,
              category: 'moderation',
              t: `${candidate.n} was appointed Group Moderator for Group ${gn} of ${product.n} (by ${session.role === 'admin' ? 'Admin' : directTransfer ? session.name : 'member vote'}).`,
            });
          }
        }
      } else {
        const candidateUid = candidate.userId || findUserByMemberName(candidate.n)?.id;
        if (candidateUid) {
          pushPrivateNote(db, {
            r: 'member',
            userId: candidateUid,
            category: 'moderation',
            t: `${session.name} voted for you to become Moderator of Group ${gn} (${product.n}) (${candidateVotes}/${majorityNeeded} votes).`,
          });
        }
      }

      saveDb();
      const activeMod = getGroupModerator(group);
      res.json({
        appointed: canTransferNow,
        moderatorName: activeMod?.n || candidate.n,
        state: buildClientState(db, session),
      });
    }
  );

  // Moderator monitors payments and reinforces payment adherence / rule warnings
  app.post(
    '/api/groups/enforce-payment',
    requireAuth,
    requireRole('member', 'admin'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const pid = Number(req.body?.pid);
      const gn = typeof req.body?.gn === 'string' ? req.body.gn.trim() : '';
      const memberIdx = Number(req.body?.memberIdx);
      const action = req.body?.action as 'remind' | 'warn' | 'clear_pin';
      const customMsg = typeof req.body?.message === 'string' ? req.body.message.trim() : '';

      const product = db.products.find((p) => p.id === pid);
      const group = product?.g.find((g) => g.n === gn);
      if (!product || !group) {
        res.status(404).json({ error: 'Group not found' });
        return;
      }

      if (!isGroupModerator(group, session)) {
        res.status(403).json({
          error: 'Only the Group Moderator (or Admin) can enforce payment adherence.',
        });
        return;
      }

      const target = group.r[memberIdx] as (GroupMember & { userId?: string }) | undefined;
      if (!target) {
        res.status(404).json({ error: 'Group member not found' });
        return;
      }
      if (!['remind', 'warn', 'clear_pin'].includes(action)) {
        res.status(400).json({ error: 'Invalid enforcement action' });
        return;
      }

      const daily = inst(product.p, group.c);
      const tr = getMemberTracking(target, group.c);
      const targetUserId = target.userId || findUserByMemberName(target.n)?.id;
      const nowLabel = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

      if (action === 'clear_pin') {
        target.pin = false;
        if (targetUserId) {
          pushPrivateNote(db, {
            r: 'member',
            userId: targetUserId,
            category: 'moderation',
            t: `Moderator ${session.name} cleared your payment reminder pin in Group ${gn} (${product.n}).`,
          });
        }
      } else {
        target.pin = true;
        target.lastRemindedAt = nowLabel;
        if (action === 'warn') {
          target.warnings = (target.warnings || 0) + 1;
        }
        if (targetUserId) {
          pushPrivateNote(db, {
            r: 'member',
            userId: targetUserId,
            category: 'moderation',
            t:
              action === 'warn'
                ? `⚠️ Moderator Warning (#${target.warnings}) from ${session.name} in Group ${gn} (${product.n}): ${customMsg || `Adhere to group rules and pay your daily ${K(daily)} (${tr.activeDays}/10 days paid this round).`}`
                : `📌 Payment Reminder from Moderator ${session.name} in Group ${gn} (${product.n}): ${customMsg || `Please pay your daily ${K(daily)} to Till ${product.till} (${tr.activeDays}/10 days paid in Round ${tr.activeRound}).`}`,
          });
        }
      }

      saveDb();
      res.json({ state: buildClientState(db, session) });
    }
  );

  // Moderator sets/updates group rules and notifies members
  app.put(
    '/api/groups/rules',
    requireAuth,
    requireRole('member', 'admin'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const pid = Number(req.body?.pid);
      const gn = typeof req.body?.gn === 'string' ? req.body.gn.trim() : '';
      const rules = typeof req.body?.rules === 'string' ? req.body.rules.trim() : '';

      if (!rules) {
        res.status(400).json({ error: 'Group rules text cannot be empty' });
        return;
      }

      const product = db.products.find((p) => p.id === pid);
      const group = product?.g.find((g) => g.n === gn);
      if (!product || !group) {
        res.status(404).json({ error: 'Group not found' });
        return;
      }

      if (!isGroupModerator(group, session)) {
        res.status(403).json({ error: 'Only the Group Moderator can update group rules.' });
        return;
      }

      group.rules = rules;
      for (const m of group.r) {
        const typed = m as GroupMember & { userId?: string };
        const memberUid = typed.userId || findUserByMemberName(m.n)?.id;
        if (memberUid) {
          pushPrivateNote(db, {
            r: 'member',
            userId: memberUid,
            category: 'moderation',
            t: `Group ${gn} (${product.n}) rules updated by Moderator ${session.name}: "${rules}"`,
          });
        }
      }

      saveDb();
      res.json({ state: buildClientState(db, session) });
    }
  );

  // Legacy join approval endpoint locked strictly to Group Moderator (or Admin)
  app.post(
    '/api/groups/approve-join',
    requireAuth,
    requireRole('member', 'admin'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const pid = Number(req.body?.pid);
      const gn = typeof req.body?.gn === 'string' ? req.body.gn.trim() : '';

      const product = db.products.find((p) => p.id === pid);
      const group = product?.g.find((g) => g.n === gn);
      if (!product || !group) {
        res.status(404).json({ error: 'Group not found' });
        return;
      }

      if (!isGroupModerator(group, session)) {
        res.status(403).json({
          error: 'Only the Group Moderator can accept pending join requests.',
        });
        return;
      }

      db.joinRequests = db.joinRequests || [];
      const pendingReq = db.joinRequests.find(
        (jr) => jr.pid === pid && jr.gn === gn && jr.st === 'pending'
      );
      if (!pendingReq) {
        res.status(404).json({ error: 'No pending referral join request found for this group' });
        return;
      }

      if (group.j >= group.c || group.r.length >= group.c) {
        res.status(400).json({
          error: `Group ${group.n} is full (max ${group.c} member${group.c > 1 ? 's' : ''})`,
        });
        return;
      }

      const applicantUid = pendingReq.userId || findUserByMemberName(pendingReq.memberName)?.id;
      const memberRecord: GroupMember & { userId?: string } = {
        ...creditMemberDays(
          {
            n: pendingReq.memberName,
            d: 0,
            totalPaid: 0,
            rounds: Array(group.c).fill(0),
            mod: group.r.length === 0,
            referredBy: pendingReq.referredBy,
          },
          group.c,
          0
        ),
        userId: applicantUid,
      };
      group.r.push(memberRecord);
      group.j = group.r.length;
      pendingReq.st = 'approved';
      pendingReq.decidedBy = session.name;

      if (applicantUid) {
        const userMy = db.myByUser[applicantUid] || [];
        const entry = userMy.find((m) => m.pid === pid && m.g === gn);
        if (entry) entry.st = 'ok';
        else userMy.push({ pid, g: gn, st: 'ok' });
        db.myByUser[applicantUid] = userMy;
      }
      product.g = enforceProductGroups(product.g);

      const merchantUserId = findUserByMerchantName(product.m)?.id;
      pushPrivateNote(db, {
        r: 'merchant',
        userId: merchantUserId,
        category: 'group',
        t: `${pendingReq.memberName} joined Group ${gn} of ${product.n} (${group.j}/${group.c})`,
      });
      pushPrivateNote(db, {
        r: 'member',
        userId: applicantUid,
        category: 'approval',
        t: `Approved by Moderator ${session.name}! You joined Group ${gn} of ${product.n} (${group.j}/${group.c}).`,
      });

      saveDb();
      res.json({ state: buildClientState(db, session) });
    }
  );

  // Member submits Till/Paybill or Wallet/Loan Credit installment payment for an active group they belong to
  app.post('/api/groups/pay', requireAuth, requireRole('member'), (req: AuthedRequest, res) => {
    const db = getDb();
    const session = req.session!;
    const pid = Number(req.body?.pid);
    const gn = typeof req.body?.gn === 'string' ? req.body.gn.trim() : '';
    const payMethod = req.body?.payMethod === 'wallet' ? 'wallet' : 'mpesa';
    const rawCode = typeof req.body?.code === 'string' ? req.body.code.trim().toUpperCase() : '';
    const amount = Number(req.body?.amount);

    const product = db.products.find((p) => p.id === pid);
    const group = product?.g.find((g) => g.n === gn);
    if (!product || !group) {
      res.status(404).json({ error: 'Group not found' });
      return;
    }

    const campaignSettings = db.campaignSettings || DEFAULT_CAMPAIGN_SETTINGS;
    const activeCampaign = resolveProductCampaignPricing(product, campaignSettings);
    const effectiveUnitPrice = getEffectiveProductPrice(product, campaignSettings);
    const daily = inst(effectiveUnitPrice, group.c);
    if (!Number.isFinite(amount) || amount < daily) {
      res.status(400).json({ error: `Minimum daily payment is ${K(daily)}` });
      return;
    }

    const daysCount = Math.max(1, Math.floor(amount / daily));
    const merchantUserId = findUserByMerchantName(product.m)?.id;

    if (payMethod === 'wallet') {
      const userMy = db.myByUser[session.userId] || [];
      const activeMembership = userMy.some((m) => m.pid === pid && m.g === gn && m.st === 'ok');
      const inGroupRoster = group.r.some((m) => {
        const typed = m as GroupMember & { userId?: string };
        return typed.userId ? typed.userId === session.userId : m.n === session.name;
      });
      if (!activeMembership || !inGroupRoster) {
        res.status(403).json({
          error: 'Wallet and borrowed loan funds can only pay installments for active groups you belong to.',
        });
        return;
      }
      if (group.done) {
        res.status(400).json({ error: 'This group has already completed all rotations.' });
        return;
      }

      const membersDb = getMembersDb();
      const memberUser = membersDb.users.find((u) => u.id === session.userId);
      if (!memberUser || memberUser.wallet < amount) {
        res.status(400).json({
          error: `Insufficient wallet balance (${K(amount)} required). Available: ${K(memberUser?.wallet ?? 0)}.`,
        });
        return;
      }

      memberUser.wallet -= amount;
      memberUser.loanCredit = Math.max(0, (memberUser.loanCredit || 0) - amount);
      saveRoleDb('member');

      const merchantsDb = getMerchantsDb();
      const merchantUser =
        merchantsDb.users.find(
          (u) => u.merchantName === product.m || u.username === product.m || u.id === merchantUserId
        ) || merchantsDb.users[0];
      if (merchantUser) {
        merchantUser.wallet += amount;
        saveRoleDb('merchant');
      }

      const pushNote = (r: Role, t: string, userId?: string) =>
        pushPrivateNote(db, { r, userId, t, category: 'group' });
      product.g = enforceProductGroups(
        product.g.map((gItem) => {
          if (gItem.n !== gn) return gItem;
          const updatedMembers = gItem.r.map((m) => {
            const typed = m as GroupMember & { userId?: string };
            const isCaller = typed.userId ? typed.userId === session.userId : m.n === session.name;
            return isCaller ? { ...creditMemberDays(m, gItem.c, daysCount), pin: false } : m;
          });
          return advanceGroupRotations({ ...gItem, r: updatedMembers }, product.n, product.m, pushNote);
        })
      );

      const walletCode = `WLT-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      db.groupPayments.unshift({
        id: Date.now(),
        pid,
        productName: product.n,
        g: gn,
        memberName: session.name,
        isMe: true,
        merchant: product.m,
        till: product.till,
        code: walletCode,
        amount,
        dailyAmount: daily,
        originalUnitPrice: product.p,
        effectiveUnitPrice,
        campaignType: activeCampaign?.type || null,
        daysCount,
        st: 'approved',
        createdAt: 'Just now',
      });

      db.tx.unshift(
        {
          userId: session.userId,
          t: `Wallet Installment (${product.n} · Grp ${gn})`,
          a: -amount,
          d: 'Just now',
          k: 'c',
          r: 'member',
        },
        {
          userId: merchantUser?.id || merchantUserId,
          t: `Wallet Group Payment (${session.name} · ${walletCode})`,
          a: amount,
          d: 'Just now',
          k: 'p',
          r: 'merchant',
        }
      );

      pushPrivateNote(db, {
        r: 'member',
        userId: session.userId,
        category: 'payment',
        t: `Paid ${K(amount)} from Wallet (${walletCode}) for ${product.n} · Group ${gn}. ${daysCount} day(s) credited automatically!`,
      });
      pushPrivateNote(db, {
        r: 'merchant',
        userId: merchantUser?.id || merchantUserId,
        category: 'payment',
        t: `Wallet Payment Credited: ${session.name} paid ${K(amount)} (${walletCode}) for ${product.n} · Group ${gn}.`,
      });

      const modMember = getGroupModerator(group);
      const modUserId =
        modMember?.userId || (modMember ? findUserByMemberName(modMember.n)?.id : undefined);
      if (modUserId && modUserId !== session.userId) {
        pushPrivateNote(db, {
          r: 'member',
          userId: modUserId,
          category: 'moderation',
          t: `Group ${gn} (${product.n}): ${session.name} paid ${K(amount)} from wallet (${daysCount} day(s) auto-checked).`,
        });
      }

      saveDb();
      res.json({ state: buildClientState(db, session) });
      return;
    }

    if (!rawCode) {
      res.status(400).json({ error: 'Payment code is required' });
      return;
    }

    const duplicate =
      db.groupPayments.some((gp) => gp.code === rawCode) ||
      db.deposits.some((d) => d.code === rawCode);
    if (duplicate) {
      res.status(400).json({ error: 'Duplicate payment code' });
      return;
    }

    db.groupPayments.unshift({
      id: Date.now(),
      pid,
      productName: product.n,
      g: gn,
      memberName: session.name,
      isMe: true,
      merchant: product.m,
      till: product.till,
      code: rawCode,
      amount,
      dailyAmount: daily,
      originalUnitPrice: product.p,
      effectiveUnitPrice,
      campaignType: activeCampaign?.type || null,
      daysCount,
      st: 'pending',
      createdAt: 'Just now',
    });

    pushPrivateNote(db, {
      r: 'merchant',
      userId: merchantUserId,
      category: 'payment',
      t: `Payment Received: ${session.name} paid ${K(amount)} (Code ${rawCode}) to Till ${product.till} for ${product.n} · Group ${gn}. Approve to check-mark tracking.`,
    });
    pushPrivateNote(db, {
      r: 'member',
      userId: session.userId,
      category: 'payment',
      t: `Payment Sent: ${K(amount)} (Code ${rawCode}) paid to ${product.m} Till ${product.till} for Group ${gn} of ${product.n}. Awaiting approval.`,
    });

    const modMember = getGroupModerator(group);
    const modUserId =
      modMember?.userId || (modMember ? findUserByMemberName(modMember.n)?.id : undefined);
    if (modUserId && modUserId !== session.userId) {
      pushPrivateNote(db, {
        r: 'member',
        userId: modUserId,
        category: 'moderation',
        t: `Group ${gn} (${product.n}): ${session.name} submitted payment ${rawCode} (${K(amount)}) for ${daysCount} day(s).`,
      });
    }

    saveDb();
    res.json({ state: buildClientState(db, session) });
  });

  // ---------- CART SYNC & DIRECT BUY CHECKOUT (AUTHENTICATED + GUEST) ----------

  function createGuestChallenge(): { question: string; challengeToken: string } {
    const a = 2 + Math.floor(Math.random() * 8);
    const b = 1 + Math.floor(Math.random() * 9);
    const payload = Buffer.from(
      JSON.stringify({
        sum: a + b,
        exp: Date.now() + 15 * 60 * 1000,
        nonce: crypto.randomBytes(6).toString('hex'),
      })
    ).toString('base64url');
    const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
    return {
      question: `Quick check: What is ${a} + ${b}?`,
      challengeToken: `${payload}.${sig}`,
    };
  }

  function verifyGuestChallenge(token: unknown, answer: unknown): boolean {
    if (typeof token !== 'string' || !token.includes('.')) return false;
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return false;
    const expectedSig = crypto
      .createHmac('sha256', SESSION_SECRET)
      .update(payload)
      .digest('base64url');
    const aBuf = Buffer.from(sig);
    const bBuf = Buffer.from(expectedSig);
    if (aBuf.length !== bBuf.length || !crypto.timingSafeEqual(aBuf, bBuf)) return false;
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
        sum: number;
        exp: number;
      };
      if (!parsed.exp || Date.now() > parsed.exp) return false;
      const numericAnswer = Number(String(answer ?? '').trim());
      return Number.isFinite(numericAnswer) && numericAnswer === parsed.sum;
    } catch {
      return false;
    }
  }

  app.get(
    '/api/cart',
    requireAuth,
    requireRole('member', 'merchant', 'lender'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const cart = (db.cartByUser || {})[session.userId] || [];
      res.json({ cart, state: buildClientState(db, session) });
    }
  );

  app.put(
    '/api/cart',
    requireAuth,
    requireRole('member', 'merchant', 'lender'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const incoming = Array.isArray(req.body?.items) ? req.body.items : [];
      const shouldMerge = Boolean(req.body?.merge);
      db.cartByUser = db.cartByUser || {};
      const existing = shouldMerge ? db.cartByUser[session.userId] || [] : [];

      const byProductId = new Map<number, CartItem>();
      for (const item of existing) {
        if (item && Number.isFinite(item.productId) && item.quantity > 0) {
          byProductId.set(item.productId, { ...item });
        }
      }

      for (const raw of incoming) {
        const pid = Number(raw?.productId);
        const qty = Math.floor(Number(raw?.quantity) || 0);
        if (!Number.isFinite(pid) || pid <= 0 || qty < 1) continue;
        const product = db.products.find((p) => p.id === pid);
        const prev = byProductId.get(pid);
        const nextQty = Math.min(100000, (prev ? prev.quantity : 0) + qty);
        const rawUnit = Number(raw?.unitPriceWhenAdded);
        const fallbackUnit = product ? product.p : 0;
        byProductId.set(pid, {
          productId: pid,
          quantity: prev ? nextQty : Math.min(100000, qty),
          addedAt: prev?.addedAt || (typeof raw?.addedAt === 'string' ? raw.addedAt : new Date().toISOString()),
          unitPriceWhenAdded:
            Number.isFinite(rawUnit) && rawUnit > 0 ? rawUnit : prev?.unitPriceWhenAdded || fallbackUnit,
        });
      }

      db.cartByUser[session.userId] = Array.from(byProductId.values());
      saveDb();
      res.json({ cart: db.cartByUser[session.userId], state: buildClientState(db, session) });
    }
  );

  app.post(
    '/api/orders/checkout',
    requireAuth,
    requireRole('member', 'merchant', 'lender'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const rawIdem =
        typeof req.headers['idempotency-key'] === 'string'
          ? req.headers['idempotency-key']
          : typeof req.body?.idempotencyKey === 'string'
            ? req.body.idempotencyKey
            : undefined;
      try {
        const result = executeDirectOrderCheckout(db, {
          userId: session.userId,
          buyerName: session.name,
          actorRole: session.role,
          actorMerchantName: session.merchantName || session.name,
          productId: Number(req.body?.productId),
          quantity: Number(req.body?.quantity) || 1,
          country:
            typeof req.body?.delivery?.country === 'string'
              ? req.body.delivery.country
              : typeof req.body?.country === 'string'
                ? req.body.country
                : 'Kenya',
          payMethod: req.body?.payMethod === 'wallet' ? 'wallet' : 'mpesa',
          code: typeof req.body?.code === 'string' ? req.body.code : '',
          orderNumber:
            typeof req.body?.orderNumber === 'string' ? req.body.orderNumber : undefined,
          delivery: req.body?.delivery,
          requireDelivery: true,
          idempotencyKey: rawIdem,
        });
        if (!result.idempotentReplay) {
          broadcastRealtimeUpdate('order_created', { orderId: result.order.id });
        }
        res.json({ order: result.order, state: buildClientState(db, session) });
      } catch (err) {
        if (err instanceof CheckoutError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        throw err;
      }
    }
  );

  app.post(
    '/api/orders/cart-checkout',
    requireAuth,
    requireRole('member', 'merchant', 'lender'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const rawIdem =
        typeof req.headers['idempotency-key'] === 'string'
          ? req.headers['idempotency-key']
          : typeof req.body?.idempotencyKey === 'string'
            ? req.body.idempotencyKey
            : undefined;
      try {
        const result = executeMultiMerchantCartCheckout(db, {
          userId: session.userId,
          buyerName: session.name,
          actorRole: session.role,
          actorMerchantName: session.merchantName || session.name,
          items: Array.isArray(req.body?.items) ? req.body.items : [],
          delivery: req.body?.delivery || {},
          payMethod: req.body?.payMethod === 'wallet' ? 'wallet' : 'mpesa',
          merchantPayments: Array.isArray(req.body?.merchantPayments)
            ? req.body.merchantPayments
            : [],
          idempotencyKey: rawIdem,
          clearServerCart: true,
        });
        if (!result.idempotentReplay) {
          for (const ord of result.orders) {
            broadcastRealtimeUpdate('order_created', { orderId: ord.id });
          }
        }
        res.json({
          orders: result.orders,
          batchId: result.batchId,
          state: buildClientState(db, session),
        });
      } catch (err) {
        if (err instanceof CheckoutError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        throw err;
      }
    }
  );

  app.get('/api/orders/guest-challenge', (req, res) => {
    const ip = getClientIp(req);
    const retryAfter = checkRateLimit(`guest-challenge:${ip}`, 30, 60 * 1000);
    if (retryAfter > 0) {
      res.status(429).json({
        error: `Too many requests. Please wait ${retryAfter}s before trying again.`,
      });
      return;
    }
    res.json(createGuestChallenge());
  });

  app.post('/api/orders/guest-checkout', (req, res) => {
    const ip = getClientIp(req);
    const retryAfter = checkRateLimit(`guest-checkout:${ip}`, 10, 60 * 1000);
    if (retryAfter > 0) {
      res.status(429).json({
        error: `Too many guest checkout attempts. Please wait ${retryAfter}s and try again.`,
      });
      return;
    }
    if (typeof req.body?.website === 'string' && req.body.website.trim().length > 0) {
      res.status(400).json({ error: 'Invalid submission detected.' });
      return;
    }
    if (!verifyGuestChallenge(req.body?.challengeToken, req.body?.challengeAnswer)) {
      res.status(400).json({
        error: 'Security check answer is incorrect or expired. Refresh the check and try again.',
      });
      return;
    }

    const db = getDb();
    const rawIdem =
      typeof req.headers['idempotency-key'] === 'string'
        ? req.headers['idempotency-key']
        : typeof req.body?.idempotencyKey === 'string'
          ? req.body.idempotencyKey
          : undefined;

    const itemsInput =
      Array.isArray(req.body?.items) && req.body.items.length > 0
        ? req.body.items
        : req.body?.productId
          ? [{ productId: Number(req.body.productId), quantity: Number(req.body.quantity) || 1 }]
          : [];

    let merchantPayments = Array.isArray(req.body?.merchantPayments)
      ? req.body.merchantPayments
      : [];
    if (merchantPayments.length === 0 && req.body?.productId && typeof req.body?.code === 'string') {
      const prod = db.products.find((p) => p.id === Number(req.body.productId));
      if (prod) {
        merchantPayments = [
          {
            merchant: prod.m,
            orderNumber:
              typeof req.body?.orderNumber === 'string' ? req.body.orderNumber : undefined,
            mpesaCode: req.body.code,
          },
        ];
      }
    }

    try {
      const result = executeMultiMerchantCartCheckout(db, {
        userId: 'guest',
        buyerName:
          typeof req.body?.delivery?.fullName === 'string'
            ? req.body.delivery.fullName
            : 'Guest Buyer',
        actorRole: 'guest',
        isGuest: true,
        items: itemsInput,
        delivery: req.body?.delivery || {},
        payMethod: 'mpesa',
        merchantPayments,
        idempotencyKey: rawIdem,
        clearServerCart: false,
      });

      if (!result.idempotentReplay) {
        for (const ord of result.orders) {
          broadcastRealtimeUpdate('order_created', { orderId: ord.id });
        }
      }

      const receipts = result.orders.map((ord) => ({
        orderNumber: ord.orderNumber || ord.code,
        merchant: ord.merchant,
        till: ord.till,
        status: ord.status,
        country: ord.country,
        items: ord.items || [],
        totalPaid: ord.totalPaid,
        shippingFee: ord.shippingFee,
        freeShippingApplied: ord.freeShippingApplied,
        giftsIncluded: ord.giftsIncluded || (ord.giftIncluded ? [ord.giftIncluded] : []),
        delivery: ord.delivery,
        mpesaCode: ord.code,
        createdAt: ord.createdAt,
        fulfilledAt: ord.fulfilledAt,
      }));

      res.json({ batchId: result.batchId, orders: receipts });
    } catch (err) {
      if (err instanceof CheckoutError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      throw err;
    }
  });

  app.post('/api/orders/guest-status', (req, res) => {
    const ip = getClientIp(req);
    const retryAfter = checkRateLimit(`guest-status:${ip}`, 25, 60 * 1000);
    if (retryAfter > 0) {
      res.status(429).json({
        error: `Too many lookups. Please wait ${retryAfter}s and try again.`,
      });
      return;
    }
    const orderNumber = typeof req.body?.orderNumber === 'string' ? req.body.orderNumber.trim() : '';
    const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
    if (!orderNumber || !phone) {
      res.status(400).json({ error: 'Enter both your Order Number and Delivery Phone Number.' });
      return;
    }
    const receipt = lookupGuestOrderStatus(getDb(), orderNumber, phone);
    if (!receipt) {
      res.status(404).json({
        error: 'No Direct Buy order matched that order number and phone number.',
      });
      return;
    }
    res.json({ receipt });
  });

  app.post(
    '/api/orders/:id/decide',
    requireAuth,
    requireRole('merchant', 'admin'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const action = req.body?.action;
      if (action !== 'approve' && action !== 'decline' && action !== 'fulfill') {
        res.status(400).json({ error: 'Choose approve, decline, or fulfill.' });
        return;
      }
      try {
        const order = executeOrderDecision(db, {
          orderId: String(req.params.id),
          action,
          actorRole: session.role,
          actorMerchantName: session.merchantName || session.name,
          actorUserId: session.userId,
        });
        broadcastRealtimeUpdate('order_updated', { orderId: order.id });
        res.json({ order, state: buildClientState(db, session) });
      } catch (err) {
        if (err instanceof CheckoutError) {
          res.status(err.status).json({ error: err.message });
          return;
        }
        throw err;
      }
    }
  );

  // Explicitly block borrowed loan withdrawals
  app.post('/api/wallet/withdraw', requireAuth, (_req, res) => {
    res.status(403).json({
      error: 'Borrowed loan funds cannot be withdrawn and may only be used to pay product installments in active groups you belong to.',
    });
  });

  // Merchant approves or declines member payment -> auto check-mark + 10-day rollover
  app.post(
    '/api/group-payments/:id/decide',
    requireAuth,
    requireRole('merchant', 'admin'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const paymentId = Number(req.params.id);
      const approve = Boolean(req.body?.approve);

      const payment = db.groupPayments.find((gp) => gp.id === paymentId);
      if (!payment || payment.st !== 'pending') {
        res.status(404).json({ error: 'Pending payment not found' });
        return;
      }

      if (session.role === 'merchant') {
        const myMerchantName = session.merchantName || session.name;
        if (payment.merchant !== myMerchantName) {
          res.status(403).json({ error: 'You can only decide payments for your own products' });
          return;
        }
      }

      payment.st = approve ? 'approved' : 'declined';

      const memberUserId = findUserByMemberName(payment.memberName)?.id;
      const merchantUserId = findUserByMerchantName(payment.merchant)?.id || session.userId;

      if (!approve) {
        pushPrivateNote(db, {
          r: 'member',
          userId: memberUserId,
          category: 'approval',
          t: `Your payment ${payment.code} (${K(payment.amount)}) for ${payment.productName} Group ${payment.g} was declined by ${payment.merchant}.`,
        });
        pushPrivateNote(db, {
          r: 'merchant',
          userId: merchantUserId,
          category: 'approval',
          t: `You declined payment ${payment.code} (${K(payment.amount)}) from ${payment.memberName}.`,
        });
        saveDb();
        res.json({ state: buildClientState(db, session) });
        return;
      }

      const product = db.products.find((p) => p.id === payment.pid);
      if (product) {
        const pushNote = (r: Role, t: string, userId?: string) =>
          pushPrivateNote(db, { r, userId, t, category: 'group' });
        product.g = enforceProductGroups(
          product.g.map((gItem) => {
            if (gItem.n !== payment.g) return gItem;
            const updatedMembers = gItem.r.map((m) =>
              m.n === payment.memberName
                ? { ...creditMemberDays(m, gItem.c, payment.daysCount), pin: false }
                : m
            );
            return advanceGroupRotations({ ...gItem, r: updatedMembers }, product.n, product.m, pushNote);
          })
        );
      }

      // Credit merchant wallet in merchants-db
      const merchantsDb = getMerchantsDb();
      const merchantUser =
        merchantsDb.users.find((u) => u.merchantName === payment.merchant || u.username === payment.merchant) ||
        merchantsDb.users[0];
      if (merchantUser) {
        merchantUser.wallet += payment.amount;
        saveRoleDb('merchant');
      }

      db.tx.unshift(
        {
          t: `Group Contribution (${payment.productName} · Grp ${payment.g})`,
          a: -payment.amount,
          d: 'Just now',
          k: 'c',
          r: 'member',
        },
        {
          t: `Group Payment (${payment.memberName} · ${payment.code})`,
          a: payment.amount,
          d: 'Just now',
          k: 'p',
          r: 'merchant',
        }
      );

      pushPrivateNote(db, {
        r: 'member',
        userId: memberUserId,
        category: 'approval',
        t: `Payment ${payment.code} (${K(payment.amount)}) approved by ${payment.merchant}! ${payment.daysCount} day(s) check-marked on Payment Tracking.`,
      });
      pushPrivateNote(db, {
        r: 'merchant',
        userId: merchantUser?.id || merchantUserId,
        category: 'payment',
        t: `Approved ${payment.code} (${K(payment.amount)}) from ${payment.memberName} for ${payment.productName} · Group ${payment.g}. Wallet credited.`,
      });

      saveDb();
      res.json({ state: buildClientState(db, session) });
    }
  );

  app.post(
    '/api/groups/tick',
    requireAuth,
    requireRole('member', 'admin'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const pid = Number(req.body?.pid);
      const gn = typeof req.body?.gn === 'string' ? req.body.gn.trim() : '';
      const memberIdx = Number(req.body?.memberIdx);

      const product = db.products.find((p) => p.id === pid);
      const group = product?.g.find((g) => g.n === gn);
      if (!product || !group) {
        res.status(404).json({ error: 'Group not found' });
        return;
      }

      if (!isGroupModerator(group, session)) {
        res.status(403).json({ error: 'Only the Group Moderator can tick payments' });
        return;
      }
      if (group.done || memberIdx < 0 || memberIdx >= group.r.length) {
        res.status(400).json({ error: 'Cannot tick this member' });
        return;
      }

      const pushNote = (r: Role, t: string, userId?: string) =>
        pushPrivateNote(db, { r, userId, t, category: 'group' });
      product.g = enforceProductGroups(
        product.g.map((gItem) => {
          if (gItem.n !== gn) return gItem;
          const nextMembers = gItem.r.map((m, idx) =>
            idx === memberIdx ? { ...creditMemberDays(m, gItem.c, 1), pin: false } : m
          );
          return advanceGroupRotations({ ...gItem, r: nextMembers }, product.n, product.m, pushNote);
        })
      );

      saveDb();
      res.json({ state: buildClientState(db, session) });
    }
  );

  app.post(
    '/api/groups/rotate',
    requireAuth,
    requireRole('member', 'merchant', 'admin'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const pid = Number(req.body?.pid);
      const gn = typeof req.body?.gn === 'string' ? req.body.gn.trim() : '';

      const product = db.products.find((p) => p.id === pid);
      const group = product?.g.find((g) => g.n === gn);
      if (!product || !group) {
        res.status(404).json({ error: 'Group not found' });
        return;
      }

      if (session.role === 'member' && !isGroupModerator(group, session)) {
        res.status(403).json({ error: 'Only the Group Moderator, Merchant, or Admin can rotate the group' });
        return;
      }
      if (session.role === 'merchant' && product.m !== (session.merchantName || session.name)) {
        res.status(403).json({ error: 'You can only rotate groups for your own products' });
        return;
      }

      const currentRot = group.rot;
      const receiver = group.r[currentRot - 1];
      if (!receiver) {
        res.status(400).json({ error: 'No receiver in current slot' });
        return;
      }

      const receiverTyped = receiver as GroupMember & { userId?: string };
      const merchantUserId = findUserByMerchantName(product.m)?.id;
      const receiverUserId = receiverTyped.userId || findUserByMemberName(receiver.n)?.id;
      pushPrivateNote(db, {
        r: 'merchant',
        userId: merchantUserId,
        category: 'group',
        t: `Deliver ${product.n} to ${receiver.n} (Group ${gn})`,
      });
      pushPrivateNote(db, {
        r: 'member',
        userId: receiverUserId,
        category: 'group',
        t: `🎁 ${receiver.n}'s ${product.n} is ready for delivery!`,
      });

      if (group.rot >= group.c) group.done = true;
      else group.rot += 1;

      saveDb();
      res.json({ handedTo: `#${currentRot} ${receiver.n}`, state: buildClientState(db, session) });
    }
  );

  // ---------- WALLET DEPOSITS ----------

  app.post('/api/deposits', requireAuth, (req: AuthedRequest, res) => {
    const db = getDb();
    const session = req.session!;
    const code = typeof req.body?.code === 'string' ? req.body.code.trim().toUpperCase() : '';
    const amt = Number(req.body?.amt);
    const phone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';

    if (!code || !phone || !Number.isFinite(amt) || amt <= 0) {
      res.status(400).json({ error: 'Code, positive amount, and phone are required' });
      return;
    }

    if (
      db.deposits.some((d) => d.code === code) ||
      db.groupPayments.some((gp) => gp.code === code)
    ) {
      res.status(400).json({ error: 'Duplicate M-Pesa code' });
      return;
    }

    db.deposits.unshift({
      id: Date.now(),
      userId: session.userId,
      by: session.name,
      amt,
      code,
      phone,
      st: 'pending',
      role: session.role,
    });
    pushPrivateNote(db, {
      r: session.role,
      userId: session.userId,
      category: 'payment',
      t: `Deposit payment submitted: ${K(amt)} (Code ${code}) to Till ${db.till}. Pending admin verification.`,
    });
    pushPrivateNote(db, {
      r: 'admin',
      userId: 'usr-admin',
      category: 'approval',
      t: `New M-Pesa deposit of ${K(amt)} (Code ${code}) from ${session.role} ${session.name} to verify.`,
    });
    saveDb();
    res.json({ state: buildClientState(db, session) });
  });

  app.post(
    '/api/deposits/:id/decide',
    requireOwnerAdmin,
    (req: AuthedRequest, res) => {
      const db = getDb();
      const id = Number(req.params.id);
      const approve = Boolean(req.body?.approve);
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';

      const d = db.deposits.find((x) => x.id === id);
      if (!d || d.st !== 'pending') {
        res.status(404).json({ error: 'Pending deposit not found' });
        return;
      }

      d.st = approve ? 'approved' : 'declined';
      d.reason = reason;

      const targetRole = d.role || 'member';
      let targetUserId: string | undefined = targetRole === 'admin' ? 'usr-admin' : d.userId;
      if (targetRole !== 'admin') {
        const roleDb = getRoleDb(targetRole);
        const user =
          (d.userId ? roleDb.users.find((u) => u.id === d.userId) : undefined) ||
          roleDb.users.find((u) => u.name === d.by || u.username === d.by) ||
          roleDb.users[0];
        if (user) {
          targetUserId = user.id;
          if (approve) {
            user.wallet += d.amt;
            saveRoleDb(targetRole);
          }
        }
      }

      if (approve) {
        db.tx.unshift({
          userId: targetUserId,
          t: 'M-Pesa Deposit',
          a: d.amt,
          d: 'Just now',
          k: 'l',
          r: targetRole,
        });
      }

      pushPrivateNote(db, {
        r: targetRole,
        userId: targetUserId,
        category: 'approval',
        t: `Your deposit of ${K(d.amt)} (Code ${d.code}) was ${
          approve
            ? 'approved by Admin and credited to your private wallet!'
            : `declined by Admin${reason ? `: ${reason}` : '.'}`
        }`,
      });
      pushPrivateNote(db, {
        r: 'admin',
        userId: 'usr-admin',
        category: 'approval',
        t: `Deposit ${d.code} (${K(d.amt)}) for ${targetRole} ${d.by} marked ${approve ? 'Approved' : 'Declined'}.`,
      });

      saveDb();
      res.json({ state: buildClientState(db, req.session!) });
    }
  );

  // ---------- LOANS (GLOBAL LENDER BOARD + ANTI-DOUBLE-LENDING WORKFLOW) ----------

  function findActiveBorrowerLock(
    db: ReturnType<typeof getDb>,
    borrower: { userId?: string; name: string; memberCode?: string },
    excludeRequestId?: number
  ): { lenderName: string; status: string; amount?: number; completionDate?: string } | null {
    const normName = borrower.name.trim().toLowerCase();
    const normCode = (borrower.memberCode || '').trim().toLowerCase();

    const activeLoan = db.loans.find((l) => {
      if (l.st !== 'Active') return false;
      const matchesCode = normCode && l.memberCode && l.memberCode.toLowerCase() === normCode;
      const matchesName = l.who.trim().toLowerCase() === normName;
      return matchesCode || matchesName;
    });
    if (activeLoan) {
      return {
        lenderName: activeLoan.lenderName || 'another lender',
        status: 'disbursed',
        amount: activeLoan.amt,
        completionDate: activeLoan.completionDate,
      };
    }

    const activeReq = db.lr.find((reqItem) => {
      if (excludeRequestId && reqItem.id === excludeRequestId) return false;
      if (reqItem.st !== 'approved' && reqItem.st !== 'transferred') return false;
      const matchesUser = borrower.userId && reqItem.userId && reqItem.userId === borrower.userId;
      const matchesCode = normCode && reqItem.memberCode && reqItem.memberCode.toLowerCase() === normCode;
      const matchesName = reqItem.by.trim().toLowerCase() === normName;
      return Boolean(matchesUser || matchesCode || matchesName);
    });
    if (activeReq) {
      return {
        lenderName: activeReq.lenderName || 'another lender',
        status: activeReq.st,
        amount: activeReq.disbursedAmt || activeReq.amt,
      };
    }

    return null;
  }

  app.post('/api/loans/request', requireAuth, requireRole('member'), (req: AuthedRequest, res) => {
    const db = getDb();
    const session = req.session!;
    const lenderId = Number(req.body?.lenderId) || 0;
    const amt = Math.round(Number(req.body?.amt));
    const ctx = typeof req.body?.ctx === 'string' ? req.body.ctx.trim() : '';
    const reqPid = req.body?.pid ? Number(req.body.pid) : undefined;
    const reqGn = typeof req.body?.gn === 'string' ? req.body.gn.trim() : undefined;
    const reqPhone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
    const reqName = typeof req.body?.memberName === 'string' ? req.body.memberName.trim() : '';
    const reqCode = typeof req.body?.memberCode === 'string' ? req.body.memberCode.trim().toUpperCase() : '';

    if (!Number.isFinite(amt) || amt <= 50) {
      res.status(400).json({ error: 'Enter a loan amount above KSh 50' });
      return;
    }

    const membersDb = getMembersDb();
    const memberUser = membersDb.users.find((u) => u.id === session.userId);
    const borrowerName = reqName || session.name;
    const phone = reqPhone || memberUser?.phone || '';
    if (!phone || phone.length < 7) {
      res.status(400).json({ error: 'Enter your mobile number so lenders can contact you' });
      return;
    }
    const memberCode = reqCode || memberUser?.memberCode || 'BUY-M-001';

    if (memberUser) {
      let changed = false;
      if (!memberUser.phone) {
        memberUser.phone = phone;
        changed = true;
      }
      if (!memberUser.memberCode && reqCode) {
        memberUser.memberCode = reqCode;
        changed = true;
      }
      if (changed) saveRoleDb('member');
    }

    const activeLock = findActiveBorrowerLock(db, {
      userId: session.userId,
      name: borrowerName,
      memberCode,
    });
    if (activeLock) {
      res.status(400).json({
        error: `You already have an active loan (${activeLock.status}) with ${activeLock.lenderName}. Complete it before requesting another loan.`,
      });
      return;
    }

    const activeMy = (db.myByUser[session.userId] || []).filter((m) => m.st === 'ok');
    let chosenGroup = reqPid && reqGn ? activeMy.find((m) => m.pid === reqPid && m.g === reqGn) : undefined;
    if (reqPid && reqGn && !chosenGroup) {
      res.status(400).json({ error: 'You must be an active member of the selected group to request a loan for it.' });
      return;
    }
    if (!chosenGroup) {
      chosenGroup = activeMy[0];
    }
    if (!chosenGroup) {
      res.status(400).json({ error: 'Join an active group first before requesting a loan.' });
      return;
    }

    const groupProduct = db.products.find((p) => p.id === chosenGroup!.pid);
    const groupLabel = `${groupProduct?.n || 'Product'} · Group ${chosenGroup.g}`;
    const createdAt = new Date().toLocaleString('en-KE', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });

    db.lr.unshift({
      id: Date.now(),
      userId: session.userId,
      by: borrowerName,
      memberCode,
      phone,
      me: 1,
      amt,
      lender: lenderId,
      pid: chosenGroup.pid,
      gn: chosenGroup.g,
      st: 'pending',
      declinedBy: [],
      ctx: ctx || groupLabel,
      score: 700,
      loc: 'Nairobi',
      createdAt,
    });

    const allLenders = getLendersDb().users;
    for (const lu of allLenders) {
      pushPrivateNote(db, {
        r: 'lender',
        userId: lu.id,
        category: 'loan',
        t: `New Loan Request: ${borrowerName} (${memberCode} · ${phone}) requested ${K(amt)} for ${groupLabel}.`,
      });
    }
    pushPrivateNote(db, {
      r: 'member',
      userId: session.userId,
      category: 'loan',
      t: `Loan request of ${K(amt)} (${memberCode}) posted to the Lender Dashboard for ${groupLabel}.`,
    });

    saveDb();
    broadcastRealtimeUpdate('loan:requested', { pid: chosenGroup.pid, gn: chosenGroup.g });
    res.json({ state: buildClientState(db, session) });
  });

  app.post(
    '/api/loans/:id/decide',
    requireAuth,
    requireRole('lender', 'admin'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const id = Number(req.params.id);
      const approve = Boolean(req.body?.approve);

      const r = db.lr.find((x) => x.id === id);
      if (!r) {
        res.status(404).json({ error: 'Loan request not found' });
        return;
      }
      if (r.st !== 'pending') {
        res.status(409).json({
          error:
            r.st === 'approved' || r.st === 'transferred' || r.st === 'disbursed'
              ? `Already approved by ${r.lenderName || 'another lender'}. Only one lender can lend to a borrower at a time.`
              : 'Loan request is no longer pending.',
        });
        return;
      }

      const membersDb = getMembersDb();
      const targetMemberUser =
        (r.userId ? membersDb.users.find((u) => u.id === r.userId) : undefined) ||
        findUserByMemberName(r.by);

      if (!approve) {
        if (session.role === 'lender') {
          const declinedSet = new Set(r.declinedBy || []);
          declinedSet.add(session.userId);
          r.declinedBy = Array.from(declinedSet);

          pushPrivateNote(db, {
            r: 'member',
            userId: targetMemberUser?.id,
            category: 'loan',
            t: `Lender ${session.name} declined your ${K(r.amt)} loan request. Your request remains open for the next available lender.`,
          });
          pushPrivateNote(db, {
            r: 'lender',
            userId: session.userId,
            category: 'loan',
            t: `You declined ${r.by} (${r.memberCode || 'Member'})'s ${K(r.amt)} loan request. Other lenders may still contact them.`,
          });
        } else {
          r.st = 'declined';
        }
        saveDb();
        broadcastRealtimeUpdate('loan:declined', { id: r.id });
        res.json({ state: buildClientState(db, session) });
        return;
      }

      // Enforce single-lender-at-a-time anti-double-lending lock
      const existingLock = findActiveBorrowerLock(
        db,
        {
          userId: r.userId || targetMemberUser?.id,
          name: r.by,
          memberCode: r.memberCode || targetMemberUser?.memberCode,
        },
        r.id
      );
      if (existingLock) {
        res.status(409).json({
          error: `Double-lending blocked: ${r.by} already has an active loan (${existingLock.status}) with ${existingLock.lenderName}.`,
        });
        return;
      }

      const lendersDb = getLendersDb();
      const lenderUser =
        session.role === 'lender'
          ? lendersDb.users.find((u) => u.id === session.userId)
          : lendersDb.users.find((u) => (u.lenderId || 1) === (r.lender || 1)) || lendersDb.users[0];

      r.st = 'approved';
      r.approvedByUserId = lenderUser?.id || session.userId;
      r.lender = lenderUser?.lenderId || ME;
      r.lenderName = lenderUser?.name || session.name;
      r.approvedAt = new Date().toLocaleString('en-KE', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });

      pushPrivateNote(db, {
        r: 'member',
        userId: targetMemberUser?.id,
        category: 'loan',
        t: `Loan Approved by ${r.lenderName}! The lender now has access to transfer your agreed amount into your Buyoll Member Wallet.`,
      });
      for (const lu of lendersDb.users) {
        if (lu.id !== r.approvedByUserId) {
          pushPrivateNote(db, {
            r: 'lender',
            userId: lu.id,
            category: 'loan',
            t: `Borrower Locked: ${r.by} (${r.memberCode || 'Member'})'s loan was approved by ${r.lenderName}. Do not double-lend.`,
          });
        }
      }

      saveDb();
      broadcastRealtimeUpdate('loan:approved', { id: r.id });
      res.json({ state: buildClientState(db, session) });
    }
  );

  app.post(
    '/api/loans/:id/direct-disburse',
    requireAuth,
    requireRole('lender'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const id = Number(req.params.id);
      if (!Number.isFinite(id)) {
        res.status(400).json({ error: 'Invalid loan request ID', code: 'INVALID_LOAN_ID' });
        return;
      }

      const headerIdem =
        typeof req.headers['idempotency-key'] === 'string'
          ? req.headers['idempotency-key']
          : undefined;
      const bodyIdem =
        typeof req.body?.idempotencyKey === 'string' ? req.body.idempotencyKey : undefined;

      try {
        const result = executeDirectLoanDisbursement(
          {
            db,
            lendersDb: getLendersDb(),
            membersDb: getMembersDb(),
            persistLenders: () => saveRoleDb('lender'),
            persistMembers: () => saveRoleDb('member'),
            persistDb: () => saveDb(),
          },
          {
            loanRequestId: id,
            session,
            amount: req.body?.amount !== undefined ? Number(req.body.amount) : undefined,
            disbursedDate:
              typeof req.body?.disbursedDate === 'string' ? req.body.disbursedDate : undefined,
            completionDate:
              typeof req.body?.completionDate === 'string' ? req.body.completionDate : undefined,
            idempotencyKey: bodyIdem || headerIdem,
          }
        );

        if (!result.idempotentReplay) {
          broadcastRealtimeUpdate('loan:disbursed', { id, loanCode: result.loanCode });
        }

        res.json({
          disbursement: result,
          state: buildClientState(db, session),
        });
      } catch (err) {
        if (err instanceof DisbursementError) {
          res.status(err.status).json({
            error: err.message,
            code: err.code,
            ...(err.details || {}),
          });
          return;
        }
        res.status(500).json({
          error: 'Loan disbursement failed and all balances were rolled back.',
          code: 'DISBURSEMENT_FAILED',
        });
      }
    }
  );

  app.post(
    '/api/loans/:id/transfer',
    requireAuth,
    requireRole('lender', 'admin'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const id = Number(req.params.id);
      const requestedTransfer = Math.round(Number(req.body?.amount));

      const r = db.lr.find((x) => x.id === id);
      if (!r || r.st !== 'approved') {
        res.status(404).json({ error: 'Approved loan awaiting transfer was not found' });
        return;
      }
      if (session.role === 'lender' && r.approvedByUserId && r.approvedByUserId !== session.userId) {
        res.status(403).json({
          error: `Only ${r.lenderName || 'the approving lender'} can transfer funds for this loan.`,
        });
        return;
      }

      const transferAmt = Number.isFinite(requestedTransfer) && requestedTransfer > 0 ? requestedTransfer : r.amt;
      if (transferAmt < 50) {
        res.status(400).json({ error: 'Transfer amount must be at least KSh 50' });
        return;
      }

      const lendersDb = getLendersDb();
      const lenderUser =
        session.role === 'lender'
          ? lendersDb.users.find((u) => u.id === session.userId)
          : lendersDb.users.find((u) => u.id === r.approvedByUserId) || lendersDb.users[0];

      if (!lenderUser || lenderUser.wallet < transferAmt) {
        res.status(400).json({
          error: `Insufficient lender wallet balance (${K(transferAmt)} required). Deposit funds via M-Pesa first.`,
        });
        return;
      }

      const membersDb = getMembersDb();
      const memberUser =
        (r.userId ? membersDb.users.find((u) => u.id === r.userId) : undefined) ||
        findUserByMemberName(r.by) ||
        membersDb.users[0];

      lenderUser.wallet -= transferAmt;
      saveRoleDb('lender');

      const commission = Math.round(transferAmt * 0.05);
      const net = transferAmt - commission;
      db.rev += commission;
      db.fee = (db.fee || 0) + commission;

      if (memberUser) {
        memberUser.wallet += net;
        memberUser.loanCredit = (memberUser.loanCredit || 0) + net;
        saveRoleDb('member');
      }

      r.st = 'transferred';
      r.disbursedAmt = transferAmt;
      r.commissionAmt = commission;
      r.netAmt = net;
      r.transferredAt = new Date().toLocaleString('en-KE', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });

      recordAdminRevenue(db, {
        category: 'loan_commission',
        amount: commission,
        sourceUser: `${r.by} (${r.memberCode || memberUser?.memberCode || 'BUY-M'})`,
        description: `5% Loan Commission on ${K(transferAmt)} transferred by ${lenderUser.name}`,
      });

      db.tx.unshift(
        {
          userId: memberUser?.id,
          t: `Loan Transfer from ${lenderUser.name} (${K(transferAmt)} less 5% fee ${K(commission)})`,
          a: net,
          d: 'Just now',
          k: 'l',
          r: 'member',
        },
        {
          userId: lenderUser.id,
          t: `Loan Transfer to ${r.by} (${r.memberCode || 'Member'})`,
          a: -transferAmt,
          d: 'Just now',
          k: 'l',
          r: 'lender',
        }
      );

      pushPrivateNote(db, {
        r: 'member',
        userId: memberUser?.id,
        category: 'loan',
        t: `${K(net)} transferred by ${lenderUser.name} into your Member Wallet (${K(commission)} 5% fee deducted once). Repayment follows your agreed off-platform terms.`,
      });
      pushPrivateNote(db, {
        r: 'lender',
        userId: lenderUser.id,
        category: 'loan',
        t: `Transferred ${K(transferAmt)} to ${r.by}'s wallet. Click "Loan Disbursed" with completion date to lock against double disbursement.`,
      });
      pushPrivateNote(db, {
        r: 'admin',
        userId: 'usr-admin',
        category: 'payment',
        t: `5% Loan Commission: ${K(commission)} credited to Admin wallet from ${K(transferAmt)} loan transferred by ${lenderUser.name} to ${r.by}.`,
      });

      saveDb();
      broadcastRealtimeUpdate('loan:transferred', { id: r.id });
      res.json({ state: buildClientState(db, session) });
    }
  );

  app.post(
    '/api/loans/:id/disburse',
    requireAuth,
    requireRole('lender', 'admin'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const id = Number(req.params.id);

      const r = db.lr.find((x) => x.id === id);
      if (!r || r.st !== 'transferred') {
        res.status(404).json({ error: 'Transferred loan ready to mark disbursed was not found' });
        return;
      }
      if (session.role === 'lender' && r.approvedByUserId && r.approvedByUserId !== session.userId) {
        res.status(403).json({
          error: `Only ${r.lenderName || 'the approving lender'} can finalize disbursement.`,
        });
        return;
      }

      const todayIso = new Date().toISOString().slice(0, 10);
      const defaultCompletionIso = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 10);
      const disbursedDate =
        typeof req.body?.disbursedDate === 'string' && req.body.disbursedDate.trim()
          ? req.body.disbursedDate.trim()
          : todayIso;
      const completionDate =
        typeof req.body?.completionDate === 'string' && req.body.completionDate.trim()
          ? req.body.completionDate.trim()
          : defaultCompletionIso;

      const amt = r.disbursedAmt || r.amt;
      const commission = r.commissionAmt ?? Math.round(amt * 0.05);
      const net = r.netAmt ?? amt - commission;

      r.st = 'disbursed';
      r.disbursedDate = disbursedDate;
      r.completionDate = completionDate;
      db.lent += amt;

      const loanRecordId = `#LN-${String(db.loans.length + 1).padStart(3, '0')}`;
      db.loans.unshift({
        id: loanRecordId,
        requestId: r.id,
        amt,
        commissionAmt: commission,
        netAmt: net,
        st: 'Active',
        lender: r.lender || ME,
        lenderId: r.approvedByUserId || session.userId,
        lenderName: r.lenderName || session.name,
        who: r.by,
        memberCode: r.memberCode,
        phone: r.phone,
        pid: r.pid,
        gn: r.gn,
        disbursedDate,
        completionDate,
      });

      const lendersDb = getLendersDb();
      for (const lu of lendersDb.users) {
        pushPrivateNote(db, {
          r: 'lender',
          userId: lu.id,
          category: 'loan',
          t: `Loan Disbursed Notice: ${r.by} (${r.memberCode || 'Member'}) loan of ${K(amt)} was disbursed on ${disbursedDate} by ${r.lenderName || session.name} (Completes: ${completionDate}).`,
        });
      }

      const membersDb = getMembersDb();
      const targetMember =
        (r.userId ? membersDb.users.find((u) => u.id === r.userId) : undefined) ||
        findUserByMemberName(r.by);
      pushPrivateNote(db, {
        r: 'member',
        userId: targetMember?.id,
        category: 'loan',
        t: `Loan ${loanRecordId} of ${K(amt)} marked disbursed on ${disbursedDate}. Agreed completion date: ${completionDate}.`,
      });

      saveDb();
      broadcastRealtimeUpdate('loan:disbursed', { id: r.id });
      res.json({ state: buildClientState(db, session) });
    }
  );

  app.post(
    '/api/loans/:loanId/complete',
    requireAuth,
    requireRole('lender', 'admin'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const loanId = decodeURIComponent(req.params.loanId);
      const loan = db.loans.find((l) => l.id === loanId);
      if (!loan) {
        res.status(404).json({ error: 'Loan record not found' });
        return;
      }
      if (
        session.role === 'lender' &&
        loan.lenderId &&
        loan.lenderId !== session.userId &&
        loan.lenderName !== session.name
      ) {
        res.status(403).json({ error: 'Only the originating lender can mark this loan repaid' });
        return;
      }
      loan.st = 'Paid';
      saveDb();
      broadcastRealtimeUpdate('loan:completed', { loanId });
      res.json({ state: buildClientState(db, session) });
    }
  );

  // ---------- MERCHANT SUBSCRIPTION ----------

  app.post(
    '/api/merchant/subscribe',
    requireAuth,
    requireRole('merchant'),
    (req: AuthedRequest, res) => {
      const db = getDb();
      const session = req.session!;
      const planIndex = Number(req.body?.planIndex);
      const plan = PL[planIndex];
      if (!plan) {
        res.status(400).json({ error: 'Invalid plan' });
        return;
      }

      const merchantsDb = getMerchantsDb();
      const merchantUser = merchantsDb.users.find((u) => u.id === session.userId);
      if (!merchantUser || merchantUser.wallet < plan.price) {
        res.status(400).json({ error: 'Insufficient wallet balance - deposit first' });
        return;
      }

      merchantUser.wallet -= plan.price;
      const ts = Date.now() + plan.days * 864e5;
      const nextPlan = {
        ...plan,
        active: true,
        ts,
        exp: new Date(ts).toLocaleDateString(),
      };
      merchantUser.plan = nextPlan;
      saveRoleDb('merchant');

      db.rev += plan.price;
      db.subRev = (db.subRev || 0) + plan.price;
      recordAdminRevenue(db, {
        category: 'subscription',
        amount: plan.price,
        sourceUser: session.merchantName || session.name,
        description: `${plan.n} (${plan.term}) Merchant Subscription`,
      });
      if (merchantUser.id === 'usr-merchant-demo') {
        db.plan = nextPlan;
      }
      db.tx.unshift({
        userId: session.userId,
        t: `${plan.n} ${plan.term} subscription`,
        a: -plan.price,
        d: 'Just now',
        k: 'p',
        r: 'merchant',
      });

      pushPrivateNote(db, {
        r: 'merchant',
        userId: session.userId,
        category: 'payment',
        t: `Subscription payment confirmed: ${K(plan.price)} paid from wallet for ${plan.n} (${plan.term}, active until ${nextPlan.exp}). You can now upload products!`,
      });
      pushPrivateNote(db, {
        r: 'admin',
        userId: 'usr-admin',
        category: 'payment',
        t: `Merchant ${session.merchantName || session.name} paid ${K(plan.price)} for ${plan.n} (${plan.term}) subscription.`,
      });

      saveDb();
      res.json({ state: buildClientState(db, session) });
    }
  );

  // ---------- ADMIN MODERATION & SETTINGS ----------

  app.post(
    '/api/admin/products/:id/toggle-hide',
    requireOwnerAdmin,
    (req: AuthedRequest, res) => {
      const db = getDb();
      const pid = Number(req.params.id);
      db.hidden = db.hidden.includes(pid)
        ? db.hidden.filter((x) => x !== pid)
        : [...db.hidden, pid];
      saveDb();
      res.json({ state: buildClientState(db, req.session!) });
    }
  );

  app.post(
    '/api/admin/products/:id/toggle-feature',
    requireOwnerAdmin,
    (req: AuthedRequest, res) => {
      const db = getDb();
      const pid = Number(req.params.id);
      const isNowFeatured = !db.feat.includes(pid);
      db.feat = isNowFeatured
        ? [...db.feat, pid]
        : db.feat.filter((x) => x !== pid);
      const product = db.products.find((p) => p.id === pid);
      if (product) {
        product.featured = isNowFeatured;
        if (isNowFeatured && !product.featuredUntil) {
          product.featuredUntil = Date.now() + 30 * 864e5;
        }
        if (!isNowFeatured) delete product.featuredUntil;

        const merchantUserId = findUserByMerchantName(product.m)?.id;
        if (merchantUserId) {
          pushPrivateNote(db, {
            r: 'merchant',
            userId: merchantUserId,
            category: 'moderation',
            t: `Admin moderation: "${product.n}" was ${
              isNowFeatured
                ? 'approved for ⭐ Featured Items (Paid Spotlight)'
                : 'removed from ⭐ Featured Items (Paid Spotlight)'
            }.`,
          });
        }
      }
      saveDb();
      res.json({ state: buildClientState(db, req.session!) });
    }
  );

  app.post(
    '/api/admin/products/:id/toggle-promote',
    requireOwnerAdmin,
    (req: AuthedRequest, res) => {
      const db = getDb();
      const pid = Number(req.params.id);
      db.promo = db.promo || [];
      const isNowPromoted = !db.promo.includes(pid);
      db.promo = isNowPromoted
        ? [...db.promo, pid]
        : db.promo.filter((x) => x !== pid);
      const product = db.products.find((p) => p.id === pid);
      if (product) {
        product.promoted = isNowPromoted;
        if (isNowPromoted && !product.promotedUntil) {
          product.promotedUntil = Date.now() + 30 * 864e5;
        }
        if (!isNowPromoted) delete product.promotedUntil;

        const merchantUserId = findUserByMerchantName(product.m)?.id;
        if (merchantUserId) {
          pushPrivateNote(db, {
            r: 'merchant',
            userId: merchantUserId,
            category: 'moderation',
            t: `Admin moderation: "${product.n}" was ${
              isNowPromoted
                ? 'approved for 🔥 Promotional Items (Sponsored Deals)'
                : 'removed from 🔥 Promotional Items (Sponsored Deals)'
            }.`,
          });
        }
      }
      saveDb();
      res.json({ state: buildClientState(db, req.session!) });
    }
  );

  app.delete(
    '/api/admin/products/:id',
    requireOwnerAdmin,
    (req: AuthedRequest, res) => {
      const db = getDb();
      const pid = Number(req.params.id);
      const product = db.products.find((p) => p.id === pid);
      if (product && product.g.some((g) => g.j > 0)) {
        res.status(400).json({ error: 'Has active members - hide it instead' });
        return;
      }
      db.products = db.products.filter((p) => p.id !== pid);
      saveDb();
      res.json({ state: buildClientState(db, req.session!) });
    }
  );

  app.post(
    '/api/admin/merchants/toggle-suspend',
    requireOwnerAdmin,
    (req: AuthedRequest, res) => {
      const db = getDb();
      const merchant = typeof req.body?.merchant === 'string' ? req.body.merchant : '';
      if (!merchant) {
        res.status(400).json({ error: 'Merchant name required' });
        return;
      }
      db.sus = db.sus.includes(merchant)
        ? db.sus.filter((x) => x !== merchant)
        : [...db.sus, merchant];
      saveDb();
      invalidateTickerCache();
      broadcastRealtimeUpdate('ticker_updated');
      res.json({ state: buildClientState(db, req.session!) });
    }
  );

  app.post(
    '/api/admin/plan/toggle',
    requireOwnerAdmin,
    (req: AuthedRequest, res) => {
      const db = getDb();
      const merchantTarget = typeof req.body?.merchant === 'string' ? req.body.merchant.trim() : '';
      const merchantsDb = getMerchantsDb();
      const targetUser = merchantTarget
        ? merchantsDb.users.find(
            (u) => (u.merchantName || u.name).toLowerCase() === merchantTarget.toLowerCase()
          )
        : merchantsDb.users.find((u) => u.id === 'usr-merchant-demo') || merchantsDb.users[0];

      if (targetUser) {
        const currentPlan = getMerchantPlan(targetUser, db);
        const nextActive = !currentPlan.active;
        targetUser.plan = {
          ...currentPlan,
          active: nextActive,
          ts: nextActive ? Date.now() + (currentPlan.days || 30) * 864e5 : undefined,
          exp: nextActive
            ? new Date(Date.now() + (currentPlan.days || 30) * 864e5).toLocaleDateString()
            : 'Paused by Admin',
        };
        saveRoleDb('merchant');
        if (targetUser.id === 'usr-merchant-demo') {
          db.plan = targetUser.plan;
        }
        pushPrivateNote(db, {
          r: 'merchant',
          userId: targetUser.id,
          category: 'moderation',
          t: `Admin updated your merchant subscription status to ${nextActive ? 'Active' : 'Paused'}.`,
        });
      } else {
        db.plan.active = !db.plan.active;
      }

      saveDb();
      res.json({ state: buildClientState(db, req.session!) });
    }
  );

  app.put(
    '/api/admin/settings',
    requireOwnerAdmin,
    (req: AuthedRequest, res) => {
      const db = getDb();
      const till = typeof req.body?.till === 'string' ? req.body.till.trim() : '';
      const banner = typeof req.body?.banner === 'string' ? req.body.banner.trim() : '';
      if (till) db.till = till;
      if (banner) db.banner = banner;
      saveDb();
      res.json({ state: buildClientState(db, req.session!) });
    }
  );

  // Annually reusable campaign date configuration (Black Friday & Cyber Monday) + Gift Catalog
  app.put(
    '/api/admin/campaigns',
    requireOwnerAdmin,
    (req: AuthedRequest, res) => {
      const db = getDb();
      const current = db.campaignSettings || DEFAULT_CAMPAIGN_SETTINGS;
      const bodySettings = req.body?.campaignSettings as Partial<CampaignSettings> | undefined;

      if (bodySettings) {
        const validateWindow = (
          incoming: CampaignSettings['blackFriday'] | undefined,
          fallback: CampaignSettings['blackFriday'],
          name: string
        ): { error?: string; value?: CampaignSettings['blackFriday'] } => {
          if (!incoming) return { value: fallback };
          const start = (incoming.startMonthDay || '').trim();
          const end = (incoming.endMonthDay || '').trim();
          if (!isValidMonthDay(start) || !isValidMonthDay(end)) {
            return { error: `${name} dates must use MM-DD format (e.g., 11-24 and 11-30).` };
          }
          const label = (incoming.label || fallback.label).trim().slice(0, 40) || fallback.label;
          return {
            value: {
              enabled: Boolean(incoming.enabled),
              label,
              startMonthDay: start,
              endMonthDay: end,
            },
          };
        };

        const bf = validateWindow(bodySettings.blackFriday, current.blackFriday, 'Black Friday');
        if (bf.error) {
          res.status(400).json({ error: bf.error });
          return;
        }
        const cm = validateWindow(bodySettings.cyberMonday, current.cyberMonday, 'Cyber Monday');
        if (cm.error) {
          res.status(400).json({ error: cm.error });
          return;
        }
        db.campaignSettings = {
          blackFriday: bf.value!,
          cyberMonday: cm.value!,
        };
      }

      if (Array.isArray(req.body?.giftCatalog)) {
        const normalizedCatalog: GiftCatalogItem[] = [];
        for (const rawItem of req.body.giftCatalog as GiftCatalogItem[]) {
          const gName = typeof rawItem?.name === 'string' ? rawItem.name.trim() : '';
          if (gName.length < 2 || gName.length > 80) {
            res.status(400).json({ error: 'Each catalog gift name must be 2–80 characters.' });
            return;
          }
          const rawId =
            typeof rawItem?.id === 'string' && rawItem.id.trim()
              ? rawItem.id.trim().replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48)
              : `gift-${crypto.randomUUID().slice(0, 8)}`;
          const rawImg = typeof rawItem?.imageUrl === 'string' ? rawItem.imageUrl.trim() : '';
          normalizedCatalog.push({
            id: rawId,
            name: gName,
            imageUrl: rawImg.startsWith('/uploads/') ? rawImg : null,
            active: rawItem.active !== false,
          });
        }
        db.giftCatalog = normalizedCatalog;
      }

      saveDb();
      invalidateTickerCache();
      broadcastRealtimeUpdate('campaigns_updated');
      broadcastRealtimeUpdate('ticker_updated');
      res.json({ state: buildClientState(db, req.session!) });
    }
  );

  // ---------- ADMIN PROMOTIONS TICKER MANAGEMENT ----------

  app.get(
    '/api/admin/ticker',
    requireOwnerAdmin,
    (req: AuthedRequest, res) => {
      const db = getDb();
      res.json({
        tickerSettings: db.tickerSettings || { ...DEFAULT_TICKER_SETTINGS },
        tickerItems: (db.tickerItems || []).slice().sort((a, b) => a.priority - b.priority),
        verifiedShops: getVerifiedShops(db),
        state: buildClientState(db, req.session!),
      });
    }
  );

  app.put(
    '/api/admin/ticker/settings',
    requireOwnerAdmin,
    (req: AuthedRequest, res) => {
      const db = getDb();
      const validated = validateTickerSettings(req.body);
      if (validated.error || !validated.settings) {
        res.status(400).json({ error: validated.error || 'Invalid ticker settings.' });
        return;
      }
      db.tickerSettings = validated.settings;
      saveDb();
      invalidateTickerCache();
      broadcastRealtimeUpdate('ticker_updated');
      res.json({
        tickerSettings: db.tickerSettings,
        state: buildClientState(db, req.session!),
      });
    }
  );

  app.post(
    '/api/admin/ticker/items',
    requireOwnerAdmin,
    (req: AuthedRequest, res) => {
      const db = getDb();
      db.tickerItems = db.tickerItems || [];
      const validated = validateAndNormalizeTickerItem(req.body, {
        verifiedShops: getVerifiedShops(db),
        defaultPriority: db.tickerItems.length + 1,
      });
      if (validated.error || !validated.item) {
        res.status(400).json({ error: validated.error || 'Invalid ticker item.' });
        return;
      }
      const nowIso = new Date().toISOString();
      const created = {
        ...validated.item,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      db.tickerItems.push(created);
      db.tickerItems.sort((a, b) => a.priority - b.priority);
      saveDb();
      invalidateTickerCache();
      broadcastRealtimeUpdate('ticker_updated');
      res.status(201).json({
        item: created,
        state: buildClientState(db, req.session!),
      });
    }
  );

  app.put(
    '/api/admin/ticker/items/:id',
    requireOwnerAdmin,
    (req: AuthedRequest, res) => {
      const db = getDb();
      db.tickerItems = db.tickerItems || [];
      const id = String(req.params.id || '').trim();
      const idx = db.tickerItems.findIndex((item) => item.id === id);
      if (idx === -1) {
        res.status(404).json({ error: 'Ticker item not found.' });
        return;
      }
      const existing = db.tickerItems[idx];
      const validated = validateAndNormalizeTickerItem(req.body, {
        verifiedShops: getVerifiedShops(db),
        existingId: existing.id,
        defaultPriority: existing.priority,
      });
      if (validated.error || !validated.item) {
        res.status(400).json({ error: validated.error || 'Invalid ticker item.' });
        return;
      }
      const updated = {
        ...validated.item,
        createdAt: existing.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      db.tickerItems[idx] = updated;
      db.tickerItems.sort((a, b) => a.priority - b.priority);
      saveDb();
      invalidateTickerCache();
      broadcastRealtimeUpdate('ticker_updated');
      res.json({
        item: updated,
        state: buildClientState(db, req.session!),
      });
    }
  );

  app.delete(
    '/api/admin/ticker/items/:id',
    requireOwnerAdmin,
    (req: AuthedRequest, res) => {
      const db = getDb();
      db.tickerItems = db.tickerItems || [];
      const id = String(req.params.id || '').trim();
      const before = db.tickerItems.length;
      db.tickerItems = db.tickerItems.filter((item) => item.id !== id);
      if (db.tickerItems.length === before) {
        res.status(404).json({ error: 'Ticker item not found.' });
        return;
      }
      db.tickerItems
        .sort((a, b) => a.priority - b.priority)
        .forEach((item, index) => {
          item.priority = index + 1;
        });
      saveDb();
      invalidateTickerCache();
      broadcastRealtimeUpdate('ticker_updated');
      res.json({ state: buildClientState(db, req.session!) });
    }
  );

  app.post(
    '/api/admin/ticker/reorder',
    requireOwnerAdmin,
    (req: AuthedRequest, res) => {
      const db = getDb();
      db.tickerItems = db.tickerItems || [];
      const orderedIds = Array.isArray(req.body?.orderedIds)
        ? (req.body.orderedIds as unknown[]).map((v) => String(v))
        : null;
      if (!orderedIds || orderedIds.length === 0) {
        res.status(400).json({ error: 'Provide orderedIds array to reorder ticker items.' });
        return;
      }
      const rank = new Map<string, number>();
      orderedIds.forEach((id, i) => {
        if (!rank.has(id)) rank.set(id, i + 1);
      });
      let nextTail = orderedIds.length + 1;
      db.tickerItems.forEach((item) => {
        item.priority = rank.get(item.id) ?? nextTail++;
      });
      db.tickerItems.sort((a, b) => a.priority - b.priority);
      db.tickerItems.forEach((item, idx) => {
        item.priority = idx + 1;
      });
      saveDb();
      invalidateTickerCache();
      broadcastRealtimeUpdate('ticker_updated');
      res.json({ state: buildClientState(db, req.session!) });
    }
  );

  app.post('/api/admin/change-password', requireOwnerAdmin, (req: AuthedRequest, res) => {
    const db = getDb();
    const session = req.session!;
    const currentPassword =
      typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
    const newPassword =
      typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    const repeatPassword =
      typeof req.body?.repeatPassword === 'string' ? req.body.repeatPassword : '';

    if (!currentPassword) {
      res.status(400).json({ error: 'Enter your current admin password.' });
      return;
    }

    if (
      !db.adminCredential ||
      !verifyAdminPasswordConstantTime(currentPassword, db.adminCredential, verifyPassword)
    ) {
      recordAdminSecurityAudit(db, {
        event: 'ADMIN_LOGIN_FAILURE',
        email: session.email,
        userId: session.userId,
        ip: getClientIp(req),
        detail: 'Current admin password check failed during password change',
      });
      saveDb();
      res.status(401).json({ error: 'Current admin password is incorrect.' });
      return;
    }

    if (newPassword.length < ADMIN_MIN_PASSWORD_LENGTH) {
      res.status(400).json({
        error: `New admin password must be at least ${ADMIN_MIN_PASSWORD_LENGTH} characters.`,
      });
      return;
    }

    if (newPassword !== repeatPassword) {
      res.status(400).json({ error: 'New passwords do not match.' });
      return;
    }

    if (newPassword === currentPassword) {
      res.status(400).json({ error: 'Choose a new admin password different from the current one.' });
      return;
    }

    if (
      session.email &&
      newPassword.trim().toLowerCase() === session.email.trim().toLowerCase()
    ) {
      res.status(400).json({ error: 'Admin password cannot match your email address.' });
      return;
    }

    const uniquenessConflict = validateUniqueCredentials('__admin_pw_check__', newPassword);
    if (uniquenessConflict && uniquenessConflict.field === 'password') {
      res.status(400).json({ error: uniquenessConflict.message });
      return;
    }

    db.adminCredential = {
      bcryptHash: hashAdminPasswordBcrypt(newPassword),
      updatedAt: new Date().toISOString(),
      source: 'changed',
    };

    recordAdminSecurityAudit(db, {
      event: 'ADMIN_PASSWORD_CHANGED',
      email: session.email,
      userId: session.userId,
      ip: getClientIp(req),
      detail: 'Owner changed admin password',
    });

    saveDb();
    res.json({ ok: true, state: buildClientState(db, session) });
  });

  app.get('/api/admin/audit-log', requireOwnerAdmin, (_req: AuthedRequest, res) => {
    const db = getDb();
    res.json({ auditLog: db.adminAuditLog || [] });
  });

  app.post('/api/demo/reset', requireAuth, (req: AuthedRequest, res) => {
    const db = resetDemoDb(true);
    invalidateTickerCache();
    broadcastRealtimeUpdate('ticker_updated');
    res.json({ state: buildClientState(db, req.session!) });
  });

  app.use('/api', (_req, res) => {
    sendNotFound(res);
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[server] Unhandled route error:', err);
    if (res.headersSent) return;
    res.status(500).json({
      error: {
        code: 'SERVER_ERROR',
        message: 'Unexpected server error. Please try again.',
      },
    });
  });

  // ---------- VITE DEV / PROD STATIC SERVING ----------

  const httpServer = http.createServer(app);
  const attachFrontend = options?.attachFrontend !== false;

  if (attachFrontend) {
    if (process.env.NODE_ENV !== 'production') {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: {
          middlewareMode: true,
          ws: { server: httpServer },
          hmr: process.env.DISABLE_HMR === 'true' ? false : {},
        },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } else {
      const distDir = path.resolve(process.cwd(), 'dist');
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.resolve(distDir, 'index.html'));
      });
    }
  }

  return { app, httpServer };
}

async function startServer() {
  const { httpServer } = await createBuyollApp({ attachFrontend: true });
  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Buyoll server running on http://0.0.0.0:${PORT}`);
  });
}

const entryFile = process.argv[1] ? path.resolve(process.argv[1]) : '';
const currentFile = fileURLToPath(import.meta.url);
if (entryFile === currentFile) {
  void startServer();
}

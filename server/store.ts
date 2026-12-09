import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_TILLS, LN, PL, defState } from '../src/utils/defaults.ts';
export { PROMO_TIERS, type PromoTierId } from '../src/utils/defaults.ts';
import type {
  AdminAuditEntry,
  AiInquiry,
  AppState,
  AuditLogEntry,
  CampaignSettings,
  CartItem,
  DeliveryDetails,
  DepositItem,
  GiftCatalogItem,
  GroupMember,
  LenderInfo,
  LoanItem,
  LoanRequest,
  MyGroupEntry,
  NotificationCategory,
  NotificationItem,
  OrderRecord,
  PendingGroupPayment,
  PendingJoinRequest,
  Plan,
  Product,
  ProductGroup,
  RevenueCategory,
  RevenueEntry,
  Role,
  TickerItem,
  TickerSettings,
  TransactionItem,
  UserSettings,
} from '../src/types/buyoll.ts';
import {
  DEFAULT_CAMPAIGN_SETTINGS,
  DEFAULT_GIFT_CATALOG,
  evaluateFreeGift,
  resolveProductCampaignPricing,
} from '../shared/promotions.ts';
import { DEFAULT_TICKER_SETTINGS } from '../shared/ticker.ts';
import {
  type AdminCredentialRecord,
  isValidEmailAddress,
  isVerifiedOwnerSession,
  normalizeEmail,
  verifyAdminPasswordConstantTime,
} from './adminAuth.ts';
import { applyAdditiveMigrations } from './migrations.ts';
import {
  BM,
  C10,
  GROUP_LETTERS,
  K,
  ME,
  creditMemberDays,
  enforceProductGroups,
  getMemberTracking,
  inst,
} from '../src/utils/format.ts';

export interface StoredUser {
  id: string;
  username: string;
  name: string;
  email?: string;
  emailVerified?: boolean;
  phone?: string;
  role: Exclude<Role, 'admin'>;
  merchantName?: string;
  lenderId?: number;
  loc?: string;
  range?: string;
  wallet: number;
  loanCredit?: number;
  memberCode?: string;
  plan?: Plan;
  salt: string;
  passwordHash: string;
  canonicalPasswordHash: string;
  createdAt: string;
}

export interface RoleDatabase<T extends StoredUser = StoredUser> {
  v: number;
  users: T[];
}

export interface StoredSession {
  jti: string;
  userId: string;
  role: Role;
  name: string;
  email?: string;
  emailVerified?: boolean;
  merchantName?: string;
  lenderId?: number;
  createdAt: number;
  adminVerifiedAt?: number;
  lastActivityAt?: number;
  exp: number;
}

export interface AuthAuditEntry {
  id: string;
  event:
    | 'SIGNUP'
    | 'LOGIN_SUCCESS'
    | 'LOGIN_FAILURE'
    | 'LOGIN_LOCKOUT'
    | 'PASSWORD_RESET'
    | 'LOGOUT'
    | 'LOGOUT_ALL';
  role: Role;
  identifier: string;
  userId?: string;
  ip?: string;
  detail?: string;
  timestamp: string;
}

export interface ServerDatabase {
  v: number;
  adminCredential: AdminCredentialRecord | null;
  revokedTokens: string[];
  sessions: Record<string, StoredSession>;
  myByUser: Record<string, MyGroupEntry[]>;
  wishlistByUser: Record<string, number[]>;
  joinRequests: Array<PendingJoinRequest & { userId?: string }>;
  moderatorVotesByGroup: Record<string, Record<string, string>>;
  plan: Plan;
  products: Product[];
  groupPayments: PendingGroupPayment[];
  deposits: DepositItem[];
  lr: LoanRequest[];
  loans: LoanItem[];
  nt: NotificationItem[];
  tx: TransactionItem[];
  lent: number;
  rev: number;
  subRev: number;
  promoRev: number;
  fee: number;
  revenueLedger: RevenueEntry[];
  auditLog: AuditLogEntry[];
  authAuditLog?: AuthAuditEntry[];
  adminAuditLog?: AdminAuditEntry[];
  idempotencyKeys: Record<
    string,
    {
      loanRequestId: number;
      loanCode: string;
      amount: number;
      commission: number;
      netAmount: number;
      disbursedAt: string;
    }
  >;
  usersCount: number;
  hidden: number[];
  feat: number[];
  promo: number[];
  sus: string[];
  till: string;
  banner: string;
  userSettings?: Record<string, UserSettings>;
  campaignSettings?: CampaignSettings;
  giftCatalog?: GiftCatalogItem[];
  orders?: OrderRecord[];
  cartByUser?: Record<string, CartItem[]>;
  deliveryProfileByUser?: Record<string, DeliveryDetails>;
  tickerItems?: TickerItem[];
  tickerSettings?: TickerSettings;
  migrationsApplied?: string[];
}

export const DATA_DIR = process.env.DATA_DIR?.trim()
  ? path.resolve(process.env.DATA_DIR.trim())
  : path.resolve(process.cwd(), 'data');
export const UPLOADS_DIR = path.resolve(DATA_DIR, 'uploads');
export const GIFT_UPLOADS_DIR = path.resolve(UPLOADS_DIR, 'gifts');
const DB_FILE = path.resolve(DATA_DIR, 'buyoll-db.json');
const MEMBERS_DB_FILE = path.resolve(DATA_DIR, 'members-db.json');
const MERCHANTS_DB_FILE = path.resolve(DATA_DIR, 'merchants-db.json');
const LENDERS_DB_FILE = path.resolve(DATA_DIR, 'lenders-db.json');

const SCRYPT_OPTS = { N: 4096, r: 8, p: 1 };

export function canonicalUsername(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  // Normalize common visual look-alike substitutions so usernames cannot look the same
  return cleaned
    .replace(/0/g, 'o')
    .replace(/[1l]/g, 'i')
    .replace(/2/g, 'z')
    .replace(/3/g, 'e')
    .replace(/4/g, 'a')
    .replace(/5/g, 's')
    .replace(/7/g, 't')
    .replace(/8/g, 'b');
}

export function canonicalPassword(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_.\-!@#$%^&*+=~`|\\/:;"'?,<>()[\]{}]+/g, '')
    .replace(/0/g, 'o')
    .replace(/[1l]/g, 'i')
    .replace(/3/g, 'e')
    .replace(/4/g, 'a')
    .replace(/5/g, 's')
    .replace(/7/g, 't');
}

export function hashPassword(password: string, existingSalt?: string): {
  salt: string;
  hash: string;
  canonicalHash: string;
} {
  const salt = existingSalt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 32, SCRYPT_OPTS).toString('hex');
  const canonicalHash = crypto
    .scryptSync(canonicalPassword(password), salt, 32, SCRYPT_OPTS)
    .toString('hex');
  return { salt, hash, canonicalHash };
}

export function verifyPassword(password: string, salt: string, expectedHash: string): boolean {
  const expectedBuf = Buffer.from(expectedHash, 'hex');
  // Support both 32-byte (N=4096) and legacy 64-byte (default N=16384) hashes seamlessly
  const derived =
    expectedBuf.length === 64
      ? crypto.scryptSync(password, salt, 64)
      : crypto.scryptSync(password, salt, 32, SCRYPT_OPTS);
  if (derived.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(derived, expectedBuf);
}

function writeJsonAtomic(filePath: string, data: unknown) {
  ensureDirs();
  const tmpFile = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpFile, filePath);
}

function createInitialMembersDb(baseWallet: number): RoleDatabase {
  const pass = hashPassword('amina!2026');
  return {
    v: 1,
    users: [
      {
        id: 'usr-member-demo',
        username: 'amina',
        name: 'Amina',
        phone: '0712345678',
        role: 'member',
        memberCode: 'BUY-M-001',
        wallet: baseWallet,
        loanCredit: 0,
        salt: pass.salt,
        passwordHash: pass.hash,
        canonicalPasswordHash: pass.canonicalHash,
        createdAt: new Date().toISOString(),
      },
    ],
  };
}

export function generateMemberCode(membersDb: RoleDatabase): string {
  const used = new Set(membersDb.users.map((u) => u.memberCode).filter(Boolean));
  let seq = membersDb.users.length + 1;
  while (used.has(`BUY-M-${String(seq).padStart(3, '0')}`)) {
    seq += 1;
  }
  return `BUY-M-${String(seq).padStart(3, '0')}`;
}

function createInitialMerchantsDb(baseMw: number): RoleDatabase {
  const pass = hashPassword('betty!2026');
  return {
    v: 1,
    users: [
      {
        id: 'usr-merchant-demo',
        username: 'bettyshop',
        name: BM,
        phone: '0712345678',
        role: 'merchant',
        merchantName: BM,
        wallet: baseMw,
        plan: { ...PL[0], active: true, exp: 'Dec 1, 2026' },
        salt: pass.salt,
        passwordHash: pass.hash,
        canonicalPasswordHash: pass.canonicalHash,
        createdAt: new Date().toISOString(),
      },
    ],
  };
}

function createInitialLendersDb(baseLw: number): RoleDatabase {
  const pass = hashPassword('mwangi!2026');
  return {
    v: 1,
    users: [
      {
        id: 'usr-lender-demo',
        username: 'mwangicredit',
        name: 'Mwangi Credit',
        phone: '0712345678',
        role: 'lender',
        lenderId: 1,
        loc: 'Nairobi',
        range: 'KSh 500 – 5,000',
        wallet: baseLw,
        salt: pass.salt,
        passwordHash: pass.hash,
        canonicalPasswordHash: pass.canonicalHash,
        createdAt: new Date().toISOString(),
      },
    ],
  };
}

function createInitialDb(
  preserveAdmin?: AdminCredentialRecord | null,
  preserveAdminAudit?: AdminAuditEntry[]
): ServerDatabase {
  const base = defState();
  return {
    v: 5,
    adminCredential: preserveAdmin ?? null,
    revokedTokens: [],
    sessions: {},
    myByUser: {},
    wishlistByUser: {},
    joinRequests: [],
    moderatorVotesByGroup: {},
    plan: base.plan,
    products: base.products.map((p) => ({
      ...p,
      till: p.till || DEFAULT_TILLS[p.m] || '542100',
      g: enforceProductGroups(p.g),
    })),
    groupPayments: [],
    deposits: base.deposits,
    lr: base.lr,
    loans: base.loans,
    nt: base.nt,
    tx: base.tx,
    lent: base.lent,
    rev: base.rev,
    subRev: base.subRev,
    promoRev: base.promoRev || 0,
    fee: base.fee,
    revenueLedger: [],
    auditLog: [],
    authAuditLog: [],
    adminAuditLog: preserveAdminAudit ?? [],
    idempotencyKeys: {},
    usersCount: base.users,
    hidden: [],
    feat: base.feat || [],
    promo: base.promo || [],
    sus: [],
    till: base.till,
    banner: base.banner,
    userSettings: {},
    campaignSettings: {
      blackFriday: { ...DEFAULT_CAMPAIGN_SETTINGS.blackFriday },
      cyberMonday: { ...DEFAULT_CAMPAIGN_SETTINGS.cyberMonday },
    },
    giftCatalog: DEFAULT_GIFT_CATALOG.map((g) => ({ ...g })),
    orders: [],
    cartByUser: {},
    deliveryProfileByUser: {},
    tickerItems: [],
    tickerSettings: { ...DEFAULT_TICKER_SETTINGS },
    migrationsApplied: [],
  };
}

let dbCache: ServerDatabase | null = null;
let membersCache: RoleDatabase | null = null;
let merchantsCache: RoleDatabase | null = null;
let lendersCache: RoleDatabase | null = null;

export function ensureDirs() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  if (!fs.existsSync(GIFT_UPLOADS_DIR)) fs.mkdirSync(GIFT_UPLOADS_DIR, { recursive: true });
}

function loadRoleDb(
  filePath: string,
  expectedRole: Exclude<Role, 'admin'>,
  fallbackFactory: () => RoleDatabase
): RoleDatabase {
  ensureDirs();
  if (fs.existsSync(filePath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<RoleDatabase>;
      if (raw && Array.isArray(raw.users)) {
        const cleaned = raw.users.map((u, idx) => ({
          ...u,
          role: expectedRole,
          username: u.username || u.name.toLowerCase().replace(/[^a-z0-9]/g, ''),
          canonicalPasswordHash: u.canonicalPasswordHash || u.passwordHash,
          memberCode:
            expectedRole === 'member'
              ? u.memberCode || `BUY-M-${String(idx + 1).padStart(3, '0')}`
              : u.memberCode,
          loanCredit: expectedRole === 'member' ? (u.loanCredit ?? 0) : u.loanCredit,
        }));
        return { v: 1, users: cleaned };
      }
    } catch {
      // recreate below
    }
  }
  const initial = fallbackFactory();
  writeJsonAtomic(filePath, initial);
  return initial;
}

export function getMembersDb(): RoleDatabase {
  if (membersCache) return membersCache;
  const base = defState();
  membersCache = loadRoleDb(MEMBERS_DB_FILE, 'member', () => createInitialMembersDb(base.wallet));
  return membersCache;
}

export function getMerchantsDb(): RoleDatabase {
  if (merchantsCache) return merchantsCache;
  const base = defState();
  merchantsCache = loadRoleDb(MERCHANTS_DB_FILE, 'merchant', () => createInitialMerchantsDb(base.mw));
  return merchantsCache;
}

export function getLendersDb(): RoleDatabase {
  if (lendersCache) return lendersCache;
  const base = defState();
  lendersCache = loadRoleDb(LENDERS_DB_FILE, 'lender', () => createInitialLendersDb(base.lw));
  return lendersCache;
}

export function getRoleDb(role: Exclude<Role, 'admin'>): RoleDatabase {
  if (role === 'member') return getMembersDb();
  if (role === 'merchant') return getMerchantsDb();
  return getLendersDb();
}

export function saveRoleDb(role: Exclude<Role, 'admin'>) {
  if (role === 'member' && membersCache) writeJsonAtomic(MEMBERS_DB_FILE, membersCache);
  if (role === 'merchant' && merchantsCache) writeJsonAtomic(MERCHANTS_DB_FILE, merchantsCache);
  if (role === 'lender' && lendersCache) writeJsonAtomic(LENDERS_DB_FILE, lendersCache);
}

export function getAllUsersAcrossDatabases(): StoredUser[] {
  return [
    ...getMembersDb().users,
    ...getMerchantsDb().users,
    ...getLendersDb().users,
  ];
}

export function findUserById(userId: string): StoredUser | undefined {
  return getAllUsersAcrossDatabases().find((u) => u.id === userId);
}

export function findUserByMemberName(nameOrUsername: string): StoredUser | undefined {
  const target = nameOrUsername.trim().toLowerCase();
  return getMembersDb().users.find(
    (u) => u.name.toLowerCase() === target || u.username.toLowerCase() === target
  );
}

export function findUserByMerchantName(merchantName: string): StoredUser | undefined {
  const target = merchantName.trim().toLowerCase();
  return getMerchantsDb().users.find(
    (u) =>
      (u.merchantName && u.merchantName.toLowerCase() === target) ||
      u.name.toLowerCase() === target ||
      u.username.toLowerCase() === target
  );
}

export function findUserByLenderId(lenderId: number): StoredUser | undefined {
  return getLendersDb().users.find((u) => (u.lenderId || 1) === lenderId);
}

export function pushPrivateNote(
  db: ServerDatabase,
  note: { r: Role; userId?: string; t: string; category?: NotificationCategory }
) {
  db.nt.unshift({
    id: `nt-${crypto.randomUUID()}`,
    r: note.r,
    userId: note.userId,
    t: note.t,
    s: 0,
    category: note.category || 'system',
    createdAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
  });
}

export function recordAdminRevenue(
  db: ServerDatabase,
  entry: {
    category: RevenueCategory;
    source?: string;
    loanCode?: string;
    borrowerName?: string;
    amount: number;
    sourceUser: string;
    description: string;
  }
) {
  db.revenueLedger = db.revenueLedger || [];
  const now = new Date();
  db.revenueLedger.unshift({
    id: `rev-${crypto.randomUUID()}`,
    category: entry.category,
    source: entry.source,
    loanCode: entry.loanCode,
    borrowerName: entry.borrowerName,
    amount: entry.amount,
    sourceUser: entry.sourceUser,
    description: entry.description,
    timestamp: now.getTime(),
    dateLabel: now.toISOString().slice(0, 10),
  });
}

export function recordAuthAudit(
  db: ServerDatabase,
  entry: Omit<AuthAuditEntry, 'id' | 'timestamp'>
) {
  db.authAuditLog = db.authAuditLog || [];
  db.authAuditLog.unshift({
    id: `auth-${crypto.randomUUID()}`,
    ...entry,
    timestamp: new Date().toISOString(),
  });
  if (db.authAuditLog.length > 500) {
    db.authAuditLog = db.authAuditLog.slice(0, 500);
  }
}

export function getPrivateNotificationsForSession(
  db: ServerDatabase,
  session: { userId: string; role: Role; email?: string; emailVerified?: boolean }
): NotificationItem[] {
  const isEffectiveAdmin =
    session.role === 'admin' && isVerifiedOwnerSession(session, findUserById(session.userId));
  return db.nt
    .filter((n) => {
      if (isEffectiveAdmin) {
        return (
          n.r === 'admin' &&
          (!n.userId || n.userId === 'usr-admin' || n.userId === session.userId)
        );
      }
      if (session.role === 'admin') return false;
      return n.userId === session.userId;
    })
    .map(({ userId: _uid, ...clean }) => clean);
}

export function getUserSettings(db: ServerDatabase, userId: string): UserSettings {
  const existing = db.userSettings?.[userId];
  return {
    privateAlerts: existing ? Boolean(existing.privateAlerts) : true,
    groupReminders: existing ? Boolean(existing.groupReminders) : true,
    updatedAt: existing?.updatedAt,
  };
}

export function getGroupModerator(
  g: ProductGroup
): (GroupMember & { userId?: string }) | undefined {
  return (g.r.find((m) => m.mod) || g.r[0]) as (GroupMember & { userId?: string }) | undefined;
}

export function isGroupModerator(
  g: ProductGroup,
  session: { userId: string; role: Role; name: string; email?: string; emailVerified?: boolean }
): boolean {
  if (session.role === 'admin') {
    return isVerifiedOwnerSession(session, findUserById(session.userId));
  }
  if (session.role !== 'member') return false;
  const mod = getGroupModerator(g);
  if (!mod) return false;
  return mod.userId ? mod.userId === session.userId : mod.n === session.name;
}

export function canViewProductInsights(
  product: Product,
  session?: {
    userId: string;
    role: Role;
    name: string;
    merchantName?: string;
    email?: string;
    emailVerified?: boolean;
  }
): boolean {
  if (!session) return false;
  if (session.role === 'admin') {
    return isVerifiedOwnerSession(session, findUserById(session.userId));
  }
  if (session.role === 'merchant') {
    const ownerName = session.merchantName || session.name;
    return product.m === ownerName;
  }
  return false;
}

export function getScopedAiHistory(
  product: Product,
  session?: {
    userId: string;
    role: Role;
    name: string;
    merchantName?: string;
    email?: string;
    emailVerified?: boolean;
  }
): AiInquiry[] {
  const all = product.aiInquiries || [];
  if (canViewProductInsights(product, session)) {
    return all;
  }
  if (!session) return [];
  return all.filter((item) => item.userId === session.userId);
}

export const AUTH_USERNAME_REGEX = /^(?:[a-zA-Z0-9._-]{3,40}|[^\s@]+@[^\s@]+\.[^\s@]+)$/;
export const AUTH_STANDARD_USERNAME_REGEX = /^[a-zA-Z0-9._-]+$/;
export const AUTH_MIN_USERNAME = 3;
export const AUTH_MAX_USERNAME = 80;
export const AUTH_MIN_PASSWORD = 4;

export function isValidUsernameOrEmail(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length < AUTH_MIN_USERNAME || trimmed.length > AUTH_MAX_USERNAME) return false;
  if (isValidEmailAddress(trimmed)) return true;
  return (
    trimmed.length <= 40 &&
    AUTH_STANDARD_USERNAME_REGEX.test(trimmed) &&
    /[a-zA-Z0-9]/.test(trimmed)
  );
}

export function checkUsernameAvailability(username: string): {
  available: boolean;
  reason?: string;
} {
  const trimmedUser = username.trim();
  const lowerUser = trimmedUser.toLowerCase();
  const canonUser = canonicalUsername(trimmedUser);

  if (trimmedUser.length < AUTH_MIN_USERNAME || trimmedUser.length > AUTH_MAX_USERNAME) {
    return {
      available: false,
      reason: `Username or email must be between ${AUTH_MIN_USERNAME} and ${AUTH_MAX_USERNAME} characters.`,
    };
  }
  if (!isValidUsernameOrEmail(trimmedUser) || canonUser.length < AUTH_MIN_USERNAME) {
    return {
      available: false,
      reason: 'Use a valid email address or letters, numbers, and . _ - only (min 3 characters).',
    };
  }
  if (['admin', 'administrator', 'root'].includes(canonUser)) {
    return {
      available: false,
      reason: 'This username is reserved. Please choose another.',
    };
  }
  const allUsers = getAllUsersAcrossDatabases();
  for (const u of allUsers) {
    if (
      u.username.toLowerCase() === lowerUser ||
      canonicalUsername(u.username) === canonUser ||
      u.name.toLowerCase() === lowerUser ||
      canonicalUsername(u.name) === canonUser ||
      (u.email && normalizeEmail(u.email) === lowerUser)
    ) {
      return {
        available: false,
        reason: 'This username is already taken or too similar to an existing account.',
      };
    }
  }
  return { available: true };
}

/**
 * Enforces global uniqueness across Members, Merchants, Lenders, and Admin:
 * - No two users may have the same or visually similar username/email.
 * - No two users may have the same or visually similar password.
 */
export function validateUniqueCredentials(username: string, password: string): {
  field: 'username' | 'password';
  code: string;
  message: string;
} | null {
  const trimmedUser = username.trim();
  const lowerUser = trimmedUser.toLowerCase();
  const canonUser = canonicalUsername(trimmedUser);
  const canonPass = canonicalPassword(password);

  if (trimmedUser.length < AUTH_MIN_USERNAME || trimmedUser.length > AUTH_MAX_USERNAME) {
    return {
      field: 'username',
      code: 'USERNAME_INVALID',
      message: `Username or email must be between ${AUTH_MIN_USERNAME} and ${AUTH_MAX_USERNAME} characters.`,
    };
  }
  if (!isValidUsernameOrEmail(trimmedUser) || canonUser.length < AUTH_MIN_USERNAME) {
    return {
      field: 'username',
      code: 'USERNAME_INVALID',
      message: 'Use a valid email address or letters, numbers, and . _ - only (min 3 characters).',
    };
  }
  if (canonPass.length < 3) {
    return {
      field: 'password',
      code: 'PASSWORD_INVALID',
      message: 'Password must contain at least 3 letters or numbers.',
    };
  }
  if (canonUser === canonPass || lowerUser === password.trim().toLowerCase()) {
    return {
      field: 'password',
      code: 'PASSWORD_SAME_AS_USERNAME',
      message: 'Username and password cannot be the same. Please choose a different password.',
    };
  }

  const allUsers = getAllUsersAcrossDatabases();

  for (const u of allUsers) {
    if (
      u.username.toLowerCase() === lowerUser ||
      canonicalUsername(u.username) === canonUser ||
      u.name.toLowerCase() === lowerUser ||
      canonicalUsername(u.name) === canonUser ||
      (u.email && normalizeEmail(u.email) === lowerUser)
    ) {
      return {
        field: 'username',
        code: 'USERNAME_TAKEN',
        message: 'This username is already taken or looks too similar to an existing user. Please choose another.',
      };
    }
  }

  if (['admin', 'administrator', 'root'].includes(canonUser)) {
    return {
      field: 'username',
      code: 'USERNAME_RESERVED',
      message: 'This username is reserved. Please choose a different username.',
    };
  }

  for (const u of allUsers) {
    if (
      verifyPassword(password, u.salt, u.passwordHash) ||
      verifyPassword(canonPass, u.salt, u.canonicalPasswordHash)
    ) {
      return {
        field: 'password',
        code: 'PASSWORD_IN_USE',
        message: 'This password is already used or looks too similar to another user\'s password. Please choose a different password.',
      };
    }
  }

  const db = getDb();
  if (db.adminCredential) {
    if (
      verifyAdminPasswordConstantTime(password, db.adminCredential, verifyPassword) ||
      (db.adminCredential.salt &&
        db.adminCredential.canonicalHash &&
        verifyPassword(canonPass, db.adminCredential.salt, db.adminCredential.canonicalHash))
    ) {
      return {
        field: 'password',
        code: 'PASSWORD_IN_USE',
        message: 'This password is already in use on the platform. Please choose a different password.',
      };
    }
  }

  return null;
}

export function validatePasswordReset(targetUser: StoredUser, newPassword: string): string | null {
  const lowerUser = targetUser.username.trim().toLowerCase();
  const canonUser = canonicalUsername(targetUser.username);
  const canonPass = canonicalPassword(newPassword);

  if (canonPass.length < 3) {
    return 'Password must contain at least 3 letters or numbers.';
  }
  if (canonUser === canonPass || lowerUser === newPassword.trim().toLowerCase()) {
    return 'Your new password cannot be the same as your username. Please choose a different password.';
  }

  if (
    verifyPassword(newPassword, targetUser.salt, targetUser.passwordHash) ||
    verifyPassword(canonPass, targetUser.salt, targetUser.canonicalPasswordHash)
  ) {
    return 'Please choose a new password that is different from your current password.';
  }

  const allUsers = getAllUsersAcrossDatabases();
  for (const u of allUsers) {
    if (u.id === targetUser.id) continue;
    if (
      verifyPassword(newPassword, u.salt, u.passwordHash) ||
      verifyPassword(canonPass, u.salt, u.canonicalPasswordHash)
    ) {
      return 'This password is already used or looks too similar to another user\'s password. Please choose a different password.';
    }
  }

  const db = getDb();
  if (db.adminCredential) {
    if (
      verifyAdminPasswordConstantTime(newPassword, db.adminCredential, verifyPassword) ||
      (db.adminCredential.salt &&
        db.adminCredential.canonicalHash &&
        verifyPassword(canonPass, db.adminCredential.salt, db.adminCredential.canonicalHash))
    ) {
      return 'This password is already in use on the platform. Please choose a different password.';
    }
  }

  return null;
}

export function getDb(): ServerDatabase {
  if (dbCache) return dbCache;
  ensureDirs();
  // Ensure separate role databases are initialized on startup
  getMembersDb();
  getMerchantsDb();
  getLendersDb();

  if (fs.existsSync(DB_FILE)) {
    try {
      const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) as Partial<ServerDatabase>;
      if (raw && raw.v === 5 && Array.isArray(raw.products)) {
        const normalizedProducts = raw.products.map((p) => ({
          ...p,
          till: p.till || DEFAULT_TILLS[p.m] || '542100',
          g: enforceProductGroups(p.g || []),
        }));
        dbCache = {
          ...createInitialDb(raw.adminCredential),
          ...raw,
          products: normalizedProducts,
          sessions: raw.sessions || {},
          auditLog: raw.auditLog || [],
          authAuditLog: raw.authAuditLog || [],
          adminAuditLog: raw.adminAuditLog || [],
          idempotencyKeys: raw.idempotencyKeys || {},
          revokedTokens: (raw.revokedTokens || []).slice(-500),
          userSettings: raw.userSettings || {},
        };
        const { appliedNow } = applyAdditiveMigrations(dbCache);
        if (appliedNow.length > 0) {
          saveDb();
        }
        return dbCache;
      }
    } catch {
      // fall through to recreate clean db
    }
  }
  dbCache = createInitialDb();
  applyAdditiveMigrations(dbCache);
  saveDb();
  return dbCache;
}

export function saveDb() {
  if (!dbCache) return;
  writeJsonAtomic(DB_FILE, dbCache);
}

export function saveSessionRecord(session: StoredSession) {
  const db = getDb();
  db.sessions = db.sessions || {};
  const now = Date.now();
  for (const [key, val] of Object.entries(db.sessions)) {
    if (!val || val.exp < now) {
      delete db.sessions[key];
    }
  }
  db.sessions[session.jti] = session;
  saveDb();
}

export function getSessionRecord(jti: string): StoredSession | undefined {
  const db = getDb();
  const entry = db.sessions?.[jti];
  if (!entry) return undefined;
  if (entry.exp < Date.now()) {
    delete db.sessions[jti];
    saveDb();
    return undefined;
  }
  return entry;
}

export function deleteSessionRecord(jti: string) {
  const db = getDb();
  if (db.sessions && db.sessions[jti]) {
    delete db.sessions[jti];
  }
  if (!db.revokedTokens.includes(jti)) {
    db.revokedTokens.push(jti);
  }
  if (db.revokedTokens.length > 500) {
    db.revokedTokens = db.revokedTokens.slice(-500);
  }
  saveDb();
}

export function deleteAllUserSessions(userId: string): number {
  const db = getDb();
  db.sessions = db.sessions || {};
  let removed = 0;
  for (const [jti, sess] of Object.entries(db.sessions)) {
    if (sess && sess.userId === userId) {
      delete db.sessions[jti];
      if (!db.revokedTokens.includes(jti)) {
        db.revokedTokens.push(jti);
      }
      removed += 1;
    }
  }
  if (db.revokedTokens.length > 500) {
    db.revokedTokens = db.revokedTokens.slice(-500);
  }
  if (removed > 0) {
    saveDb();
  }
  return removed;
}

export function resetDemoDb(keepAdmin = true) {
  const current = getDb();
  const savedAdmin = keepAdmin ? current.adminCredential : null;
  const savedAdminAudit = keepAdmin ? current.adminAuditLog || [] : [];
  const base = defState();
  dbCache = createInitialDb(savedAdmin, savedAdminAudit);
  membersCache = createInitialMembersDb(base.wallet);
  merchantsCache = createInitialMerchantsDb(base.mw);
  lendersCache = createInitialLendersDb(base.lw);
  saveDb();
  saveRoleDb('member');
  saveRoleDb('merchant');
  saveRoleDb('lender');
  return dbCache;
}

export function advanceGroupRotations(
  g: ProductGroup,
  productName: string,
  merchantName: string,
  pushNote: (r: Role, t: string, userId?: string) => void
): ProductGroup {
  if (g.done || g.r.length < g.c) return g;
  let rot = g.rot;
  let done = Boolean(g.done);
  const merchantUserId = findUserByMerchantName(merchantName)?.id;

  while (!done && g.r.every((m) => getMemberTracking(m, g.c).totalPaid >= rot * 10)) {
    const receiver = g.r[rot - 1] as (GroupMember & { userId?: string }) | undefined;
    if (receiver) {
      const receiverUserId = receiver.userId || findUserByMemberName(receiver.n)?.id;
      pushNote(
        'merchant',
        `Deliver ${productName} to ${receiver.n} (Group ${g.n} Round ${rot})`,
        merchantUserId
      );
      pushNote(
        'member',
        `🎁 Round ${rot} complete! ${receiver.n}'s ${productName} is ready for delivery!`,
        receiverUserId
      );
    }
    if (rot >= g.c) {
      done = true;
    } else {
      rot += 1;
    }
  }

  return { ...g, rot, done };
}

function buildAllLendersList(): LenderInfo[] {
  const dbLenders = getLendersDb().users;
  const extras: LenderInfo[] = dbLenders
    .filter((u) => (u.lenderId || 1) > 3)
    .map((u) => ({
      id: u.lenderId!,
      n: u.name,
      loc: u.loc || 'Nairobi',
      range: u.range || 'KSh 500 – 10,000',
    }));
  return [...LN, ...extras];
}

export function isPlanCurrentlyActive(plan: Plan | undefined | null): boolean {
  if (!plan || !plan.active) return false;
  if (plan.ts && plan.ts < Date.now()) return false;
  return true;
}

export function getMerchantPlan(
  merchantUser: StoredUser | undefined,
  db: ServerDatabase
): Plan {
  if (merchantUser?.plan) return merchantUser.plan;
  if (merchantUser?.id === 'usr-merchant-demo') return db.plan;
  return {
    ...PL[0],
    active: false,
    exp: 'Not subscribed',
  };
}

export function buildClientState(
  db: ServerDatabase,
  session: {
    userId: string;
    role: Role;
    name: string;
    merchantName?: string;
    lenderId?: number;
    email?: string;
    emailVerified?: boolean;
  }
): AppState {
  const membersDb = getMembersDb();
  const merchantsDb = getMerchantsDb();
  const lendersDb = getLendersDb();

  const currentMember = membersDb.users.find((u) => u.id === session.userId);
  const currentMerchant = merchantsDb.users.find((u) => u.id === session.userId);
  const currentLender = lendersDb.users.find((u) => u.id === session.userId);
  const currentUserRecord = currentMember || currentMerchant || currentLender || findUserById(session.userId);

  const isAdminOwner = isVerifiedOwnerSession(session, currentUserRecord);
  const isEffectiveAdmin = session.role === 'admin' && isAdminOwner;
  const effectiveRole: Role | null =
    session.role === 'admin' && !isEffectiveAdmin ? null : session.role;

  const memberWallet =
    effectiveRole === 'member'
      ? currentMember?.wallet ?? 0
      : membersDb.users[0]?.wallet ?? 1250;
  const merchantWallet =
    effectiveRole === 'merchant'
      ? currentMerchant?.wallet ?? 0
      : merchantsDb.users[0]?.wallet ?? 12450;
  const lenderWallet =
    effectiveRole === 'lender'
      ? currentLender?.wallet ?? 0
      : lendersDb.users[0]?.wallet ?? 5000;

  const myGroups = effectiveRole === 'member' ? db.myByUser[session.userId] || [] : [];

  const now = Date.now();
  const activeFeatIds = db.products
    .filter((p) => {
      const activeByFlag = p.featured && (!p.featuredUntil || p.featuredUntil >= now);
      return activeByFlag || db.feat.includes(p.id);
    })
    .map((p) => p.id);
  const activePromoIds = db.products
    .filter((p) => {
      const activeByFlag = p.promoted && (!p.promotedUntil || p.promotedUntil >= now);
      return activeByFlag || (db.promo || []).includes(p.id);
    })
    .map((p) => p.id);

  const votesMap = db.moderatorVotesByGroup || {};
  const campaignSettings = db.campaignSettings || DEFAULT_CAMPAIGN_SETTINGS;
  const merchantNameForSession = session.merchantName || session.name;

  const productsForUser: Product[] = db.products.map((p) => {
    const activeCampaign = resolveProductCampaignPricing(p, campaignSettings, now);
    const effectivePrice = activeCampaign ? activeCampaign.campaignPrice : p.p;
    const isOwnerOrAdmin =
      isEffectiveAdmin || (effectiveRole === 'merchant' && p.m === merchantNameForSession);
    const giftEval = evaluateFreeGift(p, now);
    const publicGift = giftEval.available ? p.freeGift : isOwnerOrAdmin ? p.freeGift : null;

    return {
      ...p,
      freeGift: publicGift,
      activeCampaign,
      effectivePrice,
      aiInquiries: getScopedAiHistory(p, session),
      featured: activeFeatIds.includes(p.id),
      promoted: activePromoIds.includes(p.id),
      g: enforceProductGroups(
        p.g.map((g) => {
          const groupVotes = votesMap[`${p.id}:${g.n}`] || {};
          const counts: Record<string, number> = {};
          Object.values(groupVotes).forEach((candidate) => {
            counts[candidate] = (counts[candidate] || 0) + 1;
          });
          return {
            ...g,
            moderatorVotes: counts,
            myModVote: effectiveRole === 'member' ? groupVotes[session.userId] : undefined,
            r: g.r.map((m) => {
              const { userId, ...cleanMember } = m as GroupMember & { userId?: string };
              const isCurrentMember =
                effectiveRole === 'member' &&
                (userId ? userId === session.userId : m.n === session.name);
              return {
                ...cleanMember,
                me: isCurrentMember,
              };
            }),
          };
        })
      ),
    };
  });

  const groupPaymentsForUser = db.groupPayments.map((gp) => ({
    ...gp,
    isMe: effectiveRole === 'member' ? gp.memberName === session.name : gp.isMe,
  }));

  const lrForUser = db.lr.map((r) => {
    const matchedMember =
      (r.userId ? membersDb.users.find((u) => u.id === r.userId) : undefined) ||
      membersDb.users.find((u) => u.name.toLowerCase() === r.by.toLowerCase());
    const canSeeBorrowerWallet =
      isEffectiveAdmin ||
      (r.approvedByUserId && r.approvedByUserId === session.userId) ||
      (r.userId && r.userId === session.userId);
    return {
      ...r,
      memberCode: r.memberCode || matchedMember?.memberCode || 'BUY-M-000',
      phone: r.phone || matchedMember?.phone || '',
      borrowerWalletBalance: canSeeBorrowerWallet ? (matchedMember?.wallet ?? 0) : undefined,
      me:
        effectiveRole === 'member' &&
        ((r.userId && r.userId === session.userId) || r.by === session.name)
          ? 1
          : r.me,
    };
  });

  const totalRegistered =
    membersDb.users.length + merchantsDb.users.length + lendersDb.users.length;

  const privateNotifications = getPrivateNotificationsForSession(db, session);

  const validProductIds = new Set(db.products.map((p) => p.id));
  const userWishlist = (db.wishlistByUser?.[session.userId] || []).filter((id) =>
    validProductIds.has(id)
  );

  const visibleJoinRequests: PendingJoinRequest[] = (db.joinRequests || [])
    .filter((jr) => {
      if (isEffectiveAdmin) return true;
      if (jr.userId === session.userId) return true;
      if (effectiveRole === 'member') {
        const prod = db.products.find((p) => p.id === jr.pid);
        const grp = prod?.g.find((g) => g.n === jr.gn);
        if (!grp) return false;
        return grp.r.some((m) => {
          const typed = m as GroupMember & { userId?: string };
          return typed.userId ? typed.userId === session.userId : m.n === session.name;
        });
      }
      return false;
    })
    .map(({ userId, ...cleanReq }) => ({
      ...cleanReq,
      isMe: userId === session.userId,
    }));

  const effectivePlan =
    effectiveRole === 'merchant'
      ? getMerchantPlan(currentMerchant, db)
      : db.plan;

  const merchantPlans = isEffectiveAdmin
    ? Object.fromEntries(
        merchantsDb.users.map((u) => {
          const mp = getMerchantPlan(u, db);
          return [
            u.merchantName || u.name,
            {
              n: mp.n,
              term: mp.term || 'Monthly',
              active: isPlanCurrentlyActive(mp),
              exp: mp.exp,
              max: mp.max,
            },
          ];
        })
      )
    : undefined;

  const visibleDeposits = isEffectiveAdmin
    ? db.deposits
    : db.deposits.filter((d) =>
        d.userId
          ? d.userId === session.userId
          : d.by === session.name && (d.role || 'member') === effectiveRole
      );

  const visibleTx = isEffectiveAdmin
    ? db.tx
    : db.tx.filter((t) =>
        t.userId ? t.userId === session.userId : (t.r || 'member') === effectiveRole
      );

  return {
    v: 5,
    role: effectiveRole,
    tab: 'home',
    view: null,
    sel: null,
    name: session.name,
    mf: 'All',
    cf: 'All',
    q: '',
    wallet: memberWallet,
    loanCredit: effectiveRole === 'member' ? (currentMember?.loanCredit ?? 0) : 0,
    memberCode: effectiveRole === 'member' ? (currentMember?.memberCode || 'BUY-M-001') : undefined,
    mw: merchantWallet,
    lw: lenderWallet,
    nt: privateNotifications,
    tx: visibleTx,
    plan: effectivePlan,
    products: productsForUser,
    my: myGroups,
    groupPayments: groupPaymentsForUser,
    deposits: visibleDeposits,
    lr: lrForUser,
    loans: db.loans,
    lent: db.lent,
    rev: db.rev,
    subRev: db.subRev,
    promoRev: db.promoRev || 0,
    fee: db.fee,
    users: db.usersCount + Math.max(0, totalRegistered - 3),
    hidden: db.hidden,
    feat: activeFeatIds,
    promo: activePromoIds,
    sus: db.sus,
    till: db.till,
    banner: db.banner,
    currentUserId: session.userId,
    isAdminOwner: isAdminOwner ? true : undefined,
    adminAuditLog: isEffectiveAdmin ? (db.adminAuditLog || []) : undefined,
    lenderId: currentLender?.lenderId ?? session.lenderId,
    lenders: buildAllLendersList(),
    registeredMembers: membersDb.users.map((u) => u.username),
    registeredMerchants: merchantsDb.users.map((u) => u.name),
    registeredLenders: lendersDb.users.map((u) => u.name),
    wishlist: userWishlist,
    joinRequests: visibleJoinRequests,
    merchantPlans,
    revenueLedger: isEffectiveAdmin ? (db.revenueLedger || []) : undefined,
    settings: getUserSettings(db, session.userId),
    campaignSettings,
    giftCatalog: (db.giftCatalog || DEFAULT_GIFT_CATALOG).filter((g) => g.active !== false),
    orders: (db.orders || []).filter((o) => {
      if (isEffectiveAdmin) return true;
      if (effectiveRole === 'merchant') return o.merchant === merchantNameForSession;
      if (effectiveRole === 'member' || effectiveRole === 'lender') {
        return o.userId ? o.userId === session.userId : o.buyerName === session.name;
      }
      return false;
    }),
    myPurchases: (db.orders || []).filter((o) =>
      o.userId ? o.userId === session.userId : o.buyerName === session.name
    ),
    cart: (db.cartByUser?.[session.userId] || []).filter((c) => validProductIds.has(c.productId)),
    savedDelivery: db.deliveryProfileByUser?.[session.userId] || null,
    tickerItems: isEffectiveAdmin
      ? (db.tickerItems || []).slice().sort((a, b) => a.priority - b.priority)
      : undefined,
    tickerSettings: isEffectiveAdmin
      ? db.tickerSettings || { ...DEFAULT_TICKER_SETTINGS }
      : undefined,
    verifiedShops: isEffectiveAdmin ? getVerifiedShops(db) : undefined,
  };
}

export function getVerifiedShops(db: ServerDatabase): string[] {
  const suspended = new Set((db.sus || []).map((s) => s.toLowerCase()));
  const shops = new Set<string>();
  const merchantsDb = getMerchantsDb();
  for (const m of merchantsDb.users) {
    const storeName = (m.merchantName || m.name || '').trim();
    if (storeName && !suspended.has(storeName.toLowerCase())) {
      shops.add(storeName);
    }
  }
  for (const p of db.products) {
    const storeName = (p.m || '').trim();
    if (storeName && !suspended.has(storeName.toLowerCase())) {
      shops.add(storeName);
    }
  }
  return Array.from(shops).sort((a, b) => a.localeCompare(b));
}

export function buildPublicShopState(db: ServerDatabase): AppState {
  const now = Date.now();
  const campaignSettings = db.campaignSettings || DEFAULT_CAMPAIGN_SETTINGS;
  const activeFeatIds = db.products
    .filter((p) => {
      const activeByFlag = p.featured && (!p.featuredUntil || p.featuredUntil >= now);
      return activeByFlag || db.feat.includes(p.id);
    })
    .map((p) => p.id);
  const activePromoIds = db.products
    .filter((p) => {
      const activeByFlag = p.promoted && (!p.promotedUntil || p.promotedUntil >= now);
      return activeByFlag || (db.promo || []).includes(p.id);
    })
    .map((p) => p.id);

  const publicProducts: Product[] = db.products.map((p) => {
    const activeCampaign = resolveProductCampaignPricing(p, campaignSettings, now);
    const effectivePrice = activeCampaign ? activeCampaign.campaignPrice : p.p;
    const giftEval = evaluateFreeGift(p, now);
    return {
      ...p,
      freeGift: giftEval.available ? p.freeGift : null,
      activeCampaign,
      effectivePrice,
      aiInquiries: [],
      featured: activeFeatIds.includes(p.id),
      promoted: activePromoIds.includes(p.id),
      g: enforceProductGroups(
        p.g.map((g) => ({
          ...g,
          r: g.r.map((m) => {
            const { userId: _userId, ...cleanMember } = m as GroupMember & { userId?: string };
            return { ...cleanMember, me: false };
          }),
        }))
      ),
    };
  });

  const totalRegistered =
    getMembersDb().users.length +
    getMerchantsDb().users.length +
    getLendersDb().users.length;

  return {
    v: 5,
    role: null,
    tab: 'home',
    view: null,
    sel: null,
    name: 'Guest',
    mf: 'All',
    cf: 'All',
    q: '',
    wallet: 0,
    mw: 0,
    lw: 0,
    nt: [],
    tx: [],
    plan: db.plan,
    products: publicProducts,
    my: [],
    groupPayments: [],
    deposits: [],
    lr: [],
    loans: [],
    lent: 0,
    rev: 0,
    subRev: 0,
    promoRev: 0,
    fee: 0,
    users: db.usersCount + Math.max(0, totalRegistered - 3),
    hidden: db.hidden,
    feat: activeFeatIds,
    promo: activePromoIds,
    sus: db.sus,
    till: db.till,
    banner: db.banner,
    lenders: buildAllLendersList(),
    wishlist: [],
    joinRequests: [],
    settings: { privateAlerts: true, groupReminders: true },
    campaignSettings,
    giftCatalog: (db.giftCatalog || DEFAULT_GIFT_CATALOG).filter((g) => g.active !== false),
  };
}

export function buildGroupsList(): ProductGroup[] {
  return enforceProductGroups(
    C10.map((c, i) => ({
      n: GROUP_LETTERS[i],
      c,
      r: [],
      j: 0,
      rot: 1,
    }))
  );
}

export { BM, K, LN, ME, PL, creditMemberDays, enforceProductGroups, getMemberTracking, inst };

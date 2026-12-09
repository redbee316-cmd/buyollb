import {
  DEFAULT_CAMPAIGN_SETTINGS,
  DEFAULT_GIFT_CATALOG,
} from '../shared/promotions.ts';
import { DEFAULT_TICKER_SETTINGS } from '../shared/ticker.ts';
import type {
  AdminAuditEntry,
  CampaignSettings,
  CartItem,
  DeliveryDetails,
  GiftCatalogItem,
  OrderRecord,
  TickerItem,
  TickerSettings,
} from '../src/types/buyoll.ts';

export interface MigratableServerDb {
  v: number;
  campaignSettings?: CampaignSettings;
  giftCatalog?: GiftCatalogItem[];
  orders?: OrderRecord[];
  tickerItems?: TickerItem[];
  tickerSettings?: TickerSettings;
  adminAuditLog?: AdminAuditEntry[];
  cartByUser?: Record<string, CartItem[]>;
  deliveryProfileByUser?: Record<string, DeliveryDetails>;
  migrationsApplied?: string[];
}

export const ADDITIVE_MIGRATION_IDS = [
  '2026_12_03_01_add_campaign_settings',
  '2026_12_03_02_add_gift_catalog',
  '2026_12_03_03_add_orders_ledger',
  '2026_12_03_04_add_promotions_ticker',
  '2026_12_04_01_add_admin_security_audit_log',
  '2026_12_08_01_add_direct_buy_carts_and_delivery',
] as const;

/**
 * Strictly additive migrations for Buyoll's persistent store.
 * Never drops or alters existing fields or existing product data.
 */
export function applyAdditiveMigrations<T extends MigratableServerDb>(
  db: T
): { db: T; appliedNow: string[] } {
  const applied = new Set(db.migrationsApplied || []);
  const appliedNow: string[] = [];

  // Migration 1: Admin-configurable annual Black Friday & Cyber Monday campaign windows
  if (!db.campaignSettings) {
    db.campaignSettings = {
      blackFriday: { ...DEFAULT_CAMPAIGN_SETTINGS.blackFriday },
      cyberMonday: { ...DEFAULT_CAMPAIGN_SETTINGS.cyberMonday },
    };
    appliedNow.push(ADDITIVE_MIGRATION_IDS[0]);
  }
  applied.add(ADDITIVE_MIGRATION_IDS[0]);

  // Migration 2: Seeded starter Free Gift catalog (admin-manageable)
  if (!Array.isArray(db.giftCatalog)) {
    db.giftCatalog = DEFAULT_GIFT_CATALOG.map((g) => ({ ...g }));
    appliedNow.push(ADDITIVE_MIGRATION_IDS[1]);
  }
  applied.add(ADDITIVE_MIGRATION_IDS[1]);

  // Migration 3: Orders ledger capturing shipping cost borne by merchant, campaign price, and attached gifts
  if (!Array.isArray(db.orders)) {
    db.orders = [];
    appliedNow.push(ADDITIVE_MIGRATION_IDS[2]);
  }
  applied.add(ADDITIVE_MIGRATION_IDS[2]);

  // Migration 4: Promotions Ticker settings & admin-managed ticker items table/list
  if (!db.tickerSettings || !Array.isArray(db.tickerItems)) {
    if (!db.tickerSettings) {
      db.tickerSettings = { ...DEFAULT_TICKER_SETTINGS };
    }
    if (!Array.isArray(db.tickerItems)) {
      db.tickerItems = [];
    }
    appliedNow.push(ADDITIVE_MIGRATION_IDS[3]);
  }
  applied.add(ADDITIVE_MIGRATION_IDS[3]);

  // Migration 5: Admin security audit log for owner login, failures, lockouts, and password changes
  if (!Array.isArray(db.adminAuditLog)) {
    db.adminAuditLog = [];
    appliedNow.push(ADDITIVE_MIGRATION_IDS[4]);
  }
  applied.add(ADDITIVE_MIGRATION_IDS[4]);

  // Migration 6: Multi-item Direct Buy carts and saved user delivery profiles
  if (!db.cartByUser || typeof db.cartByUser !== 'object' || !db.deliveryProfileByUser || typeof db.deliveryProfileByUser !== 'object') {
    if (!db.cartByUser || typeof db.cartByUser !== 'object') {
      db.cartByUser = {};
    }
    if (!db.deliveryProfileByUser || typeof db.deliveryProfileByUser !== 'object') {
      db.deliveryProfileByUser = {};
    }
    appliedNow.push(ADDITIVE_MIGRATION_IDS[5]);
  }
  applied.add(ADDITIVE_MIGRATION_IDS[5]);

  db.migrationsApplied = Array.from(applied);
  return { db, appliedNow };
}

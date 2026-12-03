import {
  DEFAULT_CAMPAIGN_SETTINGS,
  DEFAULT_GIFT_CATALOG,
} from '../shared/promotions.ts';
import type {
  CampaignSettings,
  GiftCatalogItem,
  OrderRecord,
} from '../src/types/buyoll.ts';

export interface MigratableServerDb {
  v: number;
  campaignSettings?: CampaignSettings;
  giftCatalog?: GiftCatalogItem[];
  orders?: OrderRecord[];
  migrationsApplied?: string[];
}

export const ADDITIVE_MIGRATION_IDS = [
  '2026_12_03_01_add_campaign_settings',
  '2026_12_03_02_add_gift_catalog',
  '2026_12_03_03_add_orders_ledger',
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

  db.migrationsApplied = Array.from(applied);
  return { db, appliedNow };
}

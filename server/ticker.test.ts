import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { DEFAULT_CAMPAIGN_SETTINGS } from '../shared/promotions.ts';
import {
  DEFAULT_TICKER_SETTINGS,
  buildPublicTicker,
  sanitizeSafeTickerUrl,
  sanitizeTickerText,
  validateAndNormalizeTickerItem,
  validateTickerSettings,
} from '../shared/ticker.ts';
import type { TickerItem } from '../src/types/buyoll.ts';
import { applyAdditiveMigrations, type MigratableServerDb } from './migrations.ts';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buyoll-ticker-test-'));
process.env.DATA_DIR = tmpDir;

let storeMod: typeof import('./store.ts');

describe('Buyoll promotions ticker validation, scheduling, campaigns & migrations', () => {
  before(async () => {
    storeMod = await import('./store.ts');
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('applies additive ticker migration idempotently without modifying existing data', () => {
    const rawDb: MigratableServerDb = {
      v: 5,
      campaignSettings: { ...DEFAULT_CAMPAIGN_SETTINGS },
      giftCatalog: [],
      orders: [],
    };
    const first = applyAdditiveMigrations(rawDb);
    assert.ok(first.appliedNow.includes('2026_12_03_04_add_promotions_ticker'));
    assert.deepEqual(first.db.tickerSettings, DEFAULT_TICKER_SETTINGS);
    assert.deepEqual(first.db.tickerItems, []);

    const second = applyAdditiveMigrations(first.db);
    assert.equal(second.appliedNow.length, 0);
  });

  it('builds verified shop list excluding suspended merchants', () => {
    const db = storeMod.getDb();
    const prevSus = [...db.sus];
    db.sus = ['Betty Home'];
    const shops = storeMod.getVerifiedShops(db);
    assert.equal(shops.some((s) => s.toLowerCase() === 'betty home'), false);
    assert.ok(shops.length > 0);
    db.sus = prevSus;
  });

  it('enforces text sanitization, URL allowlist, and KE/UG/TZ/RW prize compliance', () => {
    assert.equal(
      sanitizeTickerText('<b>Flash</b> <script>alert(1)</script> Sale'),
      'Flash alert(1) Sale'
    );
    assert.equal(sanitizeSafeTickerUrl('javascript:alert(1)'), null);
    assert.equal(sanitizeSafeTickerUrl('data:text/html,<script>'), null);
    assert.equal(sanitizeSafeTickerUrl('http://insecure.example.com'), null);
    assert.equal(sanitizeSafeTickerUrl('//evil.example.com'), null);
    assert.equal(sanitizeSafeTickerUrl('#deals'), '#deals');
    assert.equal(sanitizeSafeTickerUrl('/promos/holiday'), '/promos/holiday');
    assert.equal(sanitizeSafeTickerUrl('https://buyoll.example.com/terms'), 'https://buyoll.example.com/terms');

    const autoRejected = validateAndNormalizeTickerItem(
      { type: 'black_friday', text: 'Manual Black Friday' },
      { verifiedShops: ['Betty Home'] }
    );
    assert.ok(autoRejected.error);

    const prizeMissingTerms = validateAndNormalizeTickerItem(
      { type: 'win_car', text: 'Enter the December Car Draw', link: '#verified-shops' },
      { verifiedShops: ['Betty Home'] }
    );
    assert.ok(prizeMissingTerms.error);

    const prizeGuaranteedWording = validateAndNormalizeTickerItem(
      {
        type: 'win_presents',
        text: '100% win guaranteed hamper with every entry',
        termsUrl: '#terms',
      },
      { verifiedShops: ['Betty Home'] }
    );
    assert.ok(prizeGuaranteedWording.error);

    const validPrize = validateAndNormalizeTickerItem(
      {
        type: 'win_car',
        text: 'Win a Brand New Suzuki Swift with Betty Home',
        emoji: '🚗',
        badge: 'Sponsored',
        verifiedShop: 'betty home',
        termsUrl: 'https://buyoll.co.ke/car-draw-terms',
        priority: 1,
        enabled: true,
      },
      { verifiedShops: ['Betty Home'] }
    );
    assert.equal(validPrize.error, undefined);
    assert.equal(validPrize.item?.verifiedShop, 'Betty Home');
    assert.equal(validPrize.item?.link, '#shop:Betty%20Home');
  });

  it('validates ticker speed and maxItems bounds', () => {
    assert.ok(validateTickerSettings({ enabled: true, speedSeconds: 10, maxItems: 8 }).error);
    assert.ok(validateTickerSettings({ enabled: true, speedSeconds: 60, maxItems: 8 }).error);
    assert.ok(validateTickerSettings({ enabled: true, speedSeconds: 32, maxItems: 0 }).error);
    assert.ok(validateTickerSettings({ enabled: true, speedSeconds: 32, maxItems: 25 }).error);
    const valid = validateTickerSettings({ enabled: true, speedSeconds: 34, maxItems: 6 });
    assert.deepEqual(valid.settings, { enabled: true, speedSeconds: 34, maxItems: 6 });
  });

  it('respects item scheduling, priority ordering, maxItems, empty state, and global kill switch', () => {
    const offCampaigns = {
      blackFriday: { ...DEFAULT_CAMPAIGN_SETTINGS.blackFriday, enabled: false },
      cyberMonday: { ...DEFAULT_CAMPAIGN_SETTINGS.cyberMonday, enabled: false },
    };

    const items: TickerItem[] = [
      {
        id: 't-expired',
        type: 'deals',
        text: 'Expired Weekend Deal',
        link: '#deals',
        startsAt: '2026-01-01',
        endsAt: '2026-01-05',
        priority: 1,
        enabled: true,
      },
      {
        id: 't-upcoming',
        type: 'promotion',
        text: 'Upcoming New Year Promo',
        link: '#promos',
        startsAt: '2027-01-01',
        endsAt: '2027-01-05',
        priority: 1,
        enabled: true,
      },
      {
        id: 't-disabled',
        type: 'ad',
        text: 'Paused Merchant Ad',
        link: '#shop',
        badge: 'Ad',
        startsAt: null,
        endsAt: null,
        priority: 1,
        enabled: false,
      },
      {
        id: 't-suspended-shop',
        type: 'win_presents',
        text: 'Win Gifts From Suspended Shop',
        verifiedShop: 'Suspended Shop',
        termsUrl: '#terms',
        priority: 1,
        enabled: true,
      },
      {
        id: 't-second',
        type: 'deals',
        text: 'Weekend Free Shipping Deals',
        link: '#deals',
        badge: 'Hot',
        startsAt: '2026-12-01',
        endsAt: '2026-12-10',
        priority: 5,
        enabled: true,
      },
      {
        id: 't-first',
        type: 'win_presents',
        text: 'Win Kitchen Hampers with Betty Home',
        verifiedShop: 'Betty Home',
        termsUrl: '#terms',
        badge: 'Sponsored',
        startsAt: '2026-12-01',
        endsAt: '2026-12-10',
        priority: 2,
        enabled: true,
      },
    ];

    const dec3Ms = Date.UTC(2026, 11, 3, 12, 0, 0);

    // Empty state when no items and campaigns disabled
    const emptyPayload = buildPublicTicker({
      tickerItems: [],
      tickerSettings: DEFAULT_TICKER_SETTINGS,
      campaignSettings: offCampaigns,
      verifiedShops: ['Betty Home'],
      nowMs: dec3Ms,
    });
    assert.equal(emptyPayload.items.length, 0);

    // Active scheduled items sorted by priority, excluding expired/upcoming/disabled/unverified
    const activePayload = buildPublicTicker({
      tickerItems: items,
      tickerSettings: { enabled: true, speedSeconds: 32, maxItems: 8 },
      campaignSettings: offCampaigns,
      verifiedShops: ['Betty Home'],
      nowMs: dec3Ms,
    });
    assert.deepEqual(
      activePayload.items.map((i) => i.id),
      ['t-first', 't-second']
    );

    // Auto-generated Black Friday & Cyber Monday during their active windows
    const bfNov27Ms = Date.UTC(2026, 10, 27, 10, 0, 0);
    const bfPayload = buildPublicTicker({
      tickerItems: [],
      tickerSettings: DEFAULT_TICKER_SETTINGS,
      campaignSettings: DEFAULT_CAMPAIGN_SETTINGS,
      verifiedShops: ['Betty Home'],
      nowMs: bfNov27Ms,
    });
    assert.equal(bfPayload.items.length, 1);
    assert.equal(bfPayload.items[0]?.type, 'black_friday');
    assert.equal(bfPayload.items[0]?.isCampaignAuto, true);
    assert.ok((bfPayload.items[0]?.endsAtMs ?? 0) > bfNov27Ms);

    const cmPayload = buildPublicTicker({
      tickerItems: [],
      tickerSettings: DEFAULT_TICKER_SETTINGS,
      campaignSettings: DEFAULT_CAMPAIGN_SETTINGS,
      verifiedShops: ['Betty Home'],
      nowMs: dec3Ms,
    });
    assert.equal(cmPayload.items.length, 1);
    assert.equal(cmPayload.items[0]?.type, 'cyber_monday');

    // Global kill switch hides both manual and campaign items immediately
    const disabledPayload = buildPublicTicker({
      tickerItems: items,
      tickerSettings: { enabled: false, speedSeconds: 32, maxItems: 8 },
      campaignSettings: DEFAULT_CAMPAIGN_SETTINGS,
      verifiedShops: ['Betty Home'],
      nowMs: dec3Ms,
    });
    assert.equal(disabledPayload.enabled, false);
    assert.equal(disabledPayload.items.length, 0);
  });
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  DEFAULT_CAMPAIGN_SETTINGS,
  DEFAULT_GIFT_CATALOG,
  computeOfferCampaignPrice,
  evaluateFreeGift,
  evaluateFreeShipping,
  getEffectiveProductPrice,
  isCampaignWindowActive,
  resolveProductCampaignPricing,
  validateAndNormalizeProductOptions,
} from '../shared/promotions.ts';
import type { CampaignWindowConfig, OrderRecord, Product } from '../src/types/buyoll.ts';
import { ADDITIVE_MIGRATION_IDS, applyAdditiveMigrations } from './migrations.ts';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buyoll-promos-test-'));
process.env.DATA_DIR = tmpDir;

let storeMod: typeof import('./store.ts');
let checkoutMod: typeof import('./checkout.ts');

function makeBaseProduct(overrides: Partial<Product> = {}): Product {
  return {
    id: 9001,
    n: 'Test Ceramic Kettle',
    cat: 'Kitchen & Home',
    p: 1500,
    o: 1800,
    m: 'Betty Home',
    till: '4091827',
    stock: 20,
    e: '🫖',
    t: 'Kitchen',
    loc: 'Nairobi',
    desc: 'Base product without optional promotions',
    g: [],
    ...overrides,
  };
}

describe('Buyoll promotions, shipping, free gifts & migrations', () => {
  before(async () => {
    storeMod = await import('./store.ts');
    checkoutMod = await import('./checkout.ts');
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('applies additive migrations idempotently without modifying existing products', () => {
    const legacyProduct = makeBaseProduct({ id: 101, p: 2400 });
    const rawDb: {
      v: number;
      products: Product[];
      campaignSettings?: typeof DEFAULT_CAMPAIGN_SETTINGS;
      giftCatalog?: typeof DEFAULT_GIFT_CATALOG;
      orders?: OrderRecord[];
      migrationsApplied?: string[];
    } = {
      v: 5,
      products: [legacyProduct],
    };

    const first = applyAdditiveMigrations(rawDb);
    assert.equal(first.appliedNow.length, ADDITIVE_MIGRATION_IDS.length);
    assert.ok(first.db.campaignSettings);
    assert.equal(first.db.giftCatalog?.length, DEFAULT_GIFT_CATALOG.length);
    assert.deepEqual(first.db.orders, []);
    assert.deepEqual(first.db.products[0], legacyProduct);

    const second = applyAdditiveMigrations(first.db);
    assert.equal(second.appliedNow.length, 0);
    assert.equal(second.db.migrationsApplied?.length, ADDITIVE_MIGRATION_IDS.length);
  });

  it('evaluates annual recurring MM-DD campaign windows and year-wrapping windows accurately', () => {
    const bfWindow = DEFAULT_CAMPAIGN_SETTINGS.blackFriday; // 11-24..11-30
    assert.equal(
      isCampaignWindowActive(bfWindow, Date.UTC(2026, 10, 27, 12, 0, 0)).active,
      true
    );
    assert.equal(
      isCampaignWindowActive(bfWindow, Date.UTC(2026, 11, 1, 0, 0, 0)).active,
      false
    );

    const wrapWindow: CampaignWindowConfig = {
      enabled: true,
      label: 'Year End Cyber',
      startMonthDay: '12-28',
      endMonthDay: '01-03',
    };
    assert.equal(
      isCampaignWindowActive(wrapWindow, Date.UTC(2026, 11, 30, 10, 0, 0)).active,
      true
    );
    assert.equal(
      isCampaignWindowActive(wrapWindow, Date.UTC(2027, 0, 2, 18, 0, 0)).active,
      true
    );
    assert.equal(
      isCampaignWindowActive(wrapWindow, Date.UTC(2027, 0, 5, 10, 0, 0)).active,
      false
    );
  });

  it('auto-reverts product campaign price outside window or when stockLimit is reached', () => {
    const prod = makeBaseProduct({
      p: 2000,
      campaigns: {
        blackFriday: {
          enabled: true,
          campaignPrice: 1400,
          discountPercent: 30,
          stockLimit: 5,
          soldCount: 2,
        },
        cyberMonday: null,
      },
    });

    const insideMs = Date.UTC(2026, 10, 26, 12, 0, 0);
    const outsideMs = Date.UTC(2026, 11, 3, 12, 0, 0);

    const active = resolveProductCampaignPricing(prod, DEFAULT_CAMPAIGN_SETTINGS, insideMs);
    assert.ok(active);
    assert.equal(active.campaignPrice, 1400);
    assert.equal(active.discountPercent, 30);
    assert.equal(active.remainingStock, 3);

    assert.equal(getEffectiveProductPrice(prod, DEFAULT_CAMPAIGN_SETTINGS, outsideMs), 2000);

    prod.campaigns!.blackFriday!.soldCount = 5;
    assert.equal(getEffectiveProductPrice(prod, DEFAULT_CAMPAIGN_SETTINGS, insideMs), 2000);
  });

  it('validates merchant promotion inputs strictly on the server', () => {
    const insideCyberMonday = Date.UTC(2026, 11, 3, 12, 0, 0);
    const badPrice = validateAndNormalizeProductOptions(
      1500,
      {
        campaigns: {
          blackFriday: null,
          cyberMonday: {
            enabled: true,
            campaignPrice: 1500,
          },
        },
      },
      DEFAULT_CAMPAIGN_SETTINGS,
      DEFAULT_GIFT_CATALOG,
      insideCyberMonday
    );
    assert.ok(badPrice.error);

    const outsideBlackFriday = validateAndNormalizeProductOptions(
      1500,
      {
        campaigns: {
          blackFriday: {
            enabled: true,
            campaignPrice: 1100,
          },
          cyberMonday: null,
        },
      },
      DEFAULT_CAMPAIGN_SETTINGS,
      DEFAULT_GIFT_CATALOG,
      insideCyberMonday
    );
    assert.ok(outsideBlackFriday.error);

    const valid = validateAndNormalizeProductOptions(
      1500,
      {
        freeShipping: {
          enabled: true,
          minOrderAmount: 2000,
          countries: ['Kenya', 'Uganda'],
          estimatedDays: 3,
          standardShippingFee: 250,
        },
        freeGift: {
          enabled: true,
          catalogGiftId: 'gift-phone-pouch',
          name: 'Ignored custom override when catalog ID matches',
          stockLimit: 10,
        },
        campaigns: {
          blackFriday: null,
          cyberMonday: {
            enabled: true,
            campaignPrice: 1200,
            stockLimit: 4,
          },
        },
      },
      DEFAULT_CAMPAIGN_SETTINGS,
      DEFAULT_GIFT_CATALOG,
      insideCyberMonday
    );
    assert.equal(valid.error, undefined);
    assert.equal(valid.freeGift?.name, 'Protective Phone Pouch');
    assert.equal(valid.campaigns?.cyberMonday?.discountPercent, 20);
    assert.equal(computeOfferCampaignPrice(1500, { enabled: true, campaignPrice: 0 }).valid, false);
  });

  it('evaluates free shipping eligibility by country, minimum spend, and minimum quantity', () => {
    const prod = makeBaseProduct({
      p: 1500,
      freeShipping: {
        enabled: true,
        minOrderAmount: 2000,
        minQuantity: 2,
        countries: ['Kenya', 'Uganda'],
        estimatedDays: 3,
        standardShippingFee: 250,
      },
    });

    const lowQty = evaluateFreeShipping(prod, { orderAmount: 1500, quantity: 1, country: 'Kenya' });
    assert.equal(lowQty.eligible, false);
    assert.equal(lowQty.shippingFee, 250);
    assert.equal(lowQty.merchantShippingCost, 0);

    const wrongCountry = evaluateFreeShipping(prod, {
      orderAmount: 3000,
      quantity: 2,
      country: 'Tanzania',
    });
    assert.equal(wrongCountry.eligible, false);
    assert.equal(wrongCountry.shippingFee, 250);

    const qualified = evaluateFreeShipping(prod, {
      orderAmount: 3000,
      quantity: 2,
      country: 'Uganda',
    });
    assert.equal(qualified.eligible, true);
    assert.equal(qualified.shippingFee, 0);
    assert.equal(qualified.merchantShippingCost, 250);
  });

  it('executes server-authoritative checkout: deducts merchant shipping cost, allocates last gift once, replays idempotency, and restores stock on M-Pesa decline', () => {
    const db = storeMod.resetDemoDb();
    const membersDb = storeMod.getMembersDb();
    const member = membersDb.users[0];
    member.wallet = 50000;
    storeMod.saveRoleDb('member');

    const merchantsDb = storeMod.getMerchantsDb();
    const merchant = merchantsDb.users[0];
    const startingMerchantWallet = merchant.wallet;

    const testProduct = makeBaseProduct({
      id: 9901,
      n: 'Promo Espresso Brewer',
      p: 2000,
      stock: 10,
      m: merchant.merchantName || 'Betty Home',
      freeShipping: {
        enabled: true,
        minOrderAmount: 2500,
        minQuantity: null,
        countries: ['Kenya', 'Uganda'],
        estimatedDays: 2,
        standardShippingFee: 250,
      },
      freeGift: {
        enabled: true,
        catalogGiftId: 'gift-phone-pouch',
        name: 'Protective Phone Pouch',
        imageUrl: null,
        stockLimit: 1,
        claimedCount: 0,
        startsAt: null,
        endsAt: null,
      },
      campaigns: {
        blackFriday: null,
        cyberMonday: {
          enabled: true,
          campaignPrice: 1500,
          discountPercent: 25,
          stockLimit: 5,
          soldCount: 0,
        },
      },
    });
    db.products.unshift(testProduct);
    storeMod.saveDb();

    const insideCyberMonday = Date.UTC(2026, 11, 3, 12, 0, 0);

    // Order 1: quantity 2 -> campaignPrice = 1500 each -> subtotal 3000 >= 2500 -> Free shipping applied!
    // Merchant bears 250 shipping -> merchantNetPayout = 2750. Last free gift (1 of 1) is attached.
    const r1 = checkoutMod.executeDirectOrderCheckout(db, {
      userId: member.id,
      buyerName: member.name,
      productId: 9901,
      quantity: 2,
      country: 'Kenya',
      payMethod: 'wallet',
      idempotencyKey: 'idem-order-1',
      nowMs: insideCyberMonday,
    });
    assert.equal(r1.idempotentReplay, false);
    assert.equal(r1.order.unitPrice, 1500);
    assert.equal(r1.order.shippingFee, 0);
    assert.equal(r1.order.merchantShippingCost, 250);
    assert.equal(r1.order.totalPaid, 3000);
    assert.equal(r1.order.merchantNetPayout, 2750);
    assert.equal(r1.order.giftIncluded?.name, 'Protective Phone Pouch');
    assert.equal(merchant.wallet, startingMerchantWallet + 2750);
    assert.equal(testProduct.freeGift?.claimedCount, 1);
    assert.equal(testProduct.campaigns?.cyberMonday?.soldCount, 2);

    // Replay with the same idempotency key does NOT re-debit wallet or stock
    const replay = checkoutMod.executeDirectOrderCheckout(db, {
      userId: member.id,
      buyerName: member.name,
      productId: 9901,
      quantity: 2,
      country: 'Kenya',
      payMethod: 'wallet',
      idempotencyKey: 'idem-order-1',
      nowMs: insideCyberMonday,
    });
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.order.id, r1.order.id);
    assert.equal(member.wallet, 47000);

    // Order 2: simultaneous/subsequent buyer when gift stockLimit (1) is exhausted -> giftIncluded is null!
    const r2 = checkoutMod.executeDirectOrderCheckout(db, {
      userId: member.id,
      buyerName: member.name,
      productId: 9901,
      quantity: 1,
      country: 'Kenya',
      payMethod: 'mpesa',
      code: 'MPESA9902X',
      idempotencyKey: 'idem-order-2',
      nowMs: insideCyberMonday,
    });
    assert.equal(r2.order.giftIncluded, null);
    assert.equal(r2.order.shippingFee, 250); // subtotal 1500 < 2500 -> buyer pays standard shipping
    assert.equal(r2.order.totalPaid, 1750);
    assert.equal(testProduct.stock, 7);
    assert.equal(testProduct.campaigns?.cyberMonday?.soldCount, 3);

    // Merchant declines M-Pesa Order 2 -> stock and campaign soldCount are restored
    const declined = checkoutMod.executeOrderDecision(db, {
      orderId: r2.order.id,
      action: 'decline',
      actorRole: 'merchant',
      actorMerchantName: merchant.merchantName || 'Betty Home',
      actorUserId: merchant.id,
    });
    assert.equal(declined.status, 'declined');
    assert.equal(testProduct.stock, 8);
    assert.equal(testProduct.campaigns?.cyberMonday?.soldCount, 2);

    // Gift expiry verification
    testProduct.freeGift!.claimedCount = 0;
    testProduct.freeGift!.endsAt = '2026-12-01';
    const expiredGift = evaluateFreeGift(testProduct, insideCyberMonday);
    assert.equal(expiredGift.available, false);
    assert.equal(expiredGift.reason, 'expired');
  });
});

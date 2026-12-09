import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { DEFAULT_CAMPAIGN_SETTINGS } from '../shared/promotions.ts';
import {
  getConfiguredMaxOrderQty,
  getEffectiveMaxOrderQty,
  getOrderStatusLabel,
  resolveDirectBuyUnitPrice,
  validateCountryPhone,
  validateDeliveryDetails,
  validateDirectBuyProductConfig,
  validateMpesaCodeFormat,
} from '../shared/directBuy.ts';
import type { DeliveryDetails, Product } from '../src/types/buyoll.ts';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buyoll-direct-buy-test-'));
process.env.DATA_DIR = tmpDir;

let storeMod: typeof import('./store.ts');
let checkoutMod: typeof import('./checkout.ts');

function makeProduct(overrides: Partial<Product> = {}): Product {
  return {
    id: 8801,
    n: 'Wholesale Maize Flour Bale',
    cat: 'Home',
    p: 1500,
    o: 1800,
    m: 'Betty Home',
    till: '4091827',
    stock: 200,
    e: '📦',
    t: 'Now',
    loc: 'Nairobi',
    desc: 'Retail and wholesale Direct Buy product',
    g: [],
    ...overrides,
  };
}

const VALID_DELIVERY: DeliveryDetails = {
  fullName: 'Amina Hassan',
  phone: '0712345678',
  country: 'Kenya',
  town: 'Nairobi',
  street: 'Moi Ave, RNG Plaza',
};

describe('Direct Buy bulk pricing, cart splitting, delivery validation & guest orders', () => {
  before(async () => {
    storeMod = await import('./store.ts');
    checkoutMod = await import('./checkout.ts');
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('validates bulk tiers, MOQ, maxOrderQty, and rejects overlapping or non-decreasing tiers', () => {
    const ok = validateDirectBuyProductConfig(1500, {
      moq: 2,
      maxOrderQty: 150,
      bulkTiers: [
        { minQty: 1, maxQty: 9, unitPrice: 1500 },
        { minQty: 10, maxQty: 49, unitPrice: 1300 },
        { minQty: 50, maxQty: null, unitPrice: 1100 },
      ],
    });
    assert.equal(ok.error, undefined);
    assert.equal(ok.bulkTiers?.length, 3);
    assert.equal(ok.maxOrderQty, 150);

    const overlap = validateDirectBuyProductConfig(1500, {
      bulkTiers: [
        { minQty: 1, maxQty: 10, unitPrice: 1500 },
        { minQty: 10, maxQty: 20, unitPrice: 1300 },
      ],
    });
    assert.ok(overlap.error?.includes('overlap'));

    const nonDecreasing = validateDirectBuyProductConfig(1500, {
      bulkTiers: [
        { minQty: 1, maxQty: 9, unitPrice: 1400 },
        { minQty: 10, maxQty: 20, unitPrice: 1400 },
      ],
    });
    assert.ok(nonDecreasing.error?.toLowerCase().includes('decrease'));

    const moqExceedsMax = validateDirectBuyProductConfig(1500, {
      moq: 25,
      maxOrderQty: 10,
    });
    assert.ok(moqExceedsMax.error?.includes('Minimum Order Quantity'));
  });

  it('computes bulk tier prices and supports campaign lowest-wins vs optional stacking', () => {
    const product = makeProduct({
      p: 1500,
      stock: 120,
      maxOrderQty: 120,
      bulkTiers: [
        { minQty: 1, maxQty: 9, unitPrice: 1500 },
        { minQty: 10, maxQty: 49, unitPrice: 1300 },
        { minQty: 50, maxQty: null, unitPrice: 1100 },
      ],
      campaigns: {
        blackFriday: {
          enabled: true,
          campaignPrice: 1200,
          discountPercent: 20,
          stockLimit: null,
          soldCount: 0,
        },
        cyberMonday: null,
      },
    });

    const bfTime = Date.UTC(2026, 10, 27, 12, 0, 0);
    const outsideTime = Date.UTC(2026, 9, 10, 12, 0, 0);

    // Outside campaign window -> bulk tier prices apply directly
    assert.equal(resolveDirectBuyUnitPrice(product, 5, DEFAULT_CAMPAIGN_SETTINGS, outsideTime).unitPrice, 1500);
    assert.equal(resolveDirectBuyUnitPrice(product, 15, DEFAULT_CAMPAIGN_SETTINGS, outsideTime).unitPrice, 1300);
    assert.equal(resolveDirectBuyUnitPrice(product, 60, DEFAULT_CAMPAIGN_SETTINGS, outsideTime).unitPrice, 1100);

    // During Black Friday with stacking OFF (default): lowest price wins (min(tier, 1200))
    assert.equal(resolveDirectBuyUnitPrice(product, 15, DEFAULT_CAMPAIGN_SETTINGS, bfTime).unitPrice, 1200);
    assert.equal(resolveDirectBuyUnitPrice(product, 60, DEFAULT_CAMPAIGN_SETTINGS, bfTime).unitPrice, 1100);

    // During Black Friday with stacking ON: 20% off bulk tier 1100 -> 880
    const stackedProd: Product = { ...product, allowCampaignTierStack: true };
    const stackedRes = resolveDirectBuyUnitPrice(stackedProd, 60, DEFAULT_CAMPAIGN_SETTINGS, bfTime);
    assert.equal(stackedRes.unitPrice, 880);
    assert.equal(stackedRes.stacked, true);

    assert.equal(getConfiguredMaxOrderQty(product), 120);
    assert.equal(getEffectiveMaxOrderQty(product), 120);
  });

  it('validates East Africa phone formats and delivery details', () => {
    assert.equal(validateCountryPhone('Kenya', '0712345678').valid, true);
    assert.equal(validateCountryPhone('Uganda', '+256772123456').valid, true);
    assert.equal(validateCountryPhone('Tanzania', '0754123456').valid, true);
    assert.equal(validateCountryPhone('Rwanda', '0788123456').valid, true);
    assert.equal(validateCountryPhone('Kenya', '12345').valid, false);
    assert.equal(validateMpesaCodeFormat('QF9387421').valid, true);
    assert.equal(validateMpesaCodeFormat('12').valid, false);

    const badDelivery = validateDeliveryDetails({ ...VALID_DELIVERY, street: 'AB' });
    assert.ok(badDelivery.error);
    const goodDelivery = validateDeliveryDetails(VALID_DELIVERY);
    assert.equal(goodDelivery.error, undefined);
    assert.equal(goodDelivery.delivery?.town, 'Nairobi');
  });

  it('splits multi-merchant carts into separate per-merchant M-Pesa orders, prevents duplicates, and handles guest tracking', () => {
    const db = storeMod.getDb();
    const p1 = makeProduct({
      id: 9101,
      n: 'Solar Lantern Bulk',
      m: 'Betty Home',
      till: '4091827',
      p: 1500,
      stock: 100,
      maxOrderQty: 80,
      bulkTiers: [
        { minQty: 1, maxQty: 9, unitPrice: 1500 },
        { minQty: 10, maxQty: null, unitPrice: 1200 },
      ],
    });
    const p2 = makeProduct({
      id: 9102,
      n: 'Smart Rice Cooker',
      m: 'Nairobi Gadgets',
      till: '551199',
      p: 4000,
      stock: 15,
    });
    db.products.unshift(p1, p2);

    // Duplicate item lines get summed (5 + 5 = 10 -> unlocks bulk tier 1200!)
    const res = checkoutMod.executeMultiMerchantCartCheckout(db, {
      userId: 'guest',
      buyerName: 'Amina Hassan',
      actorRole: 'guest',
      isGuest: true,
      items: [
        { productId: p1.id, quantity: 5 },
        { productId: p1.id, quantity: 5 },
        { productId: p2.id, quantity: 2 },
      ],
      delivery: VALID_DELIVERY,
      payMethod: 'mpesa',
      merchantPayments: [
        { merchant: 'Betty Home', orderNumber: 'BYL-TEST01', mpesaCode: 'MPESA1001A' },
        { merchant: 'Nairobi Gadgets', orderNumber: 'BYL-TEST02', mpesaCode: 'MPESA2002B' },
      ],
      nowMs: Date.UTC(2026, 9, 10, 12, 0, 0),
    });

    assert.equal(res.orders.length, 2);
    const bettyOrder = res.orders.find((o) => o.merchant === 'Betty Home')!;
    const gadgetsOrder = res.orders.find((o) => o.merchant === 'Nairobi Gadgets')!;
    assert.equal(bettyOrder.status, 'pending_approval');
    assert.equal(getOrderStatusLabel(bettyOrder.status), 'Awaiting merchant confirmation');
    assert.equal(bettyOrder.quantity, 10);
    assert.equal(bettyOrder.unitPrice, 1200);
    assert.equal(bettyOrder.itemSubtotal, 12000);
    assert.equal(bettyOrder.isGuest, true);
    assert.equal(gadgetsOrder.itemSubtotal, 8000);
    assert.equal(p1.stock, 90);
    assert.equal(p2.stock, 13);

    // Guest status lookup matches phone + order number
    const found = checkoutMod.lookupGuestOrderStatus(db, 'BYL-TEST01', '+254712345678');
    assert.ok(found);
    assert.equal(found?.orderNumber, 'BYL-TEST01');
    assert.equal(checkoutMod.lookupGuestOrderStatus(db, 'BYL-TEST01', '0799999999'), null);

    // Duplicate M-Pesa code across any existing order is rejected
    assert.throws(
      () =>
        checkoutMod.executeDirectOrderCheckout(db, {
          userId: 'guest',
          buyerName: 'Amina Hassan',
          actorRole: 'guest',
          isGuest: true,
          productId: p2.id,
          quantity: 1,
          country: 'Kenya',
          payMethod: 'mpesa',
          code: 'MPESA2002B',
          delivery: VALID_DELIVERY,
          requireDelivery: true,
        }),
      /Duplicate payment code/
    );

    // Declining an order restores stock cleanly
    checkoutMod.executeOrderDecision(db, {
      orderId: gadgetsOrder.id,
      action: 'decline',
      actorRole: 'merchant',
      actorMerchantName: 'Nairobi Gadgets',
      actorUserId: 'usr-merchant-1',
    });
    assert.equal(p2.stock, 15);
  });

  it('prevents merchant self-buy, locks loanCredit from Direct Buy, and lets merchants/lenders buy from other stores', () => {
    const db = storeMod.getDb();
    const membersDb = storeMod.getMembersDb();
    const member = membersDb.users[0];
    assert.ok(member);
    member.wallet = 5000;
    member.loanCredit = 4500; // only 500 personal funds available

    const pOwn = makeProduct({ id: 9201, m: 'Betty Home', till: '4091827', p: 2000, stock: 20 });
    db.products.unshift(pOwn);

    // Member cannot use borrowed loanCredit for Direct Buy
    assert.throws(
      () =>
        checkoutMod.executeDirectOrderCheckout(db, {
          userId: member.id,
          buyerName: member.username,
          actorRole: 'member',
          productId: pOwn.id,
          quantity: 1,
          country: 'Kenya',
          payMethod: 'wallet',
          delivery: VALID_DELIVERY,
          requireDelivery: true,
        }),
      /Borrowed loan credit/
    );

    // Merchant cannot buy from their own store
    assert.throws(
      () =>
        checkoutMod.executeDirectOrderCheckout(db, {
          userId: 'usr-merchant-1',
          buyerName: 'Betty Home',
          actorRole: 'merchant',
          actorMerchantName: 'Betty Home',
          productId: pOwn.id,
          quantity: 1,
          country: 'Kenya',
          payMethod: 'mpesa',
          code: 'MPESA778899',
          delivery: VALID_DELIVERY,
          requireDelivery: true,
        }),
      /cannot use Direct Buy on their own store/
    );

    // Another merchant or lender CAN Direct Buy via Manual M-Pesa
    const lenderOrder = checkoutMod.executeDirectOrderCheckout(db, {
      userId: 'usr-lender-1',
      buyerName: 'Apex Lender',
      actorRole: 'lender',
      productId: pOwn.id,
      quantity: 2,
      country: 'Kenya',
      payMethod: 'mpesa',
      code: 'MPESA889900',
      orderNumber: 'BYL-LEND01',
      delivery: VALID_DELIVERY,
      requireDelivery: true,
    });
    assert.equal(lenderOrder.order.status, 'pending_approval');
    assert.equal(lenderOrder.order.orderNumber, 'BYL-LEND01');
  });
});

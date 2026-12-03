import crypto from 'node:crypto';
import type { OrderGiftAttachment, OrderRecord, Product, Role } from '../src/types/buyoll.ts';
import {
  DEFAULT_CAMPAIGN_SETTINGS,
  EAST_AFRICA_COUNTRIES,
  evaluateFreeGift,
  evaluateFreeShipping,
  resolveProductCampaignPricing,
} from '../shared/promotions.ts';
import { K } from '../src/utils/format.ts';
import {
  type ServerDatabase,
  findUserByMerchantName,
  getMembersDb,
  getMerchantsDb,
  pushPrivateNote,
  saveDb,
  saveRoleDb,
} from './store.ts';

export class CheckoutError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface CheckoutInput {
  userId: string;
  buyerName: string;
  productId: number;
  quantity: number;
  country: string;
  payMethod: 'wallet' | 'mpesa';
  code?: string;
  idempotencyKey?: string;
  nowMs?: number;
}

export function executeDirectOrderCheckout(
  db: ServerDatabase,
  input: CheckoutInput
): { order: OrderRecord; idempotentReplay: boolean } {
  const nowMs = input.nowMs ?? Date.now();
  const idemKey = input.idempotencyKey?.trim() || undefined;
  db.orders = db.orders || [];

  if (idemKey) {
    const existing = db.orders.find(
      (o) => o.idempotencyKey === idemKey && o.userId === input.userId
    );
    if (existing) {
      return { order: existing, idempotentReplay: true };
    }
  }

  const quantity = Math.floor(Number(input.quantity) || 0);
  if (!Number.isFinite(quantity) || quantity < 1 || quantity > 50) {
    throw new CheckoutError(400, 'Choose a valid quantity between 1 and 50.');
  }

  const rawCountry = (input.country || 'Kenya').trim();
  const matchedCountry = EAST_AFRICA_COUNTRIES.find(
    (c) => c.toLowerCase() === rawCountry.toLowerCase()
  );
  if (!matchedCountry) {
    throw new CheckoutError(
      400,
      `Delivery is available across East Africa (${EAST_AFRICA_COUNTRIES.join(', ')}).`
    );
  }

  const product = db.products.find((p) => p.id === input.productId);
  if (!product) {
    throw new CheckoutError(404, 'Product not found.');
  }
  if (db.sus.includes(product.m)) {
    throw new CheckoutError(403, 'This merchant store is currently suspended.');
  }
  if (product.stock < quantity) {
    throw new CheckoutError(
      400,
      product.stock <= 0
        ? `"${product.n}" is currently out of stock.`
        : `Only ${product.stock} item(s) left in stock for "${product.n}".`
    );
  }

  // Server-authoritative campaign pricing & stock cap
  const campaignSettings = db.campaignSettings || DEFAULT_CAMPAIGN_SETTINGS;
  const activeCampaign = resolveProductCampaignPricing(product, campaignSettings, nowMs);
  let campaignApplied = activeCampaign;
  if (
    activeCampaign &&
    typeof activeCampaign.remainingStock === 'number' &&
    quantity > activeCampaign.remainingStock
  ) {
    if (activeCampaign.remainingStock <= 0) {
      campaignApplied = null;
    } else {
      throw new CheckoutError(
        400,
        `Only ${activeCampaign.remainingStock} item(s) remaining at the ${activeCampaign.label} deal price.`
      );
    }
  }

  const originalUnitPrice = product.p;
  const unitPrice = campaignApplied ? campaignApplied.campaignPrice : product.p;
  const itemSubtotal = unitPrice * quantity;
  const discountTotal = Math.max(0, (originalUnitPrice - unitPrice) * quantity);

  // Server-authoritative free shipping evaluation
  const shipEval = evaluateFreeShipping(product, {
    orderAmount: itemSubtotal,
    quantity,
    country: matchedCountry,
  });
  const shippingFee = shipEval.shippingFee;
  const merchantShippingCost = shipEval.merchantShippingCost;
  const freeShippingApplied = shipEval.offered && shipEval.eligible;
  const totalPaid = itemSubtotal + shippingFee;
  const merchantNetPayout = Math.max(0, itemSubtotal + shippingFee - merchantShippingCost);

  // Atomic check for free gift entitlement
  const giftEval = evaluateFreeGift(product, nowMs);
  const giftIncluded: OrderGiftAttachment | null =
    giftEval.available && giftEval.gift ? { ...giftEval.gift } : null;

  const payMethod = input.payMethod === 'mpesa' ? 'mpesa' : 'wallet';
  const rawCode = typeof input.code === 'string' ? input.code.trim().toUpperCase() : '';

  if (payMethod === 'mpesa') {
    if (!rawCode) {
      throw new CheckoutError(400, 'Enter your M-Pesa transaction code.');
    }
    const duplicate =
      db.groupPayments.some((gp) => gp.code === rawCode) ||
      db.deposits.some((d) => d.code === rawCode) ||
      db.orders.some((o) => o.code === rawCode);
    if (duplicate) {
      throw new CheckoutError(400, 'Duplicate payment code.');
    }
  }

  const membersDb = getMembersDb();
  const memberUser = membersDb.users.find((u) => u.id === input.userId);
  if (payMethod === 'wallet') {
    if (!memberUser) {
      throw new CheckoutError(404, 'Member wallet not found.');
    }
    const availablePersonalWallet = Math.max(
      0,
      memberUser.wallet - (memberUser.loanCredit || 0)
    );
    if (availablePersonalWallet < totalPaid) {
      if (memberUser.wallet >= totalPaid && (memberUser.loanCredit || 0) > 0) {
        throw new CheckoutError(
          400,
          `Direct checkout requires personal wallet funds (${K(totalPaid)} needed; personal balance ${K(availablePersonalWallet)}). Borrowed loan credit (${K(memberUser.loanCredit || 0)}) is reserved for active group installments.`
        );
      }
      throw new CheckoutError(
        400,
        `Insufficient wallet balance (${K(totalPaid)} required). Available: ${K(availablePersonalWallet)}.`
      );
    }
  }

  // Snapshot before mutating for safe rollback
  const prevMemberWallet = memberUser?.wallet ?? 0;
  const prevStock = product.stock;
  const prevGiftClaimed = product.freeGift?.claimedCount ?? 0;
  const targetOffer =
    campaignApplied && product.campaigns
      ? campaignApplied.type === 'black_friday'
        ? product.campaigns.blackFriday
        : product.campaigns.cyberMonday
      : null;
  const prevOfferSold = targetOffer?.soldCount ?? 0;

  const merchantsDb = getMerchantsDb();
  const merchantUserId = findUserByMerchantName(product.m)?.id;
  const merchantUser =
    merchantsDb.users.find(
      (u) => u.merchantName === product.m || u.username === product.m || u.id === merchantUserId
    ) || merchantsDb.users[0];
  const prevMerchantWallet = merchantUser?.wallet ?? 0;

  try {
    // 1. Atomic inventory, gift stock, and campaign cap update
    product.stock -= quantity;
    if (giftIncluded && product.freeGift) {
      product.freeGift.claimedCount = (product.freeGift.claimedCount || 0) + 1;
    }
    if (targetOffer) {
      targetOffer.soldCount = (targetOffer.soldCount || 0) + quantity;
    }

    const orderCode =
      payMethod === 'wallet'
        ? `ORD-${crypto.randomUUID().slice(0, 8).toUpperCase()}`
        : rawCode;

    if (payMethod === 'wallet' && memberUser) {
      memberUser.wallet -= totalPaid;
      saveRoleDb('member');

      if (merchantUser) {
        merchantUser.wallet += merchantNetPayout;
        saveRoleDb('merchant');
      }
    }

    const order: OrderRecord = {
      id: `ord-${crypto.randomUUID().slice(0, 12)}`,
      userId: input.userId,
      buyerName: input.buyerName,
      productId: product.id,
      productName: product.n,
      merchant: product.m,
      till: product.till,
      quantity,
      country: matchedCountry,
      originalUnitPrice,
      unitPrice,
      itemSubtotal,
      discountTotal,
      shippingFee,
      merchantShippingCost,
      freeShippingApplied,
      totalPaid,
      merchantNetPayout,
      campaignType: campaignApplied?.type || null,
      campaignLabel: campaignApplied?.label || null,
      giftIncluded,
      payMethod,
      code: orderCode,
      status: payMethod === 'wallet' ? 'paid' : 'pending_approval',
      idempotencyKey: idemKey,
      createdAt: new Date(nowMs).toISOString(),
    };

    db.orders.unshift(order);

    const giftText = giftIncluded ? ` + 🎁 Gift included: ${giftIncluded.name}` : '';
    const shipText = freeShippingApplied
      ? 'Free Shipping'
      : shippingFee > 0
        ? `Shipping ${K(shippingFee)}`
        : 'Standard shipping';

    if (payMethod === 'wallet') {
      db.tx.unshift(
        {
          userId: input.userId,
          t: `Direct Order (${product.n} × ${quantity}${giftIncluded ? ' + Free Gift' : ''})`,
          a: -totalPaid,
          d: 'Just now',
          k: 'c',
          r: 'member',
        },
        {
          userId: merchantUser?.id || merchantUserId,
          t: `Direct Sale (${input.buyerName} · ${orderCode}${merchantShippingCost > 0 ? ` · -${K(merchantShippingCost)} shipping` : ''})`,
          a: merchantNetPayout,
          d: 'Just now',
          k: 'p',
          r: 'merchant',
        }
      );

      pushPrivateNote(db, {
        r: 'member',
        userId: input.userId,
        category: 'payment',
        t: `Order ${orderCode} confirmed: ${product.n} × ${quantity} (${K(totalPaid)}, ${shipText})${giftText}.`,
      });
      pushPrivateNote(db, {
        r: 'merchant',
        userId: merchantUser?.id || merchantUserId,
        category: 'payment',
        t: `New paid order ${orderCode} from ${input.buyerName}: ${product.n} × ${quantity} (${matchedCountry}). Credited ${K(merchantNetPayout)}${merchantShippingCost > 0 ? ` after ${K(merchantShippingCost)} free-shipping cost` : ''}${giftText}.`,
      });
    } else {
      pushPrivateNote(db, {
        r: 'member',
        userId: input.userId,
        category: 'payment',
        t: `Order submitted: ${product.n} × ${quantity} (${K(totalPaid)}, M-Pesa ${orderCode}, ${shipText})${giftText}. Pending ${product.m} confirmation.`,
      });
      pushPrivateNote(db, {
        r: 'merchant',
        userId: merchantUser?.id || merchantUserId,
        category: 'approval',
        t: `New M-Pesa order ${orderCode} (${K(totalPaid)}) from ${input.buyerName} for ${product.n} × ${quantity}${giftText}. Approve in Orders & Fulfillment.`,
      });
    }

    saveDb();
    return { order, idempotentReplay: false };
  } catch (err) {
    // Rollback on persistence failure
    product.stock = prevStock;
    if (product.freeGift) product.freeGift.claimedCount = prevGiftClaimed;
    if (targetOffer) targetOffer.soldCount = prevOfferSold;
    if (memberUser) {
      memberUser.wallet = prevMemberWallet;
      try {
        saveRoleDb('member');
      } catch {
        // ignore secondary rollback failure
      }
    }
    if (merchantUser) {
      merchantUser.wallet = prevMerchantWallet;
      try {
        saveRoleDb('merchant');
      } catch {
        // ignore secondary rollback failure
      }
    }
    throw err;
  }
}

export function executeOrderDecision(
  db: ServerDatabase,
  params: {
    orderId: string;
    action: 'approve' | 'decline' | 'fulfill';
    actorRole: Role;
    actorMerchantName: string;
    actorUserId: string;
  }
): OrderRecord {
  db.orders = db.orders || [];
  const order = db.orders.find((o) => o.id === params.orderId);
  if (!order) {
    throw new CheckoutError(404, 'Order not found.');
  }

  if (params.actorRole === 'merchant' && order.merchant !== params.actorMerchantName) {
    throw new CheckoutError(403, 'You can only manage orders for your own store.');
  }

  const product = db.products.find((p) => p.id === order.productId);

  if (params.action === 'fulfill') {
    if (order.status !== 'paid') {
      throw new CheckoutError(400, 'Only paid orders can be marked fulfilled.');
    }
    order.status = 'fulfilled';
    order.fulfilledAt = new Date().toISOString();
    pushPrivateNote(db, {
      r: 'member',
      userId: order.userId,
      category: 'group',
      t: `📦 Order ${order.code} (${order.productName} × ${order.quantity}${order.giftIncluded ? ` + 🎁 ${order.giftIncluded.name}` : ''}) has been marked fulfilled by ${order.merchant}.`,
    });
    saveDb();
    return order;
  }

  if (order.status !== 'pending_approval') {
    throw new CheckoutError(400, 'Only pending orders can be approved or declined.');
  }

  if (params.action === 'decline') {
    order.status = 'declined';
    if (product) {
      product.stock += order.quantity;
      if (order.giftIncluded && product.freeGift) {
        product.freeGift.claimedCount = Math.max(0, (product.freeGift.claimedCount || 0) - 1);
      }
      if (order.campaignType && product.campaigns) {
        const offer =
          order.campaignType === 'black_friday'
            ? product.campaigns.blackFriday
            : product.campaigns.cyberMonday;
        if (offer) {
          offer.soldCount = Math.max(0, (offer.soldCount || 0) - order.quantity);
        }
      }
    }
    pushPrivateNote(db, {
      r: 'member',
      userId: order.userId,
      category: 'approval',
      t: `Order ${order.code} for ${order.productName} was declined by ${order.merchant}.`,
    });
    saveDb();
    return order;
  }

  // Approve pending M-Pesa order
  order.status = 'paid';
  const merchantsDb = getMerchantsDb();
  const merchantUserId = findUserByMerchantName(order.merchant)?.id || params.actorUserId;
  const merchantUser =
    merchantsDb.users.find(
      (u) => u.merchantName === order.merchant || u.username === order.merchant || u.id === merchantUserId
    ) || merchantsDb.users[0];
  if (merchantUser) {
    merchantUser.wallet += order.merchantNetPayout;
    saveRoleDb('merchant');
  }

  db.tx.unshift(
    {
      userId: order.userId,
      t: `M-Pesa Order (${order.productName} × ${order.quantity}${order.giftIncluded ? ' + Free Gift' : ''})`,
      a: -order.totalPaid,
      d: 'Just now',
      k: 'c',
      r: 'member',
    },
    {
      userId: merchantUser?.id || merchantUserId,
      t: `Approved Order (${order.buyerName} · ${order.code}${order.merchantShippingCost > 0 ? ` · -${K(order.merchantShippingCost)} shipping` : ''})`,
      a: order.merchantNetPayout,
      d: 'Just now',
      k: 'p',
      r: 'merchant',
    }
  );

  const giftText = order.giftIncluded ? ` + 🎁 Gift included: ${order.giftIncluded.name}` : '';
  pushPrivateNote(db, {
    r: 'member',
    userId: order.userId,
    category: 'approval',
    t: `Order ${order.code} approved by ${order.merchant}! ${order.productName} × ${order.quantity}${giftText}.`,
  });
  pushPrivateNote(db, {
    r: 'merchant',
    userId: merchantUser?.id || merchantUserId,
    category: 'payment',
    t: `Approved order ${order.code} (${K(order.merchantNetPayout)} net payout)${giftText}.`,
  });

  saveDb();
  return order;
}

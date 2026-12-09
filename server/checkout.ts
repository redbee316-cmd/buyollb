import crypto from 'node:crypto';
import type {
  DeliveryDetails,
  GuestOrderReceipt,
  OrderGiftAttachment,
  OrderLineItem,
  OrderRecord,
  Product,
  Role,
} from '../src/types/buyoll.ts';
import {
  DEFAULT_CAMPAIGN_SETTINGS,
  EAST_AFRICA_COUNTRIES,
  evaluateFreeGift,
  evaluateFreeShipping,
} from '../shared/promotions.ts';
import {
  generateOrderReference,
  getConfiguredMaxOrderQty,
  getEffectiveMoq,
  normalizePhoneForCompare,
  resolveDirectBuyUnitPrice,
  validateDeliveryDetails,
  validateMpesaCodeFormat,
} from '../shared/directBuy.ts';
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
  actorRole?: Role | 'guest';
  actorMerchantName?: string;
  isGuest?: boolean;
  productId: number;
  quantity: number;
  country: string;
  payMethod: 'wallet' | 'mpesa';
  code?: string;
  orderNumber?: string;
  delivery?: Partial<DeliveryDetails>;
  requireDelivery?: boolean;
  idempotencyKey?: string;
  nowMs?: number;
}

function isDuplicateMpesaCode(db: ServerDatabase, code: string): boolean {
  return (
    db.groupPayments.some((gp) => gp.code.toUpperCase() === code) ||
    db.deposits.some((d) => d.code.toUpperCase() === code) ||
    (db.orders || []).some((o) => o.code.toUpperCase() === code)
  );
}

function sanitizeOrderNumberInput(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
  if (clean.length < 4 || clean.length > 24) return undefined;
  return clean;
}

function nextUniqueOrderNumber(db: ServerDatabase, candidate?: string): string {
  const used = new Set(
    (db.orders || []).map((o) => (o.orderNumber || o.code || '').toUpperCase())
  );
  if (candidate && !used.has(candidate)) return candidate;
  for (let i = 0; i < 10; i += 1) {
    const gen = generateOrderReference('BYL');
    if (!used.has(gen)) return gen;
  }
  return `BYL-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
}

export function executeDirectOrderCheckout(
  db: ServerDatabase,
  input: CheckoutInput
): { order: OrderRecord; idempotentReplay: boolean } {
  const nowMs = input.nowMs ?? Date.now();
  const idemKey = input.idempotencyKey?.trim() || undefined;
  const actorRole: Role | 'guest' = input.isGuest ? 'guest' : input.actorRole || 'member';
  db.orders = db.orders || [];

  if (idemKey) {
    const existing = db.orders.find(
      (o) => o.idempotencyKey === idemKey && o.userId === input.userId
    );
    if (existing) {
      return { order: existing, idempotentReplay: true };
    }
  }

  let validatedDelivery: DeliveryDetails | undefined;
  if (input.requireDelivery || input.delivery) {
    const delCheck = validateDeliveryDetails({
      fullName: input.delivery?.fullName || input.buyerName,
      phone: input.delivery?.phone || '',
      country: input.delivery?.country || input.country || 'Kenya',
      town: input.delivery?.town || '',
      street: input.delivery?.street || '',
    });
    if (delCheck.error || !delCheck.delivery) {
      throw new CheckoutError(400, delCheck.error || 'Invalid delivery details.');
    }
    validatedDelivery = delCheck.delivery;
  }

  const rawCountry = (validatedDelivery?.country || input.country || 'Kenya').trim();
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
  if ((db.hidden || []).includes(product.id)) {
    throw new CheckoutError(404, 'This product is no longer available.');
  }
  if (db.sus.includes(product.m)) {
    throw new CheckoutError(403, 'This merchant store is currently suspended.');
  }
  if (
    actorRole === 'merchant' &&
    input.actorMerchantName &&
    product.m.toLowerCase() === input.actorMerchantName.toLowerCase()
  ) {
    throw new CheckoutError(403, 'Merchants cannot use Direct Buy on their own store products.');
  }

  const moq = getEffectiveMoq(product);
  const configuredCap = getConfiguredMaxOrderQty(product);
  const quantity = Math.floor(Number(input.quantity) || 0);
  if (!Number.isFinite(quantity) || quantity < 1) {
    throw new CheckoutError(400, 'Choose a valid quantity of at least 1.');
  }
  if (quantity < moq) {
    throw new CheckoutError(
      400,
      `Minimum Order Quantity (MOQ) for "${product.n}" is ${moq} unit(s).`
    );
  }
  if (quantity > configuredCap) {
    throw new CheckoutError(
      400,
      `Maximum Direct Buy quantity for "${product.n}" is ${configuredCap} unit(s).`
    );
  }
  if (product.stock < quantity) {
    throw new CheckoutError(
      400,
      product.stock <= 0
        ? `"${product.n}" is currently out of stock.`
        : `Only ${product.stock} item(s) left in stock for "${product.n}".`
    );
  }

  // Server-authoritative bulk tier + campaign pricing & stock cap
  const campaignSettings = db.campaignSettings || DEFAULT_CAMPAIGN_SETTINGS;
  let priceRes = resolveDirectBuyUnitPrice(product, quantity, campaignSettings, nowMs);
  if (
    priceRes.activeCampaign &&
    typeof priceRes.activeCampaign.remainingStock === 'number' &&
    quantity > priceRes.activeCampaign.remainingStock
  ) {
    if (priceRes.activeCampaign.remainingStock <= 0) {
      priceRes = resolveDirectBuyUnitPrice(product, quantity, campaignSettings, nowMs, {
        ignoreCampaign: true,
      });
    } else {
      throw new CheckoutError(
        400,
        `Only ${priceRes.activeCampaign.remainingStock} item(s) remaining at the ${priceRes.activeCampaign.label} deal price.`
      );
    }
  }

  const originalUnitPrice = priceRes.originalUnitPrice;
  const unitPrice = priceRes.unitPrice;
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
  if (payMethod === 'wallet' && actorRole !== 'member') {
    throw new CheckoutError(
      403,
      'Manual M-Pesa payment directly to the merchant Paybill/Till is required for this checkout.'
    );
  }

  let rawCode = '';
  if (payMethod === 'mpesa') {
    const mpesaCheck = validateMpesaCodeFormat(typeof input.code === 'string' ? input.code : '');
    if (!mpesaCheck.valid) {
      throw new CheckoutError(400, mpesaCheck.error || 'Enter your M-Pesa transaction code.');
    }
    rawCode = mpesaCheck.code;
    if (isDuplicateMpesaCode(db, rawCode)) {
      throw new CheckoutError(400, 'Duplicate payment code.');
    }
  }

  const membersDb = getMembersDb();
  const memberUser =
    actorRole === 'member' ? membersDb.users.find((u) => u.id === input.userId) : undefined;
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
          `Direct Buy requires personal wallet funds (${K(totalPaid)} needed; personal balance ${K(availablePersonalWallet)}). Borrowed loan credit (${K(memberUser.loanCredit || 0)}) is reserved for active group installments.`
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
  const campaignApplied = priceRes.activeCampaign;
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

    const orderNumber = nextUniqueOrderNumber(db, sanitizeOrderNumberInput(input.orderNumber));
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

    const lineItem: OrderLineItem = {
      productId: product.id,
      productName: product.n,
      quantity,
      originalUnitPrice,
      unitPrice,
      itemSubtotal,
      discountTotal,
      campaignType: campaignApplied?.type || null,
      campaignLabel: campaignApplied?.label || null,
      shippingFee,
      freeShippingApplied,
      merchantShippingCost,
      giftIncluded,
    };

    const effectiveBuyerName = validatedDelivery?.fullName || input.buyerName;

    const order: OrderRecord = {
      id: `ord-${crypto.randomUUID().slice(0, 12)}`,
      orderNumber,
      userId: input.userId,
      buyerName: effectiveBuyerName,
      isGuest: actorRole === 'guest' || Boolean(input.isGuest) || undefined,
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
      giftsIncluded: giftIncluded ? [giftIncluded] : undefined,
      items: [lineItem],
      delivery: validatedDelivery,
      payMethod,
      code: orderCode,
      status: payMethod === 'wallet' ? 'paid' : 'pending_approval',
      idempotencyKey: idemKey,
      createdAt: new Date(nowMs).toISOString(),
    };

    db.orders.unshift(order);

    if (validatedDelivery && actorRole !== 'guest' && input.userId && input.userId !== 'guest') {
      db.deliveryProfileByUser = db.deliveryProfileByUser || {};
      db.deliveryProfileByUser[input.userId] = validatedDelivery;
    }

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
          t: `Direct Buy (${product.n} × ${quantity}${giftIncluded ? ' + Free Gift' : ''})`,
          a: -totalPaid,
          d: 'Just now',
          k: 'c',
          r: 'member',
        },
        {
          userId: merchantUser?.id || merchantUserId,
          t: `Direct Buy Sale (${effectiveBuyerName} · ${orderNumber}${merchantShippingCost > 0 ? ` · -${K(merchantShippingCost)} shipping` : ''})`,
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
        t: `Direct Buy ${orderNumber} confirmed: ${product.n} × ${quantity} (${K(totalPaid)}, ${shipText})${giftText}.`,
      });
      pushPrivateNote(db, {
        r: 'merchant',
        userId: merchantUser?.id || merchantUserId,
        category: 'payment',
        t: `New paid Direct Buy ${orderNumber} from ${effectiveBuyerName}: ${product.n} × ${quantity} (${matchedCountry}). Credited ${K(merchantNetPayout)}${merchantShippingCost > 0 ? ` after ${K(merchantShippingCost)} free-shipping cost` : ''}${giftText}.`,
      });
    } else {
      if (actorRole !== 'guest') {
        const buyerRole: Role =
          actorRole === 'merchant' || actorRole === 'lender' ? actorRole : 'member';
        pushPrivateNote(db, {
          r: buyerRole,
          userId: input.userId,
          category: 'payment',
          t: `Direct Buy ${orderNumber} submitted: ${product.n} × ${quantity} (${K(totalPaid)}, M-Pesa ${orderCode}, ${shipText})${giftText}. Awaiting ${product.m} confirmation.`,
        });
      }
      pushPrivateNote(db, {
        r: 'merchant',
        userId: merchantUser?.id || merchantUserId,
        category: 'approval',
        t: `New Direct Buy order ${orderNumber} (M-Pesa ${orderCode} · ${K(totalPaid)}) from ${effectiveBuyerName} for ${product.n} × ${quantity}${giftText}. Confirm in Direct Buy Orders & Fulfillment.`,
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

export interface MultiCartCheckoutInput {
  userId: string;
  buyerName: string;
  actorRole: Role | 'guest';
  actorMerchantName?: string;
  isGuest?: boolean;
  items: Array<{ productId: number; quantity: number }>;
  delivery: Partial<DeliveryDetails>;
  payMethod: 'wallet' | 'mpesa';
  merchantPayments?: Array<{
    merchant: string;
    orderNumber?: string;
    mpesaCode?: string;
  }>;
  idempotencyKey?: string;
  clearServerCart?: boolean;
  nowMs?: number;
}

export function executeMultiMerchantCartCheckout(
  db: ServerDatabase,
  input: MultiCartCheckoutInput
): { orders: OrderRecord[]; batchId: string; idempotentReplay: boolean } {
  const nowMs = input.nowMs ?? Date.now();
  const idemKey = input.idempotencyKey?.trim() || undefined;
  const actorRole: Role | 'guest' = input.isGuest ? 'guest' : input.actorRole;
  db.orders = db.orders || [];

  if (idemKey) {
    const existingBatch = db.orders.filter(
      (o) => o.idempotencyKey === idemKey && o.userId === input.userId
    );
    if (existingBatch.length > 0) {
      return {
        orders: existingBatch,
        batchId: existingBatch[0].checkoutBatchId || existingBatch[0].id,
        idempotentReplay: true,
      };
    }
  }

  const delCheck = validateDeliveryDetails(input.delivery);
  if (delCheck.error || !delCheck.delivery) {
    throw new CheckoutError(400, delCheck.error || 'Enter complete delivery details.');
  }
  const delivery = delCheck.delivery;

  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new CheckoutError(400, 'Your Direct Buy cart is empty.');
  }

  // Deduplicate repeated productIds cleanly by summing quantities
  const dedupedQty = new Map<number, number>();
  for (const rawItem of input.items) {
    const pid = Number(rawItem?.productId);
    const qty = Math.floor(Number(rawItem?.quantity) || 0);
    if (!Number.isFinite(pid) || pid <= 0 || !Number.isFinite(qty) || qty < 1) {
      throw new CheckoutError(400, 'Invalid item or quantity in cart.');
    }
    dedupedQty.set(pid, (dedupedQty.get(pid) || 0) + qty);
  }

  const payMethod: 'wallet' | 'mpesa' = input.payMethod === 'wallet' ? 'wallet' : 'mpesa';
  if (payMethod === 'wallet' && actorRole !== 'member') {
    throw new CheckoutError(
      403,
      'Guests and non-member accounts must pay via Manual M-Pesa directly to each merchant Paybill/Till.'
    );
  }

  const campaignSettings = db.campaignSettings || DEFAULT_CAMPAIGN_SETTINGS;

  interface ValidatedCartLine {
    product: Product;
    quantity: number;
    lineItem: OrderLineItem;
    campaignType?: 'black_friday' | 'cyber_monday' | null;
    giftIncluded: OrderGiftAttachment | null;
    merchantShippingCost: number;
    totalPaid: number;
    merchantNetPayout: number;
  }

  const merchantGroups = new Map<string, ValidatedCartLine[]>();

  for (const [productId, quantity] of dedupedQty.entries()) {
    const product = db.products.find((p) => p.id === productId);
    if (!product || (db.hidden || []).includes(product.id)) {
      throw new CheckoutError(
        404,
        `Product #${productId} is no longer available. Remove it from your cart to continue.`
      );
    }
    if (db.sus.includes(product.m)) {
      throw new CheckoutError(
        403,
        `Store "${product.m}" is currently suspended. Remove "${product.n}" from your cart.`
      );
    }
    if (
      actorRole === 'merchant' &&
      input.actorMerchantName &&
      product.m.toLowerCase() === input.actorMerchantName.toLowerCase()
    ) {
      throw new CheckoutError(
        403,
        `You cannot purchase "${product.n}" from your own store.`
      );
    }

    const moq = getEffectiveMoq(product);
    const configuredCap = getConfiguredMaxOrderQty(product);
    if (quantity < moq) {
      throw new CheckoutError(
        400,
        `"${product.n}" requires a minimum order quantity (MOQ) of ${moq} units.`
      );
    }
    if (quantity > configuredCap) {
      throw new CheckoutError(
        400,
        `Maximum order quantity for "${product.n}" is ${configuredCap} units.`
      );
    }
    if (product.stock < quantity) {
      throw new CheckoutError(
        400,
        product.stock <= 0
          ? `"${product.n}" is now out of stock. Remove it from your cart to continue.`
          : `Only ${product.stock} unit(s) left in stock for "${product.n}". Update quantity in cart.`
      );
    }

    let priceRes = resolveDirectBuyUnitPrice(product, quantity, campaignSettings, nowMs);
    if (
      priceRes.activeCampaign &&
      typeof priceRes.activeCampaign.remainingStock === 'number' &&
      quantity > priceRes.activeCampaign.remainingStock
    ) {
      if (priceRes.activeCampaign.remainingStock <= 0) {
        priceRes = resolveDirectBuyUnitPrice(product, quantity, campaignSettings, nowMs, {
          ignoreCampaign: true,
        });
      } else {
        throw new CheckoutError(
          400,
          `Only ${priceRes.activeCampaign.remainingStock} unit(s) of "${product.n}" remain at the ${priceRes.activeCampaign.label} deal price.`
        );
      }
    }

    const unitPrice = priceRes.unitPrice;
    const originalUnitPrice = priceRes.originalUnitPrice;
    const itemSubtotal = unitPrice * quantity;
    const discountTotal = Math.max(0, (originalUnitPrice - unitPrice) * quantity);
    const shipEval = evaluateFreeShipping(product, {
      orderAmount: itemSubtotal,
      quantity,
      country: delivery.country,
    });
    const shippingFee = shipEval.shippingFee;
    const merchantShippingCost = shipEval.merchantShippingCost;
    const freeShippingApplied = shipEval.offered && shipEval.eligible;
    const totalPaid = itemSubtotal + shippingFee;
    const merchantNetPayout = Math.max(0, itemSubtotal + shippingFee - merchantShippingCost);
    const giftEval = evaluateFreeGift(product, nowMs);
    const giftIncluded: OrderGiftAttachment | null =
      giftEval.available && giftEval.gift ? { ...giftEval.gift } : null;

    const line: ValidatedCartLine = {
      product,
      quantity,
      lineItem: {
        productId: product.id,
        productName: product.n,
        quantity,
        originalUnitPrice,
        unitPrice,
        itemSubtotal,
        discountTotal,
        campaignType: priceRes.activeCampaign?.type || null,
        campaignLabel: priceRes.activeCampaign?.label || null,
        shippingFee,
        freeShippingApplied,
        merchantShippingCost,
        giftIncluded,
      },
      campaignType: priceRes.activeCampaign?.type || null,
      giftIncluded,
      merchantShippingCost,
      totalPaid,
      merchantNetPayout,
    };

    const list = merchantGroups.get(product.m) || [];
    list.push(line);
    merchantGroups.set(product.m, list);
  }

  // Validate per-merchant payment codes (M-Pesa) OR personal wallet balance (Member only)
  const merchantPayMap = new Map<string, { orderNumber: string; mpesaCode: string }>();
  if (payMethod === 'mpesa') {
    const usedBatchCodes = new Set<string>();
    const paymentsList = Array.isArray(input.merchantPayments) ? input.merchantPayments : [];
    for (const merchantName of merchantGroups.keys()) {
      const entry = paymentsList.find(
        (mp) => (mp.merchant || '').trim().toLowerCase() === merchantName.toLowerCase()
      );
      const codeCheck = validateMpesaCodeFormat(entry?.mpesaCode || '');
      if (!codeCheck.valid) {
        throw new CheckoutError(
          400,
          `${merchantName}: ${codeCheck.error || 'Enter a valid M-Pesa transaction code.'}`
        );
      }
      if (usedBatchCodes.has(codeCheck.code)) {
        throw new CheckoutError(
          400,
          `Duplicate payment code "${codeCheck.code}" across merchants. Each merchant payment requires its own unique M-Pesa code.`
        );
      }
      if (isDuplicateMpesaCode(db, codeCheck.code)) {
        throw new CheckoutError(400, `Duplicate payment code "${codeCheck.code}".`);
      }
      usedBatchCodes.add(codeCheck.code);
      merchantPayMap.set(merchantName, {
        orderNumber: nextUniqueOrderNumber(db, sanitizeOrderNumberInput(entry?.orderNumber)),
        mpesaCode: codeCheck.code,
      });
    }
  } else {
    for (const merchantName of merchantGroups.keys()) {
      merchantPayMap.set(merchantName, {
        orderNumber: nextUniqueOrderNumber(db),
        mpesaCode: `ORD-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
      });
    }
  }

  const grandTotal = Array.from(merchantGroups.values())
    .flat()
    .reduce((sum, l) => sum + l.totalPaid, 0);

  const membersDb = getMembersDb();
  const memberUser =
    actorRole === 'member' ? membersDb.users.find((u) => u.id === input.userId) : undefined;
  if (payMethod === 'wallet') {
    if (!memberUser) {
      throw new CheckoutError(404, 'Member wallet not found.');
    }
    const availablePersonalWallet = Math.max(
      0,
      memberUser.wallet - (memberUser.loanCredit || 0)
    );
    if (availablePersonalWallet < grandTotal) {
      if (memberUser.wallet >= grandTotal && (memberUser.loanCredit || 0) > 0) {
        throw new CheckoutError(
          400,
          `Direct Buy requires personal wallet funds (${K(grandTotal)} needed; personal balance ${K(availablePersonalWallet)}). Borrowed loan credit (${K(memberUser.loanCredit || 0)}) is reserved for active group installments.`
        );
      }
      throw new CheckoutError(
        400,
        `Insufficient personal wallet balance (${K(grandTotal)} required; available ${K(availablePersonalWallet)}).`
      );
    }
  }

  // Snapshot for rollback
  const snapshots = Array.from(merchantGroups.values())
    .flat()
    .map((line) => ({
      product: line.product,
      prevStock: line.product.stock,
      prevGiftClaimed: line.product.freeGift?.claimedCount ?? 0,
      offer:
        line.campaignType && line.product.campaigns
          ? line.campaignType === 'black_friday'
            ? line.product.campaigns.blackFriday
            : line.product.campaigns.cyberMonday
          : null,
      prevOfferSold:
        line.campaignType && line.product.campaigns
          ? (line.campaignType === 'black_friday'
              ? line.product.campaigns.blackFriday?.soldCount
              : line.product.campaigns.cyberMonday?.soldCount) ?? 0
          : 0,
    }));
  const prevMemberWallet = memberUser?.wallet ?? 0;
  const merchantsDb = getMerchantsDb();
  const merchantWalletSnapshot = new Map<string, { userId: string; prevWallet: number }>();
  for (const mUser of merchantsDb.users) {
    merchantWalletSnapshot.set(mUser.id, { userId: mUser.id, prevWallet: mUser.wallet });
  }

  const batchId = `batch-${crypto.randomUUID().slice(0, 10)}`;
  const createdOrders: OrderRecord[] = [];

  try {
    if (payMethod === 'wallet' && memberUser) {
      memberUser.wallet -= grandTotal;
      saveRoleDb('member');
    }

    for (const [merchantName, lines] of merchantGroups.entries()) {
      const paymentInfo = merchantPayMap.get(merchantName)!;
      const firstLine = lines[0];
      const totalQty = lines.reduce((s, l) => s + l.quantity, 0);
      const itemSubtotal = lines.reduce((s, l) => s + l.lineItem.itemSubtotal, 0);
      const discountTotal = lines.reduce((s, l) => s + l.lineItem.discountTotal, 0);
      const shippingFee = lines.reduce((s, l) => s + l.lineItem.shippingFee, 0);
      const merchantShippingCost = lines.reduce((s, l) => s + l.merchantShippingCost, 0);
      const totalPaid = lines.reduce((s, l) => s + l.totalPaid, 0);
      const merchantNetPayout = lines.reduce((s, l) => s + l.merchantNetPayout, 0);
      const freeShippingApplied = lines.some((l) => l.lineItem.freeShippingApplied);
      const giftsIncluded = lines
        .map((l) => l.giftIncluded)
        .filter((g): g is OrderGiftAttachment => Boolean(g));

      for (const l of lines) {
        l.product.stock -= l.quantity;
        if (l.giftIncluded && l.product.freeGift) {
          l.product.freeGift.claimedCount = (l.product.freeGift.claimedCount || 0) + 1;
        }
        if (l.campaignType && l.product.campaigns) {
          const offer =
            l.campaignType === 'black_friday'
              ? l.product.campaigns.blackFriday
              : l.product.campaigns.cyberMonday;
          if (offer) {
            offer.soldCount = (offer.soldCount || 0) + l.quantity;
          }
        }
      }

      const merchantUserId = findUserByMerchantName(merchantName)?.id;
      const merchantUser =
        merchantsDb.users.find(
          (u) =>
            u.merchantName === merchantName ||
            u.username === merchantName ||
            u.id === merchantUserId
        ) || merchantsDb.users[0];

      if (payMethod === 'wallet' && merchantUser) {
        merchantUser.wallet += merchantNetPayout;
        saveRoleDb('merchant');
      }

      const summaryProductName =
        lines.length === 1
          ? firstLine.product.n
          : `${firstLine.product.n} + ${lines.length - 1} more item${lines.length - 1 > 1 ? 's' : ''}`;

      const order: OrderRecord = {
        id: `ord-${crypto.randomUUID().slice(0, 12)}`,
        orderNumber: paymentInfo.orderNumber,
        checkoutBatchId: batchId,
        userId: input.userId,
        buyerName: delivery.fullName,
        isGuest: actorRole === 'guest' || Boolean(input.isGuest) || undefined,
        productId: firstLine.product.id,
        productName: summaryProductName,
        merchant: merchantName,
        till: firstLine.product.till,
        quantity: totalQty,
        country: delivery.country,
        originalUnitPrice: firstLine.lineItem.originalUnitPrice,
        unitPrice: firstLine.lineItem.unitPrice,
        itemSubtotal,
        discountTotal,
        campaignType: firstLine.campaignType || null,
        campaignLabel: firstLine.lineItem.campaignLabel || null,
        shippingFee,
        freeShippingApplied,
        merchantShippingCost,
        totalPaid,
        merchantNetPayout,
        giftIncluded: giftsIncluded[0] || null,
        giftsIncluded: giftsIncluded.length > 0 ? giftsIncluded : undefined,
        items: lines.map((l) => l.lineItem),
        delivery,
        payMethod,
        code: paymentInfo.mpesaCode,
        status: payMethod === 'wallet' ? 'paid' : 'pending_approval',
        idempotencyKey: idemKey,
        createdAt: new Date(nowMs).toISOString(),
      };

      db.orders.unshift(order);
      createdOrders.push(order);

      const giftText =
        giftsIncluded.length > 0
          ? ` + 🎁 Gifts: ${giftsIncluded.map((g) => g.name).join(', ')}`
          : '';

      if (payMethod === 'wallet') {
        db.tx.unshift(
          {
            userId: input.userId,
            t: `Direct Buy (${summaryProductName} × ${totalQty})`,
            a: -totalPaid,
            d: 'Just now',
            k: 'c',
            r: 'member',
          },
          {
            userId: merchantUser?.id || merchantUserId,
            t: `Direct Buy Sale (${delivery.fullName} · ${paymentInfo.orderNumber})`,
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
          t: `Direct Buy ${paymentInfo.orderNumber} (${merchantName}) confirmed: ${summaryProductName} × ${totalQty} (${K(totalPaid)})${giftText}.`,
        });
        pushPrivateNote(db, {
          r: 'merchant',
          userId: merchantUser?.id || merchantUserId,
          category: 'payment',
          t: `New paid Direct Buy ${paymentInfo.orderNumber} from ${delivery.fullName}: ${lines.length} item(s), ${totalQty} pcs (${delivery.town}, ${delivery.country}). Credited ${K(merchantNetPayout)}${giftText}.`,
        });
      } else {
        if (actorRole !== 'guest') {
          const buyerRole: Role =
            actorRole === 'merchant' || actorRole === 'lender' ? actorRole : 'member';
          pushPrivateNote(db, {
            r: buyerRole,
            userId: input.userId,
            category: 'payment',
            t: `Direct Buy ${paymentInfo.orderNumber} sent to ${merchantName} (${K(totalPaid)}, M-Pesa ${paymentInfo.mpesaCode}). Awaiting merchant confirmation.`,
          });
        }
        pushPrivateNote(db, {
          r: 'merchant',
          userId: merchantUser?.id || merchantUserId,
          category: 'approval',
          t: `New Direct Buy order ${paymentInfo.orderNumber} (M-Pesa ${paymentInfo.mpesaCode} · ${K(totalPaid)}) from ${delivery.fullName} (${delivery.phone}, ${delivery.town}, ${delivery.country}). Confirm in Direct Buy Orders & Fulfillment.`,
        });
      }
    }

    if (actorRole !== 'guest' && input.userId && input.userId !== 'guest') {
      db.deliveryProfileByUser = db.deliveryProfileByUser || {};
      db.deliveryProfileByUser[input.userId] = delivery;
      if (input.clearServerCart !== false) {
        db.cartByUser = db.cartByUser || {};
        db.cartByUser[input.userId] = [];
      }
    }

    saveDb();
    return { orders: createdOrders, batchId, idempotentReplay: false };
  } catch (err) {
    for (const snap of snapshots) {
      snap.product.stock = snap.prevStock;
      if (snap.product.freeGift) snap.product.freeGift.claimedCount = snap.prevGiftClaimed;
      if (snap.offer) snap.offer.soldCount = snap.prevOfferSold;
    }
    if (memberUser) {
      memberUser.wallet = prevMemberWallet;
      try {
        saveRoleDb('member');
      } catch {
        // ignore secondary rollback failure
      }
    }
    let modifiedMerchant = false;
    for (const mUser of merchantsDb.users) {
      const snap = merchantWalletSnapshot.get(mUser.id);
      if (snap && mUser.wallet !== snap.prevWallet) {
        mUser.wallet = snap.prevWallet;
        modifiedMerchant = true;
      }
    }
    if (modifiedMerchant) {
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

  const orderRef = order.orderNumber || order.code;

  if (params.action === 'fulfill') {
    if (order.status !== 'paid') {
      throw new CheckoutError(400, 'Only paid orders can be marked fulfilled.');
    }
    order.status = 'fulfilled';
    order.fulfilledAt = new Date().toISOString();
    if (!order.isGuest && order.userId !== 'guest') {
      pushPrivateNote(db, {
        r: 'member',
        userId: order.userId,
        category: 'group',
        t: `📦 Direct Buy ${orderRef} (${order.productName} × ${order.quantity}${order.giftIncluded ? ` + 🎁 ${order.giftIncluded.name}` : ''}) has been marked fulfilled by ${order.merchant}.`,
      });
    }
    saveDb();
    return order;
  }

  if (order.status !== 'pending_approval') {
    throw new CheckoutError(400, 'Only pending orders can be approved or declined.');
  }

  if (params.action === 'decline') {
    order.status = 'declined';
    const itemsToRestore =
      Array.isArray(order.items) && order.items.length > 0
        ? order.items
        : [
            {
              productId: order.productId,
              quantity: order.quantity,
              giftIncluded: order.giftIncluded,
              campaignType: order.campaignType,
            },
          ];

    for (const line of itemsToRestore) {
      const product = db.products.find((p) => p.id === line.productId);
      if (!product) continue;
      product.stock += line.quantity;
      if (line.giftIncluded && product.freeGift) {
        product.freeGift.claimedCount = Math.max(0, (product.freeGift.claimedCount || 0) - 1);
      }
      if (line.campaignType && product.campaigns) {
        const offer =
          line.campaignType === 'black_friday'
            ? product.campaigns.blackFriday
            : product.campaigns.cyberMonday;
        if (offer) {
          offer.soldCount = Math.max(0, (offer.soldCount || 0) - line.quantity);
        }
      }
    }

    if (!order.isGuest && order.userId !== 'guest') {
      pushPrivateNote(db, {
        r: 'member',
        userId: order.userId,
        category: 'approval',
        t: `Direct Buy ${orderRef} for ${order.productName} was declined by ${order.merchant}.`,
      });
    }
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
      t: `Direct Buy M-Pesa (${orderRef} · ${order.productName} × ${order.quantity}${order.giftIncluded ? ' + Free Gift' : ''})`,
      a: -order.totalPaid,
      d: 'Just now',
      k: 'c',
      r: 'member',
    },
    {
      userId: merchantUser?.id || merchantUserId,
      t: `Direct Buy Approved (${order.buyerName} · ${orderRef}${order.merchantShippingCost > 0 ? ` · -${K(order.merchantShippingCost)} shipping` : ''})`,
      a: order.merchantNetPayout,
      d: 'Just now',
      k: 'p',
      r: 'merchant',
    }
  );

  const giftText = order.giftIncluded ? ` + 🎁 Gift included: ${order.giftIncluded.name}` : '';
  if (!order.isGuest && order.userId !== 'guest') {
    pushPrivateNote(db, {
      r: 'member',
      userId: order.userId,
      category: 'approval',
      t: `Direct Buy ${orderRef} approved by ${order.merchant}! ${order.productName} × ${order.quantity}${giftText}.`,
    });
  }
  pushPrivateNote(db, {
    r: 'merchant',
    userId: merchantUser?.id || merchantUserId,
    category: 'payment',
    t: `Approved Direct Buy ${orderRef} (${K(order.merchantNetPayout)} net payout)${giftText}.`,
  });

  saveDb();
  return order;
}

export function lookupGuestOrderStatus(
  db: ServerDatabase,
  orderNumber: string,
  phone: string
): GuestOrderReceipt | null {
  const cleanOrderNo = (orderNumber || '').trim().toUpperCase();
  const cleanPhone = normalizePhoneForCompare(phone);
  if (!cleanOrderNo || !cleanPhone) return null;

  const order = (db.orders || []).find((o) => {
    const matchesOrder =
      (o.orderNumber && o.orderNumber.toUpperCase() === cleanOrderNo) ||
      o.code.toUpperCase() === cleanOrderNo;
    if (!matchesOrder) return false;
    const orderPhone = normalizePhoneForCompare(o.delivery?.phone || '');
    return orderPhone.length >= 6 && orderPhone === cleanPhone;
  });

  if (!order) return null;

  const items: OrderLineItem[] =
    Array.isArray(order.items) && order.items.length > 0
      ? order.items
      : [
          {
            productId: order.productId,
            productName: order.productName,
            quantity: order.quantity,
            originalUnitPrice: order.originalUnitPrice,
            unitPrice: order.unitPrice,
            itemSubtotal: order.itemSubtotal,
            discountTotal: order.discountTotal,
            campaignType: order.campaignType,
            campaignLabel: order.campaignLabel,
            shippingFee: order.shippingFee,
            freeShippingApplied: order.freeShippingApplied,
            merchantShippingCost: order.merchantShippingCost,
            giftIncluded: order.giftIncluded,
          },
        ];

  return {
    orderNumber: order.orderNumber || order.code,
    merchant: order.merchant,
    till: order.till,
    status: order.status,
    country: order.country,
    items,
    totalPaid: order.totalPaid,
    shippingFee: order.shippingFee,
    freeShippingApplied: order.freeShippingApplied,
    giftsIncluded:
      order.giftsIncluded || (order.giftIncluded ? [order.giftIncluded] : []),
    delivery: order.delivery || {
      fullName: order.buyerName,
      phone,
      country: order.country,
      town: '',
      street: '',
    },
    mpesaCode: order.code,
    createdAt: order.createdAt,
    fulfilledAt: order.fulfilledAt,
  };
}

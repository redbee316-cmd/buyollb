import type {
  CampaignSettings,
  CampaignType,
  CampaignWindowConfig,
  EffectiveCampaignState,
  FreeGiftConfig,
  FreeShippingConfig,
  GiftCatalogItem,
  OrderGiftAttachment,
  Product,
  ProductCampaignOffer,
  ProductCampaignsConfig,
} from '../src/types/buyoll.ts';

export const EAST_AFRICA_COUNTRIES = [
  'Kenya',
  'Uganda',
  'Tanzania',
  'Rwanda',
  'Burundi',
  'South Sudan',
] as const;

export const DEFAULT_STANDARD_SHIPPING_FEE = 250;

export const DEFAULT_CAMPAIGN_SETTINGS: CampaignSettings = {
  blackFriday: {
    enabled: true,
    label: 'Black Friday',
    startMonthDay: '11-24',
    endMonthDay: '11-30',
  },
  cyberMonday: {
    enabled: true,
    label: 'Cyber Monday',
    startMonthDay: '12-01',
    endMonthDay: '12-07',
  },
};

export const DEFAULT_GIFT_CATALOG: GiftCatalogItem[] = [
  { id: 'gift-phone-pouch', name: 'Protective Phone Pouch', active: true },
  { id: 'gift-screen-guard', name: 'Tempered Glass Screen Protector', active: true },
  { id: 'gift-laundry-bag', name: 'Travel Laundry Mesh Pouch', active: true },
  { id: 'gift-spatula-set', name: '3-Piece Wooden Kitchen Spatula Set', active: true },
  { id: 'gift-luggage-tag', name: 'Durable Travel Luggage Name Tag', active: true },
  { id: 'gift-cable-organizer', name: 'Braided Cable & Charger Organizer', active: true },
];

export function isValidMonthDay(mmdd: string): boolean {
  const m = /^(\d{2})-(\d{2})$/.exec(mmdd.trim());
  if (!m) return false;
  const month = Number(m[1]);
  const day = Number(m[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(2024, month - 1, day));
  return check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

function parseMonthDay(mmdd: string): { month: number; day: number } | null {
  if (!isValidMonthDay(mmdd)) return null;
  const [m, d] = mmdd.trim().split('-').map(Number);
  return { month: m, day: d };
}

/**
 * Resolves whether an annual recurring MM-DD window is active at `nowMs`.
 * Supports same-year windows (e.g. 11-24..11-30) and year-wrapping windows (e.g. 12-28..01-03).
 */
export function isCampaignWindowActive(
  windowCfg: CampaignWindowConfig | undefined | null,
  nowMs = Date.now()
): { active: boolean; startsAt: number; endsAt: number } {
  if (!windowCfg || !windowCfg.enabled) {
    return { active: false, startsAt: 0, endsAt: 0 };
  }
  const s = parseMonthDay(windowCfg.startMonthDay);
  const e = parseMonthDay(windowCfg.endMonthDay);
  if (!s || !e) {
    return { active: false, startsAt: 0, endsAt: 0 };
  }

  const now = new Date(nowMs);
  const year = now.getUTCFullYear();
  const sCode = s.month * 100 + s.day;
  const eCode = e.month * 100 + e.day;

  const candidates: Array<{ start: number; end: number }> = [];
  if (sCode <= eCode) {
    candidates.push({
      start: Date.UTC(year, s.month - 1, s.day, 0, 0, 0, 0),
      end: Date.UTC(year, e.month - 1, e.day, 23, 59, 59, 999),
    });
  } else {
    // Year-wrapping window: check [year-1 .. year] and [year .. year+1]
    candidates.push(
      {
        start: Date.UTC(year - 1, s.month - 1, s.day, 0, 0, 0, 0),
        end: Date.UTC(year, e.month - 1, e.day, 23, 59, 59, 999),
      },
      {
        start: Date.UTC(year, s.month - 1, s.day, 0, 0, 0, 0),
        end: Date.UTC(year + 1, e.month - 1, e.day, 23, 59, 59, 999),
      }
    );
  }

  for (const c of candidates) {
    if (nowMs >= c.start && nowMs <= c.end) {
      return { active: true, startsAt: c.start, endsAt: c.end };
    }
  }
  return { active: false, startsAt: candidates[0].start, endsAt: candidates[0].end };
}

export function computeOfferCampaignPrice(
  normalPrice: number,
  offer: ProductCampaignOffer | undefined | null
): { valid: boolean; price: number; discountPercent: number } {
  if (!offer || !offer.enabled || normalPrice <= 1) {
    return { valid: false, price: normalPrice, discountPercent: 0 };
  }

  let candidatePrice = normalPrice;
  if (typeof offer.campaignPrice === 'number' && Number.isFinite(offer.campaignPrice) && offer.campaignPrice > 0) {
    candidatePrice = Math.round(offer.campaignPrice);
  } else if (
    typeof offer.discountPercent === 'number' &&
    Number.isFinite(offer.discountPercent) &&
    offer.discountPercent > 0 &&
    offer.discountPercent < 100
  ) {
    candidatePrice = Math.round(normalPrice * (1 - offer.discountPercent / 100));
  }

  if (candidatePrice < 1 || candidatePrice >= normalPrice) {
    return { valid: false, price: normalPrice, discountPercent: 0 };
  }

  const discountPercent = Math.max(1, Math.round((1 - candidatePrice / normalPrice) * 100));
  return { valid: true, price: candidatePrice, discountPercent };
}

export function resolveProductCampaignPricing(
  product: Product,
  campaignSettings: CampaignSettings = DEFAULT_CAMPAIGN_SETTINGS,
  nowMs = Date.now()
): EffectiveCampaignState | null {
  const cfg = product.campaigns;
  if (!cfg) return null;

  const entries: Array<{
    type: CampaignType;
    windowCfg: CampaignWindowConfig;
    offer: ProductCampaignOffer | null | undefined;
  }> = [
    { type: 'black_friday', windowCfg: campaignSettings.blackFriday, offer: cfg.blackFriday },
    { type: 'cyber_monday', windowCfg: campaignSettings.cyberMonday, offer: cfg.cyberMonday },
  ];

  let best: EffectiveCampaignState | null = null;
  for (const item of entries) {
    if (!item.offer?.enabled) continue;
    const win = isCampaignWindowActive(item.windowCfg, nowMs);
    if (!win.active) continue;

    const soldCount = Math.max(0, Math.floor(item.offer.soldCount || 0));
    const stockLimit =
      typeof item.offer.stockLimit === 'number' && item.offer.stockLimit > 0
        ? Math.floor(item.offer.stockLimit)
        : null;
    if (stockLimit !== null && soldCount >= stockLimit) continue;

    const priced = computeOfferCampaignPrice(product.p, item.offer);
    if (!priced.valid) continue;

    const candidate: EffectiveCampaignState = {
      type: item.type,
      label: item.windowCfg.label || (item.type === 'black_friday' ? 'Black Friday' : 'Cyber Monday'),
      originalPrice: product.p,
      campaignPrice: priced.price,
      discountPercent: priced.discountPercent,
      endsAt: win.endsAt,
      stockLimit,
      soldCount,
      remainingStock: stockLimit !== null ? Math.max(0, stockLimit - soldCount) : null,
    };

    if (!best || candidate.campaignPrice < best.campaignPrice) {
      best = candidate;
    }
  }

  return best;
}

export function getEffectiveProductPrice(
  product: Product,
  campaignSettings: CampaignSettings = DEFAULT_CAMPAIGN_SETTINGS,
  nowMs = Date.now()
): number {
  const active = resolveProductCampaignPricing(product, campaignSettings, nowMs);
  return active ? active.campaignPrice : product.p;
}

export function evaluateFreeShipping(
  product: Product,
  params: { orderAmount: number; quantity: number; country?: string }
): {
  offered: boolean;
  eligible: boolean;
  shippingFee: number;
  merchantShippingCost: number;
  standardShippingFee: number;
  reason: string | null;
} {
  const fs = product.freeShipping;
  if (!fs || !fs.enabled) {
    return {
      offered: false,
      eligible: false,
      shippingFee: 0,
      merchantShippingCost: 0,
      standardShippingFee: 0,
      reason: null,
    };
  }

  const standardFee =
    typeof fs.standardShippingFee === 'number' && Number.isFinite(fs.standardShippingFee) && fs.standardShippingFee >= 0
      ? Math.round(fs.standardShippingFee)
      : DEFAULT_STANDARD_SHIPPING_FEE;

  const country = (params.country || 'Kenya').trim();
  const allowedCountries =
    Array.isArray(fs.countries) && fs.countries.length > 0
      ? fs.countries
      : [...EAST_AFRICA_COUNTRIES];

  if (!allowedCountries.some((c) => c.toLowerCase() === country.toLowerCase())) {
    return {
      offered: true,
      eligible: false,
      shippingFee: standardFee,
      merchantShippingCost: 0,
      standardShippingFee: standardFee,
      reason: `Free shipping is available for ${allowedCountries.join(', ')}`,
    };
  }

  if (typeof fs.minOrderAmount === 'number' && fs.minOrderAmount > 0 && params.orderAmount < fs.minOrderAmount) {
    return {
      offered: true,
      eligible: false,
      shippingFee: standardFee,
      merchantShippingCost: 0,
      standardShippingFee: standardFee,
      reason: `Free shipping applies on orders of KSh ${fs.minOrderAmount.toLocaleString()} or more`,
    };
  }

  if (typeof fs.minQuantity === 'number' && fs.minQuantity > 0 && params.quantity < fs.minQuantity) {
    return {
      offered: true,
      eligible: false,
      shippingFee: standardFee,
      merchantShippingCost: 0,
      standardShippingFee: standardFee,
      reason: `Free shipping applies for ${fs.minQuantity}+ items`,
    };
  }

  return {
    offered: true,
    eligible: true,
    shippingFee: 0,
    merchantShippingCost: standardFee,
    standardShippingFee: standardFee,
    reason: null,
  };
}

export function formatFreeShippingConditionNote(fs: FreeShippingConfig | undefined | null): string | null {
  if (!fs || !fs.enabled) return null;
  const parts: string[] = [];
  if (typeof fs.minOrderAmount === 'number' && fs.minOrderAmount > 0) {
    parts.push(`over KSh ${fs.minOrderAmount.toLocaleString()}`);
  }
  if (typeof fs.minQuantity === 'number' && fs.minQuantity > 0) {
    parts.push(`${fs.minQuantity}+ pcs`);
  }
  if (
    Array.isArray(fs.countries) &&
    fs.countries.length > 0 &&
    fs.countries.length < EAST_AFRICA_COUNTRIES.length
  ) {
    parts.push(fs.countries.join(', '));
  }
  if (typeof fs.estimatedDays === 'number' && fs.estimatedDays > 0) {
    parts.push(`Est. ${fs.estimatedDays}d`);
  }
  return parts.length > 0 ? parts.join(' · ') : 'All East Africa orders';
}

export function evaluateFreeGift(
  product: Product,
  nowMs = Date.now()
): {
  available: boolean;
  remainingStock: number | null;
  gift: OrderGiftAttachment | null;
  reason?: 'disabled' | 'not_started' | 'expired' | 'out_of_stock';
} {
  const fg = product.freeGift;
  if (!fg || !fg.enabled || !fg.name || !fg.name.trim()) {
    return { available: false, remainingStock: null, gift: null, reason: 'disabled' };
  }

  if (fg.startsAt) {
    const startMs = Date.parse(fg.startsAt);
    if (Number.isFinite(startMs) && nowMs < startMs) {
      return { available: false, remainingStock: null, gift: null, reason: 'not_started' };
    }
  }

  if (fg.endsAt) {
    const endParsed = /^\d{4}-\d{2}-\d{2}$/.test(fg.endsAt.trim())
      ? Date.parse(`${fg.endsAt.trim()}T23:59:59.999Z`)
      : Date.parse(fg.endsAt);
    if (Number.isFinite(endParsed) && nowMs > endParsed) {
      return { available: false, remainingStock: null, gift: null, reason: 'expired' };
    }
  }

  const claimed = Math.max(0, Math.floor(fg.claimedCount || 0));
  const limit =
    typeof fg.stockLimit === 'number' && fg.stockLimit > 0 ? Math.floor(fg.stockLimit) : null;

  if (limit !== null && claimed >= limit) {
    return { available: false, remainingStock: 0, gift: null, reason: 'out_of_stock' };
  }

  return {
    available: true,
    remainingStock: limit !== null ? Math.max(0, limit - claimed) : null,
    gift: {
      giftId: fg.catalogGiftId || null,
      name: fg.name.trim(),
      imageUrl: fg.imageUrl || null,
    },
  };
}

export function formatCountdownMs(msRemaining: number): string {
  if (msRemaining <= 0) return 'Ended';
  const totalSec = Math.floor(msRemaining / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return days > 0 ? `${days}d ${pad(hours)}h ${pad(mins)}m` : `${pad(hours)}h ${pad(mins)}m ${pad(secs)}s`;
}

export function validateAndNormalizeProductOptions(
  normalPrice: number,
  input: {
    freeShipping?: FreeShippingConfig | null;
    freeGift?: FreeGiftConfig | null;
    campaigns?: ProductCampaignsConfig | null;
  },
  campaignSettings: CampaignSettings,
  giftCatalog: GiftCatalogItem[],
  nowMs = Date.now(),
  existingProduct?: Product
): {
  error?: string;
  freeShipping?: FreeShippingConfig | null;
  freeGift?: FreeGiftConfig | null;
  campaigns?: ProductCampaignsConfig | null;
} {
  let freeShipping: FreeShippingConfig | null | undefined = undefined;
  if (input.freeShipping !== undefined) {
    if (!input.freeShipping || !input.freeShipping.enabled) {
      freeShipping = null;
    } else {
      const rawCountries = Array.isArray(input.freeShipping.countries)
        ? input.freeShipping.countries
            .map((c) => c.trim())
            .filter((c) => EAST_AFRICA_COUNTRIES.some((ea) => ea.toLowerCase() === c.toLowerCase()))
        : [...EAST_AFRICA_COUNTRIES];
      const countries =
        rawCountries.length > 0
          ? rawCountries.map(
              (c) => EAST_AFRICA_COUNTRIES.find((ea) => ea.toLowerCase() === c.toLowerCase()) || c
            )
          : [...EAST_AFRICA_COUNTRIES];

      const minOrderAmount =
        input.freeShipping.minOrderAmount !== undefined &&
        input.freeShipping.minOrderAmount !== null &&
        Number(input.freeShipping.minOrderAmount) > 0
          ? Math.round(Number(input.freeShipping.minOrderAmount))
          : null;
      const minQuantity =
        input.freeShipping.minQuantity !== undefined &&
        input.freeShipping.minQuantity !== null &&
        Number(input.freeShipping.minQuantity) > 0
          ? Math.floor(Number(input.freeShipping.minQuantity))
          : null;
      const estimatedDays =
        input.freeShipping.estimatedDays !== undefined &&
        input.freeShipping.estimatedDays !== null &&
        Number(input.freeShipping.estimatedDays) > 0
          ? Math.floor(Number(input.freeShipping.estimatedDays))
          : null;
      const standardShippingFee =
        input.freeShipping.standardShippingFee !== undefined &&
        input.freeShipping.standardShippingFee !== null &&
        Number(input.freeShipping.standardShippingFee) >= 0
          ? Math.round(Number(input.freeShipping.standardShippingFee))
          : DEFAULT_STANDARD_SHIPPING_FEE;

      freeShipping = {
        enabled: true,
        minOrderAmount,
        minQuantity,
        countries,
        estimatedDays,
        standardShippingFee,
      };
    }
  }

  let freeGift: FreeGiftConfig | null | undefined = undefined;
  if (input.freeGift !== undefined) {
    if (!input.freeGift || !input.freeGift.enabled) {
      freeGift = null;
    } else {
      const catalogItem = input.freeGift.catalogGiftId
        ? giftCatalog.find((g) => g.id === input.freeGift?.catalogGiftId)
        : undefined;
      const giftName = (catalogItem?.name || input.freeGift.name || '').trim();
      if (giftName.length < 2 || giftName.length > 80) {
        return { error: 'Enter a valid free gift name (2–80 characters).' };
      }

      const rawGiftImg = (input.freeGift.imageUrl || catalogItem?.imageUrl || '').trim();
      const imageUrl =
        rawGiftImg.startsWith('/uploads/gifts/') || rawGiftImg.startsWith('/uploads/')
          ? rawGiftImg
          : null;

      const stockLimit =
        input.freeGift.stockLimit !== undefined &&
        input.freeGift.stockLimit !== null &&
        Number(input.freeGift.stockLimit) > 0
          ? Math.floor(Number(input.freeGift.stockLimit))
          : null;
      const startsAt =
        typeof input.freeGift.startsAt === 'string' && input.freeGift.startsAt.trim()
          ? input.freeGift.startsAt.trim()
          : null;
      const endsAt =
        typeof input.freeGift.endsAt === 'string' && input.freeGift.endsAt.trim()
          ? input.freeGift.endsAt.trim()
          : null;

      if (startsAt && endsAt && Date.parse(endsAt) < Date.parse(startsAt)) {
        return { error: 'Free gift end date cannot be earlier than the start date.' };
      }

      freeGift = {
        enabled: true,
        catalogGiftId: catalogItem?.id || null,
        name: giftName,
        imageUrl,
        stockLimit,
        claimedCount: existingProduct?.freeGift?.claimedCount || 0,
        startsAt,
        endsAt,
      };
    }
  }

  let campaigns: ProductCampaignsConfig | null | undefined = undefined;
  if (input.campaigns !== undefined) {
    if (!input.campaigns) {
      campaigns = null;
    } else {
      const validateSingleCampaign = (
        label: string,
        offer: ProductCampaignOffer | null | undefined,
        windowCfg: CampaignWindowConfig,
        existingOffer?: ProductCampaignOffer | null
      ): { error?: string; offer?: ProductCampaignOffer | null } => {
        if (!offer || !offer.enabled) return { offer: null };

        const win = isCampaignWindowActive(windowCfg, nowMs);
        if (!win.active) {
          return {
            error: `${label} opt-in requires an active ${label} campaign window (${windowCfg.startMonthDay} to ${windowCfg.endMonthDay}).`,
          };
        }

        const priced = computeOfferCampaignPrice(normalPrice, offer);
        if (!priced.valid) {
          return {
            error: `${label} campaign price must be lower than the normal price (KSh ${normalPrice.toLocaleString()}) and at least KSh 1.`,
          };
        }

        const stockLimit =
          offer.stockLimit !== undefined && offer.stockLimit !== null && Number(offer.stockLimit) > 0
            ? Math.floor(Number(offer.stockLimit))
            : null;

        return {
          offer: {
            enabled: true,
            campaignPrice: priced.price,
            discountPercent: priced.discountPercent,
            stockLimit,
            soldCount: existingOffer?.soldCount || 0,
          },
        };
      };

      const bfRes = validateSingleCampaign(
        'Black Friday',
        input.campaigns.blackFriday,
        campaignSettings.blackFriday,
        existingProduct?.campaigns?.blackFriday
      );
      if (bfRes.error) return { error: bfRes.error };

      const cmRes = validateSingleCampaign(
        'Cyber Monday',
        input.campaigns.cyberMonday,
        campaignSettings.cyberMonday,
        existingProduct?.campaigns?.cyberMonday
      );
      if (cmRes.error) return { error: cmRes.error };

      campaigns =
        bfRes.offer || cmRes.offer
          ? {
              blackFriday: bfRes.offer || null,
              cyberMonday: cmRes.offer || null,
            }
          : null;
    }
  }

  return { freeShipping, freeGift, campaigns };
}

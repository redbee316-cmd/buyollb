import type {
  BulkPriceTier,
  CampaignSettings,
  DeliveryDetails,
  EffectiveCampaignState,
  Product,
} from '../src/types/buyoll.ts';
import {
  DEFAULT_CAMPAIGN_SETTINGS,
  EAST_AFRICA_COUNTRIES,
  resolveProductCampaignPricing,
} from './promotions.ts';

export const DEFAULT_MAX_DIRECT_ORDER_QTY = 50;
export const ABSOLUTE_MAX_MERCHANT_ORDER_CAP = 100000;

export const DIRECT_BUY_EXPLANATION =
  'Direct Buy: pay once and get your item delivered, no group needed. Group Purchase: join a group of 1–10 members and pay in instalments with Lipa Polepole.';

export const DIRECT_BUY_COUNTRIES = ['Kenya', 'Uganda', 'Tanzania', 'Rwanda'] as const;

export function getEffectiveMoq(product: Pick<Product, 'moq'>): number {
  if (typeof product.moq === 'number' && Number.isFinite(product.moq) && product.moq >= 1) {
    return Math.floor(product.moq);
  }
  return 1;
}

export function getEffectiveMaxOrderQty(
  product: Pick<Product, 'stock' | 'maxOrderQty' | 'moq'>
): number {
  const configuredCap =
    typeof product.maxOrderQty === 'number' &&
    Number.isFinite(product.maxOrderQty) &&
    product.maxOrderQty >= 1
      ? Math.floor(product.maxOrderQty)
      : DEFAULT_MAX_DIRECT_ORDER_QTY;
  const stock = Math.max(0, Math.floor(Number(product.stock) || 0));
  return Math.min(stock, configuredCap);
}

export function getConfiguredMaxOrderQty(product: Pick<Product, 'maxOrderQty'>): number {
  if (
    typeof product.maxOrderQty === 'number' &&
    Number.isFinite(product.maxOrderQty) &&
    product.maxOrderQty >= 1
  ) {
    return Math.floor(product.maxOrderQty);
  }
  return DEFAULT_MAX_DIRECT_ORDER_QTY;
}

export function sortAndNormalizeBulkTiers(
  tiers: BulkPriceTier[] | null | undefined
): BulkPriceTier[] {
  if (!Array.isArray(tiers) || tiers.length === 0) return [];
  return tiers
    .map((t) => ({
      minQty: Math.floor(Number(t.minQty)),
      maxQty:
        t.maxQty !== undefined && t.maxQty !== null && String(t.maxQty).trim() !== ''
          ? Math.floor(Number(t.maxQty))
          : null,
      unitPrice: Math.round(Number(t.unitPrice)),
    }))
    .sort((a, b) => a.minQty - b.minQty);
}

export function validateDirectBuyProductConfig(
  normalPrice: number,
  input: {
    bulkTiers?: BulkPriceTier[] | null;
    moq?: number | null;
    maxOrderQty?: number | null;
    allowCampaignTierStack?: boolean | null;
  }
): {
  error?: string;
  bulkTiers?: BulkPriceTier[] | null;
  moq?: number | null;
  maxOrderQty?: number | null;
  allowCampaignTierStack?: boolean | null;
} {
  let moq: number | null | undefined = undefined;
  if (input.moq !== undefined) {
    if (input.moq === null || String(input.moq).trim() === '') {
      moq = null;
    } else {
      const parsedMoq = Number(input.moq);
      if (!Number.isFinite(parsedMoq) || !Number.isInteger(parsedMoq) || parsedMoq < 1) {
        return { error: 'Minimum Order Quantity (MOQ) must be a whole number of at least 1.' };
      }
      if (parsedMoq > ABSOLUTE_MAX_MERCHANT_ORDER_CAP) {
        return { error: `MOQ cannot exceed ${ABSOLUTE_MAX_MERCHANT_ORDER_CAP.toLocaleString()}.` };
      }
      moq = parsedMoq === 1 ? null : parsedMoq;
    }
  }

  let maxOrderQty: number | null | undefined = undefined;
  if (input.maxOrderQty !== undefined) {
    if (input.maxOrderQty === null || String(input.maxOrderQty).trim() === '') {
      maxOrderQty = null;
    } else {
      const parsedMax = Number(input.maxOrderQty);
      if (!Number.isFinite(parsedMax) || !Number.isInteger(parsedMax) || parsedMax < 1) {
        return { error: 'Maximum order quantity must be a whole number of at least 1.' };
      }
      if (parsedMax > ABSOLUTE_MAX_MERCHANT_ORDER_CAP) {
        return {
          error: `Maximum order quantity cannot exceed ${ABSOLUTE_MAX_MERCHANT_ORDER_CAP.toLocaleString()}.`,
        };
      }
      maxOrderQty = parsedMax;
    }
  }

  const effectiveMoq = moq ?? 1;
  const effectiveMax = maxOrderQty ?? DEFAULT_MAX_DIRECT_ORDER_QTY;
  if (effectiveMoq > effectiveMax) {
    return {
      error: `Minimum Order Quantity (${effectiveMoq}) cannot be greater than maximum order quantity (${effectiveMax}). Increase the max order quantity to ${effectiveMoq} or higher.`,
    };
  }

  let bulkTiers: BulkPriceTier[] | null | undefined = undefined;
  if (input.bulkTiers !== undefined) {
    if (!input.bulkTiers || input.bulkTiers.length === 0) {
      bulkTiers = null;
    } else {
      if (input.bulkTiers.length > 10) {
        return { error: 'You can add up to 10 bulk pricing tiers per product.' };
      }
      const rawSorted = input.bulkTiers
        .map((t) => ({
          minQty: Number(t.minQty),
          maxQty:
            t.maxQty !== undefined && t.maxQty !== null && String(t.maxQty).trim() !== ''
              ? Number(t.maxQty)
              : null,
          unitPrice: Number(t.unitPrice),
        }))
        .sort((a, b) => a.minQty - b.minQty);

      for (let i = 0; i < rawSorted.length; i += 1) {
        const tier = rawSorted[i];
        if (!Number.isFinite(tier.minQty) || !Number.isInteger(tier.minQty) || tier.minQty < 1) {
          return { error: `Bulk tier #${i + 1}: minimum quantity must be a whole number >= 1.` };
        }
        if (tier.maxQty !== null) {
          if (
            !Number.isFinite(tier.maxQty) ||
            !Number.isInteger(tier.maxQty) ||
            tier.maxQty < tier.minQty
          ) {
            return {
              error: `Bulk tier #${i + 1}: maximum quantity must be at least ${tier.minQty}.`,
            };
          }
        }
        if (!Number.isFinite(tier.unitPrice) || tier.unitPrice <= 0) {
          return { error: `Bulk tier #${i + 1}: unit price must be a positive amount.` };
        }
        const roundedPrice = Math.round(tier.unitPrice);
        if (roundedPrice > Math.round(normalPrice)) {
          return {
            error: `Bulk tier #${i + 1}: unit price (KSh ${roundedPrice.toLocaleString()}) cannot exceed the normal product price (KSh ${Math.round(normalPrice).toLocaleString()}).`,
          };
        }

        if (i > 0) {
          const prev = rawSorted[i - 1];
          if (prev.maxQty === null) {
            return {
              error: `Bulk tier starting at ${prev.minQty}+ must be the last tier (cannot overlap with tier starting at ${tier.minQty}).`,
            };
          }
          if (tier.minQty <= prev.maxQty) {
            return {
              error: `Bulk tiers overlap (${prev.minQty}–${prev.maxQty} overlaps with ${tier.minQty}).`,
            };
          }
          if (roundedPrice >= Math.round(prev.unitPrice)) {
            return {
              error: `Bulk tier price must strictly decrease as quantity increases (KSh ${roundedPrice.toLocaleString()} must be lower than KSh ${Math.round(prev.unitPrice).toLocaleString()}).`,
            };
          }
        }
      }

      bulkTiers = rawSorted.map((t) => ({
        minQty: t.minQty,
        maxQty: t.maxQty,
        unitPrice: Math.round(t.unitPrice),
      }));
    }
  }

  let allowCampaignTierStack: boolean | null | undefined = undefined;
  if (input.allowCampaignTierStack !== undefined) {
    allowCampaignTierStack = input.allowCampaignTierStack ? true : null;
  }

  return { bulkTiers, moq, maxOrderQty, allowCampaignTierStack };
}

export function findMatchingBulkTier(
  bulkTiers: BulkPriceTier[] | null | undefined,
  quantity: number
): BulkPriceTier | null {
  if (!Array.isArray(bulkTiers) || bulkTiers.length === 0) return null;
  const qty = Math.max(1, Math.floor(quantity));
  const sorted = sortAndNormalizeBulkTiers(bulkTiers);
  for (const tier of sorted) {
    if (qty >= tier.minQty && (tier.maxQty === null || tier.maxQty === undefined || qty <= tier.maxQty)) {
      return tier;
    }
  }
  return null;
}

export interface DirectBuyPriceResolution {
  originalUnitPrice: number;
  tierUnitPrice: number;
  unitPrice: number;
  appliedTier: BulkPriceTier | null;
  activeCampaign: EffectiveCampaignState | null;
  stacked: boolean;
  savingsPerUnit: number;
}

export function resolveDirectBuyUnitPrice(
  product: Product,
  quantity: number,
  campaignSettings: CampaignSettings = DEFAULT_CAMPAIGN_SETTINGS,
  nowMs = Date.now(),
  options?: { ignoreCampaign?: boolean }
): DirectBuyPriceResolution {
  const originalUnitPrice = Math.max(1, Math.round(product.p));
  const matchedTier = findMatchingBulkTier(product.bulkTiers, quantity);
  const tierUnitPrice = matchedTier ? matchedTier.unitPrice : originalUnitPrice;
  const activeCampaign = options?.ignoreCampaign
    ? null
    : resolveProductCampaignPricing(product, campaignSettings, nowMs);

  if (!activeCampaign) {
    return {
      originalUnitPrice,
      tierUnitPrice,
      unitPrice: tierUnitPrice,
      appliedTier: matchedTier,
      activeCampaign: null,
      stacked: false,
      savingsPerUnit: Math.max(0, originalUnitPrice - tierUnitPrice),
    };
  }

  // Campaign is active
  if (matchedTier && product.allowCampaignTierStack === true) {
    const stackedPrice = Math.max(
      1,
      Math.round(tierUnitPrice * (1 - activeCampaign.discountPercent / 100))
    );
    const unitPrice = Math.min(tierUnitPrice, stackedPrice);
    return {
      originalUnitPrice,
      tierUnitPrice,
      unitPrice,
      appliedTier: matchedTier,
      activeCampaign,
      stacked: true,
      savingsPerUnit: Math.max(0, originalUnitPrice - unitPrice),
    };
  }

  // Default: lowest price wins (never double-discount)
  const unitPrice = Math.min(tierUnitPrice, activeCampaign.campaignPrice);
  const usedTier = matchedTier && tierUnitPrice <= activeCampaign.campaignPrice ? matchedTier : null;
  return {
    originalUnitPrice,
    tierUnitPrice,
    unitPrice,
    appliedTier: usedTier,
    activeCampaign: unitPrice === activeCampaign.campaignPrice || usedTier === null ? activeCampaign : null,
    stacked: false,
    savingsPerUnit: Math.max(0, originalUnitPrice - unitPrice),
  };
}

export function getNextBulkTierHint(
  product: Pick<Product, 'bulkTiers' | 'p'>,
  currentQty: number
): { minQty: number; unitPrice: number; unitsNeeded: number } | null {
  const sorted = sortAndNormalizeBulkTiers(product.bulkTiers);
  if (sorted.length === 0) return null;
  const next = sorted.find((t) => t.minQty > currentQty);
  if (!next) return null;
  return {
    minQty: next.minQty,
    unitPrice: next.unitPrice,
    unitsNeeded: next.minQty - currentQty,
  };
}

export function formatBulkTierRange(tier: BulkPriceTier): string {
  return tier.maxQty != null ? `${tier.minQty}–${tier.maxQty} pcs` : `${tier.minQty}+ pcs`;
}

export function normalizePhoneForCompare(phone: string): string {
  const digits = (phone || '').replace(/\D+/g, '');
  if (!digits) return '';
  // Strip leading East Africa country codes to compare local subscriber digits consistently
  if (digits.startsWith('254') && digits.length >= 12) return digits.slice(3);
  if (digits.startsWith('256') && digits.length >= 12) return digits.slice(3);
  if (digits.startsWith('255') && digits.length >= 12) return digits.slice(3);
  if (digits.startsWith('250') && digits.length >= 12) return digits.slice(3);
  if (digits.startsWith('257') && digits.length >= 11) return digits.slice(3);
  if (digits.startsWith('211') && digits.length >= 12) return digits.slice(3);
  if (digits.startsWith('0') && digits.length >= 9) return digits.slice(1);
  return digits;
}

const COUNTRY_PHONE_RULES: Record<
  string,
  { example: string; regex: RegExp; hint: string }
> = {
  Kenya: {
    example: '0712345678 or +254712345678',
    regex: /^(?:\+?254|0)(?:7\d{8}|1\d{8})$/,
    hint: 'Kenya numbers must start with 07, 01, or +254 (e.g. 0712345678).',
  },
  Uganda: {
    example: '0772123456 or +256772123456',
    regex: /^(?:\+?256|0)(?:7\d{8}|3\d{8})$/,
    hint: 'Uganda numbers must start with 07, 03, or +256 (e.g. 0772123456).',
  },
  Tanzania: {
    example: '0754123456 or +255754123456',
    regex: /^(?:\+?255|0)[67]\d{8}$/,
    hint: 'Tanzania numbers must start with 06, 07, or +255 (e.g. 0754123456).',
  },
  Rwanda: {
    example: '0788123456 or +250788123456',
    regex: /^(?:\+?250|0)7[2389]\d{7}$/,
    hint: 'Rwanda numbers must start with 072, 073, 078, 079, or +250 (e.g. 0788123456).',
  },
  Burundi: {
    example: '+25779123456',
    regex: /^(?:\+?257|0)?[67]\d{7}$/,
    hint: 'Enter a valid Burundi mobile number (e.g. +25779123456).',
  },
  'South Sudan': {
    example: '+211921234567',
    regex: /^(?:\+?211|0)9\d{8}$/,
    hint: 'Enter a valid South Sudan mobile number (e.g. +211921234567).',
  },
};

export function validateCountryPhone(
  country: string,
  phone: string
): { valid: boolean; normalized: string; error?: string } {
  const trimmed = (phone || '').trim();
  const compact = trimmed.replace(/[\s()-]+/g, '');
  if (!compact) {
    return { valid: false, normalized: '', error: 'Enter your delivery phone number.' };
  }
  const matchedCountry =
    EAST_AFRICA_COUNTRIES.find((c) => c.toLowerCase() === (country || '').trim().toLowerCase()) ||
    'Kenya';
  const rule = COUNTRY_PHONE_RULES[matchedCountry] || COUNTRY_PHONE_RULES.Kenya;
  if (!rule.regex.test(compact)) {
    return { valid: false, normalized: compact, error: rule.hint };
  }
  return { valid: true, normalized: compact };
}

export function getCountryPhonePlaceholder(country: string): string {
  const matched =
    EAST_AFRICA_COUNTRIES.find((c) => c.toLowerCase() === (country || '').trim().toLowerCase()) ||
    'Kenya';
  return COUNTRY_PHONE_RULES[matched]?.example || '0712345678';
}

export function validateDeliveryDetails(
  raw: Partial<DeliveryDetails> | null | undefined
): { error?: string; delivery?: DeliveryDetails } {
  if (!raw) {
    return { error: 'Enter your delivery details.' };
  }
  const fullName = typeof raw.fullName === 'string' ? raw.fullName.trim() : '';
  if (fullName.length < 2 || fullName.length > 80) {
    return { error: 'Enter recipient full name (2–80 characters).' };
  }
  const rawCountry = typeof raw.country === 'string' ? raw.country.trim() : 'Kenya';
  const matchedCountry = EAST_AFRICA_COUNTRIES.find(
    (c) => c.toLowerCase() === rawCountry.toLowerCase()
  );
  if (!matchedCountry) {
    return {
      error: `Delivery is available across East Africa (${EAST_AFRICA_COUNTRIES.join(', ')}).`,
    };
  }
  const phoneCheck = validateCountryPhone(matchedCountry, typeof raw.phone === 'string' ? raw.phone : '');
  if (!phoneCheck.valid) {
    return { error: phoneCheck.error || 'Enter a valid phone number for the selected country.' };
  }
  const town = typeof raw.town === 'string' ? raw.town.trim() : '';
  if (town.length < 2 || town.length > 80) {
    return { error: 'Enter delivery town or county (2–80 characters).' };
  }
  const street = typeof raw.street === 'string' ? raw.street.trim() : '';
  if (street.length < 3 || street.length > 140) {
    return { error: 'Enter street, estate, or pickup station (3–140 characters).' };
  }
  return {
    delivery: {
      fullName,
      phone: phoneCheck.normalized,
      country: matchedCountry,
      town,
      street,
    },
  };
}

export function validateMpesaCodeFormat(rawCode: string): {
  valid: boolean;
  code: string;
  error?: string;
} {
  const code = (rawCode || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!code) {
    return { valid: false, code: '', error: 'Enter your M-Pesa transaction code.' };
  }
  if (!/^[A-Z0-9]{6,20}$/.test(code)) {
    return {
      valid: false,
      code,
      error: 'Enter a valid M-Pesa transaction code (6–20 letters/numbers, e.g. QF9387421).',
    };
  }
  return { valid: true, code };
}

export function generateOrderReference(prefix = 'BYL'): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  for (let i = 0; i < 6; i += 1) {
    suffix += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return `${prefix}-${suffix}`;
}

export function getOrderStatusLabel(
  status: 'paid' | 'pending_approval' | 'fulfilled' | 'declined'
): string {
  switch (status) {
    case 'pending_approval':
      return 'Awaiting merchant confirmation';
    case 'paid':
      return 'Paid · Preparing dispatch';
    case 'fulfilled':
      return 'Fulfilled';
    case 'declined':
      return 'Declined';
    default:
      return status;
  }
}

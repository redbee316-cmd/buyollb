import type {
  CampaignSettings,
  PublicTickerPayload,
  ResolvedTickerItem,
  TickerBadge,
  TickerItem,
  TickerItemType,
  TickerSettings,
} from '../src/types/buyoll.ts';
import { DEFAULT_CAMPAIGN_SETTINGS, isCampaignWindowActive } from './promotions.ts';

export const DEFAULT_TICKER_SETTINGS: TickerSettings = {
  enabled: true,
  speedSeconds: 32,
  maxItems: 8,
};

export const MANUAL_TICKER_TYPES: ReadonlyArray<{
  type: Exclude<TickerItemType, 'black_friday' | 'cyber_monday'>;
  label: string;
  defaultEmoji: string;
  defaultLink: string;
  requiresTerms: boolean;
}> = [
  { type: 'deals', label: 'Deals', defaultEmoji: '🔥', defaultLink: '#deals', requiresTerms: false },
  { type: 'promotion', label: 'Merchant Promotion', defaultEmoji: '📣', defaultLink: '#promos', requiresTerms: false },
  { type: 'ad', label: 'Advertisement', defaultEmoji: '📢', defaultLink: '#shop', requiresTerms: false },
  { type: 'win_car', label: 'Win a Car', defaultEmoji: '🚗', defaultLink: '#verified-shops', requiresTerms: true },
  { type: 'win_presents', label: 'Win Various Presents', defaultEmoji: '🎁', defaultLink: '#verified-shops', requiresTerms: true },
];

export const ALLOWED_TICKER_BADGES: ReadonlyArray<TickerBadge> = ['', 'Ad', 'Sponsored', 'Hot'];

const MAX_TICKER_TEXT_LENGTH = 60;

export function isPrizeTickerType(type: TickerItemType): boolean {
  return type === 'win_car' || type === 'win_presents';
}

/**
 * Strips HTML tags, angle brackets, and control characters so injected markup cannot persist or execute.
 */
export function sanitizeTickerText(raw: string, maxLen = MAX_TICKER_TEXT_LENGTH): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/<[^>]*>/g, ' ')
    .replace(/[<>]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
    .trim();
}

export function sanitizeTickerEmoji(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/<[^>]*>/g, '')
    .replace(/[<>]/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .slice(0, 8);
}

/**
 * Allows ONLY safe internal Buyoll routes/hash targets (#... or /...) or strict https:// URLs.
 * Rejects javascript:, data:, vbscript:, http:, protocol-relative //, etc.
 */
export function sanitizeSafeTickerUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('#') || (trimmed.startsWith('/') && !trimmed.startsWith('//'))) {
    if (trimmed.includes('\\') || /[\u0000-\u001F\u007F]/.test(trimmed)) return null;
    if (!/^[#/][a-zA-Z0-9_:/?=&.%+\-\s]{0,180}$/.test(trimmed)) return null;
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function hasGuaranteedPrizeWording(text: string): boolean {
  return /\b(guarantee[ds]?|100%\s*win|everyone\s+wins|sure\s+win|always\s+win|no\s+lose)\b/i.test(
    text
  );
}

function parseScheduleBound(raw: string | null | undefined, bound: 'start' | 'end'): number | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const ms = Date.parse(
      bound === 'start' ? `${trimmed}T00:00:00.000Z` : `${trimmed}T23:59:59.999Z`
    );
    return Number.isFinite(ms) ? ms : null;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

export function isTickerItemScheduledActive(item: TickerItem, nowMs = Date.now()): boolean {
  if (!item.enabled) return false;
  const startMs = parseScheduleBound(item.startsAt, 'start');
  if (startMs !== null && nowMs < startMs) return false;
  const endMs = parseScheduleBound(item.endsAt, 'end');
  if (endMs !== null && nowMs > endMs) return false;
  return true;
}

export function validateTickerSettings(input: unknown): {
  error?: string;
  settings?: TickerSettings;
} {
  if (!input || typeof input !== 'object') {
    return { error: 'Invalid ticker settings payload.' };
  }
  const obj = input as Record<string, unknown>;
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_TICKER_SETTINGS.enabled;

  const rawSpeed = Number(obj.speedSeconds ?? DEFAULT_TICKER_SETTINGS.speedSeconds);
  if (!Number.isFinite(rawSpeed) || rawSpeed < 20 || rawSpeed > 45) {
    return { error: 'Animation speed must be between 20 and 45 seconds per direction.' };
  }

  const rawMax = Number(obj.maxItems ?? DEFAULT_TICKER_SETTINGS.maxItems);
  if (!Number.isFinite(rawMax) || rawMax < 1 || rawMax > 20) {
    return { error: 'Maximum visible items must be between 1 and 20.' };
  }

  return {
    settings: {
      enabled,
      speedSeconds: Math.round(rawSpeed),
      maxItems: Math.floor(rawMax),
    },
  };
}

export function validateAndNormalizeTickerItem(
  input: unknown,
  opts: {
    verifiedShops: string[];
    existingId?: string;
    defaultPriority?: number;
  }
): { error?: string; item?: TickerItem } {
  if (!input || typeof input !== 'object') {
    return { error: 'Invalid ticker item payload.' };
  }
  const obj = input as Record<string, unknown>;
  const rawType = typeof obj.type === 'string' ? obj.type.trim() : '';

  if (rawType === 'black_friday' || rawType === 'cyber_monday') {
    return {
      error:
        'Black Friday and Cyber Monday ticker items are generated automatically from Admin Seasonal Campaign settings.',
    };
  }

  const allowedManual = MANUAL_TICKER_TYPES.find((t) => t.type === rawType);
  if (!allowedManual) {
    return { error: 'Select a valid ticker item type.' };
  }

  const text = sanitizeTickerText(String(obj.text ?? ''), MAX_TICKER_TEXT_LENGTH);
  if (text.length < 2) {
    return { error: 'Ticker text must be between 2 and 60 characters.' };
  }

  const emoji = sanitizeTickerEmoji(obj.emoji);

  const rawBadge = typeof obj.badge === 'string' ? obj.badge.trim() : '';
  if (!ALLOWED_TICKER_BADGES.includes(rawBadge as TickerBadge)) {
    return { error: 'Badge must be Ad, Sponsored, Hot, or None.' };
  }
  const badge = rawBadge as TickerBadge;

  const rawShop = typeof obj.verifiedShop === 'string' ? sanitizeTickerText(obj.verifiedShop, 80) : '';
  let verifiedShop: string | undefined;
  if (rawShop) {
    const matched = opts.verifiedShops.find((s) => s.toLowerCase() === rawShop.toLowerCase());
    if (!matched) {
      return { error: `Shop "${rawShop}" is not an active verified Buyoll shop.` };
    }
    verifiedShop = matched;
  }

  const rawLink = typeof obj.link === 'string' ? obj.link.trim() : '';
  let link: string | undefined;
  if (rawLink) {
    const safeLink = sanitizeSafeTickerUrl(rawLink);
    if (!safeLink) {
      return { error: 'Link must be a safe internal route (#... or /...) or an https:// URL.' };
    }
    link = safeLink;
  } else if (verifiedShop) {
    link = `#shop:${encodeURIComponent(verifiedShop)}`;
  }

  const rawTerms = typeof obj.termsUrl === 'string' ? obj.termsUrl.trim() : '';
  let termsUrl: string | undefined;
  if (rawTerms) {
    const safeTerms = sanitizeSafeTickerUrl(rawTerms);
    if (!safeTerms) {
      return {
        error: 'Terms & Conditions link must be a safe internal route (#... or /...) or an https:// URL.',
      };
    }
    termsUrl = safeTerms;
  }

  if (isPrizeTickerType(allowedManual.type)) {
    if (!termsUrl) {
      return {
        error:
          'Prize promotions (Win a Car / Win Presents) require a Terms & Conditions link for regional compliance.',
      };
    }
    if (hasGuaranteedPrizeWording(text)) {
      return {
        error:
          'Prize wording must remain accurate across KE/UG/TZ/RW and cannot promise or imply guaranteed winnings.',
      };
    }
  }

  const startsAtRaw = typeof obj.startsAt === 'string' ? obj.startsAt.trim() : '';
  const endsAtRaw = typeof obj.endsAt === 'string' ? obj.endsAt.trim() : '';
  let startsAt: string | null = null;
  let endsAt: string | null = null;

  if (startsAtRaw) {
    if (parseScheduleBound(startsAtRaw, 'start') === null) {
      return { error: 'Invalid start date format.' };
    }
    startsAt = startsAtRaw;
  }
  if (endsAtRaw) {
    if (parseScheduleBound(endsAtRaw, 'end') === null) {
      return { error: 'Invalid end date format.' };
    }
    endsAt = endsAtRaw;
  }
  if (startsAt && endsAt) {
    const sMs = parseScheduleBound(startsAt, 'start')!;
    const eMs = parseScheduleBound(endsAt, 'end')!;
    if (eMs < sMs) {
      return { error: 'End date cannot be earlier than start date.' };
    }
  }

  const rawPriority = Number(obj.priority ?? opts.defaultPriority ?? 1);
  const priority =
    Number.isFinite(rawPriority) && rawPriority >= 1
      ? Math.min(9999, Math.floor(rawPriority))
      : Math.max(1, opts.defaultPriority ?? 1);

  const enabled = obj.enabled !== false;

  const id =
    opts.existingId ||
    `tkr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

  return {
    item: {
      id,
      type: allowedManual.type,
      text,
      emoji: emoji || undefined,
      link,
      verifiedShop,
      badge: badge || undefined,
      termsUrl,
      startsAt,
      endsAt,
      priority,
      enabled,
    },
  };
}

export function buildPublicTicker(params: {
  tickerItems?: TickerItem[];
  tickerSettings?: TickerSettings;
  campaignSettings?: CampaignSettings;
  verifiedShops?: string[];
  nowMs?: number;
}): PublicTickerPayload {
  const nowMs = params.nowMs ?? Date.now();
  const settings: TickerSettings = {
    enabled: params.tickerSettings?.enabled ?? DEFAULT_TICKER_SETTINGS.enabled,
    speedSeconds:
      params.tickerSettings?.speedSeconds ?? DEFAULT_TICKER_SETTINGS.speedSeconds,
    maxItems: params.tickerSettings?.maxItems ?? DEFAULT_TICKER_SETTINGS.maxItems,
  };

  if (!settings.enabled) {
    return {
      enabled: false,
      speedSeconds: settings.speedSeconds,
      maxItems: settings.maxItems,
      items: [],
      generatedAt: nowMs,
    };
  }

  const campaignSettings = params.campaignSettings || DEFAULT_CAMPAIGN_SETTINGS;
  const resolved: ResolvedTickerItem[] = [];

  // Auto-generated Black Friday & Cyber Monday items directly from campaign settings
  const bfWin = isCampaignWindowActive(campaignSettings.blackFriday, nowMs);
  if (bfWin.active) {
    resolved.push({
      id: 'auto-black-friday',
      type: 'black_friday',
      text: `${sanitizeTickerText(campaignSettings.blackFriday.label || 'Black Friday', 32)} Deals Live`,
      emoji: '🖤',
      link: '#black-friday',
      badge: 'Hot',
      endsAtMs: bfWin.endsAt,
      isCampaignAuto: true,
    });
  }

  const cmWin = isCampaignWindowActive(campaignSettings.cyberMonday, nowMs);
  if (cmWin.active) {
    resolved.push({
      id: 'auto-cyber-monday',
      type: 'cyber_monday',
      text: `${sanitizeTickerText(campaignSettings.cyberMonday.label || 'Cyber Monday', 32)} Deals Live`,
      emoji: '💻',
      link: '#cyber-monday',
      badge: 'Hot',
      endsAtMs: cmWin.endsAt,
      isCampaignAuto: true,
    });
  }

  const verifiedSet = params.verifiedShops
    ? new Set(params.verifiedShops.map((s) => s.toLowerCase()))
    : null;

  const activeManual = (params.tickerItems || [])
    .filter((item) => {
      if (item.type === 'black_friday' || item.type === 'cyber_monday') return false;
      if (!isTickerItemScheduledActive(item, nowMs)) return false;
      if (item.verifiedShop && verifiedSet && !verifiedSet.has(item.verifiedShop.toLowerCase())) {
        return false;
      }
      return true;
    })
    .slice()
    .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));

  for (const item of activeManual) {
    const safeLink = item.link
      ? sanitizeSafeTickerUrl(item.link) || undefined
      : item.verifiedShop
        ? `#shop:${encodeURIComponent(item.verifiedShop)}`
        : undefined;
    const safeTerms = item.termsUrl
      ? sanitizeSafeTickerUrl(item.termsUrl) || undefined
      : undefined;

    if (isPrizeTickerType(item.type) && !safeTerms) {
      continue;
    }

    resolved.push({
      id: item.id,
      type: item.type,
      text: sanitizeTickerText(item.text, MAX_TICKER_TEXT_LENGTH),
      emoji: item.emoji ? sanitizeTickerEmoji(item.emoji) : undefined,
      link: safeLink,
      verifiedShop: item.verifiedShop,
      badge: item.badge || undefined,
      termsUrl: safeTerms,
      endsAtMs: null,
      isCampaignAuto: false,
    });
  }

  return {
    enabled: true,
    speedSeconds: Math.max(20, Math.min(45, Math.round(settings.speedSeconds))),
    maxItems: Math.max(1, Math.min(20, Math.floor(settings.maxItems))),
    items: resolved.slice(0, Math.max(1, Math.min(20, Math.floor(settings.maxItems)))),
    generatedAt: nowMs,
  };
}

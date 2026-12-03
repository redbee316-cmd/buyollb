import React, { useEffect, useMemo, useRef, useState } from 'react';
import { formatCountdownMs } from '../../shared/promotions';
import { sanitizeSafeTickerUrl } from '../../shared/ticker';
import type { PublicTickerPayload, ResolvedTickerItem } from '../types/buyoll';
import { api } from '../api/client';

let cachedTickerPayload: PublicTickerPayload | null = null;
let cachedTickerFetchedAt = 0;
const CLIENT_CACHE_TTL_MS = 60_000;

export function resetClientTickerCache() {
  cachedTickerPayload = null;
  cachedTickerFetchedAt = 0;
}

export function usePublicTicker(refreshSignal = 0): PublicTickerPayload | null {
  const [payload, setPayload] = useState<PublicTickerPayload | null>(() => cachedTickerPayload);

  useEffect(() => {
    let active = true;

    const load = async (force = false) => {
      const now = Date.now();
      if (
        !force &&
        cachedTickerPayload &&
        now - cachedTickerFetchedAt < CLIENT_CACHE_TTL_MS
      ) {
        if (active) setPayload(cachedTickerPayload);
        return;
      }
      try {
        const next = await api.fetchPublicTicker();
        cachedTickerPayload = next;
        cachedTickerFetchedAt = Date.now();
        if (active) setPayload(next);
      } catch {
        // Safe fallback: keep cached payload if any, or render nothing without console noise
      }
    };

    void load(refreshSignal > 0);

    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void load(true);
      }
    }, CLIENT_CACHE_TTL_MS);

    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [refreshSignal]);

  return payload;
}

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false
  );

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setReduced(mq.matches);
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);

  return reduced;
}

interface TickerActionProps {
  item: ResolvedTickerItem;
  nowMs: number;
  onInternalNavigate: (link: string, item: ResolvedTickerItem) => void;
  onOpenTermsModal: (item: ResolvedTickerItem) => void;
}

const TickerPillItem: React.FC<TickerActionProps> = ({
  item,
  nowMs,
  onInternalNavigate,
  onOpenTermsModal,
}) => {
  const safeLink = item.link ? sanitizeSafeTickerUrl(item.link) : null;
  const safeTerms = item.termsUrl ? sanitizeSafeTickerUrl(item.termsUrl) : null;
  const isExternalLink = Boolean(safeLink && safeLink.startsWith('https://'));
  const isExternalTerms = Boolean(safeTerms && safeTerms.startsWith('https://'));
  const isBlackFriday = item.type === 'black_friday';
  const isCyberMonday = item.type === 'cyber_monday';
  const isPrize = item.type === 'win_car' || item.type === 'win_presents';

  const variantClass = isBlackFriday
    ? 'is-black-friday'
    : isCyberMonday
      ? 'is-cyber-monday'
      : item.type === 'ad'
        ? 'is-ad'
        : isPrize
          ? 'is-prize'
          : 'is-deal';

  const countdown =
    item.endsAtMs && item.endsAtMs > nowMs ? formatCountdownMs(item.endsAtMs - nowMs) : null;

  const badgeLabel =
    item.badge ||
    (item.type === 'ad' ? 'Ad' : undefined);

  const mainContent = (
    <>
      {item.emoji && (
        <span className="buyoll-ticker-emoji" aria-hidden="true">
          {item.emoji}
        </span>
      )}
      {badgeLabel && <span className="buyoll-ticker-badge">{badgeLabel}</span>}
      <span className="buyoll-ticker-text">{item.text}</span>
      {countdown && <span className="buyoll-ticker-countdown">⏳ {countdown}</span>}
    </>
  );

  const handleMainInternalClick = () => {
    if (safeLink && !isExternalLink) {
      onInternalNavigate(safeLink, item);
      return;
    }
    if (!safeLink && item.verifiedShop) {
      onInternalNavigate(`#shop:${encodeURIComponent(item.verifiedShop)}`, item);
      return;
    }
    onInternalNavigate('#deals', item);
  };

  return (
    <span className={`buyoll-ticker-pill-wrap ${variantClass}`}>
      {isExternalLink && safeLink ? (
        <a
          href={safeLink}
          target="_blank"
          rel="noopener noreferrer"
          className="buyoll-ticker-pill-btn"
        >
          {mainContent}
        </a>
      ) : (
        <button
          type="button"
          className="buyoll-ticker-pill-btn"
          onClick={handleMainInternalClick}
        >
          {mainContent}
        </button>
      )}
      {isPrize && safeTerms && (
        isExternalTerms ? (
          <a
            href={safeTerms}
            target="_blank"
            rel="noopener noreferrer"
            className="buyoll-ticker-tcs"
            aria-label={`Terms and conditions for ${item.text}`}
          >
            T&amp;Cs apply
          </a>
        ) : (
          <button
            type="button"
            className="buyoll-ticker-tcs"
            onClick={() => onOpenTermsModal(item)}
            aria-label={`Terms and conditions for ${item.text}`}
          >
            T&amp;Cs apply
          </button>
        )
      )}
    </span>
  );
};

interface PromotionsTickerProps {
  payload: PublicTickerPayload | null;
  variant: 'desktop' | 'mobile';
  onInternalNavigate: (link: string, item: ResolvedTickerItem) => void;
  onOpenTermsModal: (item: ResolvedTickerItem) => void;
}

export const PromotionsTicker: React.FC<PromotionsTickerProps> = ({
  payload,
  variant,
  onInternalNavigate,
  onOpenTermsModal,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const reducedMotion = useReducedMotion();
  const [rotatedIdx, setRotatedIdx] = useState(0);
  const [motionVars, setMotionVars] = useState<{ from: string; to: string }>({
    from: '16px',
    to: '-120px',
  });

  const items = useMemo(
    () => (payload && payload.enabled ? payload.items : []),
    [payload]
  );

  const hasCountdown = items.some((i) => typeof i.endsAtMs === 'number' && i.endsAtMs > 0);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!hasCountdown || items.length === 0) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [hasCountdown, items.length]);

  useEffect(() => {
    if (!reducedMotion || items.length <= 1) return;
    const id = window.setInterval(() => {
      setRotatedIdx((prev) => (prev + 1) % items.length);
    }, 5000);
    return () => window.clearInterval(id);
  }, [reducedMotion, items.length]);

  useEffect(() => {
    if (reducedMotion || items.length === 0) return;
    const containerEl = containerRef.current;
    const trackEl = trackRef.current;
    if (!containerEl || !trackEl) return;

    const measure = () => {
      const containerW = containerEl.clientWidth;
      const trackW = trackEl.scrollWidth;
      if (containerW <= 0 || trackW <= 0) return;

      const edgePad = 24;
      if (trackW <= containerW - edgePad * 2) {
        const rightEnd = Math.max(edgePad, containerW - trackW - edgePad);
        setMotionVars({ from: `${edgePad}px`, to: `${rightEnd}px` });
      } else {
        const overflowShift = -(trackW - containerW + edgePad);
        setMotionVars({ from: `${overflowShift}px`, to: `${edgePad}px` });
      }
    };

    measure();
    const ro =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(containerEl);
    ro?.observe(trackEl);
    return () => ro?.disconnect();
  }, [items, reducedMotion]);

  if (!payload || !payload.enabled || items.length === 0) {
    return null;
  }

  const speedSeconds = Math.max(20, Math.min(45, payload.speedSeconds || 32));
  const activeReducedIndex = rotatedIdx % items.length;

  return (
    <div
      role="region"
      aria-label="Buyoll Promotions and Deals"
      aria-live="off"
      className={
        variant === 'desktop'
          ? 'buyoll-ticker-desktop-slot'
          : 'buyoll-ticker-mobile-row'
      }
    >
      {/* Static screen-reader summary with aria-live off */}
      <ul className="sr-only" aria-live="off">
        {items.map((item) => (
          <li key={`sr-${item.id}`}>
            {item.badge ? `${item.badge}: ` : ''}
            {item.text}
            {item.type === 'win_car' || item.type === 'win_presents' ? ' (T&Cs apply)' : ''}
          </li>
        ))}
      </ul>

      <div
        ref={containerRef}
        className={`buyoll-ticker-container${reducedMotion ? ' is-reduced-motion' : ''}`}
        style={
          {
            '--buyoll-ticker-duration': `${speedSeconds}s`,
            '--ticker-from': motionVars.from,
            '--ticker-to': motionVars.to,
          } as React.CSSProperties
        }
      >
        {reducedMotion ? (
          <div className="buyoll-ticker-static-list" aria-live="off">
            {items.map((item, idx) => (
              <div
                key={`red-${item.id}`}
                className={`buyoll-ticker-static-item${idx === activeReducedIndex ? ' is-featured' : ''}`}
              >
                <TickerPillItem
                  item={item}
                  nowMs={nowMs}
                  onInternalNavigate={onInternalNavigate}
                  onOpenTermsModal={onOpenTermsModal}
                />
              </div>
            ))}
          </div>
        ) : (
          <div ref={trackRef} className="buyoll-ticker-track" aria-live="off">
            {items.map((item) => (
              <TickerPillItem
                key={item.id}
                item={item}
                nowMs={nowMs}
                onInternalNavigate={onInternalNavigate}
                onOpenTermsModal={onOpenTermsModal}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

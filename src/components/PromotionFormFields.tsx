import React, { useState } from 'react';
import { api } from '../api/client';
import {
  DEFAULT_CAMPAIGN_SETTINGS,
  DEFAULT_GIFT_CATALOG,
  DEFAULT_STANDARD_SHIPPING_FEE,
  EAST_AFRICA_COUNTRIES,
  isCampaignWindowActive,
} from '../../shared/promotions';
import {
  DEFAULT_MAX_DIRECT_ORDER_QTY,
  validateDirectBuyProductConfig,
} from '../../shared/directBuy';
import type {
  BulkPriceTier,
  CampaignSettings,
  FreeGiftConfig,
  FreeShippingConfig,
  GiftCatalogItem,
  ProductCampaignsConfig,
} from '../types/buyoll';
import { resizeAndCompressGiftImage } from '../utils/imageResize';
import { K } from '../utils/format';

export interface ProductPromosDraft {
  freeShipping: FreeShippingConfig | null;
  freeGift: FreeGiftConfig | null;
  campaigns: ProductCampaignsConfig | null;
  bulkTiers?: BulkPriceTier[] | null;
  moq?: number | null;
  maxOrderQty?: number | null;
  allowCampaignTierStack?: boolean | null;
}

export function createDraftFromProduct(p?: {
  freeShipping?: FreeShippingConfig | null;
  freeGift?: FreeGiftConfig | null;
  campaigns?: ProductCampaignsConfig | null;
  bulkTiers?: BulkPriceTier[] | null;
  moq?: number | null;
  maxOrderQty?: number | null;
  allowCampaignTierStack?: boolean | null;
}): ProductPromosDraft {
  return {
    freeShipping: p?.freeShipping?.enabled
      ? {
          enabled: true,
          minOrderAmount: p.freeShipping.minOrderAmount ?? null,
          minQuantity: p.freeShipping.minQuantity ?? null,
          countries:
            p.freeShipping.countries && p.freeShipping.countries.length > 0
              ? [...p.freeShipping.countries]
              : [...EAST_AFRICA_COUNTRIES],
          estimatedDays: p.freeShipping.estimatedDays ?? null,
          standardShippingFee:
            p.freeShipping.standardShippingFee ?? DEFAULT_STANDARD_SHIPPING_FEE,
        }
      : null,
    freeGift: p?.freeGift?.enabled
      ? {
          enabled: true,
          catalogGiftId: p.freeGift.catalogGiftId ?? null,
          name: p.freeGift.name,
          imageUrl: p.freeGift.imageUrl ?? null,
          stockLimit: p.freeGift.stockLimit ?? null,
          claimedCount: p.freeGift.claimedCount ?? 0,
          startsAt: p.freeGift.startsAt ?? null,
          endsAt: p.freeGift.endsAt ?? null,
        }
      : null,
    campaigns: p?.campaigns
      ? {
          blackFriday: p.campaigns.blackFriday?.enabled ? { ...p.campaigns.blackFriday } : null,
          cyberMonday: p.campaigns.cyberMonday?.enabled ? { ...p.campaigns.cyberMonday } : null,
        }
      : null,
    bulkTiers:
      Array.isArray(p?.bulkTiers) && p.bulkTiers.length > 0
        ? p.bulkTiers.map((t) => ({ ...t }))
        : null,
    moq: p?.moq ?? null,
    maxOrderQty: p?.maxOrderQty ?? null,
    allowCampaignTierStack: p?.allowCampaignTierStack ?? null,
  };
}

interface PromotionFormFieldsProps {
  normalPrice: number;
  value: ProductPromosDraft;
  onChange: (next: ProductPromosDraft) => void;
  campaignSettings?: CampaignSettings;
  giftCatalog?: GiftCatalogItem[];
  onToast: (msg: string) => void;
  defaultExpanded?: boolean;
}

export const PromotionFormFields: React.FC<PromotionFormFieldsProps> = ({
  normalPrice,
  value,
  onChange,
  campaignSettings = DEFAULT_CAMPAIGN_SETTINGS,
  giftCatalog = DEFAULT_GIFT_CATALOG,
  onToast,
  defaultExpanded = false,
}) => {
  const [expanded, setExpanded] = useState(
    defaultExpanded ||
      Boolean(value.freeShipping?.enabled) ||
      Boolean(value.freeGift?.enabled) ||
      Boolean(value.campaigns?.blackFriday?.enabled) ||
      Boolean(value.campaigns?.cyberMonday?.enabled) ||
      Boolean(value.bulkTiers && value.bulkTiers.length > 0) ||
      Boolean(value.moq && value.moq > 1) ||
      Boolean(value.maxOrderQty)
  );
  const [uploadingGift, setUploadingGift] = useState(false);

  const fs = value.freeShipping;
  const fg = value.freeGift;
  const bf = value.campaigns?.blackFriday || null;
  const cm = value.campaigns?.cyberMonday || null;
  const tiers = value.bulkTiers || [];
  const bulkValidation = validateDirectBuyProductConfig(normalPrice || 1, {
    bulkTiers: tiers.length > 0 ? tiers : null,
    moq: value.moq ?? null,
    maxOrderQty: value.maxOrderQty ?? null,
    allowCampaignTierStack: value.allowCampaignTierStack ?? null,
  });

  const bfWin = isCampaignWindowActive(campaignSettings.blackFriday);
  const cmWin = isCampaignWindowActive(campaignSettings.cyberMonday);

  const setShipping = (next: FreeShippingConfig | null) =>
    onChange({ ...value, freeShipping: next });

  const setGift = (next: FreeGiftConfig | null) => onChange({ ...value, freeGift: next });

  const setCampaign = (
    key: 'blackFriday' | 'cyberMonday',
    offer: NonNullable<ProductCampaignsConfig['blackFriday']> | null
  ) => {
    const nextCfg: ProductCampaignsConfig = {
      blackFriday: key === 'blackFriday' ? offer : bf,
      cyberMonday: key === 'cyberMonday' ? offer : cm,
    };
    onChange({
      ...value,
      campaigns: nextCfg.blackFriday || nextCfg.cyberMonday ? nextCfg : null,
    });
  };

  const handleGiftFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingGift(true);
    try {
      const { dataUrl } = await resizeAndCompressGiftImage(file, 320, 2 * 1024 * 1024);
      const res = await api.uploadGiftImage(dataUrl, file.name);
      setGift({
        enabled: true,
        catalogGiftId: null,
        name: fg?.name || file.name.replace(/\.[^.]+$/, '').slice(0, 60) || 'Free Gift',
        imageUrl: res.url,
        stockLimit: fg?.stockLimit ?? null,
        claimedCount: fg?.claimedCount ?? 0,
        startsAt: fg?.startsAt ?? null,
        endsAt: fg?.endsAt ?? null,
      });
      onToast('Gift thumbnail uploaded');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Gift image upload failed');
    } finally {
      setUploadingGift(false);
    }
  };

  return (
    <div
      className="card"
      style={{
        margin: '8px 0',
        background: '#f8fafc',
        borderColor: '#e2e8f0',
      }}
    >
      <div
        className="row sp"
        style={{ cursor: 'pointer' }}
        onClick={() => setExpanded((x) => !x)}
      >
        <div>
          <b style={{ fontSize: '13px' }}>
            ✨ Optional Offers &amp; Direct Buy Wholesale Tiers (Shipping, Gift, Sale, Bulk Pricing)
          </b>
          <div className="mu">All optional — leave empty to publish as a standard product</div>
        </div>
        <button type="button" className="btn o sm">
          {expanded ? 'Hide' : 'Configure'}
        </button>
      </div>

      {expanded && (
        <div style={{ marginTop: '10px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {/* 1. FREE SHIPPING */}
          <div className="card" style={{ margin: 0, background: '#fff' }}>
            <label className="row" style={{ gap: '8px', cursor: 'pointer', fontSize: '13px' }}>
              <input
                type="checkbox"
                checked={Boolean(fs?.enabled)}
                onChange={(e) =>
                  setShipping(
                    e.target.checked
                      ? {
                          enabled: true,
                          minOrderAmount: null,
                          minQuantity: null,
                          countries: [...EAST_AFRICA_COUNTRIES],
                          estimatedDays: 3,
                          standardShippingFee: DEFAULT_STANDARD_SHIPPING_FEE,
                        }
                      : null
                  )
                }
                style={{ width: 'auto', margin: 0 }}
              />
              <b>🚚 Offer Free Shipping (borne by merchant)</b>
            </label>

            {fs?.enabled && (
              <div style={{ marginTop: '8px' }}>
                <div className="row" style={{ gap: '8px', flexWrap: 'wrap' }}>
                  <div style={{ flex: 1, minWidth: '135px' }}>
                    <label className="mu">Min Order Amount (KSh, optional)</label>
                    <input
                      type="number"
                      min={0}
                      placeholder="Any amount"
                      value={fs.minOrderAmount ?? ''}
                      onChange={(e) =>
                        setShipping({
                          ...fs,
                          minOrderAmount: e.target.value ? Number(e.target.value) : null,
                        })
                      }
                    />
                  </div>
                  <div style={{ flex: 1, minWidth: '120px' }}>
                    <label className="mu">Min Quantity (optional)</label>
                    <input
                      type="number"
                      min={1}
                      placeholder="1+"
                      value={fs.minQuantity ?? ''}
                      onChange={(e) =>
                        setShipping({
                          ...fs,
                          minQuantity: e.target.value ? Number(e.target.value) : null,
                        })
                      }
                    />
                  </div>
                </div>
                <div className="row" style={{ gap: '8px', flexWrap: 'wrap' }}>
                  <div style={{ flex: 1, minWidth: '135px' }}>
                    <label className="mu">Estimated Delivery (days)</label>
                    <input
                      type="number"
                      min={1}
                      placeholder="e.g. 3"
                      value={fs.estimatedDays ?? ''}
                      onChange={(e) =>
                        setShipping({
                          ...fs,
                          estimatedDays: e.target.value ? Number(e.target.value) : null,
                        })
                      }
                    />
                  </div>
                  <div style={{ flex: 1, minWidth: '135px' }}>
                    <label className="mu">Standard Shipping Fee (if unmet / absorbed)</label>
                    <input
                      type="number"
                      min={0}
                      placeholder="250"
                      value={fs.standardShippingFee ?? DEFAULT_STANDARD_SHIPPING_FEE}
                      onChange={(e) =>
                        setShipping({
                          ...fs,
                          standardShippingFee: e.target.value !== '' ? Number(e.target.value) : 0,
                        })
                      }
                    />
                  </div>
                </div>
                <label className="mu" style={{ display: 'block', marginTop: '4px' }}>
                  Eligible East Africa Regions
                </label>
                <div className="row" style={{ flexWrap: 'wrap', gap: '8px', marginTop: '4px' }}>
                  {EAST_AFRICA_COUNTRIES.map((country) => {
                    const selected = (fs.countries || EAST_AFRICA_COUNTRIES).includes(country);
                    return (
                      <label
                        key={country}
                        className="row"
                        style={{ gap: '4px', fontSize: '12px', cursor: 'pointer' }}
                      >
                        <input
                          type="checkbox"
                          checked={selected}
                          style={{ width: 'auto', margin: 0 }}
                          onChange={(e) => {
                            const cur = fs.countries || [...EAST_AFRICA_COUNTRIES];
                            const next = e.target.checked
                              ? [...new Set([...cur, country])]
                              : cur.filter((x) => x !== country);
                            setShipping({
                              ...fs,
                              countries: next.length > 0 ? next : [country],
                            });
                          }}
                        />
                        <span>{country}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* 2. FREE GIFT */}
          <div className="card" style={{ margin: 0, background: '#fff' }}>
            <label className="row" style={{ gap: '8px', cursor: 'pointer', fontSize: '13px' }}>
              <input
                type="checkbox"
                checked={Boolean(fg?.enabled)}
                onChange={(e) =>
                  setGift(
                    e.target.checked
                      ? {
                          enabled: true,
                          catalogGiftId: giftCatalog[0]?.id || null,
                          name: giftCatalog[0]?.name || '',
                          imageUrl: giftCatalog[0]?.imageUrl || null,
                          stockLimit: null,
                          claimedCount: fg?.claimedCount || 0,
                          startsAt: null,
                          endsAt: null,
                        }
                      : null
                  )
                }
                style={{ width: 'auto', margin: 0 }}
              />
              <b>🎁 Add a Free Gift</b>
            </label>

            {fg?.enabled && (
              <div style={{ marginTop: '8px' }}>
                <label className="mu">Choose from Catalog or Custom Gift</label>
                <select
                  value={fg.catalogGiftId || '__custom__'}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val === '__custom__') {
                      setGift({
                        ...fg,
                        catalogGiftId: null,
                        name: fg.catalogGiftId ? '' : fg.name,
                      });
                    } else {
                      const item = giftCatalog.find((g) => g.id === val);
                      if (item) {
                        setGift({
                          ...fg,
                          catalogGiftId: item.id,
                          name: item.name,
                          imageUrl: item.imageUrl || null,
                        });
                      }
                    }
                  }}
                >
                  {giftCatalog.map((item) => (
                    <option key={item.id} value={item.id}>
                      Catalog: {item.name}
                    </option>
                  ))}
                  <option value="__custom__">+ Custom Gift (Name &amp; Image)</option>
                </select>

                {!fg.catalogGiftId && (
                  <>
                    <label className="mu">Custom Gift Name</label>
                    <input
                      placeholder="e.g. Stainless Travel Mug"
                      value={fg.name}
                      onChange={(e) => setGift({ ...fg, name: e.target.value })}
                    />
                    <label className="mu">Gift Thumbnail (JPG, PNG, or WebP, max 2 MB)</label>
                    <input
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      onChange={handleGiftFile}
                    />
                    {uploadingGift && <p className="mu">Resizing &amp; uploading gift thumbnail...</p>}
                  </>
                )}

                {fg.imageUrl && (
                  <div className="row" style={{ margin: '4px 0', gap: '8px' }}>
                    <img
                      src={fg.imageUrl}
                      alt={fg.name || 'Gift'}
                      style={{
                        width: '40px',
                        height: '40px',
                        objectFit: 'cover',
                        borderRadius: '8px',
                        border: '1px solid #e5e7eb',
                      }}
                    />
                    <span className="bd">Gift image ready</span>
                  </div>
                )}

                <div className="row" style={{ gap: '8px', flexWrap: 'wrap' }}>
                  <div style={{ flex: 1, minWidth: '120px' }}>
                    <label className="mu">Gift Stock Cap (optional)</label>
                    <input
                      type="number"
                      min={1}
                      placeholder="Unlimited"
                      value={fg.stockLimit ?? ''}
                      onChange={(e) =>
                        setGift({
                          ...fg,
                          stockLimit: e.target.value ? Number(e.target.value) : null,
                        })
                      }
                    />
                  </div>
                  <div style={{ flex: 1, minWidth: '125px' }}>
                    <label className="mu">Start Date (optional)</label>
                    <input
                      type="date"
                      value={fg.startsAt ?? ''}
                      onChange={(e) =>
                        setGift({ ...fg, startsAt: e.target.value || null })
                      }
                    />
                  </div>
                  <div style={{ flex: 1, minWidth: '125px' }}>
                    <label className="mu">End Date (optional)</label>
                    <input
                      type="date"
                      value={fg.endsAt ?? ''}
                      onChange={(e) =>
                        setGift({ ...fg, endsAt: e.target.value || null })
                      }
                    />
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* 3. BLACK FRIDAY & CYBER MONDAY */}
          <div className="card" style={{ margin: 0, background: '#fff' }}>
            <b style={{ fontSize: '13px' }}>🏷️ Seasonal Campaigns (Black Friday &amp; Cyber Monday)</b>
            <div className="mu" style={{ marginBottom: '6px' }}>
              Campaign price must be lower than normal price ({K(normalPrice || 0)}). Windows are
              set by Admin.
            </div>

            {/* Black Friday */}
            <div
              style={{
                padding: '8px',
                borderRadius: '10px',
                border: '1px solid #e4e4e7',
                marginBottom: '8px',
              }}
            >
              <div className="row sp" style={{ flexWrap: 'wrap', gap: '6px' }}>
                <label className="row" style={{ gap: '8px', cursor: 'pointer', fontSize: '13px' }}>
                  <input
                    type="checkbox"
                    checked={Boolean(bf?.enabled)}
                    disabled={!bfWin.active && !bf?.enabled}
                    onChange={(e) =>
                      setCampaign(
                        'blackFriday',
                        e.target.checked
                          ? {
                              enabled: true,
                              campaignPrice:
                                normalPrice > 10 ? Math.round(normalPrice * 0.8) : Math.max(1, normalPrice - 1),
                              discountPercent: 20,
                              stockLimit: null,
                              soldCount: bf?.soldCount || 0,
                            }
                          : null
                      )
                    }
                    style={{ width: 'auto', margin: 0 }}
                  />
                  <b>🖤 {campaignSettings.blackFriday.label}</b>
                </label>
                <span className={`bd ${bfWin.active ? '' : 'p'}`}>
                  {bfWin.active
                    ? `Active (${campaignSettings.blackFriday.startMonthDay}–${campaignSettings.blackFriday.endMonthDay})`
                    : `Window: ${campaignSettings.blackFriday.startMonthDay}–${campaignSettings.blackFriday.endMonthDay}`}
                </span>
              </div>
              {bf?.enabled && (
                <div className="row" style={{ gap: '8px', marginTop: '6px', flexWrap: 'wrap' }}>
                  <div style={{ flex: 1, minWidth: '130px' }}>
                    <label className="mu">Campaign Price (KSh)</label>
                    <input
                      type="number"
                      min={1}
                      value={bf.campaignPrice ?? ''}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        const pct =
                          normalPrice > 0 && val > 0 && val < normalPrice
                            ? Math.round((1 - val / normalPrice) * 100)
                            : null;
                        setCampaign('blackFriday', {
                          ...bf,
                          campaignPrice: val || null,
                          discountPercent: pct,
                        });
                      }}
                    />
                  </div>
                  <div style={{ flex: 1, minWidth: '110px' }}>
                    <label className="mu">Limited Stock (optional)</label>
                    <input
                      type="number"
                      min={1}
                      placeholder="Unlimited"
                      value={bf.stockLimit ?? ''}
                      onChange={(e) =>
                        setCampaign('blackFriday', {
                          ...bf,
                          stockLimit: e.target.value ? Number(e.target.value) : null,
                        })
                      }
                    />
                  </div>
                </div>
              )}
            </div>

            {/* Cyber Monday */}
            <div
              style={{
                padding: '8px',
                borderRadius: '10px',
                border: '1px solid #e4e4e7',
              }}
            >
              <div className="row sp" style={{ flexWrap: 'wrap', gap: '6px' }}>
                <label className="row" style={{ gap: '8px', cursor: 'pointer', fontSize: '13px' }}>
                  <input
                    type="checkbox"
                    checked={Boolean(cm?.enabled)}
                    disabled={!cmWin.active && !cm?.enabled}
                    onChange={(e) =>
                      setCampaign(
                        'cyberMonday',
                        e.target.checked
                          ? {
                              enabled: true,
                              campaignPrice:
                                normalPrice > 10 ? Math.round(normalPrice * 0.8) : Math.max(1, normalPrice - 1),
                              discountPercent: 20,
                              stockLimit: null,
                              soldCount: cm?.soldCount || 0,
                            }
                          : null
                      )
                    }
                    style={{ width: 'auto', margin: 0 }}
                  />
                  <b>💻 {campaignSettings.cyberMonday.label}</b>
                </label>
                <span className={`bd ${cmWin.active ? '' : 'p'}`}>
                  {cmWin.active
                    ? `Active (${campaignSettings.cyberMonday.startMonthDay}–${campaignSettings.cyberMonday.endMonthDay})`
                    : `Window: ${campaignSettings.cyberMonday.startMonthDay}–${campaignSettings.cyberMonday.endMonthDay}`}
                </span>
              </div>
              {cm?.enabled && (
                <div className="row" style={{ gap: '8px', marginTop: '6px', flexWrap: 'wrap' }}>
                  <div style={{ flex: 1, minWidth: '130px' }}>
                    <label className="mu">Campaign Price (KSh)</label>
                    <input
                      type="number"
                      min={1}
                      value={cm.campaignPrice ?? ''}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        const pct =
                          normalPrice > 0 && val > 0 && val < normalPrice
                            ? Math.round((1 - val / normalPrice) * 100)
                            : null;
                        setCampaign('cyberMonday', {
                          ...cm,
                          campaignPrice: val || null,
                          discountPercent: pct,
                        });
                      }}
                    />
                  </div>
                  <div style={{ flex: 1, minWidth: '110px' }}>
                    <label className="mu">Limited Stock (optional)</label>
                    <input
                      type="number"
                      min={1}
                      placeholder="Unlimited"
                      value={cm.stockLimit ?? ''}
                      onChange={(e) =>
                        setCampaign('cyberMonday', {
                          ...cm,
                          stockLimit: e.target.value ? Number(e.target.value) : null,
                        })
                      }
                    />
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* 4. DIRECT BUY BULK PRICING TIERS, MOQ & MAX ORDER QTY */}
          <div className="card" style={{ margin: 0, background: '#fff' }}>
            <div className="row sp" style={{ flexWrap: 'wrap', gap: '6px' }}>
              <div>
                <b style={{ fontSize: '13px' }}>
                  📦 Bulk Price Tiers &amp; Direct Buy Limits (Retail / Wholesale)
                </b>
                <div className="mu">
                  Optional: let Direct Buy shoppers unlock lower unit prices on larger quantities.
                </div>
              </div>
              <button
                type="button"
                className="btn o sm"
                onClick={() => {
                  const lastMax = tiers.length > 0 ? tiers[tiers.length - 1].maxQty : null;
                  const nextMin =
                    tiers.length === 0
                      ? 1
                      : lastMax != null
                        ? lastMax + 1
                        : tiers[tiers.length - 1].minQty + 10;
                  const prevPrice =
                    tiers.length > 0
                      ? tiers[tiers.length - 1].unitPrice
                      : Math.max(1, Math.round(normalPrice || 100));
                  const suggestedPrice =
                    tiers.length === 0
                      ? prevPrice
                      : Math.max(1, Math.round(prevPrice * 0.88));
                  const updatedTiers: BulkPriceTier[] =
                    tiers.length > 0 && lastMax == null
                      ? tiers.map((t, idx) =>
                          idx === tiers.length - 1 ? { ...t, maxQty: t.minQty + 9 } : t
                        )
                      : [...tiers];
                  const adjustedNextMin =
                    updatedTiers.length > 0
                      ? (updatedTiers[updatedTiers.length - 1].maxQty ||
                          updatedTiers[updatedTiers.length - 1].minQty + 9) + 1
                      : nextMin;
                  onChange({
                    ...value,
                    bulkTiers: [
                      ...updatedTiers,
                      {
                        minQty: adjustedNextMin,
                        maxQty: updatedTiers.length === 0 ? 9 : null,
                        unitPrice: Math.min(prevPrice - (tiers.length > 0 ? 1 : 0), suggestedPrice) || 1,
                      },
                    ],
                  });
                }}
              >
                + Add Bulk Tier
              </button>
            </div>

            <div className="row" style={{ gap: '8px', flexWrap: 'wrap', marginTop: '8px' }}>
              <div style={{ flex: 1, minWidth: '135px' }}>
                <label className="mu">Minimum Order Qty (MOQ, optional)</label>
                <input
                  type="number"
                  min={1}
                  placeholder="1 (retail single unit)"
                  value={value.moq ?? ''}
                  onChange={(e) =>
                    onChange({
                      ...value,
                      moq: e.target.value ? Number(e.target.value) : null,
                    })
                  }
                />
              </div>
              <div style={{ flex: 1, minWidth: '145px' }}>
                <label className="mu">Max Order Qty per Direct Buy</label>
                <input
                  type="number"
                  min={1}
                  placeholder={`Default ${DEFAULT_MAX_DIRECT_ORDER_QTY} (capped by stock)`}
                  value={value.maxOrderQty ?? ''}
                  onChange={(e) =>
                    onChange({
                      ...value,
                      maxOrderQty: e.target.value ? Number(e.target.value) : null,
                    })
                  }
                />
              </div>
            </div>

            {tiers.length > 0 && (
              <div style={{ marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {tiers.map((tier, idx) => (
                  <div
                    key={idx}
                    className="row"
                    style={{
                      gap: '6px',
                      flexWrap: 'wrap',
                      padding: '6px',
                      borderRadius: '8px',
                      border: '1px solid #e4e4e7',
                      background: '#fafafa',
                    }}
                  >
                    <div style={{ width: '78px' }}>
                      <label className="mu" style={{ fontSize: '10px' }}>Min Qty</label>
                      <input
                        type="number"
                        min={1}
                        value={tier.minQty || ''}
                        onChange={(e) => {
                          const next = tiers.map((t, i) =>
                            i === idx ? { ...t, minQty: Number(e.target.value) || 1 } : t
                          );
                          onChange({ ...value, bulkTiers: next });
                        }}
                      />
                    </div>
                    <div style={{ width: '88px' }}>
                      <label className="mu" style={{ fontSize: '10px' }}>Max Qty (blank=+)</label>
                      <input
                        type="number"
                        min={1}
                        placeholder="+"
                        value={tier.maxQty ?? ''}
                        onChange={(e) => {
                          const next = tiers.map((t, i) =>
                            i === idx
                              ? { ...t, maxQty: e.target.value ? Number(e.target.value) : null }
                              : t
                          );
                          onChange({ ...value, bulkTiers: next });
                        }}
                      />
                    </div>
                    <div style={{ flex: 1, minWidth: '110px' }}>
                      <label className="mu" style={{ fontSize: '10px' }}>Unit Price (KSh)</label>
                      <input
                        type="number"
                        min={1}
                        value={tier.unitPrice || ''}
                        onChange={(e) => {
                          const next = tiers.map((t, i) =>
                            i === idx ? { ...t, unitPrice: Number(e.target.value) || 0 } : t
                          );
                          onChange({ ...value, bulkTiers: next });
                        }}
                      />
                    </div>
                    <button
                      type="button"
                      className="btn o sm"
                      style={{ marginTop: '12px', color: '#dc2626', borderColor: '#fecaca' }}
                      onClick={() => {
                        const next = tiers.filter((_, i) => i !== idx);
                        onChange({ ...value, bulkTiers: next.length > 0 ? next : null });
                      }}
                    >
                      Remove
                    </button>
                  </div>
                ))}

                <label
                  className="row"
                  style={{ gap: '6px', cursor: 'pointer', fontSize: '12px', marginTop: '2px' }}
                >
                  <input
                    type="checkbox"
                    checked={Boolean(value.allowCampaignTierStack)}
                    onChange={(e) =>
                      onChange({
                        ...value,
                        allowCampaignTierStack: e.target.checked ? true : null,
                      })
                    }
                    style={{ width: 'auto', margin: 0 }}
                  />
                  <span>
                    Allow Black Friday / Cyber Monday discount to stack on bulk tier prices
                    (unchecked = lowest price wins)
                  </span>
                </label>
              </div>
            )}

            {bulkValidation.error && (
              <div
                style={{
                  marginTop: '6px',
                  fontSize: '11px',
                  color: '#b91c1c',
                  background: '#fef2f2',
                  border: '1px solid #fecaca',
                  padding: '6px 8px',
                  borderRadius: '8px',
                }}
              >
                ⚠️ {bulkValidation.error}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

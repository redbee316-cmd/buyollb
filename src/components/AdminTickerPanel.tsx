import React, { useEffect, useState } from 'react';
import { isCampaignWindowActive } from '../../shared/promotions';
import {
  ALLOWED_TICKER_BADGES,
  DEFAULT_TICKER_SETTINGS,
  MANUAL_TICKER_TYPES,
  isPrizeTickerType,
  isTickerItemScheduledActive,
} from '../../shared/ticker';
import type {
  CampaignSettings,
  TickerBadge,
  TickerItem,
  TickerItemType,
  TickerSettings,
} from '../types/buyoll';

interface AdminTickerPanelProps {
  tickerItems: TickerItem[];
  tickerSettings?: TickerSettings;
  verifiedShops: string[];
  campaignSettings: CampaignSettings;
  onSaveTickerSettings: (settings: TickerSettings) => Promise<string | void> | void;
  onCreateTickerItem: (item: Omit<TickerItem, 'id'>) => Promise<string | void> | void;
  onUpdateTickerItem: (id: string, item: Omit<TickerItem, 'id'>) => Promise<string | void> | void;
  onDeleteTickerItem: (id: string) => Promise<string | void> | void;
  onReorderTickerItems: (orderedIds: string[]) => Promise<string | void> | void;
  onToast: (msg: string) => void;
}

interface TickerFormState {
  type: Exclude<TickerItemType, 'black_friday' | 'cyber_monday'>;
  text: string;
  emoji: string;
  verifiedShop: string;
  link: string;
  badge: TickerBadge;
  termsUrl: string;
  startsAt: string;
  endsAt: string;
  priority: number;
  enabled: boolean;
}

function makeEmptyForm(nextPriority: number): TickerFormState {
  return {
    type: 'deals',
    text: '',
    emoji: '🔥',
    verifiedShop: '',
    link: '#deals',
    badge: '',
    termsUrl: '',
    startsAt: '',
    endsAt: '',
    priority: nextPriority,
    enabled: true,
  };
}

export const AdminTickerPanel: React.FC<AdminTickerPanelProps> = ({
  tickerItems,
  tickerSettings,
  verifiedShops,
  campaignSettings,
  onSaveTickerSettings,
  onCreateTickerItem,
  onUpdateTickerItem,
  onDeleteTickerItem,
  onReorderTickerItems,
  onToast,
}) => {
  const [settingsDraft, setSettingsDraft] = useState<TickerSettings>(
    tickerSettings || DEFAULT_TICKER_SETTINGS
  );
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<TickerFormState>(() =>
    makeEmptyForm(tickerItems.length + 1)
  );
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (tickerSettings) {
      setSettingsDraft(tickerSettings);
    }
  }, [tickerSettings]);

  const sortedItems = tickerItems
    .slice()
    .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));

  const bfWin = isCampaignWindowActive(campaignSettings.blackFriday);
  const cmWin = isCampaignWindowActive(campaignSettings.cyberMonday);

  const handleTypeChange = (
    nextType: Exclude<TickerItemType, 'black_friday' | 'cyber_monday'>
  ) => {
    const meta = MANUAL_TICKER_TYPES.find((t) => t.type === nextType);
    setForm((prev) => ({
      ...prev,
      type: nextType,
      emoji: prev.emoji || meta?.defaultEmoji || '',
      link: prev.verifiedShop
        ? `#shop:${encodeURIComponent(prev.verifiedShop)}`
        : meta?.defaultLink || '#deals',
      badge: nextType === 'ad' && !prev.badge ? 'Ad' : prev.badge,
      termsUrl: isPrizeTickerType(nextType) && !prev.termsUrl ? '#terms' : prev.termsUrl,
    }));
  };

  const handleShopChange = (shop: string) => {
    setForm((prev) => {
      const autoText =
        prev.type === 'win_presents' && shop && !prev.text.trim()
          ? `Win presents when you shop on ${shop}`.slice(0, 60)
          : prev.text;
      return {
        ...prev,
        verifiedShop: shop,
        link: shop ? `#shop:${encodeURIComponent(shop)}` : prev.link,
        text: autoText,
      };
    });
  };

  const handleEdit = (item: TickerItem) => {
    const safeType =
      item.type === 'black_friday' || item.type === 'cyber_monday'
        ? 'deals'
        : item.type;
    setEditingId(item.id);
    setFormError('');
    setForm({
      type: safeType,
      text: item.text,
      emoji: item.emoji || '',
      verifiedShop: item.verifiedShop || '',
      link: item.link || '',
      badge: item.badge || '',
      termsUrl: item.termsUrl || '',
      startsAt: item.startsAt || '',
      endsAt: item.endsAt || '',
      priority: item.priority,
      enabled: item.enabled,
    });
  };

  const resetForm = () => {
    setEditingId(null);
    setFormError('');
    setForm(makeEmptyForm(sortedItems.length + 1));
  };

  const handleSubmitItem = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError('');
    setSaving(true);
    try {
      const payload: Omit<TickerItem, 'id'> = {
        type: form.type,
        text: form.text.trim(),
        emoji: form.emoji.trim() || undefined,
        verifiedShop: form.verifiedShop || undefined,
        link: form.link.trim() || undefined,
        badge: form.badge,
        termsUrl: form.termsUrl.trim() || undefined,
        startsAt: form.startsAt.trim() || null,
        endsAt: form.endsAt.trim() || null,
        priority: form.priority,
        enabled: form.enabled,
      };
      const err = editingId
        ? await onUpdateTickerItem(editingId, payload)
        : await onCreateTickerItem(payload);
      if (typeof err === 'string' && err) {
        setFormError(err);
        return;
      }
      resetForm();
    } finally {
      setSaving(false);
    }
  };

  const handleMove = async (index: number, dir: -1 | 1) => {
    const target = index + dir;
    if (target < 0 || target >= sortedItems.length) return;
    const nextOrder = sortedItems.map((item) => item.id);
    const [moved] = nextOrder.splice(index, 1);
    nextOrder.splice(target, 0, moved);
    const err = await onReorderTickerItems(nextOrder);
    if (typeof err === 'string' && err) onToast(err);
  };

  const handleToggleEnabled = async (item: TickerItem) => {
    const err = await onUpdateTickerItem(item.id, {
      ...item,
      enabled: !item.enabled,
    });
    if (typeof err === 'string' && err) onToast(err);
  };

  const isPrize = isPrizeTickerType(form.type);

  return (
    <div className="card" id="admin-ticker-management">
      <h3 style={{ marginBottom: '4px' }}>📢 Header Promotions Ticker</h3>
      <p className="mu" style={{ marginBottom: '10px' }}>
        Manage deals, merchant promotions, sponsored ads, and compliant prize notices shown in the
        top navigation bar between Groups and Install. If no items are active, the ticker stays
        hidden.
      </p>

      {/* Global Ticker Settings */}
      <div
        style={{
          padding: '10px',
          border: '1px solid #e4e4e7',
          borderRadius: '12px',
          marginBottom: '10px',
          background: '#fafafa',
        }}
      >
        <div className="row sp" style={{ marginBottom: '8px', flexWrap: 'wrap', gap: '8px' }}>
          <label className="row" style={{ gap: '8px', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={settingsDraft.enabled}
              onChange={(e) =>
                setSettingsDraft((prev) => ({ ...prev, enabled: e.target.checked }))
              }
              style={{ width: 'auto', margin: 0 }}
            />
            <b>Enable Promotions Ticker</b>
          </label>
          <span className={`bd ${settingsDraft.enabled ? '' : 'r'}`}>
            {settingsDraft.enabled ? 'Ticker On' : 'Ticker Off'}
          </span>
        </div>

        <div className="row" style={{ gap: '10px', flexWrap: 'wrap' }}>
          <div style={{ flex: 1, minWidth: '150px' }}>
            <label className="mu">Speed (seconds/direction, 20–45s)</label>
            <input
              type="number"
              min={20}
              max={45}
              value={settingsDraft.speedSeconds}
              onChange={(e) =>
                setSettingsDraft((prev) => ({
                  ...prev,
                  speedSeconds: Number(e.target.value) || 32,
                }))
              }
            />
          </div>
          <div style={{ flex: 1, minWidth: '150px' }}>
            <label className="mu">Max Visible Items (1–20)</label>
            <input
              type="number"
              min={1}
              max={20}
              value={settingsDraft.maxItems}
              onChange={(e) =>
                setSettingsDraft((prev) => ({
                  ...prev,
                  maxItems: Number(e.target.value) || 8,
                }))
              }
            />
          </div>
        </div>

        <button
          type="button"
          className="btn y sm"
          onClick={async () => {
            const err = await onSaveTickerSettings(settingsDraft);
            if (typeof err === 'string' && err) onToast(err);
          }}
        >
          Save Ticker Settings
        </button>
      </div>

      {/* Auto-generated Seasonal Campaigns Status */}
      <div
        style={{
          padding: '8px 10px',
          border: '1px solid #fed7aa',
          borderRadius: '10px',
          background: '#fff7ed',
          marginBottom: '12px',
          fontSize: '12px',
        }}
      >
        <b>⚡ Automatic Campaign Items (from Seasonal Campaigns above):</b>
        <div className="mu" style={{ marginTop: '3px', color: '#7c2d12' }}>
          🖤 Black Friday ({campaignSettings.blackFriday.startMonthDay}–
          {campaignSettings.blackFriday.endMonthDay}):{' '}
          <b>{bfWin.active ? 'Shown automatically now' : 'Hidden until active window'}</b>
          {' · '}
          💻 Cyber Monday ({campaignSettings.cyberMonday.startMonthDay}–
          {campaignSettings.cyberMonday.endMonthDay}):{' '}
          <b>{cmWin.active ? 'Shown automatically now' : 'Hidden until active window'}</b>
        </div>
      </div>

      {/* Create / Edit Item Form */}
      <form
        onSubmit={handleSubmitItem}
        style={{
          padding: '10px',
          border: '1px solid #e4e4e7',
          borderRadius: '12px',
          marginBottom: '12px',
        }}
      >
        <div className="row sp" style={{ marginBottom: '6px' }}>
          <b>{editingId ? '✏️ Edit Ticker Item' : '➕ Add Ticker Item'}</b>
          {editingId && (
            <button type="button" className="btn o sm" onClick={resetForm}>
              Cancel Edit
            </button>
          )}
        </div>

        {formError && (
          <div
            style={{
              background: '#fef2f2',
              border: '1px solid #fecaca',
              color: '#c81e1e',
              padding: '8px 10px',
              borderRadius: '8px',
              fontSize: '12px',
              fontWeight: 600,
              marginBottom: '8px',
            }}
          >
            {formError}
          </div>
        )}

        <div className="row" style={{ gap: '8px', flexWrap: 'wrap' }}>
          <div style={{ flex: 2, minWidth: '160px' }}>
            <label className="mu">Type</label>
            <select
              value={form.type}
              onChange={(e) =>
                handleTypeChange(
                  e.target.value as Exclude<TickerItemType, 'black_friday' | 'cyber_monday'>
                )
              }
            >
              {MANUAL_TICKER_TYPES.map((t) => (
                <option key={t.type} value={t.type}>
                  {t.defaultEmoji} {t.label}
                </option>
              ))}
            </select>
          </div>
          <div style={{ flex: 1, minWidth: '90px' }}>
            <label className="mu">Emoji (opt.)</label>
            <input
              maxLength={8}
              placeholder="🔥"
              value={form.emoji}
              onChange={(e) => setForm((p) => ({ ...p, emoji: e.target.value }))}
            />
          </div>
          <div style={{ flex: 1, minWidth: '110px' }}>
            <label className="mu">Badge</label>
            <select
              value={form.badge}
              onChange={(e) =>
                setForm((p) => ({ ...p, badge: e.target.value as TickerBadge }))
              }
            >
              {ALLOWED_TICKER_BADGES.map((b) => (
                <option key={b || 'none'} value={b}>
                  {b || 'None'}
                </option>
              ))}
            </select>
          </div>
        </div>

        <label className="mu">
          Ticker Text ({form.text.length}/60 chars)
        </label>
        <input
          maxLength={60}
          required
          placeholder={
            form.type === 'win_car'
              ? 'Win a car when you shop on verified shops'
              : form.type === 'win_presents'
                ? 'Win presents when you shop on Betty Home'
                : 'Short promotional announcement (max 60 chars)'
          }
          value={form.text}
          onChange={(e) => setForm((p) => ({ ...p, text: e.target.value }))}
        />

        <div className="row" style={{ gap: '8px', flexWrap: 'wrap' }}>
          <div style={{ flex: 1, minWidth: '170px' }}>
            <label className="mu">Verified Shop (optional)</label>
            <select
              value={form.verifiedShop}
              onChange={(e) => handleShopChange(e.target.value)}
            >
              <option value="">Any / None</option>
              {verifiedShops.map((shop) => (
                <option key={shop} value={shop}>
                  {shop}
                </option>
              ))}
            </select>
          </div>
          <div style={{ flex: 1, minWidth: '170px' }}>
            <label className="mu">Link (#deals, #promos, /route, or https://...)</label>
            <input
              placeholder="#deals"
              value={form.link}
              onChange={(e) => setForm((p) => ({ ...p, link: e.target.value }))}
            />
          </div>
        </div>

        {isPrize && (
          <div
            style={{
              marginTop: '6px',
              padding: '8px',
              borderRadius: '8px',
              background: '#fffbeb',
              border: '1px solid #fde68a',
            }}
          >
            <label className="mu" style={{ color: '#92400e', fontWeight: 700 }}>
              Terms &amp; Conditions URL (Required for Prize Promotions in KE / UG / TZ / RW)
            </label>
            <input
              required
              placeholder="#terms or https://buyoll.com/promo-terms"
              value={form.termsUrl}
              onChange={(e) => setForm((p) => ({ ...p, termsUrl: e.target.value }))}
            />
            <div className="mu" style={{ color: '#92400e' }}>
              Keep wording accurate (do not promise or imply guaranteed winnings). A &ldquo;T&amp;Cs
              apply&rdquo; label is shown automatically.
            </div>
          </div>
        )}

        <div className="row" style={{ gap: '8px', flexWrap: 'wrap' }}>
          <div style={{ flex: 1, minWidth: '130px' }}>
            <label className="mu">Start Date (opt.)</label>
            <input
              type="date"
              value={form.startsAt}
              onChange={(e) => setForm((p) => ({ ...p, startsAt: e.target.value }))}
            />
          </div>
          <div style={{ flex: 1, minWidth: '130px' }}>
            <label className="mu">End Date (opt.)</label>
            <input
              type="date"
              value={form.endsAt}
              onChange={(e) => setForm((p) => ({ ...p, endsAt: e.target.value }))}
            />
          </div>
          <div style={{ flex: 1, minWidth: '90px' }}>
            <label className="mu">Priority</label>
            <input
              type="number"
              min={1}
              max={9999}
              value={form.priority}
              onChange={(e) =>
                setForm((p) => ({ ...p, priority: Math.max(1, Number(e.target.value) || 1) }))
              }
            />
          </div>
        </div>

        <div className="row sp" style={{ marginTop: '8px', flexWrap: 'wrap', gap: '8px' }}>
          <label className="row" style={{ gap: '6px', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(e) => setForm((p) => ({ ...p, enabled: e.target.checked }))}
              style={{ width: 'auto', margin: 0 }}
            />
            <span style={{ fontSize: '13px', fontWeight: 600 }}>Enabled</span>
          </label>
          <button type="submit" className="btn sm" disabled={saving}>
            {saving ? 'Saving...' : editingId ? 'Save Changes' : 'Add Ticker Item'}
          </button>
        </div>
      </form>

      {/* Managed Items List */}
      <b style={{ fontSize: '13px' }}>Managed Ticker Items ({sortedItems.length})</b>
      {sortedItems.length === 0 ? (
        <p className="mu" style={{ marginTop: '6px' }}>
          No custom ticker items yet. Add one above or rely on automatic Black Friday / Cyber Monday
          campaign announcements.
        </p>
      ) : (
        <div style={{ marginTop: '6px' }}>
          {sortedItems.map((item, idx) => {
            const activeNow = isTickerItemScheduledActive(item);
            const statusLabel = !item.enabled
              ? 'Disabled'
              : activeNow
                ? 'Active Now'
                : item.startsAt && Date.parse(item.startsAt) > Date.now()
                  ? 'Upcoming'
                  : 'Expired';

            return (
              <div
                key={item.id}
                style={{
                  padding: '8px',
                  border: '1px solid #ebebeb',
                  borderRadius: '10px',
                  marginBottom: '6px',
                  background: '#fff',
                }}
              >
                <div className="row sp" style={{ flexWrap: 'wrap', gap: '6px' }}>
                  <div>
                    <b>
                      #{idx + 1} · {item.emoji ? `${item.emoji} ` : ''}
                      {item.text}
                    </b>
                    {item.badge && (
                      <span className="bd p" style={{ marginLeft: '6px' }}>
                        {item.badge}
                      </span>
                    )}
                    {(item.type === 'win_car' || item.type === 'win_presents') && (
                      <span className="bd" style={{ marginLeft: '6px', background: '#fef9c3', color: '#854d0e' }}>
                        T&amp;Cs apply
                      </span>
                    )}
                  </div>
                  <span className={`bd ${activeNow ? '' : item.enabled ? 'p' : 'r'}`}>
                    {statusLabel}
                  </span>
                </div>

                <div className="mu" style={{ marginTop: '3px' }}>
                  Type: {item.type}
                  {item.verifiedShop ? ` · Shop: ${item.verifiedShop}` : ''}
                  {item.link ? ` · Link: ${item.link}` : ''}
                  {(item.startsAt || item.endsAt) &&
                    ` · Schedule: ${item.startsAt || 'now'} → ${item.endsAt || 'open'}`}
                </div>

                <div className="row" style={{ marginTop: '6px', flexWrap: 'wrap', gap: '6px' }}>
                  <button
                    type="button"
                    className="btn o sm"
                    disabled={idx === 0}
                    onClick={() => void handleMove(idx, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="btn o sm"
                    disabled={idx === sortedItems.length - 1}
                    onClick={() => void handleMove(idx, 1)}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    className="btn o sm"
                    onClick={() => void handleToggleEnabled(item)}
                  >
                    {item.enabled ? 'Disable' : 'Enable'}
                  </button>
                  <button
                    type="button"
                    className="btn o sm"
                    onClick={() => handleEdit(item)}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    className="btn o sm"
                    style={{ color: '#e62e04', borderColor: '#fecaca' }}
                    onClick={async () => {
                      const err = await onDeleteTickerItem(item.id);
                      if (typeof err === 'string' && err) onToast(err);
                      if (editingId === item.id) resetForm();
                    }}
                  >
                    Delete
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

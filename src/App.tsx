import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api/client';
import { Footer } from './components/Footer';
import { LenderView } from './components/LenderView';

const AdminView = lazy(() =>
  import('./components/AdminView').then((m) => ({ default: m.AdminView }))
);
import { CartDrawer } from './components/CartDrawer';
import { AuthModalMode, LoginView } from './components/LoginView';
import { MemberView } from './components/MemberView';
import { MerchantView } from './components/MerchantView';
import { ActiveModal, Modals } from './components/Modals';
import { OnboardingModal } from './components/OnboardingModal';
import { OfflineIndicator } from './components/PWAInstallButton';
import { PriceAlertModal } from './components/PriceAlertModal';
import { ProductAIModal } from './components/ProductAIModal';
import { resetClientTickerCache, usePublicTicker } from './components/PromotionsTicker';
import { SearchModal } from './components/SearchModal';
import { BottomNav, Header } from './components/SharedViews';
import { DEFAULT_CAMPAIGN_SETTINGS } from '../shared/promotions';
import {
  getEffectiveMaxOrderQty,
  getEffectiveMoq,
  resolveDirectBuyUnitPrice,
} from '../shared/directBuy';
import { loadLocalCart, mergeCartItems, saveLocalCart } from './utils/cartStorage';
import { defState, type PromoTierId } from './utils/defaults';
import {
  type PriceAlert,
  dismissTriggeredAlert,
  evaluatePriceAlerts,
  loadPriceAlerts,
  removePriceAlert,
  upsertPriceAlert,
} from './utils/priceAlerts';
import type { ProductPromosDraft } from './components/PromotionFormFields';
import type {
  AppState,
  BulkPriceTier,
  CampaignSettings,
  CartItem,
  DeliveryDetails,
  FreeGiftConfig,
  FreeShippingConfig,
  GiftCatalogItem,
  MyGroupEntry,
  Product,
  ProductCampaignsConfig,
  ResolvedTickerItem,
  Tab,
  TickerItem,
  TickerSettings,
  UserSettings,
} from './types/buyoll';
import { K, inst } from './utils/format';
import { DEFAULT_USER_SETTINGS, loadGuestSettings, saveGuestSettings } from './utils/settings';

export default function App() {
  const [state, setState] = useState<AppState>(() => ({ ...defState(), role: null, name: 'Guest' }));
  const [modal, setModal] = useState<ActiveModal>(null);
  const [authModalMode, setAuthModalMode] = useState<AuthModalMode | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [aiProductId, setAiProductId] = useState<number | null>(null);
  const [onboardingProductId, setOnboardingProductId] = useState<number | null>(null);
  const [priceAlertProductId, setPriceAlertProductId] = useState<number | null>(null);
  const [priceAlerts, setPriceAlerts] = useState<PriceAlert[]>(() => loadPriceAlerts());
  const [guestSettings, setGuestSettings] = useState<UserSettings>(() => loadGuestSettings());
  const [savingSettings, setSavingSettings] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [sessionStatus, setSessionStatus] = useState<'checking' | 'waking' | 'ready'>('checking');
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [cart, setCart] = useState<CartItem[]>(() => loadLocalCart());
  const [cartDrawerOpen, setCartDrawerOpen] = useState(false);
  const [cartInitialView, setCartInitialView] = useState<'cart' | 'track'>('cart');
  const [tickerRefreshSeq, setTickerRefreshSeq] = useState(0);
  const [requestedPromoFilter, setRequestedPromoFilter] = useState<{
    filter: 'all' | 'free_shipping' | 'black_friday' | 'cyber_monday';
    seq: number;
  } | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const tickerPayload = usePublicTicker(tickerRefreshSeq);

  const effectiveSettings: UserSettings = state.role
    ? state.settings || DEFAULT_USER_SETTINGS
    : guestSettings;

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMsg(null), 2400);
  }, []);

  /**
   * Merges authoritative server state into React state while preserving client UI navigation
   * unless explicit navigation overrides are provided.
   */
  const syncServerState = useCallback(
    (
      next: AppState,
      navOverride?: { tab?: Tab; view?: string | null; sel?: string | number | null }
    ) => {
      setState((prev) => ({
        ...next,
        tab: navOverride?.tab ?? prev.tab ?? next.tab,
        view: navOverride && 'view' in navOverride ? (navOverride.view ?? null) : (prev.view ?? next.view),
        sel: navOverride && 'sel' in navOverride ? (navOverride.sel ?? null) : (prev.sel ?? next.sel),
        q: prev.q ?? '',
        mf: prev.mf ?? 'All',
        cf: prev.cf ?? 'All',
      }));
    },
    []
  );

  // Restore persisted cookie session on startup (retrying while server wakes up), falling back to public shop only on real 401
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const restored = await api.restoreSession(() => {
          if (active) setSessionStatus('waking');
        });
        if (!active) return;
        if (restored) {
          syncServerState(restored);
          const canCartSync =
            restored.role === 'member' || restored.role === 'merchant' || restored.role === 'lender';
          if (canCartSync) {
            const localGuestCart = loadLocalCart();
            if (localGuestCart.length > 0) {
              api
                .syncCart(localGuestCart, true)
                .then((res) => {
                  if (active) {
                    setCart(res.cart);
                    saveLocalCart([]);
                  }
                })
                .catch(() => {});
            } else if (Array.isArray(restored.cart)) {
              setCart(restored.cart);
            }
          }
          return;
        }
      } catch {
        // Transient network/wakeup exhaustion; fall back to public shop without wiping cookie
      }
      try {
        const shopState = await api.fetchPublicShop();
        if (active) {
          syncServerState(shopState);
        }
      } catch {
        // fallback initial shop catalog already displayed
      } finally {
        if (active) setSessionStatus('ready');
      }
    })().finally(() => {
      if (active) setSessionStatus('ready');
    });
    return () => {
      active = false;
    };
  }, [syncServerState]);

  // Real-time Server-Sent Events sync for authenticated sessions (loan requests, approvals, transfers, disbursements)
  useEffect(() => {
    if (!state.role) return;
    let active = true;
    const eventsUrl = `${(import.meta.env.VITE_API_URL || '').replace(/\/$/, '')}/api/events`;
    const es = new EventSource(eventsUrl, { withCredentials: true });
    es.onmessage = (event) => {
      if (!active) return;
      try {
        const parsed = JSON.parse(event.data) as { type?: string };
        if (parsed?.type && parsed.type !== 'connected') {
          if (parsed.type === 'ticker_updated' || parsed.type === 'campaigns_updated') {
            resetClientTickerCache();
            setTickerRefreshSeq((s) => s + 1);
          }
          api
            .fetchState()
            .then((next) => {
              if (active) syncServerState(next);
            })
            .catch(() => {
              // Ignore transient SSE refresh errors (e.g., if session just signed out)
            });
        }
      } catch {
        // Ignore malformed SSE payloads
      }
    };
    return () => {
      active = false;
      es.close();
    };
  }, [state.role, syncServerState]);

  // Evaluate local price alerts whenever catalog prices update
  useEffect(() => {
    const { alerts, newlyTriggered } = evaluatePriceAlerts(state.products);
    setPriceAlerts(alerts);
    if (newlyTriggered.length > 0 && effectiveSettings.privateAlerts) {
      const first = newlyTriggered[0];
      const msg =
        newlyTriggered.length === 1
          ? `Price drop alert: ${first.productName} is now ${K(first.triggeredPrice ?? first.targetPrice)}!`
          : `${newlyTriggered.length} items dropped to your target price! Check Notifications.`;
      showToast(msg);
    }
  }, [state.products, effectiveSettings.privateAlerts, showToast]);

  const merchants = useMemo(
    () => [...new Set(state.products.map((p) => p.m))],
    [state.products]
  );

  const isVisible = useCallback(
    (p: Product) => !state.hidden.includes(p.id) && !state.sus.includes(p.m),
    [state.hidden, state.sus]
  );

  const go = useCallback((tab: Tab, view?: string | null, sel?: string | number | null) => {
    setState((prev) => ({
      ...prev,
      tab,
      view: view || null,
      sel: sel ?? null,
    }));
  }, []);

  const handleRequireAuth = useCallback(
    (mode: AuthModalMode, msg?: string) => {
      if (mode === 'admin' && !state.isAdminOwner) {
        return;
      }
      setAuthModalMode(mode);
      if (msg) showToast(msg);
    },
    [showToast, state.isAdminOwner]
  );

  const handleAuthenticated = useCallback((nextState: AppState) => {
    setAuthModalMode(null);
    setModal(null);
    setState((prev) => {
      const keepMemberShopContext =
        nextState.role === 'member' && (prev.tab === 'home' || prev.tab === 'groups');
      return {
        ...nextState,
        tab: keepMemberShopContext ? prev.tab : 'home',
        view: keepMemberShopContext ? prev.view : null,
        sel: keepMemberShopContext ? prev.sel : null,
        q: keepMemberShopContext ? prev.q : '',
        mf: keepMemberShopContext ? prev.mf : 'All',
        cf: keepMemberShopContext ? prev.cf : 'All',
      };
    });
    const canCartSync =
      nextState.role === 'member' || nextState.role === 'merchant' || nextState.role === 'lender';
    if (canCartSync) {
      const localItems = loadLocalCart();
      if (localItems.length > 0) {
        void api
          .syncCart(localItems, true)
          .then((res) => {
            setCart(res.cart);
            saveLocalCart([]);
          })
          .catch(() => {
            setCart((prev) => mergeCartItems(nextState.cart || [], prev));
          });
      } else {
        setCart(nextState.cart || []);
      }
    }
  }, []);

  const handleLogout = useCallback(
    async (allDevices = false) => {
      if (loggingOut) return;
      setLoggingOut(true);
      try {
        const res = await api.logout(allDevices);
        setModal(null);
        setAuthModalMode(null);
        let publicShop = res.state;
        if (!publicShop) {
          try {
            publicShop = await api.fetchPublicShop();
          } catch {
            publicShop = undefined;
          }
        }
        if (publicShop) {
          setState({
            ...publicShop,
            tab: 'home',
            view: null,
            sel: null,
          });
        } else {
          setState({ ...defState(), role: null, name: 'Guest', tab: 'home', view: null, sel: null });
        }
        setCart(loadLocalCart());
        showToast(allDevices ? 'Logged out from all devices' : 'Logged out');
      } finally {
        setLoggingOut(false);
      }
    },
    [loggingOut, showToast]
  );

  const handleReset = useCallback(async () => {
    try {
      const next = await api.resetDemo();
      syncServerState(next, { tab: 'home', view: null, sel: null });
      showToast('Demo data reset');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Reset failed');
    }
  }, [showToast, syncServerState]);

  const handleOpenNotifications = useCallback(async () => {
    setModal({ type: 'notifications' });
    if (!state.role) return;
    try {
      const next = await api.markNotificationsRead();
      syncServerState(next);
    } catch {
      // keep modal open even if mark-read fails
    }
  }, [state.role, syncServerState]);

  const handleUpdateSettings = useCallback(
    async (patch: Partial<Pick<UserSettings, 'privateAlerts' | 'groupReminders'>>) => {
      if (!state.role) {
        const nextLocal: UserSettings = {
          ...guestSettings,
          ...patch,
          updatedAt: new Date().toISOString(),
        };
        saveGuestSettings(nextLocal);
        setGuestSettings(nextLocal);
        showToast('Settings saved locally · Sign in to sync across devices');
        return;
      }

      const prevSettings = state.settings || DEFAULT_USER_SETTINGS;
      const optimistic: UserSettings = {
        ...prevSettings,
        ...patch,
        updatedAt: new Date().toISOString(),
      };
      setState((prev) => ({ ...prev, settings: optimistic }));
      setSavingSettings(true);
      try {
        const nextState = await api.updateSettings(patch);
        syncServerState(nextState);
        const savedSettings = nextState.settings || optimistic;
        if (typeof patch.privateAlerts === 'boolean') {
          showToast(
            savedSettings.privateAlerts
              ? 'Private Notifications turned On'
              : 'Private Notifications turned Off'
          );
        } else if (typeof patch.groupReminders === 'boolean') {
          showToast(
            savedSettings.groupReminders
              ? '10-Day Cycle Reminders turned On'
              : '10-Day Cycle Reminders turned Off'
          );
        } else {
          showToast('Settings saved to your account');
        }
      } catch (err) {
        setState((prev) => ({ ...prev, settings: prevSettings }));
        showToast(err instanceof Error ? err.message : 'Could not save settings');
      } finally {
        setSavingSettings(false);
      }
    },
    [guestSettings, showToast, state.role, state.settings, syncServerState]
  );

  const handleOpenSettings = useCallback(() => {
    setModal(null);
    setAuthModalMode(null);
    go('profile', null, null);
    window.setTimeout(() => {
      const el = document.getElementById('buyoll-settings-panel');
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 60);
  }, [go]);

  const handleOpenCycleTracking = useCallback(() => {
    setModal(null);
    if (state.role === 'merchant') {
      go('products', null, null);
      return;
    }
    if (state.role === 'lender') {
      go('loans', null, null);
      return;
    }
    if (state.role === 'admin') {
      go('groups', null, null);
      return;
    }
    const activeGroup =
      state.my.find((m) => m.st === 'ok') || state.my[0];
    if (activeGroup) {
      go('groups', 'track', `${activeGroup.pid}:${activeGroup.g}`);
      return;
    }
    go('groups', null, null);
  }, [go, state.my, state.role]);

  const handleClearReadNotifications = useCallback(async () => {
    if (!state.role) return;
    try {
      const next = await api.clearReadNotifications();
      syncServerState(next);
      showToast('Read notifications cleared');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not clear notifications');
    }
  }, [state.role, showToast, syncServerState]);

  const handleJoinSubmit = useCallback(
    async (
      pid: number,
      gn: string,
      referral?: { referredBy: string; referralCode?: string; knowsMember: boolean }
    ) => {
      try {
        const res = await api.joinGroup(pid, gn, referral);
        syncServerState(res.state, { tab: 'wallet', view: 'mine', sel: null });
        showToast(
          res.joinedImmediately
            ? 'Joined as first member & Group Moderator!'
            : 'Referral request sent to Group Moderator'
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Could not join group');
      }
    },
    [showToast, syncServerState]
  );

  const handleDecideJoinRequest = useCallback(
    async (requestId: string, approve: boolean, reason = '') => {
      try {
        const next = await api.decideJoinRequest(requestId, approve, reason);
        syncServerState(next);
        showToast(
          approve
            ? 'Member accepted into group & notified!'
            : 'Referral join request declined'
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Moderator decision failed');
      }
    },
    [showToast, syncServerState]
  );

  const handleAppointModerator = useCallback(
    async (pid: number, gn: string, candidateName: string, directTransfer = false) => {
      try {
        const res = await api.appointModerator(pid, gn, candidateName, directTransfer);
        syncServerState(res.state);
        showToast(
          res.appointed
            ? `${res.moderatorName} is now Group Moderator!`
            : `Vote recorded for ${candidateName} as Moderator`
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Could not appoint moderator');
      }
    },
    [showToast, syncServerState]
  );

  const handleEnforcePayment = useCallback(
    async (
      pid: number,
      gn: string,
      memberIdx: number,
      action: 'remind' | 'warn' | 'clear_pin',
      message = ''
    ) => {
      try {
        const next = await api.enforceGroupPayment(pid, gn, memberIdx, action, message);
        syncServerState(next);
        showToast(
          action === 'warn'
            ? 'Rule warning & 📌 pin sent to member'
            : action === 'clear_pin'
              ? 'Reminder pin cleared'
              : '📌 Payment reminder sent to member'
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Enforcement action failed');
      }
    },
    [showToast, syncServerState]
  );

  const handleUpdateGroupRules = useCallback(
    async (pid: number, gn: string, rules: string) => {
      try {
        const next = await api.updateGroupRules(pid, gn, rules);
        syncServerState(next);
        showToast('Group rules updated & members notified');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Could not update rules');
      }
    },
    [showToast, syncServerState]
  );

  const handleSubmitGroupPayment = useCallback(
    async (
      pid: number,
      gn: string,
      code: string,
      amount: number,
      payMethod: 'wallet' | 'mpesa' = 'mpesa'
    ): Promise<string | void> => {
      try {
        const next = await api.payGroup(pid, gn, code, amount, payMethod);
        syncServerState(next);
        showToast(
          payMethod === 'wallet'
            ? 'Paid from Wallet & tracking auto-checked!'
            : 'Payment sent to merchant for approval'
        );
      } catch (err) {
        return err instanceof Error ? err.message : 'Payment failed';
      }
    },
    [showToast, syncServerState]
  );

  const handleDecideGroupPayment = useCallback(
    async (paymentId: number, approve: boolean) => {
      try {
        const next = await api.decideGroupPayment(paymentId, approve);
        syncServerState(next);
        showToast(
          approve
            ? 'Payment approved & check-marked on Payment Tracking!'
            : 'Payment declined'
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Action failed');
      }
    },
    [showToast, syncServerState]
  );

  const handleTickMember = useCallback(
    async (pid: number, gn: string, memberIdx: number) => {
      try {
        const next = await api.tickMember(pid, gn, memberIdx);
        syncServerState(next);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Could not tick payment');
      }
    },
    [showToast, syncServerState]
  );

  const handleRotateGroup = useCallback(
    async (pid: number, gn: string) => {
      try {
        const res = await api.rotateGroup(pid, gn);
        syncServerState(res.state);
        showToast(`Product handed to ${res.handedTo}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Could not rotate group');
      }
    },
    [showToast, syncServerState]
  );

  const handleCopyLedger = useCallback(
    (pid: number, gn: string) => {
      const p = state.products.find((x) => x.id === pid);
      const g = p?.g.find((x) => x.n === gn);
      if (!p || !g) return;
      const daily = inst(p.p, g.c);
      const mx = g.r.length ? Math.max(0, ...g.r.map((x) => x.d ?? 0)) : 0;
      const daysLeft = Math.max(0, 10 - mx);
      const t = new Date(Date.now() + daysLeft * 864e5);
      const d = t.getDate();
      const suf =
        d % 10 === 1 && d !== 11
          ? 'st'
          : d % 10 === 2 && d !== 12
            ? 'nd'
            : d % 10 === 3 && d !== 13
              ? 'rd'
              : 'th';
      const deadline = `${d}${suf} ${t.toLocaleString('en', { month: 'long' })}`;

      const text =
        `${p.n} at ${p.p}\n` +
        `Daily ${daily} bob\n` +
        `Deadline for number ${g.done ? g.c : g.rot} is ${deadline}\n\n` +
        g.r
          .map((x, i) => {
            const activeDays = x.d ?? 0;
            const totalPaid = x.totalPaid ?? activeDays;
            const completedRounds = Math.floor(totalPaid / 10);
            const activeRound = totalPaid >= g.c * 10 ? g.c : completedRounds + 1;
            return (
              `${i + 1}.${x.mod ? '🆗' : ''}${x.pin ? '📌' : ''}${x.n}` +
              `${g.c > 1 ? ` [R${activeRound}/${g.c}]` : ''}` +
              `${'✅'.repeat(activeDays)}` +
              `${completedRounds > 0 ? ` 🆑×${completedRounds}` : ''}` +
              `${activeDays > 0 && activeDays < 10 ? ` *${(10 - activeDays) * daily}` : ''}`
            );
          })
          .join('\n') +
        `\n\nTill / Paybill. ${p.till}`;

      try {
        navigator.clipboard.writeText(text).then(
          () => showToast('Copied - paste into WhatsApp'),
          () => setModal({ type: 'copyText', text })
        );
      } catch {
        setModal({ type: 'copyText', text });
      }
    },
    [state.products, showToast]
  );

  const handleSubmitDeposit = useCallback(
    async (code: string, amt: number, phone: string): Promise<string | void> => {
      try {
        const next = await api.submitDeposit(code, amt, phone);
        syncServerState(next);
        showToast('Deposit pending admin verification');
      } catch (err) {
        return err instanceof Error ? err.message : 'Deposit failed';
      }
    },
    [showToast, syncServerState]
  );

  const handleDecideDeposit = useCallback(
    async (id: number, ok: boolean, reason = '') => {
      try {
        const next = await api.decideDeposit(id, ok, reason);
        syncServerState(next);
        showToast(ok ? 'Deposit approved' : 'Deposit declined');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Action failed');
      }
    },
    [showToast, syncServerState]
  );

  const handleSubmitLoan = useCallback(
    async (payload: {
      lenderId: number;
      amt: number;
      pid?: number;
      gn?: string;
      ctx: string;
      phone?: string;
      memberName?: string;
      memberCode?: string;
    }): Promise<string | void> => {
      try {
        const next = await api.requestLoan(payload);
        syncServerState(next);
        showToast('Loan request posted in real time to Lender Dashboard');
      } catch (err) {
        return err instanceof Error ? err.message : 'Loan request failed';
      }
    },
    [showToast, syncServerState]
  );

  const handleDecideLoan = useCallback(
    async (id: number, approve: boolean) => {
      try {
        const next = await api.decideLoan(id, approve);
        syncServerState(next);
        showToast(
          approve
            ? 'Loan approved — Borrower Wallet unlocked for transfer!'
            : 'Loan declined (remains open for other available lenders)'
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Action failed');
      }
    },
    [showToast, syncServerState]
  );

  const handleDirectDisburseLoan = useCallback(
    async (
      id: number,
      amount: number,
      disbursedDate: string,
      completionDate: string,
      idempotencyKey: string
    ) => {
      try {
        const res = await api.directDisburseLoan(id, {
          amount,
          disbursedDate,
          completionDate,
          idempotencyKey,
        });
        syncServerState(res.state);
        showToast(
          `Loan ${res.disbursement.loanCode} disbursed! Credited ${K(res.disbursement.borrowerCredit)} to borrower · New wallet balance: ${K(res.disbursement.lenderBalanceAfter)}`
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Direct disbursement failed');
      }
    },
    [showToast, syncServerState]
  );

  const handleTransferLoan = useCallback(
    async (id: number, amount: number) => {
      try {
        const next = await api.transferLoan(id, amount);
        syncServerState(next);
        showToast(`Transferred ${K(amount)} to borrower wallet!`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Transfer failed');
      }
    },
    [showToast, syncServerState]
  );

  const handleDisburseLoan = useCallback(
    async (id: number, disbursedDate: string, completionDate: string) => {
      try {
        const next = await api.disburseLoan(id, disbursedDate, completionDate);
        syncServerState(next);
        showToast('Loan marked Disbursed — locked against double disbursement!');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Disbursement confirmation failed');
      }
    },
    [showToast, syncServerState]
  );

  const handleCompleteLoan = useCallback(
    async (loanId: string) => {
      try {
        const next = await api.completeLoan(loanId);
        syncServerState(next);
        showToast('Loan marked repaid & closed');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Completion update failed');
      }
    },
    [showToast, syncServerState]
  );

  const handleUploadProduct = useCallback(
    async (data: {
      n: string;
      cat: string;
      p: number;
      o: number;
      stock: number;
      loc: string;
      till: string;
      desc: string;
      img?: string;
      spotlightTier?: 'none' | 'featured' | 'promoted' | 'both';
      freeShipping?: FreeShippingConfig | null;
      freeGift?: FreeGiftConfig | null;
      campaigns?: ProductCampaignsConfig | null;
      bulkTiers?: BulkPriceTier[] | null;
      moq?: number | null;
      maxOrderQty?: number | null;
      allowCampaignTierStack?: boolean | null;
    }): Promise<string | void> => {
      try {
        const res = await api.createProduct(data);
        syncServerState(res.state, { tab: 'home', view: 'add', sel: res.productId });
        showToast(
          data.spotlightTier && data.spotlightTier !== 'none'
            ? 'Product published & Hero Spotlight activated!'
            : 'Published to announcements'
        );
      } catch (err) {
        return err instanceof Error ? err.message : 'Upload failed';
      }
    },
    [showToast, syncServerState]
  );

  const handleUpdateProductPromotions = useCallback(
    async (pid: number, payload: ProductPromosDraft): Promise<string | void> => {
      try {
        const next = await api.updateProductPromotions(pid, payload);
        syncServerState(next);
        showToast('Shipping, gift, bulk tiers & campaign settings saved');
      } catch (err) {
        return err instanceof Error ? err.message : 'Could not update promotions';
      }
    },
    [showToast, syncServerState]
  );

  const persistCartItems = useCallback(
    (nextItems: CartItem[]) => {
      setCart(nextItems);
      const canSync =
        state.role === 'member' || state.role === 'merchant' || state.role === 'lender';
      if (canSync) {
        void api.syncCart(nextItems, false).catch(() => {});
      } else {
        saveLocalCart(nextItems);
      }
    },
    [state.role]
  );

  const handleAddToCart = useCallback(
    (product: Product, requestedQty?: number) => {
      if (
        state.role === 'merchant' &&
        (state.name || '').trim().toLowerCase() === product.m.trim().toLowerCase()
      ) {
        showToast('You cannot add products from your own store to cart.');
        return;
      }
      if (product.stock <= 0) {
        showToast(`${product.n} is currently out of stock.`);
        return;
      }
      const moq = getEffectiveMoq(product);
      const maxQty = getEffectiveMaxOrderQty(product);
      if (maxQty < moq) {
        showToast(`Available stock (${product.stock}) is below MOQ (${moq}).`);
        return;
      }
      const addQty = Math.max(moq, Math.min(maxQty, Math.floor(requestedQty || moq)));
      const existing = cart.find((item) => item.productId === product.id);
      const mergedQty = Math.min(maxQty, (existing ? existing.quantity : 0) + addQty);
      const resolved = resolveDirectBuyUnitPrice(
        product,
        mergedQty,
        state.campaignSettings || DEFAULT_CAMPAIGN_SETTINGS
      );
      const nextCart = existing
        ? cart.map((item) =>
            item.productId === product.id
              ? {
                  ...item,
                  quantity: mergedQty,
                  unitPriceWhenAdded: resolved.unitPrice,
                }
              : item
          )
        : [
            ...cart,
            {
              productId: product.id,
              quantity: mergedQty,
              addedAt: new Date().toISOString(),
              unitPriceWhenAdded: resolved.unitPrice,
            },
          ];
      persistCartItems(nextCart);
      showToast(`Added ${product.n} (×${addQty}) to Direct Buy Cart`);
    },
    [cart, persistCartItems, showToast, state.campaignSettings, state.name, state.role]
  );

  const handleUpdateCartQty = useCallback(
    (productId: number, quantity: number) => {
      const cleanQty = Math.max(1, Math.floor(quantity));
      const nextCart = cart.map((item) =>
        item.productId === productId ? { ...item, quantity: cleanQty } : item
      );
      persistCartItems(nextCart);
    },
    [cart, persistCartItems]
  );

  const handleRemoveCartItem = useCallback(
    (productId: number) => {
      persistCartItems(cart.filter((item) => item.productId !== productId));
    },
    [cart, persistCartItems]
  );

  const handleClearCart = useCallback(() => {
    persistCartItems([]);
  }, [persistCartItems]);

  const handleCheckoutOrder = useCallback(
    async (
      payload: {
        productId: number;
        quantity: number;
        country: string;
        payMethod: 'wallet' | 'mpesa';
        code?: string;
        orderNumber?: string;
        delivery?: DeliveryDetails;
      },
      idempotencyKey?: string
    ): Promise<string | void> => {
      try {
        const res = await api.checkoutOrder(payload, idempotencyKey);
        syncServerState(res.state);
        const orderRef = res.order.orderNumber || res.order.code;
        const giftMsg = res.order.giftIncluded
          ? ` + Gift included: ${res.order.giftIncluded.name}`
          : '';
        showToast(
          res.order.payMethod === 'wallet'
            ? `Direct Buy ${orderRef} confirmed (${K(res.order.totalPaid)})${giftMsg}`
            : `Direct Buy ${orderRef} sent to ${res.order.merchant} for confirmation${giftMsg}`
        );
      } catch (err) {
        return err instanceof Error ? err.message : 'Checkout failed';
      }
    },
    [showToast, syncServerState]
  );

  const handleDecideOrder = useCallback(
    async (orderId: string, action: 'approve' | 'decline' | 'fulfill') => {
      try {
        const res = await api.decideOrder(orderId, action);
        syncServerState(res.state);
        showToast(
          action === 'approve'
            ? `Order ${res.order.code} approved & credited`
            : action === 'decline'
              ? `Order ${res.order.code} declined`
              : `Order ${res.order.code} marked fulfilled`
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Order action failed');
      }
    },
    [showToast, syncServerState]
  );

  const handleAdminSaveCampaigns = useCallback(
    async (payload: {
      campaignSettings?: CampaignSettings;
      giftCatalog?: GiftCatalogItem[];
    }) => {
      try {
        const next = await api.adminSaveCampaigns(payload);
        syncServerState(next);
        resetClientTickerCache();
        setTickerRefreshSeq((s) => s + 1);
        showToast('Seasonal campaigns & gift catalog updated');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Could not update campaigns');
      }
    },
    [showToast, syncServerState]
  );

  const handleSaveTickerSettings = useCallback(
    async (settings: TickerSettings): Promise<string | void> => {
      try {
        const next = await api.adminSaveTickerSettings(settings);
        syncServerState(next);
        resetClientTickerCache();
        setTickerRefreshSeq((s) => s + 1);
        showToast('Ticker settings saved');
      } catch (err) {
        return err instanceof Error ? err.message : 'Could not save ticker settings';
      }
    },
    [showToast, syncServerState]
  );

  const handleCreateTickerItem = useCallback(
    async (item: Omit<TickerItem, 'id'>): Promise<string | void> => {
      try {
        const next = await api.adminCreateTickerItem(item);
        syncServerState(next);
        resetClientTickerCache();
        setTickerRefreshSeq((s) => s + 1);
        showToast('Ticker item added');
      } catch (err) {
        return err instanceof Error ? err.message : 'Could not create ticker item';
      }
    },
    [showToast, syncServerState]
  );

  const handleUpdateTickerItem = useCallback(
    async (id: string, item: Omit<TickerItem, 'id'>): Promise<string | void> => {
      try {
        const next = await api.adminUpdateTickerItem(id, item);
        syncServerState(next);
        resetClientTickerCache();
        setTickerRefreshSeq((s) => s + 1);
        showToast('Ticker item updated');
      } catch (err) {
        return err instanceof Error ? err.message : 'Could not update ticker item';
      }
    },
    [showToast, syncServerState]
  );

  const handleDeleteTickerItem = useCallback(
    async (id: string): Promise<string | void> => {
      try {
        const next = await api.adminDeleteTickerItem(id);
        syncServerState(next);
        resetClientTickerCache();
        setTickerRefreshSeq((s) => s + 1);
        showToast('Ticker item removed');
      } catch (err) {
        return err instanceof Error ? err.message : 'Could not delete ticker item';
      }
    },
    [showToast, syncServerState]
  );

  const handleReorderTickerItems = useCallback(
    async (orderedIds: string[]): Promise<string | void> => {
      try {
        const next = await api.adminReorderTickerItems(orderedIds);
        syncServerState(next);
        resetClientTickerCache();
        setTickerRefreshSeq((s) => s + 1);
        showToast('Ticker order updated');
      } catch (err) {
        return err instanceof Error ? err.message : 'Could not reorder ticker items';
      }
    },
    [showToast, syncServerState]
  );

  const handleTickerNavigate = useCallback(
    (link: string, item: ResolvedTickerItem) => {
      const scrollToCatalog = () => {
        window.setTimeout(() => {
          document.getElementById('pf')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 60);
      };

      if (link === '#groups') {
        go('groups', null, null);
        return;
      }
      if (link === '#black-friday') {
        setState((prev) => ({ ...prev, tab: 'home', view: null, sel: null, mf: 'All', cf: 'All' }));
        setRequestedPromoFilter({ filter: 'black_friday', seq: Date.now() });
        scrollToCatalog();
        return;
      }
      if (link === '#cyber-monday') {
        setState((prev) => ({ ...prev, tab: 'home', view: null, sel: null, mf: 'All', cf: 'All' }));
        setRequestedPromoFilter({ filter: 'cyber_monday', seq: Date.now() });
        scrollToCatalog();
        return;
      }
      if (link.startsWith('#shop:')) {
        const rawShop = decodeURIComponent(link.slice('#shop:'.length)).trim();
        if (rawShop) {
          setState((prev) => ({
            ...prev,
            tab: 'home',
            view: null,
            sel: null,
            mf: rawShop,
            cf: 'All',
            q: '',
          }));
          setRequestedPromoFilter({ filter: 'all', seq: Date.now() });
          scrollToCatalog();
          return;
        }
      }
      if (item.verifiedShop) {
        setState((prev) => ({
          ...prev,
          tab: 'home',
          view: null,
          sel: null,
          mf: item.verifiedShop!,
          cf: 'All',
          q: '',
        }));
        setRequestedPromoFilter({ filter: 'all', seq: Date.now() });
        scrollToCatalog();
        return;
      }
      setState((prev) => ({ ...prev, tab: 'home', view: null, sel: null, mf: 'All', cf: 'All' }));
      setRequestedPromoFilter({ filter: 'all', seq: Date.now() });
      scrollToCatalog();
    },
    [go]
  );

  const handleUpdateProductTill = useCallback(
    async (pid: number, till: string) => {
      const clean = till.trim();
      if (!clean) {
        showToast('Till / Paybill cannot be empty');
        return;
      }
      try {
        const next = await api.updateProductTill(pid, clean);
        syncServerState(next);
        showToast(`Till / Paybill updated to ${clean}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Update failed');
      }
    },
    [showToast, syncServerState]
  );

  const handleSubscribe = useCallback(
    async (planIndex: number): Promise<string | void> => {
      try {
        const next = await api.subscribePlan(planIndex);
        syncServerState(next);
        showToast(`Subscription active (${K(next.plan.price)}) — upload unlocked!`);
      } catch (err) {
        return err instanceof Error ? err.message : 'Subscription failed';
      }
    },
    [showToast, syncServerState]
  );

  const handlePromoteProduct = useCallback(
    async (pid: number, tier: PromoTierId): Promise<string | void> => {
      try {
        const next = await api.promoteProduct(pid, tier);
        syncServerState(next);
        showToast('Product added to Hero Featured / Promotional showcase!');
      } catch (err) {
        return err instanceof Error ? err.message : 'Promotion failed';
      }
    },
    [showToast, syncServerState]
  );

  const handleToggleWishlist = useCallback(
    async (pid: number) => {
      if (!state.role) {
        handleRequireAuth('member-login', 'Log in or register to save products to your Wishlist');
        return;
      }
      try {
        const res = await api.toggleWishlist(pid);
        syncServerState(res.state);
        showToast(res.saved ? 'Saved to your Wishlist ❤️' : 'Removed from Wishlist');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Could not update Wishlist');
      }
    },
    [state.role, handleRequireAuth, showToast, syncServerState]
  );

  const handleSavePriceAlert = useCallback(
    (product: Product, targetPrice: number) => {
      const next = upsertPriceAlert(product, targetPrice);
      setPriceAlerts(next);
      showToast(`Price alert set for ${product.n} at ${K(targetPrice)}`);
    },
    [showToast]
  );

  const handleRemovePriceAlert = useCallback(
    (productId: number) => {
      const next = removePriceAlert(productId);
      setPriceAlerts(next);
      showToast('Price alert removed');
    },
    [showToast]
  );

  const handleDismissPriceAlert = useCallback((productId: number) => {
    const next = dismissTriggeredAlert(productId);
    setPriceAlerts(next);
  }, []);

  const triggeredPriceAlertCount = useMemo(
    () =>
      priceAlerts.filter((a) => {
        const product = state.products.find((p) => p.id === a.productId);
        return Boolean(product && product.p <= a.targetPrice && !a.dismissed);
      }).length,
    [priceAlerts, state.products]
  );

  const unreadCount =
    (state.role ? state.nt.filter((x) => !x.s).length : 0) + triggeredPriceAlertCount;
  const roleNotifications = state.role ? state.nt : [];
  const totalCartUnits = useMemo(
    () => cart.reduce((sum, item) => sum + item.quantity, 0),
    [cart]
  );

  return (
    <div id="app">
      <Header
        role={state.role}
        name={state.name}
        tab={state.tab}
        view={state.view}
        unreadCount={unreadCount}
        cartCount={totalCartUnits}
        onOpenCart={() => {
          setCartInitialView('cart');
          setCartDrawerOpen(true);
        }}
        tickerPayload={tickerPayload}
        onTickerNavigate={handleTickerNavigate}
        onGo={go}
        onBell={() => void handleOpenNotifications()}
      />

      <main>
        {sessionStatus !== 'ready' && (
          <div
            className="card mu"
            style={{
              margin: '0 0 10px',
              padding: '8px 12px',
              fontSize: '12px',
              background: '#fff7ed',
              borderColor: '#fed7aa',
              color: '#9a3412',
            }}
          >
            {sessionStatus === 'waking'
              ? 'Server is waking up — restoring your session...'
              : 'Checking your session...'}
          </div>
        )}
        {(state.role === null ||
          state.role === 'member' ||
          state.view === 'prod' ||
          state.view === 'shop' ||
          ((state.role === 'admin' || state.role === 'lender') && state.view === 'track')) && (
          <MemberView
            state={state}
            isVisible={isVisible}
            merchants={merchants}
            onGo={go}
            onOpenSearch={() => setSearchOpen(true)}
            onSearchChange={(q) => setState((prev) => ({ ...prev, q }))}
            onMerchantFilter={(mf) => setState((prev) => ({ ...prev, mf }))}
            onCategoryFilter={(cf) => setState((prev) => ({ ...prev, cf }))}
            onToggleWishlist={(pid) => void handleToggleWishlist(pid)}
            onJoinModal={(pid, gn) => setModal({ type: 'join', pid, gn })}
            onDecideJoinRequest={(reqId, approve, reason) =>
              void handleDecideJoinRequest(reqId, approve, reason)
            }
            onAppointModerator={(pid, gn, candidate, direct) =>
              void handleAppointModerator(pid, gn, candidate, direct)
            }
            onEnforcePayment={(pid, gn, idx, action, msg) =>
              void handleEnforcePayment(pid, gn, idx, action, msg)
            }
            onUpdateGroupRules={(pid, gn, rules) => void handleUpdateGroupRules(pid, gn, rules)}
            onOpenGroupPayModal={(entry: MyGroupEntry) =>
              setModal({ type: 'groupPay', entry })
            }
            onTickMember={(pid, gn, idx) => void handleTickMember(pid, gn, idx)}
            onRotateGroup={(pid, gn) => void handleRotateGroup(pid, gn)}
            onCopyLedger={handleCopyLedger}
            onOpenDeposit={() => setModal({ type: 'deposit' })}
            onOpenCheckout={(pid, initialQty) => setModal({ type: 'checkout', pid, initialQty })}
            onAddToCart={handleAddToCart}
            onOpenTrackOrder={() => {
              setCartInitialView('track');
              setCartDrawerOpen(true);
            }}
            onOpenLoanModal={(lenderId, pid, gn) =>
              setModal({ type: 'loan', lenderId, pid, gn })
            }
            onDecideLoan={(id, approve) => void handleDecideLoan(id, approve)}
            onDirectDisburseLoan={(id, amount, disbursedDate, completionDate, idempotencyKey) =>
              handleDirectDisburseLoan(id, amount, disbursedDate, completionDate, idempotencyKey)
            }
            onTransferLoan={(id, amount) => void handleTransferLoan(id, amount)}
            onDisburseLoan={(id, disbursedDate, completionDate) =>
              void handleDisburseLoan(id, disbursedDate, completionDate)
            }
            onOpenProductAI={(pid) => setAiProductId(pid)}
            onOpenOnboarding={(pid) => setOnboardingProductId(pid)}
            priceAlerts={priceAlerts}
            onOpenPriceAlert={(pid) => setPriceAlertProductId(pid)}
            settings={effectiveSettings}
            savingSettings={savingSettings}
            onUpdateSettings={handleUpdateSettings}
            onOpenNotifications={() => void handleOpenNotifications()}
            onOpenCycleTracking={handleOpenCycleTracking}
            onOpenSettings={handleOpenSettings}
            onShowReport={() => showToast(`Report: ${state.tx.length} transactions`)}
            loggingOut={loggingOut}
            onLogout={(allDevices) => void handleLogout(allDevices)}
            onReset={() => void handleReset()}
            onAuthenticated={handleAuthenticated}
            onToast={showToast}
            onRequireAuth={handleRequireAuth}
            requestedPromoFilter={requestedPromoFilter}
          />
        )}

        {state.role === 'merchant' && state.view !== 'prod' && state.view !== 'shop' && (
          <MerchantView
            state={state}
            onGo={go}
            onOpenDeposit={() => setModal({ type: 'deposit' })}
            onOpenSubscribe={() => setModal({ type: 'subscribe' })}
            onOpenUpload={() => {
              const active = state.plan.ts
                ? state.plan.ts >= Date.now() && state.plan.active
                : state.plan.active;
              if (!active) {
                showToast('Subscribe first to publish products');
                return;
              }
              setModal({ type: 'upload' });
            }}
            onOpenPromote={(pid) => setModal({ type: 'promote', pid })}
            onOpenEditPromos={(pid) => setModal({ type: 'editPromos', pid })}
            onDecideOrder={(orderId, action) => void handleDecideOrder(orderId, action)}
            onToggleWishlist={(pid) => void handleToggleWishlist(pid)}
            onUpdateProductTill={(pid, till) => void handleUpdateProductTill(pid, till)}
            onDecideGroupPayment={(id, approve) => void handleDecideGroupPayment(id, approve)}
            onOpenProductAI={(pid) => setAiProductId(pid)}
            onOpenOnboarding={(pid) => setOnboardingProductId(pid)}
            settings={effectiveSettings}
            savingSettings={savingSettings}
            onUpdateSettings={handleUpdateSettings}
            onOpenNotifications={() => void handleOpenNotifications()}
            onOpenCycleTracking={handleOpenCycleTracking}
            onToast={showToast}
            onAuthenticated={handleAuthenticated}
            onRequireAuth={handleRequireAuth}
            loggingOut={loggingOut}
            onLogout={(allDevices) => void handleLogout(allDevices)}
            onReset={() => void handleReset()}
          />
        )}

        {state.role === 'lender' &&
          state.view !== 'prod' &&
          state.view !== 'shop' &&
          state.view !== 'track' && (
          <LenderView
            state={state}
            onGo={go}
            onOpenDeposit={() => setModal({ type: 'deposit' })}
            onDecideLoan={(id, approve) => void handleDecideLoan(id, approve)}
            onDirectDisburseLoan={(id, amount, disbursedDate, completionDate, idempotencyKey) =>
              handleDirectDisburseLoan(id, amount, disbursedDate, completionDate, idempotencyKey)
            }
            onTransferLoan={(id, amount) => void handleTransferLoan(id, amount)}
            onDisburseLoan={(id, disbursedDate, completionDate) =>
              void handleDisburseLoan(id, disbursedDate, completionDate)
            }
            onCompleteLoan={(loanId) => void handleCompleteLoan(loanId)}
            onToggleWishlist={(pid) => void handleToggleWishlist(pid)}
            settings={effectiveSettings}
            savingSettings={savingSettings}
            onUpdateSettings={handleUpdateSettings}
            onOpenNotifications={() => void handleOpenNotifications()}
            onOpenCycleTracking={handleOpenCycleTracking}
            onAuthenticated={handleAuthenticated}
            onToast={showToast}
            onRequireAuth={handleRequireAuth}
            loggingOut={loggingOut}
            onLogout={(allDevices) => void handleLogout(allDevices)}
            onReset={() => void handleReset()}
          />
        )}

        {state.role === 'admin' && state.isAdminOwner === true && state.view !== 'track' && state.view !== 'prod' && (
          <Suspense fallback={<div className="card mu">Loading...</div>}>
            <AdminView
              state={state}
              merchants={merchants}
              onGo={go}
              onApproveDeposit={(id) => void handleDecideDeposit(id, true)}
              onOpenDeclineDeposit={(id) => setModal({ type: 'declineDeposit', id })}
              onTogglePlan={(merchant) =>
                void api
                  .adminTogglePlan(merchant)
                  .then(syncServerState)
                  .catch((e) => showToast(e instanceof Error ? e.message : 'Failed'))
              }
              onToggleSuspend={(merchant) =>
                void api
                  .adminToggleSuspend(merchant)
                  .then(syncServerState)
                  .catch((e) => showToast(e instanceof Error ? e.message : 'Failed'))
              }
              onToggleHideProduct={(pid) =>
                void api
                  .adminToggleHide(pid)
                  .then(syncServerState)
                  .catch((e) => showToast(e instanceof Error ? e.message : 'Failed'))
              }
              onToggleFeatureProduct={(pid) =>
                void api
                  .adminToggleFeature(pid)
                  .then(syncServerState)
                  .catch((e) => showToast(e instanceof Error ? e.message : 'Failed'))
              }
              onTogglePromoteProduct={(pid) =>
                void api
                  .adminTogglePromote(pid)
                  .then(syncServerState)
                  .catch((e) => showToast(e instanceof Error ? e.message : 'Failed'))
              }
              onRemoveProduct={(pid) =>
                void api
                  .adminRemoveProduct(pid)
                  .then(syncServerState)
                  .catch((e) => showToast(e instanceof Error ? e.message : 'Failed'))
              }
              onSaveSettings={(till, banner) =>
                void api
                  .adminSaveSettings(till, banner)
                  .then((next) => {
                    syncServerState(next);
                    showToast('Settings saved');
                  })
                  .catch((e) => showToast(e instanceof Error ? e.message : 'Failed'))
              }
              onSaveCampaigns={handleAdminSaveCampaigns}
              onSaveTickerSettings={handleSaveTickerSettings}
              onCreateTickerItem={handleCreateTickerItem}
              onUpdateTickerItem={handleUpdateTickerItem}
              onDeleteTickerItem={handleDeleteTickerItem}
              onReorderTickerItems={handleReorderTickerItems}
              onToggleWishlist={(pid) => void handleToggleWishlist(pid)}
              onSyncState={syncServerState}
              settings={effectiveSettings}
              savingSettings={savingSettings}
              onUpdateSettings={handleUpdateSettings}
              onOpenNotifications={() => void handleOpenNotifications()}
              onOpenCycleTracking={handleOpenCycleTracking}
              onAuthenticated={handleAuthenticated}
              onToast={showToast}
              onRequireAuth={handleRequireAuth}
              loggingOut={loggingOut}
              onLogout={(allDevices) => void handleLogout(allDevices)}
              onReset={() => void handleReset()}
            />
          </Suspense>
        )}
      </main>

      <Footer onGo={go} onRequireAuth={handleRequireAuth} onToast={showToast} />

      <BottomNav role={state.role} tab={state.tab} view={state.view} onGo={go} />

      <SearchModal
        open={searchOpen}
        initialQuery={state.q}
        products={state.products}
        hiddenIds={state.hidden}
        suspendedMerchants={state.sus}
        featuredIds={state.feat}
        promotedIds={state.promo || []}
        onClose={() => setSearchOpen(false)}
        onSelectProduct={(pid) => go('home', 'prod', pid)}
        onSelectMerchant={(merchant) =>
          setState((prev) => ({ ...prev, tab: 'home', view: null, sel: null, mf: merchant, cf: 'All', q: '' }))
        }
        onSelectCategory={(cat) =>
          setState((prev) => ({ ...prev, tab: 'home', view: null, sel: null, cf: cat, mf: 'All', q: '' }))
        }
        onApplyQuery={(q) =>
          setState((prev) => ({ ...prev, tab: 'home', view: null, sel: null, q }))
        }
      />

      <Modals
        modal={modal}
        onClose={() => setModal(null)}
        userRole={state.role}
        isGuest={!state.role}
        onGoToProfile={() => go('profile')}
        tillGlobal={state.till}
        merchantWallet={state.mw}
        memberWallet={state.wallet}
        loanCredit={state.loanCredit || 0}
        savedDelivery={state.savedDelivery}
        notifications={roleNotifications}
        products={state.products}
        myGroups={state.my}
        lenders={state.lenders}
        memberName={state.name}
        memberCode={state.memberCode}
        onSubmitDeposit={handleSubmitDeposit}
        onSubmitJoin={(pid, gn, referral) => void handleJoinSubmit(pid, gn, referral)}
        onClearReadNotifications={() => void handleClearReadNotifications()}
        onSubmitGroupPayment={handleSubmitGroupPayment}
        onSubmitLoan={handleSubmitLoan}
        onSubmitUpload={handleUploadProduct}
        onSubmitProductPromos={handleUpdateProductPromotions}
        onSubmitCheckout={handleCheckoutOrder}
        onOpenTrackOrder={() => {
          setCartInitialView('track');
          setCartDrawerOpen(true);
        }}
        campaignSettings={state.campaignSettings}
        giftCatalog={state.giftCatalog}
        onSubmitSubscribe={handleSubscribe}
        onSubmitPromote={handlePromoteProduct}
        onConfirmDeclineDeposit={(id, reason) => void handleDecideDeposit(id, false, reason)}
        onOpenDeposit={() => setModal({ type: 'deposit' })}
        priceAlerts={priceAlerts}
        onViewPriceAlertProduct={(pid) => go('home', 'prod', pid)}
        onDismissPriceAlert={handleDismissPriceAlert}
        privateAlertsEnabled={effectiveSettings.privateAlerts}
        onOpenSettings={handleOpenSettings}
        onTogglePrivateAlerts={(enabled) => void handleUpdateSettings({ privateAlerts: enabled })}
        onToast={showToast}
      />

      <CartDrawer
        open={cartDrawerOpen}
        onClose={() => setCartDrawerOpen(false)}
        state={state}
        cart={cart}
        onUpdateQty={handleUpdateCartQty}
        onRemoveItem={handleRemoveCartItem}
        onClearCart={handleClearCart}
        onSyncServerState={syncServerState}
        onViewProduct={(pid) => go('home', 'prod', pid)}
        onToast={showToast}
        initialView={cartInitialView}
      />

      {authModalMode && (
        <div
          className="mod auth-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) setAuthModalMode(null);
          }}
        >
          <LoginView
            initialMode={authModalMode}
            isAdminOwner={Boolean(state.isAdminOwner)}
            onAuthenticated={handleAuthenticated}
            onToast={showToast}
            onClose={() => setAuthModalMode(null)}
          />
        </div>
      )}

      <ProductAIModal
        product={state.products.find((p) => p.id === aiProductId) || null}
        role={state.role}
        currentUserName={state.name}
        onClose={() => setAiProductId(null)}
        onGoToPlans={(pid) => go('home', 'prod', pid)}
        onToast={showToast}
      />

      <OnboardingModal
        product={state.products.find((p) => p.id === onboardingProductId) || null}
        role={state.role}
        myGroups={state.my}
        onClose={() => setOnboardingProductId(null)}
        onJoinGroup={(pid, gn) => {
          if (!state.role) {
            handleRequireAuth(
              'member-register',
              'Register or log in as a Member to join your first group'
            );
            return;
          }
          if (state.role !== 'member') {
            go('home', 'prod', pid);
            return;
          }
          setModal({ type: 'join', pid, gn });
        }}
        onViewProduct={(pid) => go('home', 'prod', pid)}
      />

      <PriceAlertModal
        product={state.products.find((p) => p.id === priceAlertProductId) || null}
        existingAlert={
          priceAlerts.find((a) => a.productId === priceAlertProductId) || null
        }
        onClose={() => setPriceAlertProductId(null)}
        onSave={handleSavePriceAlert}
        onRemove={handleRemovePriceAlert}
      />

      <OfflineIndicator />

      {toastMsg && <div id="toast">{toastMsg}</div>}
    </div>
  );
}

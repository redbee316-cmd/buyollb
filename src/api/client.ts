import type {
  AdminAuditEntry,
  AiInquiry,
  AppState,
  BulkPriceTier,
  CampaignSettings,
  CartItem,
  DeliveryDetails,
  FreeGiftConfig,
  FreeShippingConfig,
  GiftCatalogItem,
  GuestOrderReceipt,
  OrderRecord,
  ProductCampaignsConfig,
  PublicTickerPayload,
  Role,
  TickerItem,
  TickerSettings,
  UserSettings,
} from '../types/buyoll';

let memoryToken: string | null = null;

export function setAuthToken(token: string | null) {
  memoryToken = token;
}

export function getAuthToken(): string | null {
  return memoryToken;
}

const API_BASE = (import.meta.env.VITE_API_URL || '').replace(/\/$/, '');
let preferSameOriginFallback = false;

function createIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export interface AuthConfig {
  minUsernameLength: number;
  maxUsernameLength: number;
  minPasswordLength: number;
  usernamePattern: string;
  usernameRuleText: string;
  enableDemoFill: boolean;
}

export class ApiError extends Error {
  status: number;
  code?: string;
  fields?: Record<string, string>;
  retryAfterSeconds?: number;
  isNetworkError?: boolean;
  isTimeout?: boolean;

  constructor(
    message: string,
    status: number,
    extra?: {
      code?: string;
      fields?: Record<string, string>;
      retryAfterSeconds?: number;
      isNetworkError?: boolean;
      isTimeout?: boolean;
    }
  ) {
    super(message);
    this.status = status;
    this.code = extra?.code;
    this.fields = extra?.fields;
    this.retryAfterSeconds = extra?.retryAfterSeconds;
    this.isNetworkError = extra?.isNetworkError;
    this.isTimeout = extra?.isTimeout;
  }
}

function canRetryTransientRequest(url: string, method: string, headers: Record<string, string>): boolean {
  const upper = method.toUpperCase();
  if (upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS') return true;
  if (headers['Idempotency-Key'] || headers['idempotency-key']) return true;
  return (
    url === '/api/auth/login' ||
    url === '/api/auth/logout' ||
    url === '/api/auth/admin-login' ||
    url === '/api/auth/forgot-password/verify'
  );
}

async function singleFetchAttempt(
  targetUrl: string,
  options: RequestInit,
  headers: Record<string, string>,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  let externalSignalCleanup: (() => void) | undefined;

  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort();
    } else {
      const onExternalAbort = () => controller.abort();
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
      externalSignalCleanup = () => options.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  const timeoutId = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    return await fetch(targetUrl, {
      ...options,
      signal: controller.signal,
      credentials: 'include',
      headers,
    });
  } catch (err) {
    if (timedOut) {
      throw new ApiError('The Buyoll server took too long to respond. Please try again.', 0, {
        code: 'TIMEOUT',
        isTimeout: true,
        isNetworkError: true,
      });
    }
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    throw new ApiError(
      isOffline
        ? 'You appear to be offline. Check your internet connection and try again.'
        : 'Unable to reach the Buyoll server right now (it may be waking up). Please try again in a moment.',
      0,
      {
        code: 'NETWORK_ERROR',
        isNetworkError: true,
      }
    );
  } finally {
    window.clearTimeout(timeoutId);
    externalSignalCleanup?.();
  }
}

async function apiFetch<T>(url: string, options: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    'X-Requested-With': 'Buyoll-Client',
    ...(options.headers as Record<string, string> | undefined),
  };
  if (options.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  if (memoryToken) {
    headers['Authorization'] = `Bearer ${memoryToken}`;
  }

  const method = (options.method || 'GET').toUpperCase();
  const isRetryable = !options.signal && canRetryTransientRequest(url, method, headers);
  const retryDelaysMs = isRetryable ? [900, 2000] : [];

  let res: Response | null = null;
  let lastNetworkErr: unknown = null;

  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    const useBase = !preferSameOriginFallback && Boolean(API_BASE);
    const targetUrl = url.startsWith('http') ? url : useBase ? `${API_BASE}${url}` : url;
    try {
      res = await singleFetchAttempt(targetUrl, options, headers, 25000);
      if ([502, 503, 504].includes(res.status) && attempt < retryDelaysMs.length) {
        await new Promise((resolve) => window.setTimeout(resolve, retryDelaysMs[attempt]));
        continue;
      }
      break;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      // If a separate VITE_API_URL failed at network level while same-origin /api/health works, switch cleanly
      if (
        API_BASE &&
        !preferSameOriginFallback &&
        !url.startsWith('http') &&
        err instanceof ApiError &&
        err.code === 'NETWORK_ERROR'
      ) {
        try {
          const probe = await singleFetchAttempt(url, options, headers, 15000);
          preferSameOriginFallback = true;
          res = probe;
          break;
        } catch {
          // continue normal retry loop
        }
      }
      lastNetworkErr = err;
      if (
        attempt >= retryDelaysMs.length ||
        (typeof navigator !== 'undefined' && navigator.onLine === false)
      ) {
        throw err;
      }
      await new Promise((resolve) => window.setTimeout(resolve, retryDelaysMs[attempt]));
    }
  }

  if (!res) {
    throw lastNetworkErr instanceof Error
      ? lastNetworkErr
      : new ApiError(
          'Unable to reach the Buyoll server right now. Please try again in a moment.',
          0,
          { code: 'NETWORK_ERROR', isNetworkError: true }
        );
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const rawErr = (data as { error?: unknown })?.error;
    if (rawErr && typeof rawErr === 'object') {
      const errObj = rawErr as {
        code?: string;
        message?: string;
        fields?: Record<string, string>;
        retryAfterSeconds?: number;
      };
      throw new ApiError(
        errObj.message || `Request failed (${res.status})`,
        res.status,
        {
          code: errObj.code,
          fields: errObj.fields,
          retryAfterSeconds: errObj.retryAfterSeconds,
        }
      );
    }
    throw new ApiError(
      typeof rawErr === 'string' && rawErr ? rawErr : `Request failed (${res.status})`,
      res.status
    );
  }
  return data as T;
}

export const api = {
  authConfig: () => apiFetch<AuthConfig>('/api/auth/config'),

  checkUsername: (username: string, role: Exclude<Role, 'admin'>) =>
    apiFetch<{ available: boolean; reason?: string }>(
      `/api/auth/check-username?username=${encodeURIComponent(username)}&role=${encodeURIComponent(role)}`
    ),

  adminLogin: async (password: string) => {
    const res = await apiFetch<{ token: string; state: AppState }>('/api/auth/admin-login', {
      method: 'POST',
      body: JSON.stringify({ password }),
    });
    setAuthToken(res.token);
    return res.state;
  },

  login: async (username: string, password: string, role: Exclude<Role, 'admin'>) => {
    const res = await apiFetch<{ token: string; state: AppState }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password, role }),
    });
    setAuthToken(res.token);
    return res.state;
  },

  register: async (
    username: string,
    password: string,
    repeatPassword: string,
    role: Exclude<Role, 'admin'>,
    idempotencyKey?: string
  ) => {
    const res = await apiFetch<{ token: string; state: AppState }>('/api/auth/register', {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey || createIdempotencyKey() },
      body: JSON.stringify({ username, password, repeatPassword, role }),
    });
    setAuthToken(res.token);
    return res.state;
  },

  verifyForgotPassword: (username: string, role: Exclude<Role, 'admin'>) =>
    apiFetch<{ resetToken: string; username: string; role: Exclude<Role, 'admin'> }>(
      '/api/auth/forgot-password/verify',
      {
        method: 'POST',
        body: JSON.stringify({ username, role }),
      }
    ),

  resetForgotPassword: (
    resetToken: string,
    newPassword: string,
    repeatPassword: string
  ) =>
    apiFetch<{ ok: boolean; username: string; role: Exclude<Role, 'admin'> }>(
      '/api/auth/forgot-password/reset',
      {
        method: 'POST',
        body: JSON.stringify({ resetToken, newPassword, repeatPassword }),
      }
    ),

  logout: async (allDevices = false): Promise<{ ok: boolean; revokedAll?: boolean; state?: AppState }> => {
    try {
      const res = await apiFetch<{ ok: boolean; revokedAll?: boolean; state?: AppState }>(
        '/api/auth/logout',
        {
          method: 'POST',
          body: JSON.stringify({ allDevices }),
        }
      );
      return res;
    } catch {
      // clear client memory token even if server is temporarily unreachable
      return { ok: false };
    } finally {
      setAuthToken(null);
    }
  },

  restoreSession: async (onWakeupRetry?: (attempt: number) => void): Promise<AppState | null> => {
    const retryDelaysMs = [1000, 2000, 3000, 4000];
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
      const controller = new AbortController();
      const timeoutId = window.setTimeout(() => controller.abort(), 10000);
      try {
        const res = await apiFetch<{ authenticated: boolean; state: AppState }>(
          '/api/auth/session',
          { signal: controller.signal }
        );
        window.clearTimeout(timeoutId);
        return res.state;
      } catch (err) {
        window.clearTimeout(timeoutId);
        // Only log out / treat as Guest on a real 401/403 from the server
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
          setAuthToken(null);
          return null;
        }
        const isTransientWakeup =
          !(err instanceof ApiError) || [502, 503, 504].includes(err.status);
        if (!isTransientWakeup || attempt >= retryDelaysMs.length) {
          throw err;
        }
        onWakeupRetry?.(attempt + 1);
        await new Promise((resolve) => window.setTimeout(resolve, retryDelaysMs[attempt]));
      }
    }
    return null;
  },

  fetchPublicShop: () => apiFetch<{ state: AppState }>('/api/shop').then((r) => r.state),

  fetchState: () => apiFetch<{ state: AppState }>('/api/state').then((r) => r.state),

  fetchNotifications: () =>
    apiFetch<{ notifications: AppState['nt']; unreadCount: number }>('/api/notifications'),

  markNotificationsRead: (id?: string) =>
    apiFetch<{ state: AppState }>('/api/notifications/read', {
      method: 'POST',
      body: JSON.stringify(id ? { id } : {}),
    }).then((r) => r.state),

  clearReadNotifications: () =>
    apiFetch<{ state: AppState }>('/api/notifications/clear', { method: 'POST' }).then(
      (r) => r.state
    ),

  getSettings: () =>
    apiFetch<{ settings: UserSettings; state: AppState }>('/api/settings'),

  updateSettings: (payload: Partial<Pick<UserSettings, 'privateAlerts' | 'groupReminders'>>) =>
    apiFetch<{ settings: UserSettings; state: AppState }>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }).then((r) => r.state),

  toggleWishlist: (pid: number) =>
    apiFetch<{ saved: boolean; state: AppState }>('/api/wishlist/toggle', {
      method: 'POST',
      body: JSON.stringify({ pid }),
    }),

  uploadImage: (dataUrl: string, filename: string) =>
    apiFetch<{ url: string }>('/api/upload-image', {
      method: 'POST',
      body: JSON.stringify({ dataUrl, filename }),
    }),

  uploadGiftImage: (dataUrl: string, filename: string) =>
    apiFetch<{ url: string }>('/api/upload-gift-image', {
      method: 'POST',
      body: JSON.stringify({ dataUrl, filename }),
    }),

  createProduct: (payload: {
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
  }) =>
    apiFetch<{ productId: number; state: AppState }>('/api/products', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateProductPromotions: (
    pid: number,
    payload: {
      freeShipping?: FreeShippingConfig | null;
      freeGift?: FreeGiftConfig | null;
      campaigns?: ProductCampaignsConfig | null;
      bulkTiers?: BulkPriceTier[] | null;
      moq?: number | null;
      maxOrderQty?: number | null;
      allowCampaignTierStack?: boolean | null;
    }
  ) =>
    apiFetch<{ state: AppState }>(`/api/products/${pid}/promotions`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }).then((r) => r.state),

  updateProductTill: (pid: number, till: string) =>
    apiFetch<{ state: AppState }>(`/api/products/${pid}/till`, {
      method: 'PATCH',
      body: JSON.stringify({ till }),
    }).then((r) => r.state),

  promoteProduct: (pid: number, tier: 'featured' | 'promoted' | 'both') =>
    apiFetch<{ state: AppState }>(`/api/products/${pid}/promote`, {
      method: 'POST',
      body: JSON.stringify({ tier }),
    }).then((r) => r.state),

  syncCart: (items: CartItem[], merge = false) =>
    apiFetch<{ cart: CartItem[]; state: AppState }>('/api/cart', {
      method: 'PUT',
      body: JSON.stringify({ items, merge }),
    }),

  checkoutOrder: (
    payload: {
      productId: number;
      quantity: number;
      country: string;
      payMethod: 'wallet' | 'mpesa';
      code?: string;
      orderNumber?: string;
      delivery?: Partial<DeliveryDetails>;
    },
    idempotencyKey?: string
  ) =>
    apiFetch<{ order: OrderRecord; state: AppState }>('/api/orders/checkout', {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey || createIdempotencyKey() },
      body: JSON.stringify(payload),
    }),

  checkoutCart: (
    payload: {
      items: Array<{ productId: number; quantity: number }>;
      delivery: DeliveryDetails;
      payMethod: 'wallet' | 'mpesa';
      merchantPayments?: Array<{ merchant: string; orderNumber?: string; mpesaCode?: string }>;
    },
    idempotencyKey?: string
  ) =>
    apiFetch<{ orders: OrderRecord[]; batchId: string; state: AppState }>(
      '/api/orders/cart-checkout',
      {
        method: 'POST',
        headers: { 'Idempotency-Key': idempotencyKey || createIdempotencyKey() },
        body: JSON.stringify(payload),
      }
    ),

  getGuestChallenge: () =>
    apiFetch<{ question: string; challengeToken: string }>('/api/orders/guest-challenge'),

  guestCheckout: (
    payload: {
      items?: Array<{ productId: number; quantity: number }>;
      productId?: number;
      quantity?: number;
      delivery: DeliveryDetails;
      merchantPayments?: Array<{ merchant: string; orderNumber?: string; mpesaCode?: string }>;
      code?: string;
      orderNumber?: string;
      challengeToken: string;
      challengeAnswer: string;
      website?: string;
    },
    idempotencyKey?: string
  ) =>
    apiFetch<{ batchId: string; orders: GuestOrderReceipt[] }>('/api/orders/guest-checkout', {
      method: 'POST',
      headers: { 'Idempotency-Key': idempotencyKey || createIdempotencyKey() },
      body: JSON.stringify(payload),
    }),

  lookupGuestOrder: (orderNumber: string, phone: string) =>
    apiFetch<{ receipt: GuestOrderReceipt }>('/api/orders/guest-status', {
      method: 'POST',
      body: JSON.stringify({ orderNumber, phone }),
    }),

  decideOrder: (orderId: string, action: 'approve' | 'decline' | 'fulfill') =>
    apiFetch<{ order: OrderRecord; state: AppState }>(
      `/api/orders/${encodeURIComponent(orderId)}/decide`,
      {
        method: 'POST',
        body: JSON.stringify({ action }),
      }
    ),

  joinGroup: (
    pid: number,
    gn: string,
    referral?: { referredBy?: string; referralCode?: string; knowsMember?: boolean }
  ) =>
    apiFetch<{ joinedImmediately: boolean; state: AppState }>('/api/groups/join', {
      method: 'POST',
      body: JSON.stringify({
        pid,
        gn,
        referredBy: referral?.referredBy || '',
        referralCode: referral?.referralCode || '',
        knowsMember: referral?.knowsMember ?? false,
      }),
    }),

  decideJoinRequest: (requestId: string, approve: boolean, reason = '') =>
    apiFetch<{ state: AppState }>(`/api/groups/join-requests/${requestId}/decide`, {
      method: 'POST',
      body: JSON.stringify({ approve, reason }),
    }).then((r) => r.state),

  appointModerator: (pid: number, gn: string, candidateName: string, directTransfer = false) =>
    apiFetch<{ appointed: boolean; moderatorName: string; state: AppState }>(
      '/api/groups/appoint-moderator',
      {
        method: 'POST',
        body: JSON.stringify({ pid, gn, candidateName, directTransfer }),
      }
    ),

  enforceGroupPayment: (
    pid: number,
    gn: string,
    memberIdx: number,
    action: 'remind' | 'warn' | 'clear_pin',
    message = ''
  ) =>
    apiFetch<{ state: AppState }>('/api/groups/enforce-payment', {
      method: 'POST',
      body: JSON.stringify({ pid, gn, memberIdx, action, message }),
    }).then((r) => r.state),

  updateGroupRules: (pid: number, gn: string, rules: string) =>
    apiFetch<{ state: AppState }>('/api/groups/rules', {
      method: 'PUT',
      body: JSON.stringify({ pid, gn, rules }),
    }).then((r) => r.state),

  approveJoin: (pid: number, gn: string) =>
    apiFetch<{ state: AppState }>('/api/groups/approve-join', {
      method: 'POST',
      body: JSON.stringify({ pid, gn }),
    }).then((r) => r.state),

  payGroup: (
    pid: number,
    gn: string,
    code: string,
    amount: number,
    payMethod: 'wallet' | 'mpesa' = 'mpesa'
  ) =>
    apiFetch<{ state: AppState }>('/api/groups/pay', {
      method: 'POST',
      body: JSON.stringify({ pid, gn, code, amount, payMethod }),
    }).then((r) => r.state),

  decideGroupPayment: (paymentId: number, approve: boolean) =>
    apiFetch<{ state: AppState }>(`/api/group-payments/${paymentId}/decide`, {
      method: 'POST',
      body: JSON.stringify({ approve }),
    }).then((r) => r.state),

  tickMember: (pid: number, gn: string, memberIdx: number) =>
    apiFetch<{ state: AppState }>('/api/groups/tick', {
      method: 'POST',
      body: JSON.stringify({ pid, gn, memberIdx }),
    }).then((r) => r.state),

  rotateGroup: (pid: number, gn: string) =>
    apiFetch<{ handedTo: string; state: AppState }>('/api/groups/rotate', {
      method: 'POST',
      body: JSON.stringify({ pid, gn }),
    }),

  submitDeposit: (code: string, amt: number, phone: string) =>
    apiFetch<{ state: AppState }>('/api/deposits', {
      method: 'POST',
      body: JSON.stringify({ code, amt, phone }),
    }).then((r) => r.state),

  decideDeposit: (id: number, approve: boolean, reason = '') =>
    apiFetch<{ state: AppState }>(`/api/deposits/${id}/decide`, {
      method: 'POST',
      body: JSON.stringify({ approve, reason }),
    }).then((r) => r.state),

  requestLoan: (payload: {
    lenderId: number;
    amt: number;
    pid?: number;
    gn?: string;
    ctx: string;
    phone?: string;
    memberName?: string;
    memberCode?: string;
  }) =>
    apiFetch<{ state: AppState }>('/api/loans/request', {
      method: 'POST',
      body: JSON.stringify(payload),
    }).then((r) => r.state),

  decideLoan: (id: number, approve: boolean) =>
    apiFetch<{ state: AppState }>(`/api/loans/${id}/decide`, {
      method: 'POST',
      body: JSON.stringify({ approve }),
    }).then((r) => r.state),

  directDisburseLoan: (
    id: number,
    payload: {
      amount: number;
      disbursedDate: string;
      completionDate: string;
      idempotencyKey: string;
    }
  ) =>
    apiFetch<{
      disbursement: {
        loanCode: string;
        amount: number;
        commission: number;
        borrowerCredit: number;
        lenderBalanceAfter: number;
        borrowerBalanceAfter: number;
        adminRevenueAfter: number;
        idempotentReplay: boolean;
      };
      state: AppState;
    }>(`/api/loans/${id}/direct-disburse`, {
      method: 'POST',
      headers: {
        'Idempotency-Key': payload.idempotencyKey,
      },
      body: JSON.stringify(payload),
    }),

  transferLoan: (id: number, amount: number) =>
    apiFetch<{ state: AppState }>(`/api/loans/${id}/transfer`, {
      method: 'POST',
      body: JSON.stringify({ amount }),
    }).then((r) => r.state),

  disburseLoan: (id: number, disbursedDate: string, completionDate: string) =>
    apiFetch<{ state: AppState }>(`/api/loans/${id}/disburse`, {
      method: 'POST',
      body: JSON.stringify({ disbursedDate, completionDate }),
    }).then((r) => r.state),

  completeLoan: (loanId: string) =>
    apiFetch<{ state: AppState }>(`/api/loans/${encodeURIComponent(loanId)}/complete`, {
      method: 'POST',
    }).then((r) => r.state),

  subscribePlan: (planIndex: number) =>
    apiFetch<{ state: AppState }>('/api/merchant/subscribe', {
      method: 'POST',
      body: JSON.stringify({ planIndex }),
    }).then((r) => r.state),

  adminToggleHide: (pid: number) =>
    apiFetch<{ state: AppState }>(`/api/admin/products/${pid}/toggle-hide`, {
      method: 'POST',
    }).then((r) => r.state),

  adminToggleFeature: (pid: number) =>
    apiFetch<{ state: AppState }>(`/api/admin/products/${pid}/toggle-feature`, {
      method: 'POST',
    }).then((r) => r.state),

  adminTogglePromote: (pid: number) =>
    apiFetch<{ state: AppState }>(`/api/admin/products/${pid}/toggle-promote`, {
      method: 'POST',
    }).then((r) => r.state),

  adminRemoveProduct: (pid: number) =>
    apiFetch<{ state: AppState }>(`/api/admin/products/${pid}`, {
      method: 'DELETE',
    }).then((r) => r.state),

  adminToggleSuspend: (merchant: string) =>
    apiFetch<{ state: AppState }>('/api/admin/merchants/toggle-suspend', {
      method: 'POST',
      body: JSON.stringify({ merchant }),
    }).then((r) => r.state),

  adminTogglePlan: (merchant?: string) =>
    apiFetch<{ state: AppState }>('/api/admin/plan/toggle', {
      method: 'POST',
      body: JSON.stringify(merchant ? { merchant } : {}),
    }).then((r) => r.state),

  adminSaveSettings: (till: string, banner: string) =>
    apiFetch<{ state: AppState }>('/api/admin/settings', {
      method: 'PUT',
      body: JSON.stringify({ till, banner }),
    }).then((r) => r.state),

  adminSaveCampaigns: (payload: {
    campaignSettings?: CampaignSettings;
    giftCatalog?: GiftCatalogItem[];
  }) =>
    apiFetch<{ state: AppState }>('/api/admin/campaigns', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }).then((r) => r.state),

  fetchPublicTicker: () => apiFetch<PublicTickerPayload>('/api/ticker'),

  adminSaveTickerSettings: (payload: TickerSettings) =>
    apiFetch<{ tickerSettings: TickerSettings; state: AppState }>('/api/admin/ticker/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }).then((r) => r.state),

  adminCreateTickerItem: (payload: Omit<TickerItem, 'id'>) =>
    apiFetch<{ item: TickerItem; state: AppState }>('/api/admin/ticker/items', {
      method: 'POST',
      body: JSON.stringify(payload),
    }).then((r) => r.state),

  adminUpdateTickerItem: (id: string, payload: Omit<TickerItem, 'id'>) =>
    apiFetch<{ item: TickerItem; state: AppState }>(
      `/api/admin/ticker/items/${encodeURIComponent(id)}`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      }
    ).then((r) => r.state),

  adminDeleteTickerItem: (id: string) =>
    apiFetch<{ state: AppState }>(`/api/admin/ticker/items/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }).then((r) => r.state),

  adminReorderTickerItems: (orderedIds: string[]) =>
    apiFetch<{ state: AppState }>('/api/admin/ticker/reorder', {
      method: 'POST',
      body: JSON.stringify({ orderedIds }),
    }).then((r) => r.state),

  adminChangePassword: (currentPassword: string, newPassword: string, repeatPassword: string) =>
    apiFetch<{ ok: boolean; state: AppState }>('/api/admin/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword, repeatPassword }),
    }),

  adminAuditLog: () => apiFetch<{ auditLog: AdminAuditEntry[] }>('/api/admin/audit-log'),

  getProductAiHistory: (pid: number) =>
    apiFetch<{ history: AiInquiry[]; canViewInsights: boolean }>(
      `/api/products/${pid}/ai-history`
    ),

  askProductAi: (pid: number, question: string) =>
    apiFetch<{ inquiry: AiInquiry; history: AiInquiry[]; canViewInsights: boolean }>(
      `/api/products/${pid}/ai-chat`,
      {
        method: 'POST',
        body: JSON.stringify({ question }),
      }
    ),

  resetDemo: () =>
    apiFetch<{ state: AppState }>('/api/demo/reset', {
      method: 'POST',
    }).then((r) => r.state),
};

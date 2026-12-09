import type { CartItem, GuestOrderReceipt } from '../types/buyoll';

const CART_STORAGE_KEY = 'buyoll_direct_cart_v1';
const GUEST_REFS_KEY = 'buyoll_guest_orders_v1';
const GROUPS_HINT_KEY = 'buyoll_groups_direct_hint_dismissed_v1';

export interface SavedGuestOrderRef {
  orderNumber: string;
  phone: string;
  merchant: string;
  totalPaid: number;
  createdAt: string;
  receipt?: GuestOrderReceipt;
}

export function loadLocalCart(): CartItem[] {
  try {
    const raw = window.localStorage.getItem(CART_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is CartItem =>
          Boolean(item) &&
          typeof item.productId === 'number' &&
          Number.isFinite(item.productId) &&
          typeof item.quantity === 'number' &&
          item.quantity >= 1
      )
      .map((item) => ({
        productId: item.productId,
        quantity: Math.floor(item.quantity),
        addedAt: typeof item.addedAt === 'string' ? item.addedAt : new Date().toISOString(),
        unitPriceWhenAdded:
          typeof item.unitPriceWhenAdded === 'number' ? item.unitPriceWhenAdded : undefined,
      }));
  } catch {
    return [];
  }
}

export function saveLocalCart(items: CartItem[]): void {
  try {
    if (!items || items.length === 0) {
      window.localStorage.removeItem(CART_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(items));
  } catch {
    // ignore storage errors
  }
}

export function mergeCartItems(base: CartItem[], incoming: CartItem[]): CartItem[] {
  const byPid = new Map<number, CartItem>();
  for (const list of [base, incoming]) {
    for (const item of list) {
      if (!item || !Number.isFinite(item.productId) || item.quantity < 1) continue;
      const prev = byPid.get(item.productId);
      if (prev) {
        byPid.set(item.productId, {
          ...prev,
          quantity: prev.quantity + Math.floor(item.quantity),
          unitPriceWhenAdded: item.unitPriceWhenAdded ?? prev.unitPriceWhenAdded,
        });
      } else {
        byPid.set(item.productId, {
          productId: item.productId,
          quantity: Math.floor(item.quantity),
          addedAt: item.addedAt || new Date().toISOString(),
          unitPriceWhenAdded: item.unitPriceWhenAdded,
        });
      }
    }
  }
  return Array.from(byPid.values());
}

export function loadGuestOrderRefs(): SavedGuestOrderRef[] {
  try {
    const raw = window.localStorage.getItem(GUEST_REFS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveGuestOrderRef(ref: SavedGuestOrderRef): SavedGuestOrderRef[] {
  const current = loadGuestOrderRefs().filter(
    (item) => item.orderNumber.toUpperCase() !== ref.orderNumber.toUpperCase()
  );
  const next = [ref, ...current].slice(0, 20);
  try {
    window.localStorage.setItem(GUEST_REFS_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

export function isGroupsHintDismissed(): boolean {
  try {
    return window.localStorage.getItem(GROUPS_HINT_KEY) === '1';
  } catch {
    return false;
  }
}

export function dismissGroupsHint(): void {
  try {
    window.localStorage.setItem(GROUPS_HINT_KEY, '1');
  } catch {
    // ignore
  }
}

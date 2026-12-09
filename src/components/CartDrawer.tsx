import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import {
  DEFAULT_CAMPAIGN_SETTINGS,
  EAST_AFRICA_COUNTRIES,
  evaluateFreeGift,
  evaluateFreeShipping,
} from '../../shared/promotions';
import {
  formatBulkTierRange,
  generateOrderReference,
  getCountryPhonePlaceholder,
  getEffectiveMaxOrderQty,
  getEffectiveMoq,
  getNextBulkTierHint,
  getOrderStatusLabel,
  resolveDirectBuyUnitPrice,
  validateDeliveryDetails,
  validateMpesaCodeFormat,
} from '../../shared/directBuy';
import type {
  AppState,
  CartItem,
  DeliveryDetails,
  GuestOrderReceipt,
  OrderGiftAttachment,
  Product,
} from '../types/buyoll';
import { K } from '../utils/format';
import { loadGuestOrderRefs, saveGuestOrderRef, type SavedGuestOrderRef } from '../utils/cartStorage';
import { GiftThumbnail } from './GiftThumbnail';
import { ProductThumb } from './SharedViews';

interface CartDrawerProps {
  open: boolean;
  onClose: () => void;
  state: AppState;
  cart: CartItem[];
  onUpdateQty: (productId: number, quantity: number) => void;
  onRemoveItem: (productId: number) => void;
  onClearCart: () => void;
  onSyncServerState: (next: AppState) => void;
  onViewProduct: (productId: number) => void;
  onToast: (msg: string) => void;
  initialView?: 'cart' | 'track';
}

interface MerchantCartSummary {
  merchant: string;
  till: string;
  orderNumber: string;
  items: Array<{
    cartItem: CartItem;
    product: Product;
    unitPrice: number;
    originalUnitPrice: number;
    itemSubtotal: number;
    shippingFee: number;
    freeShippingApplied: boolean;
    gift: OrderGiftAttachment | null;
    appliedTierLabel: string | null;
    campaignLabel: string | null;
    stacked: boolean;
  }>;
  subtotal: number;
  shippingFee: number;
  total: number;
}

export const CartDrawer: React.FC<CartDrawerProps> = ({
  open,
  onClose,
  state,
  cart,
  onUpdateQty,
  onRemoveItem,
  onClearCart,
  onSyncServerState,
  onViewProduct,
  onToast,
  initialView = 'cart',
}) => {
  const [drawerTab, setDrawerTab] = useState<'cart' | 'track'>(initialView);
  const [step, setStep] = useState<'review' | 'checkout' | 'done'>('review');
  const [delivery, setDelivery] = useState<DeliveryDetails>({
    fullName: '',
    phone: '',
    country: 'Kenya',
    town: '',
    street: '',
  });
  const [payMethod, setPayMethod] = useState<'mpesa' | 'wallet'>('mpesa');
  const [orderRefsByMerchant, setOrderRefsByMerchant] = useState<Record<string, string>>({});
  const [mpesaCodesByMerchant, setMpesaCodesByMerchant] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);

  // Guest challenge state
  const [challengeQuestion, setChallengeQuestion] = useState('');
  const [challengeToken, setChallengeToken] = useState('');
  const [challengeAnswer, setChallengeAnswer] = useState('');
  const [websiteTrap, setWebsiteTrap] = useState('');
  const [completedReceipts, setCompletedReceipts] = useState<GuestOrderReceipt[]>([]);

  // Guest order status lookup state
  const [savedRefs, setSavedRefs] = useState<SavedGuestOrderRef[]>(() => loadGuestOrderRefs());
  const [lookupOrderNo, setLookupOrderNo] = useState('');
  const [lookupPhone, setLookupPhone] = useState('');
  const [lookupResult, setLookupResult] = useState<GuestOrderReceipt | null>(null);
  const [lookupLoading, setLookupLoading] = useState(false);

  const isGuest = !state.role;
  const campaignSettings = state.campaignSettings || DEFAULT_CAMPAIGN_SETTINGS;
  const personalWallet =
    state.role === 'member' ? Math.max(0, state.wallet - (state.loanCredit || 0)) : 0;

  useEffect(() => {
    if (!open) return;
    setDrawerTab(initialView);
    setStep('review');
    setCompletedReceipts([]);
    setSavedRefs(loadGuestOrderRefs());
    setDelivery((prev) => ({
      fullName: state.savedDelivery?.fullName || (state.role ? state.name : prev.fullName) || '',
      phone: state.savedDelivery?.phone || prev.phone || '',
      country: state.savedDelivery?.country || prev.country || 'Kenya',
      town: state.savedDelivery?.town || prev.town || '',
      street: state.savedDelivery?.street || prev.street || '',
    }));
    setPayMethod('mpesa');
    setChallengeAnswer('');
    setWebsiteTrap('');
  }, [open, initialView, state.savedDelivery, state.role, state.name]);

  const loadChallenge = async () => {
    try {
      const res = await api.getGuestChallenge();
      setChallengeQuestion(res.question);
      setChallengeToken(res.challengeToken);
      setChallengeAnswer('');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not load verification question');
    }
  };

  useEffect(() => {
    if (open && isGuest && step === 'checkout' && !challengeToken) {
      void loadChallenge();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, isGuest, step]);

  const analyzed = useMemo(() => {
    const merchantNameLower =
      state.role === 'merchant' ? (state.name || '').trim().toLowerCase() : '';
    const valid: Array<{
      item: CartItem;
      product: Product;
      moq: number;
      maxQty: number;
      priceChanged: boolean;
      resolved: ReturnType<typeof resolveDirectBuyUnitPrice>;
      nextTier: ReturnType<typeof getNextBulkTierHint>;
    }> = [];
    const issues: Array<{
      item: CartItem;
      product?: Product;
      reason: string;
      fixAction?: { label: string; apply: () => void };
    }> = [];

    for (const item of cart) {
      const product = state.products.find((p) => p.id === item.productId);
      if (!product || (state.hidden || []).includes(item.productId)) {
        issues.push({
          item,
          reason: `Product #${item.productId} is no longer available.`,
        });
        continue;
      }
      if ((state.sus || []).includes(product.m)) {
        issues.push({
          item,
          product,
          reason: `Store "${product.m}" is currently unavailable.`,
        });
        continue;
      }
      if (merchantNameLower && product.m.trim().toLowerCase() === merchantNameLower) {
        issues.push({
          item,
          product,
          reason: 'You cannot Direct Buy products from your own merchant store.',
        });
        continue;
      }
      if (product.stock <= 0) {
        issues.push({
          item,
          product,
          reason: `"${product.n}" is currently out of stock.`,
        });
        continue;
      }

      const moq = getEffectiveMoq(product);
      const maxQty = getEffectiveMaxOrderQty(product);
      if (maxQty < moq) {
        issues.push({
          item,
          product,
          reason: `Available stock (${product.stock}) is below MOQ (${moq}).`,
        });
        continue;
      }

      if (item.quantity < moq) {
        issues.push({
          item,
          product,
          reason: `Minimum order quantity is ${moq} unit(s) (currently ${item.quantity}).`,
          fixAction: {
            label: `Set to MOQ (${moq})`,
            apply: () => onUpdateQty(product.id, moq),
          },
        });
      } else if (item.quantity > maxQty) {
        issues.push({
          item,
          product,
          reason: `Only ${maxQty} unit(s) allowed/in stock (cart has ${item.quantity}).`,
          fixAction: {
            label: `Adjust to ${maxQty}`,
            apply: () => onUpdateQty(product.id, maxQty),
          },
        });
      }

      const resolved = resolveDirectBuyUnitPrice(product, item.quantity, campaignSettings);
      const priceChanged =
        typeof item.unitPriceWhenAdded === 'number' &&
        item.unitPriceWhenAdded > 0 &&
        item.unitPriceWhenAdded !== resolved.unitPrice;
      const nextTier = getNextBulkTierHint(product, item.quantity);

      valid.push({
        item,
        product,
        moq,
        maxQty,
        priceChanged,
        resolved,
        nextTier,
      });
    }

    return { valid, issues };
  }, [cart, state.products, state.hidden, state.sus, state.role, state.name, campaignSettings, onUpdateQty]);

  const merchantGroups: MerchantCartSummary[] = useMemo(() => {
    const byMerchant = new Map<string, MerchantCartSummary>();
    for (const entry of analyzed.valid) {
      const { item, product, resolved } = entry;
      const itemSubtotal = resolved.unitPrice * item.quantity;
      const shipEval = evaluateFreeShipping(product, {
        orderAmount: itemSubtotal,
        quantity: item.quantity,
        country: delivery.country,
      });
      const giftEval = evaluateFreeGift(product);
      const gift: OrderGiftAttachment | null =
        giftEval.available && giftEval.gift ? { ...giftEval.gift } : null;

      let group = byMerchant.get(product.m);
      if (!group) {
        group = {
          merchant: product.m,
          till: product.till,
          orderNumber: orderRefsByMerchant[product.m] || generateOrderReference('BYL'),
          items: [],
          subtotal: 0,
          shippingFee: 0,
          total: 0,
        };
        byMerchant.set(product.m, group);
      }

      group.items.push({
        cartItem: item,
        product,
        unitPrice: resolved.unitPrice,
        originalUnitPrice: resolved.originalUnitPrice,
        itemSubtotal,
        shippingFee: shipEval.shippingFee,
        freeShippingApplied: shipEval.offered && shipEval.eligible,
        gift,
        appliedTierLabel: resolved.appliedTier ? formatBulkTierRange(resolved.appliedTier) : null,
        campaignLabel: resolved.activeCampaign?.label || null,
        stacked: resolved.stacked,
      });
      group.subtotal += itemSubtotal;
      group.shippingFee += shipEval.shippingFee;
      group.total += itemSubtotal + shipEval.shippingFee;
    }
    return Array.from(byMerchant.values());
  }, [analyzed.valid, delivery.country, orderRefsByMerchant]);

  // Ensure deterministic generated order reference per merchant stays stable during drawer checkout
  useEffect(() => {
    if (merchantGroups.length === 0) return;
    setOrderRefsByMerchant((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const mg of merchantGroups) {
        if (!next[mg.merchant]) {
          next[mg.merchant] = mg.orderNumber;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [merchantGroups]);

  const grandTotal = merchantGroups.reduce((s, g) => s + g.total, 0);
  const totalCartUnits = cart.reduce((s, i) => s + i.quantity, 0);
  const hasBlockingIssues = analyzed.issues.length > 0 || analyzed.valid.length === 0;

  if (!open) return null;

  const handleProceedToCheckout = () => {
    if (hasBlockingIssues) {
      onToast('Please resolve cart warnings before checking out.');
      return;
    }
    setStep('checkout');
    if (isGuest) void loadChallenge();
  };

  const handleSubmitCartCheckout = async () => {
    const delCheck = validateDeliveryDetails(delivery);
    if (delCheck.error || !delCheck.delivery) {
      onToast(delCheck.error || 'Complete delivery details.');
      return;
    }
    const cleanDelivery = delCheck.delivery;

    const effectivePayMethod = !isGuest && state.role === 'member' && payMethod === 'wallet' ? 'wallet' : 'mpesa';

    if (effectivePayMethod === 'wallet') {
      if (personalWallet < grandTotal) {
        onToast(`Insufficient Personal Wallet (${K(grandTotal)} required; available ${K(personalWallet)}).`);
        return;
      }
    }

    const merchantPayments: Array<{ merchant: string; orderNumber: string; mpesaCode: string }> = [];
    if (effectivePayMethod === 'mpesa') {
      const usedCodes = new Set<string>();
      for (const mg of merchantGroups) {
        const raw = mpesaCodesByMerchant[mg.merchant] || '';
        const codeCheck = validateMpesaCodeFormat(raw);
        if (!codeCheck.valid) {
          onToast(`${mg.merchant}: ${codeCheck.error || 'Enter a valid M-Pesa code.'}`);
          return;
        }
        if (usedCodes.has(codeCheck.code)) {
          onToast(`Each merchant payment requires a unique M-Pesa transaction code (${codeCheck.code} repeated).`);
          return;
        }
        usedCodes.add(codeCheck.code);
        merchantPayments.push({
          merchant: mg.merchant,
          orderNumber: orderRefsByMerchant[mg.merchant] || mg.orderNumber,
          mpesaCode: codeCheck.code,
        });
      }
    }

    if (isGuest) {
      if (!challengeToken || !challengeAnswer.trim()) {
        onToast('Answer the quick verification question to place your guest order.');
        return;
      }
    }

    const itemsPayload = analyzed.valid.map((v) => ({
      productId: v.product.id,
      quantity: v.item.quantity,
    }));

    setSubmitting(true);
    try {
      if (isGuest) {
        const res = await api.guestCheckout({
          items: itemsPayload,
          delivery: cleanDelivery,
          merchantPayments,
          challengeToken,
          challengeAnswer: challengeAnswer.trim(),
          website: websiteTrap,
        });
        const nextReceipts = res.orders;
        setCompletedReceipts(nextReceipts);
        for (const rec of nextReceipts) {
          const updated = saveGuestOrderRef({
            orderNumber: rec.orderNumber,
            phone: cleanDelivery.phone,
            merchant: rec.merchant,
            totalPaid: rec.totalPaid,
            createdAt: rec.createdAt,
            receipt: rec,
          });
          setSavedRefs(updated);
        }
        onClearCart();
        setStep('done');
        onToast(`Order placed! Save your order number (${nextReceipts.map((r) => r.orderNumber).join(', ')}).`);
      } else {
        const res = await api.checkoutCart({
          items: itemsPayload,
          delivery: cleanDelivery,
          payMethod: effectivePayMethod,
          merchantPayments,
        });
        onSyncServerState(res.state);
        onClearCart();
        setCompletedReceipts(
          res.orders.map((ord) => ({
            orderNumber: ord.orderNumber || ord.code,
            merchant: ord.merchant,
            till: ord.till,
            status: ord.status,
            country: ord.country,
            items: ord.items || [],
            totalPaid: ord.totalPaid,
            shippingFee: ord.shippingFee,
            freeShippingApplied: ord.freeShippingApplied,
            giftsIncluded: ord.giftsIncluded || (ord.giftIncluded ? [ord.giftIncluded] : []),
            delivery: ord.delivery || cleanDelivery,
            mpesaCode: ord.code,
            createdAt: ord.createdAt,
            fulfilledAt: ord.fulfilledAt,
          }))
        );
        setStep('done');
        onToast(`Placed ${res.orders.length} Direct Buy order${res.orders.length > 1 ? 's' : ''}!`);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Cart checkout failed.');
      if (isGuest) {
        void loadChallenge();
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleLookupGuestOrder = async (orderNo = lookupOrderNo, phone = lookupPhone) => {
    if (!orderNo.trim() || !phone.trim()) {
      onToast('Enter your Order Number and Delivery Phone Number.');
      return;
    }
    setLookupLoading(true);
    try {
      const res = await api.lookupGuestOrder(orderNo.trim(), phone.trim());
      setLookupResult(res.receipt);
    } catch (err) {
      setLookupResult(null);
      onToast(err instanceof Error ? err.message : 'Order not found.');
    } finally {
      setLookupLoading(false);
    }
  };

  return (
    <div
      className="mod"
      role="dialog"
      aria-modal="true"
      aria-label="Direct Buy Shopping Cart"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div style={{ maxWidth: '540px', width: '100%' }}>
        <div className="row sp" style={{ marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
          <h3 style={{ margin: 0 }}>🛒 Direct Buy Cart ({totalCartUnits})</h3>
          <div className="row" style={{ gap: '6px' }}>
            <button
              type="button"
              className={`btn sm ${drawerTab === 'cart' ? 'y' : 'o'}`}
              onClick={() => setDrawerTab('cart')}
            >
              🛒 Cart
            </button>
            <button
              type="button"
              className={`btn sm ${drawerTab === 'track' ? 'y' : 'o'}`}
              onClick={() => setDrawerTab('track')}
            >
              📦 Track Order
            </button>
            <button type="button" className="btn o sm" onClick={onClose} aria-label="Close Cart">
              ✕
            </button>
          </div>
        </div>

        {drawerTab === 'track' ? (
          <div>
            <p className="mu" style={{ marginBottom: '8px' }}>
              Check any Direct Buy order status (including Guest orders) using your Order Number and
              delivery phone number.
            </p>
            <label className="mu">Order Number</label>
            <input
              placeholder="e.g. BYL-7K3P9M"
              value={lookupOrderNo}
              onChange={(e) => setLookupOrderNo(e.target.value.toUpperCase())}
            />
            <label className="mu">Delivery Phone Number</label>
            <input
              placeholder="e.g. 0712345678"
              value={lookupPhone}
              onChange={(e) => setLookupPhone(e.target.value)}
            />
            <button
              type="button"
              className="btn y bl"
              disabled={lookupLoading}
              onClick={() => void handleLookupGuestOrder()}
            >
              {lookupLoading ? 'Checking...' : 'Check Order Status'}
            </button>

            {lookupResult && (
              <div className="card" style={{ marginTop: '10px', background: '#fffaf5', borderColor: '#fed7aa' }}>
                <div className="row sp">
                  <b>{lookupResult.orderNumber}</b>
                  <span
                    className={`bd ${
                      lookupResult.status === 'declined'
                        ? 'r'
                        : lookupResult.status === 'pending_approval'
                          ? 'p'
                          : ''
                    }`}
                  >
                    {getOrderStatusLabel(lookupResult.status)}
                  </span>
                </div>
                <div className="mu" style={{ marginTop: '4px' }}>
                  Merchant: <b>{lookupResult.merchant}</b> · Till: <b>{lookupResult.till}</b> · Code:{' '}
                  <b>{lookupResult.mpesaCode}</b>
                  <br />
                  Total: <b>{K(lookupResult.totalPaid)}</b> · Deliver to: {lookupResult.delivery.town},{' '}
                  {lookupResult.delivery.country} ({lookupResult.delivery.street})
                </div>
                <div style={{ marginTop: '6px', fontSize: '12px' }}>
                  {lookupResult.items.map((li) => (
                    <div key={li.productId} className="row sp">
                      <span>
                        {li.productName} × {li.quantity}
                      </span>
                      <b>{K(li.itemSubtotal)}</b>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {savedRefs.length > 0 && (
              <div style={{ marginTop: '12px' }}>
                <b style={{ fontSize: '13px' }}>Recent Orders Saved on This Device</b>
                {savedRefs.map((ref) => (
                  <div
                    key={ref.orderNumber}
                    className="card row sp"
                    style={{ margin: '6px 0', background: '#fafafa', gap: '8px' }}
                  >
                    <div>
                      <b>{ref.orderNumber}</b> · {ref.merchant}
                      <div className="mu">
                        {K(ref.totalPaid)} · {ref.phone}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn o sm"
                      onClick={() => {
                        setLookupOrderNo(ref.orderNumber);
                        setLookupPhone(ref.phone);
                        void handleLookupGuestOrder(ref.orderNumber, ref.phone);
                      }}
                    >
                      Refresh Status
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : step === 'done' ? (
          <div>
            <div className="card" style={{ background: '#f0fdf4', borderColor: '#86efac' }}>
              <b style={{ color: '#166534', fontSize: '15px' }}>
                ✅ Direct Buy Order{completedReceipts.length > 1 ? 's' : ''} Submitted!
              </b>
              <p className="mu" style={{ color: '#15803d', marginTop: '4px' }}>
                Save your Order Number(s) below. Each merchant confirms M-Pesa payment and dispatches
                your delivery.
              </p>
            </div>
            {completedReceipts.map((rec) => (
              <div key={rec.orderNumber} className="card" style={{ margin: '8px 0' }}>
                <div className="row sp">
                  <b>
                    {rec.orderNumber} · {rec.merchant}
                  </b>
                  <span className="bd p">{getOrderStatusLabel(rec.status)}</span>
                </div>
                <div className="mu" style={{ marginTop: '4px' }}>
                  Till/Paybill: <b>{rec.till}</b> · Code: <b>{rec.mpesaCode}</b> · Total:{' '}
                  <b>{K(rec.totalPaid)}</b>
                  <br />
                  Delivery: {rec.delivery.fullName} ({rec.delivery.phone}) · {rec.delivery.street},{' '}
                  {rec.delivery.town}, {rec.delivery.country}
                </div>
              </div>
            ))}
            <div className="row" style={{ gap: '8px', marginTop: '8px' }}>
              <button
                type="button"
                className="btn o sm"
                style={{ flex: 1 }}
                onClick={() => {
                  if (completedReceipts[0]) {
                    setLookupOrderNo(completedReceipts[0].orderNumber);
                    setLookupPhone(completedReceipts[0].delivery.phone);
                  }
                  setDrawerTab('track');
                }}
              >
                📦 Track Order
              </button>
              <button type="button" className="btn y sm" style={{ flex: 1 }} onClick={onClose}>
                Continue Shopping
              </button>
            </div>
          </div>
        ) : cart.length === 0 ? (
          <div className="card" style={{ textAlign: 'center', padding: '20px' }}>
            <div style={{ fontSize: '32px' }}>🛒</div>
            <b>Your Direct Buy cart is empty</b>
            <p className="mu" style={{ marginTop: '4px' }}>
              Tap &ldquo;Add to Cart&rdquo; on any product to buy single units or bulk quantities across
              stores in one checkout.
            </p>
            <button type="button" className="btn y sm" style={{ marginTop: '8px' }} onClick={onClose}>
              Browse Products
            </button>
          </div>
        ) : step === 'review' ? (
          <div>
            {analyzed.issues.length > 0 && (
              <div
                className="card"
                style={{ background: '#fef2f2', borderColor: '#fecaca', marginBottom: '8px' }}
              >
                <b style={{ color: '#b91c1c' }}>⚠️ Cart needs attention</b>
                {analyzed.issues.map((iss) => (
                  <div
                    key={iss.item.productId}
                    className="row sp"
                    style={{ marginTop: '6px', gap: '8px', flexWrap: 'wrap' }}
                  >
                    <span className="mu" style={{ color: '#991b1b', flex: 1 }}>
                      {iss.product ? <b>{iss.product.n}: </b> : null}
                      {iss.reason}
                    </span>
                    <div className="row" style={{ gap: '4px' }}>
                      {iss.fixAction && (
                        <button
                          type="button"
                          className="btn o sm"
                          onClick={iss.fixAction.apply}
                        >
                          {iss.fixAction.label}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn o sm"
                        style={{ color: '#dc2626', borderColor: '#fecaca' }}
                        onClick={() => onRemoveItem(iss.item.productId)}
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {analyzed.valid.map(({ item, product, moq, maxQty, priceChanged, resolved, nextTier }) => (
              <div key={product.id} className="card" style={{ margin: '6px 0' }}>
                <div className="row" style={{ gap: '10px', alignItems: 'flex-start' }}>
                  <div
                    style={{ cursor: 'pointer' }}
                    onClick={() => {
                      onClose();
                      onViewProduct(product.id);
                    }}
                  >
                    <ProductThumb p={product} h={62} w="62px" />
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="row sp" style={{ gap: '6px' }}>
                      <b
                        style={{ cursor: 'pointer' }}
                        onClick={() => {
                          onClose();
                          onViewProduct(product.id);
                        }}
                      >
                        {product.n}
                      </b>
                      <button
                        type="button"
                        className="btn o sm"
                        style={{ padding: '2px 7px', fontSize: '11px', color: '#dc2626' }}
                        onClick={() => onRemoveItem(product.id)}
                      >
                        Remove
                      </button>
                    </div>
                    <div className="mu">
                      🏪 {product.m} · Till: <b>{product.till}</b> · {product.stock} in stock
                      {moq > 1 ? ` · MOQ ${moq}` : ''}
                    </div>
                    <div style={{ marginTop: '4px' }}>
                      <b className="price" style={{ fontSize: '15px' }}>
                        {K(resolved.unitPrice)}
                      </b>
                      <span className="mu"> / unit</span>
                      {resolved.originalUnitPrice > resolved.unitPrice && (
                        <span className="old" style={{ marginLeft: '5px' }}>
                          {K(resolved.originalUnitPrice)}
                        </span>
                      )}
                      {resolved.appliedTier && (
                        <span className="bd" style={{ marginLeft: '5px' }}>
                          Bulk {formatBulkTierRange(resolved.appliedTier)}
                        </span>
                      )}
                      {resolved.activeCampaign && (
                        <span
                          className="bd"
                          style={{ marginLeft: '5px', background: '#18181b', color: '#ffd000' }}
                        >
                          {resolved.activeCampaign.label}
                        </span>
                      )}
                    </div>
                    {priceChanged && (
                      <div className="mu" style={{ color: '#b45309', marginTop: '3px' }}>
                        ℹ️ Unit price updated from {K(item.unitPriceWhenAdded || 0)} to{' '}
                        {K(resolved.unitPrice)}
                      </div>
                    )}
                    {nextTier && (
                      <div className="mu" style={{ color: '#15803d', marginTop: '3px' }}>
                        💡 Add {nextTier.unitsNeeded} more for {K(nextTier.unitPrice)}/unit
                      </div>
                    )}
                    <div className="row sp" style={{ marginTop: '8px', flexWrap: 'wrap', gap: '8px' }}>
                      <div className="row" style={{ gap: '4px' }}>
                        <button
                          type="button"
                          className="btn o sm"
                          disabled={item.quantity <= moq}
                          onClick={() => onUpdateQty(product.id, Math.max(moq, item.quantity - 1))}
                        >
                          −
                        </button>
                        <input
                          type="number"
                          min={moq}
                          max={maxQty}
                          value={item.quantity}
                          onChange={(e) => {
                            const val = Math.floor(Number(e.target.value) || moq);
                            onUpdateQty(product.id, Math.max(1, Math.min(maxQty, val)));
                          }}
                          style={{ width: '64px', margin: 0, textAlign: 'center', padding: '5px' }}
                        />
                        <button
                          type="button"
                          className="btn o sm"
                          disabled={item.quantity >= maxQty}
                          onClick={() => onUpdateQty(product.id, Math.min(maxQty, item.quantity + 1))}
                        >
                          +
                        </button>
                      </div>
                      <b>Line total: {K(resolved.unitPrice * item.quantity)}</b>
                    </div>
                  </div>
                </div>
              </div>
            ))}

            {merchantGroups.length > 0 && (
              <div className="card" style={{ background: '#fffaf5', borderColor: '#fed7aa' }}>
                <div className="row sp">
                  <span>
                    Estimated Total ({merchantGroups.length} merchant
                    {merchantGroups.length > 1 ? 's' : ''})
                  </span>
                  <b className="price" style={{ fontSize: '19px' }}>
                    {K(grandTotal)}
                  </b>
                </div>
                {merchantGroups.length > 1 && (
                  <div className="mu" style={{ marginTop: '4px' }}>
                    Multi-merchant cart: checkout splits cleanly per merchant with each store&apos;s
                    own Paybill/Till and Order Number.
                  </div>
                )}
              </div>
            )}

            <div className="row" style={{ gap: '8px', marginTop: '8px' }}>
              <button
                type="button"
                className="btn o sm"
                onClick={onClearCart}
              >
                Clear Cart
              </button>
              <button
                type="button"
                className="btn y bl"
                style={{ flex: 1 }}
                disabled={hasBlockingIssues}
                onClick={handleProceedToCheckout}
              >
                Proceed to Direct Buy Checkout ({K(grandTotal)})
              </button>
            </div>
          </div>
        ) : (
          <div>
            <button
              type="button"
              className="btn o sm"
              style={{ marginBottom: '8px' }}
              onClick={() => setStep('review')}
            >
              ← Back to Cart
            </button>

            <div className="card" style={{ margin: '0 0 10px' }}>
              <b style={{ fontSize: '13px' }}>📍 Delivery Details</b>
              <label className="mu">Recipient Full Name</label>
              <input
                placeholder="e.g. Amina Hassan"
                value={delivery.fullName}
                onChange={(e) => setDelivery({ ...delivery, fullName: e.target.value })}
              />
              <div className="row" style={{ gap: '8px', flexWrap: 'wrap' }}>
                <div style={{ flex: 1, minWidth: '140px' }}>
                  <label className="mu">Country</label>
                  <select
                    value={delivery.country}
                    onChange={(e) => setDelivery({ ...delivery, country: e.target.value })}
                  >
                    {EAST_AFRICA_COUNTRIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
                <div style={{ flex: 1, minWidth: '160px' }}>
                  <label className="mu">Delivery Phone ({delivery.country})</label>
                  <input
                    placeholder={getCountryPhonePlaceholder(delivery.country)}
                    value={delivery.phone}
                    onChange={(e) => setDelivery({ ...delivery, phone: e.target.value })}
                  />
                </div>
              </div>
              <div className="row" style={{ gap: '8px', flexWrap: 'wrap' }}>
                <div style={{ flex: 1, minWidth: '140px' }}>
                  <label className="mu">Town / County</label>
                  <input
                    placeholder="e.g. Nairobi"
                    value={delivery.town}
                    onChange={(e) => setDelivery({ ...delivery, town: e.target.value })}
                  />
                </div>
                <div style={{ flex: 1, minWidth: '160px' }}>
                  <label className="mu">Street / Estate / Pickup Station</label>
                  <input
                    placeholder="e.g. Moi Ave, RNG Plaza 2nd Fl"
                    value={delivery.street}
                    onChange={(e) => setDelivery({ ...delivery, street: e.target.value })}
                  />
                </div>
              </div>
            </div>

            {state.role === 'member' && (
              <div className="row" style={{ gap: '8px', marginBottom: '8px' }}>
                <button
                  type="button"
                  className={`btn sm ${payMethod === 'mpesa' ? 'y' : 'o'}`}
                  style={{ flex: 1 }}
                  onClick={() => setPayMethod('mpesa')}
                >
                  📱 Manual M-Pesa (Pay Merchant Directly)
                </button>
                <button
                  type="button"
                  className={`btn sm ${payMethod === 'wallet' ? 'y' : 'o'}`}
                  style={{ flex: 1 }}
                  onClick={() => setPayMethod('wallet')}
                >
                  👛 Personal Wallet ({K(personalWallet)})
                </button>
              </div>
            )}

            {state.role === 'member' && (state.loanCredit || 0) > 0 && (
              <div className="mu" style={{ marginBottom: '6px', color: '#9a3412' }}>
                🔒 Lipa Polepole loan credit ({K(state.loanCredit || 0)}) stays locked to group
                installments only.
              </div>
            )}

            {merchantGroups.map((mg) => {
              const orderRef = orderRefsByMerchant[mg.merchant] || mg.orderNumber;
              return (
                <div
                  key={mg.merchant}
                  className="card"
                  style={{ margin: '6px 0', background: '#fffaf5', borderColor: '#fed7aa' }}
                >
                  <div className="row sp">
                    <b>🏪 {mg.merchant}</b>
                    <span className="bd">Ref: {orderRef}</span>
                  </div>
                  <div style={{ fontSize: '12px', marginTop: '4px' }}>
                    {mg.items.map((it) => (
                      <div key={it.product.id} className="row sp">
                        <span>
                          {it.product.n} × {it.cartItem.quantity}
                          {it.gift ? ` + 🎁 ${it.gift.name}` : ''}
                        </span>
                        <b>{K(it.itemSubtotal)}</b>
                      </div>
                    ))}
                    <div className="row sp mu" style={{ marginTop: '3px' }}>
                      <span>Shipping ({delivery.country})</span>
                      <b>{mg.shippingFee === 0 ? 'FREE' : K(mg.shippingFee)}</b>
                    </div>
                    <div className="row sp" style={{ marginTop: '4px', paddingTop: '4px', borderTop: '1px solid #fed7aa' }}>
                      <b>Merchant Subtotal</b>
                      <b className="price">{K(mg.total)}</b>
                    </div>
                  </div>

                  {mg.items.some((i) => i.gift) && (
                    <div className="row" style={{ gap: '6px', marginTop: '6px' }}>
                      {mg.items
                        .filter((i) => i.gift)
                        .map((i) => (
                          <GiftThumbnail
                            key={i.product.id}
                            src={i.gift!.imageUrl}
                            alt={i.gift!.name}
                            size={24}
                          />
                        ))}
                      <span className="mu" style={{ color: '#15803d' }}>
                        Free gift(s) included automatically
                      </span>
                    </div>
                  )}

                  {payMethod === 'mpesa' && (
                    <div style={{ marginTop: '8px' }}>
                      <div
                        className="card"
                        style={{ margin: '0 0 6px', padding: '8px', background: '#fff' }}
                      >
                        <div className="mu">
                          Pay <b>{K(mg.total)}</b> via M-Pesa to Paybill/Till{' '}
                          <b style={{ color: '#e62e04', fontSize: '15px' }}>{mg.till}</b> · Account
                          Ref: <b>{orderRef}</b>
                        </div>
                      </div>
                      <label className="mu">M-Pesa Transaction Code for {mg.merchant}</label>
                      <input
                        placeholder="e.g. QF9387421"
                        value={mpesaCodesByMerchant[mg.merchant] || ''}
                        onChange={(e) =>
                          setMpesaCodesByMerchant((prev) => ({
                            ...prev,
                            [mg.merchant]: e.target.value,
                          }))
                        }
                      />
                    </div>
                  )}
                </div>
              );
            })}

            {isGuest && (
              <div className="card" style={{ margin: '8px 0', background: '#f8fafc' }}>
                <b style={{ fontSize: '13px' }}>🛡️ Guest Verification</b>
                <p className="mu" style={{ marginTop: '2px' }}>
                  No account required! Answer below and save your Order Number after submitting.
                </p>
                <div
                  style={{
                    position: 'absolute',
                    left: '-9999px',
                    width: '1px',
                    height: '1px',
                    overflow: 'hidden',
                  }}
                  aria-hidden="true"
                >
                  <label>
                    Website
                    <input
                      tabIndex={-1}
                      autoComplete="off"
                      value={websiteTrap}
                      onChange={(e) => setWebsiteTrap(e.target.value)}
                    />
                  </label>
                </div>
                <label className="mu">{challengeQuestion || 'Loading verification check...'}</label>
                <div className="row" style={{ gap: '6px' }}>
                  <input
                    placeholder="Enter answer"
                    value={challengeAnswer}
                    onChange={(e) => setChallengeAnswer(e.target.value)}
                    style={{ margin: 0 }}
                  />
                  <button
                    type="button"
                    className="btn o sm"
                    onClick={() => void loadChallenge()}
                  >
                    ↻
                  </button>
                </div>
              </div>
            )}

            <button
              type="button"
              className="btn y bl"
              disabled={submitting || (payMethod === 'wallet' && personalWallet < grandTotal)}
              onClick={() => void handleSubmitCartCheckout()}
            >
              {submitting
                ? 'Placing Direct Buy Order...'
                : payMethod === 'wallet'
                  ? `Pay ${K(grandTotal)} from Personal Wallet`
                  : `Submit Direct Buy Order${merchantGroups.length > 1 ? 's' : ''} (${K(grandTotal)})`}
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import type { AppState, Product } from '../src/types/buyoll';

function makeProduct(overrides: Partial<Product> = {}): Product {
  return {
    id: 501,
    n: 'Solar Lantern Pro',
    cat: 'Electronics',
    p: 2500,
    o: 3200,
    m: 'Nairobi Tech',
    till: '4091827',
    loc: 'Nairobi, CBD',
    stock: 15,
    e: '🔦',
    t: 'Tech',
    desc: 'Portable solar lantern',
    g: [
      { n: 'A', c: 1, r: [], j: 0, rot: 1 },
      { n: 'B', c: 2, r: [{ n: 'Ada', d: 3, totalPaid: 3, rounds: [3] }], j: 1, rot: 1 },
    ],
    ...overrides,
  };
}

function makeState(overrides: Partial<AppState> = {}): AppState {
  return {
    v: 1,
    role: null,
    name: '',
    tab: 'home',
    view: null,
    sel: null,
    q: '',
    mf: 'All',
    cf: 'All',
    banner: 'Buyoll Marketplace',
    wallet: 0,
    mw: 0,
    lw: 0,
    loanCredit: 0,
    nt: [],
    tx: [],
    products: [makeProduct()],
    my: [],
    groupPayments: [],
    deposits: [],
    lr: [],
    loans: [],
    lent: 0,
    rev: 0,
    subRev: 0,
    fee: 0,
    users: 0,
    feat: [],
    promo: [],
    sus: [],
    hidden: [],
    till: '',
    lenders: [],
    plan: { n: 'Starter', term: 'Monthly', price: 0, max: 5, days: 30, active: false },
    orders: [],
    wishlist: [],
    ...overrides,
  };
}

async function loadMemberView() {
  const vite = await createServer({
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: 'custom',
    logLevel: 'silent',
  });
  try {
    const mod = await vite.ssrLoadModule('/src/components/MemberView.tsx');
    return {
      MemberView: mod.MemberView as React.FC<Record<string, unknown>>,
      close: () => vite.close(),
    };
  } catch (err) {
    await vite.close();
    throw err;
  }
}

function renderWithMemberView(MemberViewComp: React.FC<Record<string, unknown>>, state: AppState): string {
  const noop = () => {};
  return renderToStaticMarkup(
    React.createElement(MemberViewComp, {
      state,
      isVisible: (p: Product) => !state.hidden.includes(p.id) && !state.sus.includes(p.m),
      merchants: [...new Set(state.products.map((p) => p.m))],
      onGo: noop,
      onOpenSearch: noop,
      onSearchChange: noop,
      onMerchantFilter: noop,
      onCategoryFilter: noop,
      onToggleWishlist: noop,
      onJoinModal: noop,
      onDecideJoinRequest: noop,
      onAppointModerator: noop,
      onEnforcePayment: noop,
      onUpdateGroupRules: noop,
      onOpenGroupPayModal: noop,
      onTickMember: noop,
      onRotateGroup: noop,
      onCopyLedger: noop,
      onOpenDeposit: noop,
      onOpenCheckout: noop,
      onAddToCart: noop,
      onOpenTrackOrder: noop,
      onOpenLoanModal: noop,
      onOpenProductAI: noop,
      onOpenOnboarding: noop,
      onOpenPriceAlert: noop,
      onShowReport: noop,
      onLogout: noop,
      onReset: noop,
      onAuthenticated: noop,
      onToast: noop,
      onRequireAuth: noop,
    })
  );
}

test('Product cards render Row 1 (Group Buy, Guide) before Row 2 (Direct Buy, Add to Cart) and hide Buyoll.AI from cards', async () => {
  const { MemberView, close } = await loadMemberView();
  try {
    const scenarios: Array<{ label: string; state: AppState }> = [
      {
        label: 'Guest shop grid',
        state: makeState(),
      },
      {
        label: 'Search filter results',
        state: makeState({ q: 'Lantern' }),
      },
      {
        label: 'Category filter results',
        state: makeState({ cf: 'Electronics' }),
      },
      {
        label: 'Campaign product card',
        state: makeState({
          products: [
            makeProduct({
              id: 502,
              n: 'Cyber Deal Phone',
              activeCampaign: {
                type: 'black_friday',
                label: 'Black Friday',
                originalPrice: 2500,
                discountPercent: 25,
                campaignPrice: 1875,
                endsAt: Date.now() + 86400000,
                stockLimit: 10,
                soldCount: 2,
                remainingStock: 8,
              },
            }),
          ],
        }),
      },
      {
        label: 'Product with no open groups',
        state: makeState({
          products: [
            makeProduct({
              id: 503,
              n: 'Sold Out Group Item',
              g: [{ n: 'A', c: 1, r: [{ n: 'Sam', d: 10, totalPaid: 10, rounds: [10] }], j: 1, rot: 1 }],
            }),
          ],
        }),
      },
    ];

    for (const { label, state } of scenarios) {
      const html = renderWithMemberView(MemberView, state);
      const product = state.products[0];

      const groupIdx = html.indexOf(`aria-label="Group Buy ${product.n}"`);
      const guideIdx = html.indexOf(`aria-label="Guide for ${product.n}"`);
      const directIdx = html.indexOf(`aria-label="Direct Buy ${product.n}"`);
      const cartIdx = html.indexOf(`aria-label="Add ${product.n} to Cart"`);

      assert.ok(groupIdx !== -1, `${label}: missing Group Buy button`);
      assert.ok(guideIdx !== -1, `${label}: missing Guide button`);
      assert.ok(directIdx !== -1, `${label}: missing Direct Buy button`);
      assert.ok(cartIdx !== -1, `${label}: missing Add to Cart button`);

      assert.ok(
        groupIdx < guideIdx && guideIdx < directIdx && directIdx < cartIdx,
        `${label}: expected DOM/tab order Group Buy -> Guide -> Direct Buy -> Add to Cart`
      );

      assert.equal(
        html.includes('Buyoll.AI'),
        false,
        `${label}: card view must not render any Buyoll.AI button`
      );
    }
  } finally {
    await close();
  }
});

test('Product detail view keeps Ask Buyoll.AI Assistant and renders targetable #product-groups-section even with no open groups', async () => {
  const { MemberView, close } = await loadMemberView();
  try {
    const productNoOpen = makeProduct({
      id: 601,
      n: 'Eco Blender',
      g: [],
    });
    const html = renderWithMemberView(
      MemberView,
      makeState({
        role: 'member',
        name: 'Wanjiku',
        view: 'prod',
        sel: 601,
        products: [productNoOpen],
      })
    );

    assert.ok(
      html.includes(`aria-label="Ask Buyoll.AI Assistant about ${productNoOpen.n}"`),
      'Product detail page must still include the Ask Buyoll.AI Assistant button'
    );
    assert.ok(
      html.includes('id="product-groups-section"'),
      'Product detail page must expose #product-groups-section for Group Buy navigation'
    );
    assert.ok(
      html.includes('Choose a group (1–10 members)'),
      'Product detail page must still show Choose a group (1–10 members) heading'
    );
  } finally {
    await close();
  }
});

test('Product card buttons stop click propagation and Group Buy triggers scroll-to-groups', () => {
  const source = fs.readFileSync(path.resolve(process.cwd(), 'src/components/MemberView.tsx'), 'utf8');
  const cardStart = source.indexOf('<div key={p.id} className="pc"');
  const cardEnd = source.indexOf('No products found', cardStart);
  assert.ok(cardStart !== -1 && cardEnd > cardStart, 'Could not find .pc product card in MemberView.tsx');
  const cardSlice = source.slice(cardStart, cardEnd);

  const stopPropMatches = cardSlice.match(/e\.stopPropagation\(\)/g) || [];
  assert.ok(stopPropMatches.length >= 5, 'All card action buttons must call e.stopPropagation()');

  assert.ok(
    cardSlice.includes('pendingScrollToGroupsRef.current = p.id'),
    'Group Buy button must record pendingScrollToGroupsRef before opening product view'
  );
  assert.ok(
    cardSlice.includes("onGo('home', 'prod', p.id)"),
    'Group Buy button must reuse existing onGo product navigation handler'
  );
  assert.equal(
    cardSlice.includes('onOpenProductAI'),
    false,
    'Card markup must not reference onOpenProductAI'
  );
});

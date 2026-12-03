import { useEffect, useMemo, useState } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import confetti from 'canvas-confetti';
import { BRAND } from '../data/seed.js';
import {
  validateLookbook, getCustomerSession, saveCustomerSession, clearCustomerSession,
  allCatalogue, likeItem, checkout, submitGmbReview, submitProductReview,
  getData, subscribe, customerLedger,
  validateMagicToken, syncMagicLinkCustomer,
  trackCartAdd, trackLookbookView, hydrateCustomerCatalogue,
  placeOrderRemote, requestVideoCallRemote, fetchMyRecentVideoCallRequests,
  addToWishlistRemote, removeFromWishlistRemote, fetchMyWishlist,
  fetchMyOrdersRemote, ALTERATION_STATUS_LABELS,
} from '../lib/db.js';
import { inr, inrFull, first, tierLabel, fmtDate, cls } from '../lib/util.js';
import { ProductGallery } from '../components/ProductGallery.jsx';
import AccessDenied from './AccessDenied.jsx';
import { Stars } from '../components/ui.jsx';

const useDb = () => {
  const [, setV] = useState(0);
  useEffect(() => subscribe(() => setV((v) => v + 1)), []);
  return getData();
};

// Design spec: docs/superpowers/specs/2026-12-01-alteration-tracking-design.md
const ALTERATION_STATUSES = ['requested', 'accepted', 'in_process', 'done'];
// Latest alteration_history entry's timestamp for one tracker step, or null
// if that step has no history entry yet.
const latestHistoryDateForStep = (history, step) => {
  if (!Array.isArray(history) || history.length === 0) return null;
  const matches = history.filter((h) => h.status === step);
  if (matches.length === 0) return null;
  return matches.reduce((a, b) => (b.at > a.at ? b : a)).at;
};
const goldBurst = () => {
  confetti({
    particleCount: 160, spread: 90, origin: { y: 0.35 },
    colors: ['#C5A880', '#E9DFCF', '#F5EFE6', '#111111'], scalar: 0.9, ticks: 220,
  });
  confetti({ particleCount: 40, angle: 60, spread: 55, origin: { x: 0 }, colors: ['#C5A880', '#111111'] });
  confetti({ particleCount: 40, angle: 120, spread: 55, origin: { x: 1 }, colors: ['#C5A880', '#111111'] });
};

export default function Lookbook() {
  const [params] = useSearchParams();
  const db = useDb();
  const [customer, setCustomer] = useState(null);
  const [denied, setDenied] = useState(false);
  const [cart, setCart] = useState([]);
  const [view, setView] = useState('feed'); // feed | cart | wishlist | orders | success
  const [lastOrder, setLastOrder] = useState(null);
  const [gmbOpen, setGmbOpen] = useState(false);
  const [gmbStars, setGmbStars] = useState(0);
  const [gmbText, setGmbText] = useState('');
  const [reviewing, setReviewing] = useState(null); // {item}
  const [reviewStars, setReviewStars] = useState(0);
  const [reviewText, setReviewText] = useState('');
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [payOpen, setPayOpen] = useState(false);
  const [paying, setPaying] = useState(false);
  const [points, setPoints] = useState(0);
  const [payMethod, setPayMethod] = useState('online');
  const [likeAnim, setLikeAnim] = useState(null);
  // Design spec: docs/superpowers/specs/2026-12-03-heart-wishlist-and-back-design.md
  // Per-piece in-flight guard so a double-tap on the merged heart can never
  // fire two wishlist requests (and double-write a like) for the same piece.
  const [pendingHearts, setPendingHearts] = useState(() => new Set());
  // Size & quantity chooser (Customer purchases, Step 3). `choosing` holds the
  // piece whose chooser is open, or null when closed. The rest are the form
  // the chooser collects before a bag line is built.
  const [choosing, setChoosing] = useState(null); // catalogue item | null
  const [chooseSize, setChooseSize] = useState('FREE'); // S/M/L/XL/XXL/FREE/CUSTOM
  const [chooseQty, setChooseQty] = useState(1);
  const [chooseMeas, setChooseMeas] = useState({}); // custom-size measurement form
  const [chooseErr, setChooseErr] = useState('');
  // Real checkout progress (Convex placeOrderRemote). `placing` both disables
  // the confirm control and guards a second submit while a request is in
  // flight; `checkoutErr` shows a failed placement inside the checkout panel.
  const [placing, setPlacing] = useState(false);
  const [checkoutErr, setCheckoutErr] = useState('');
  // Design spec: docs/superpowers/specs/2026-11-25-video-consultations-design.md
  // "Book a video call" per-piece state, keyed by piece id: a sending flag
  // (disables the button and guards a double click), the confirmation line
  // shown for a few seconds, and an error line on failure.
  const [videoCallSending, setVideoCallSending] = useState({});
  const [videoCallMsg, setVideoCallMsg] = useState({});
  const [videoCallErr, setVideoCallErr] = useState({});
  // Amendment: docs/superpowers/specs/2026-11-25-custom-made-and-video-call-notice-amendment.md
  // catalogue_item_ids this customer already requested a video call for in
  // the last 24 hours — fetched once below, then grown locally (never
  // refetched) as fresh requests succeed or hit the 24h duplicate case.
  const [recentVideoCallIds, setRecentVideoCallIds] = useState([]);
  // Design spec: docs/superpowers/specs/2026-11-30-wishlist-and-bag-remove-design.md
  // catalogue_item_ids this customer has saved, newest first — fetched once
  // below, then kept in sync locally as the customer saves/removes/adds to
  // bag. wishlistErr holds a per-piece error line shown when a save/remove
  // call fails. (The merged heart's pop animation reuses likeAnim — see
  // docs/superpowers/specs/2026-12-03-heart-wishlist-and-back-design.md.)
  const [wishlistIds, setWishlistIds] = useState([]);
  const [wishlistErr, setWishlistErr] = useState({});
  // Design spec: docs/superpowers/specs/2026-12-01-alteration-tracking-design.md
  // Named lookbookOrders (not myOrders) to avoid colliding with the existing
  // local myOrders below (legacy purchase-order ledger, unrelated table).
  const [lookbookOrders, setLookbookOrders] = useState([]);
  const [ordersLoading, setOrdersLoading] = useState(false);
  const [ordersLoaded, setOrdersLoaded] = useState(false);
  // Race-condition fix (2026-09-17), upgraded 2026-09-19 (see
  // docs/superpowers/specs/2026-09-19-lookbook-staleness-permanent-fix-design.md):
  // was a bare boolean that flipped true on ANY hydrateCustomerCatalogue
  // outcome (success or silent failure), so the grid rendered normally even
  // when the real fetch had failed — no error, no retry, just stale/seed
  // data shown forever. Now a 3-state machine driven by db.js's
  // onSettled({ ok, reason }) contract:
  //   'loading' — fetch attempt in flight, grid shows the loading message
  //   'ready'   — genuine success (items.length > 0), render the real grid
  //   'error'   — a true failure (no-client/no-array/thrown error) — NOT an
  //               empty catalogue, which is its own honest state below
  //   'empty'   — genuine success but the merchant has 0 items — distinct
  //               from 'error' so we never show a false "retry" prompt for
  //               a perfectly normal empty-catalogue merchant
  const [catalogueState, setCatalogueState] = useState('loading');

  const navigate = useNavigate();

  // Customer catalogue hydration (parallel to Customer Activity Intelligence's
  // viewTrackedRef below): guards hydrateCustomerCatalogue() to fire exactly
  // once per real page load, even though it's reachable from two different
  // auth-resolution branches below (local-success and Convex-success) and
  // regardless of unrelated re-renders. A separate ref from viewTrackedRef
  // since it tracks a different concern (catalogue fetch vs view tracking).
  const catalogueHydratedRef = useState(() => ({ done: false }))[0];
  // Retry support: remember the last (id, token) pair a hydration attempt
  // used, so the "tap to retry" button (error state only) can re-invoke
  // hydrateCustomerCatalogue without re-running the whole auth effect.
  const lastAuthRef = useState(() => ({ id: null, token: null }))[0];

  // Maps db.js's onSettled outcome onto the 3-state machine above. Shared by
  // every call site below (magic-link first-visit, Convex fallback,
  // retry button) so the mapping logic lives in exactly one place.
  const handleCatalogueSettled = (result) => {
    if (result && result.ok) { setCatalogueState('ready'); return; }
    if (result && result.reason === 'empty') { setCatalogueState('empty'); return; }
    setCatalogueState('error');
  };
  const retryCatalogueHydration = () => {
    const { id, token } = lastAuthRef;
    if (!id || !token) return;
    setCatalogueState('loading');
    hydrateCustomerCatalogue(id, token, handleCatalogueSettled);
  };

  // Authenticate via magic link (query) or 180-day session
  useEffect(() => {
    const id = params.get('id');
    const token = params.get('token');

    // Improvement 3b: Redirect to onboarding form if params are present but invalid/incomplete
    if (id && !token) {
      navigate(`/join?id=${id}`, { replace: true });
      return;
    }
    if (id && token) {
      const u = validateLookbook(id, token);
      if (u) {
        saveCustomerSession(id, token);
        setCustomer(u);
        if (!catalogueHydratedRef.done) {
          catalogueHydratedRef.done = true;
          lastAuthRef.id = id; lastAuthRef.token = token;
          hydrateCustomerCatalogue(id, token, handleCatalogueSettled);
        }
        return;
      }

      // Fallback: Validate against Convex for merchant-created clients (local-only
      // check above may fail because the client exists in the Convex users table,
      // not in this browser's localStorage). Convex validateMagicToken checks the
      // 256-bit token + 180-day lifespan — on success we sync the backend customer
      // into local state so likes/checkout/ledger target the right user, then open
      // the module DIRECTLY (NO /join redirect).
      validateMagicToken(id, token, Date.now()).then((res) => {
        if (res && res.user) {
          const synced = syncMagicLinkCustomer(res.user, token, res.user.id);
          saveCustomerSession(id, token);
          setCustomer(synced || res.user);
          if (!catalogueHydratedRef.done) {
            catalogueHydratedRef.done = true;
            lastAuthRef.id = id; lastAuthRef.token = token;
            hydrateCustomerCatalogue(id, token, handleCatalogueSettled);
          }
        } else {
          // Truly invalid token (id doesn't exist in Convex OR local) → join form
          navigate(`/join?id=${id}&token=${token}`, { replace: true });
        }
      });
      return;
    }

    // No params: check existing session
    const s = getCustomerSession();
    if (s) {
      const u = validateLookbook(s.id, s.token);
      if (u) {
        setCustomer(u);
        // Returning-session catalogue hydration (gap fix, 2026-09-22): this
        // branch previously only set auth state and relied on the background
        // refresh below — it never called hydrateCustomerCatalogue, so a
        // returning customer (bookmarked page, no fresh magic-link URL) had
        // catalogueState stuck on 'loading' forever. Same 3-line pattern as
        // branches A/B above, using this branch's resolved s.id/s.token
        // (the outer id/token params are null here — no URL params).
        if (!catalogueHydratedRef.done) {
          catalogueHydratedRef.done = true;
          lastAuthRef.id = s.id; lastAuthRef.token = s.token;
          hydrateCustomerCatalogue(s.id, s.token, handleCatalogueSettled);
        }
        // Background refresh: local cache may be stale (e.g. points credited via
        // a review approval since this browser's last visit). Re-validate against
        // Convex in the background and merge in the live data once resolved —
        // mirrors the first-visit fallback pattern above (lines 76-85).
        validateMagicToken(s.id, s.token, Date.now()).then((res) => {
          if (res && res.user) {
            const synced = syncMagicLinkCustomer(res.user, s.token, res.user.id);
            if (synced) setCustomer(synced);
          }
        });
        return;
      }
    }

    // No params and no valid session: show invitation page (public landing)
    setDenied(true);
  }, [params, navigate]);

  // Customer Activity Intelligence (Part 1): fire exactly one lookbook_view
  // per real visit, once `customer` first resolves (auth is async — magic
  // link / session validation both resolve later than mount). The ref guard
  // ensures this fires once per page load even though `customer` may be
  // re-set by the background Convex refresh (lines ~99-104) or by unrelated
  // re-renders — NOT once per re-render.
  const viewTrackedRef = useState(() => ({ done: false }))[0];
  useEffect(() => {
    if (customer && !viewTrackedRef.done) {
      viewTrackedRef.done = true;
      trackLookbookView(customer.id);
    }
  }, [customer]);

  // Amendment: docs/superpowers/specs/2026-11-25-custom-made-and-video-call-notice-amendment.md
  // Fetch once per real visit, same one-shot-ref pattern as viewTrackedRef above.
  const videoCallIdsFetchedRef = useState(() => ({ done: false }))[0];
  useEffect(() => {
    if (customer && !videoCallIdsFetchedRef.done) {
      videoCallIdsFetchedRef.done = true;
      fetchMyRecentVideoCallRequests().then((ids) => { if (Array.isArray(ids)) setRecentVideoCallIds(ids); });
    }
  }, [customer]);

  // Design spec: docs/superpowers/specs/2026-11-30-wishlist-and-bag-remove-design.md
  // Fetch once per real visit, same one-shot-ref pattern as videoCallIdsFetchedRef above.
  const wishlistFetchedRef = useState(() => ({ done: false }))[0];
  useEffect(() => {
    if (customer && !wishlistFetchedRef.done) {
      wishlistFetchedRef.done = true;
      fetchMyWishlist().then((ids) => { if (Array.isArray(ids)) setWishlistIds(ids); });
    }
  }, [customer]);

  // Design spec: docs/superpowers/specs/2026-12-01-alteration-tracking-design.md
  // Re-fetched every time the My Orders view is opened (not just the first
  // time), so a new order or a merchant alteration update shows up without a
  // full page refresh. ordersLoaded still gates which UI state renders below:
  // on the very first open it's false, so "Loading…" shows; on later opens
  // it's already true, so the current list stays on screen (no flicker to
  // empty, no Loading line) until the fresh rows replace it. The `live` flag
  // ignores a response that resolves after the customer has already left the
  // orders view.
  useEffect(() => {
    if (view !== 'orders') return;
    let live = true;
    setOrdersLoading(true);
    fetchMyOrdersRemote()
      .then((rows) => {
        if (!live) return;
        setLookbookOrders(Array.isArray(rows) ? rows : []);
        setOrdersLoaded(true);
      })
      .finally(() => { if (live) setOrdersLoading(false); });
    return () => { live = false; };
  }, [view]);

  // `db` is a referentially-stable, mutated-in-place singleton (see src/lib/db.js
  // load()) — its object identity never changes, so React's Object.is dep check
  // would never see it as "changed" and this memo would never recompute after
  // mount even once the real Convex catalogue lands. `catalogueState` is a real
  // useState that flips to 'ready' at exactly the moment fresh data is
  // available, so it's the genuinely-changing second dependency that makes
  // this memo recompute at the right time.
  const catalogue = useMemo(() => allCatalogue(), [db, catalogueState]);
  const reviewedItemIds = useMemo(
    () => customer ? db.reviews.filter((r) => r.userId === customer.id && r.platform === 'in-app').map((r) => r.catalogueItemId) : [],
    [db, customer]
  );
  const myOrders = useMemo(() => customer ? customerLedger(customer.id).filter((e) => e.kind === 'order') : [], [db, customer]);

  if (denied) return <AccessDenied />;
  if (!customer) return <div className="min-h-screen flex items-center justify-center"><div className="eyebrow">Verifying your secure link…</div></div>;

  const subtotal = cart.reduce((s, i) => s + i.price * i.qty, 0);
  const maxRedeem = Math.min(customer.points, subtotal);
  const discount = Math.min(points, subtotal);
  const finalTotal = subtotal - discount;
  const waLink = (item) => {
    const namePart = customer.name ? `, I'm ${customer.name}` : '';
    return `https://wa.me/${BRAND.wa}?text=${encodeURIComponent(
      `Hi${namePart}! I'm interested in the ${item.title} from 85 Lansdowne.`
    )}`;
  };

  // Design spec: docs/superpowers/specs/2026-11-25-video-consultations-design.md
  // Amendment: docs/superpowers/specs/2026-11-25-custom-made-and-video-call-notice-amendment.md
  // A 24h duplicate shows the "already requested" notice immediately (the id
  // is already in recentVideoCallIds, or is added right away below) instead
  // of the generic success message. A fresh request shows the success
  // message as before, then joins recentVideoCallIds once that message
  // clears, so the notice takes over from there.
  const bookVideoCall = async (item) => {
    if (videoCallSending[item.id]) return; // guard a double click
    setVideoCallSending((s) => ({ ...s, [item.id]: true }));
    setVideoCallErr((e) => ({ ...e, [item.id]: '' }));
    try {
      const res = await requestVideoCallRemote(item.id);
      if (res && res.ok) {
        if (res.duplicate) {
          setRecentVideoCallIds((ids) => (ids.includes(item.id) ? ids : [...ids, item.id]));
        } else {
          setVideoCallMsg((m) => ({ ...m, [item.id]: 'Video call request received. Our stylist will WhatsApp you shortly to fix a time.' }));
          setTimeout(() => {
            setVideoCallMsg((m) => ({ ...m, [item.id]: '' }));
            setRecentVideoCallIds((ids) => (ids.includes(item.id) ? ids : [...ids, item.id]));
          }, 5000);
        }
      } else {
        setVideoCallErr((e) => ({ ...e, [item.id]: (res && res.error) || 'Something went wrong — please try again.' }));
      }
    } catch (err) {
      setVideoCallErr((e) => ({ ...e, [item.id]: 'Something went wrong — please try again.' }));
    } finally {
      setVideoCallSending((s) => ({ ...s, [item.id]: false }));
    }
  };

  // Design spec: docs/superpowers/specs/2026-11-30-wishlist-and-bag-remove-design.md
  // Tap to save, tap again to remove — optimistic, reverted on failure.
  const isWishlisted = (item) => wishlistIds.includes(item.id);
  const toggleWishlist = async (item) => {
    const wasSaved = isWishlisted(item);
    setWishlistErr((e) => ({ ...e, [item.id]: '' }));
    setWishlistIds((ids) => (wasSaved ? ids.filter((id) => id !== item.id) : [...ids, item.id]));
    try {
      const res = wasSaved ? await removeFromWishlistRemote(item.id) : await addToWishlistRemote(item.id);
      if (!res || !res.ok) {
        setWishlistIds((ids) => (wasSaved ? (ids.includes(item.id) ? ids : [...ids, item.id]) : ids.filter((id) => id !== item.id)));
        setWishlistErr((e) => ({ ...e, [item.id]: (res && res.error) || 'Something went wrong — please try again.' }));
      }
    } catch (err) {
      setWishlistIds((ids) => (wasSaved ? (ids.includes(item.id) ? ids : [...ids, item.id]) : ids.filter((id) => id !== item.id)));
      setWishlistErr((e) => ({ ...e, [item.id]: 'Something went wrong — please try again.' }));
    }
  };

  // Design spec: docs/superpowers/specs/2026-12-03-heart-wishlist-and-back-design.md
  // The single card heart now IS the wishlist toggle (toggleWishlist above,
  // unchanged) plus an old-style like on a genuine add — never on a remove,
  // since likes have no backend unlike. The item.likedBy check stops a
  // same-session re-add (remove then add again) from writing a second like.
  const toggleHeart = async (item) => {
    if (pendingHearts.has(item.id)) return;
    const wasSaved = isWishlisted(item);
    setPendingHearts((s) => new Set(s).add(item.id));
    setLikeAnim(item.id);
    setTimeout(() => setLikeAnim(null), 400);
    try {
      await toggleWishlist(item);
      if (!wasSaved && !(Array.isArray(item.likedBy) && item.likedBy.includes(customer.id))) {
        likeItem(customer.id, item.id);
      }
    } finally {
      setPendingHearts((s) => { const next = new Set(s); next.delete(item.id); return next; });
    }
  };

  // Canonical display/chooser order for the five sizes.
  const SIZE_ORDER = ['S', 'M', 'L', 'XL', 'XXL'];

  // Small bag-row label for a line's size.
  const sizeLabel = (size) => {
    if (size === 'FREE') return 'Free size';
    if (size === 'ONE') return 'One size';
    if (size === 'CUSTOM') return 'Custom size';
    if (size === 'NONE') return '';
    return `Size ${size}`;
  };

  // Amendment: docs/superpowers/specs/2026-11-24-sizes-availability-amendment.md —
  // stock numbers are gone; this only checks size AVAILABILITY. CUSTOM is made
  // to measure and never out of stock.
  const isOutOfStock = (item, size) => {
    if (size === 'CUSTOM') return false;
    if (item.size_mode === 'sized') return (item.out_of_stock_sizes || []).includes(size);
    return item.out_of_stock === true;
  };
  // A free-size card that is out of stock is sold out. A sized piece is never
  // sold out at the card level — the chooser shows which individual sizes
  // (and Custom size, when offered) are out.
  const cardSoldOut = (item) => item.size_mode === 'free' && item.out_of_stock === true;

  // "Add to bag" now opens the chooser for one piece instead of adding at once.
  // Amendment: docs/superpowers/specs/2026-11-25-custom-made-and-video-call-notice-amendment.md
  // Default selection for a sized piece: the first in-stock size; else Custom
  // size when the piece is custom made (a Custom-made-only piece with no
  // sizes lands here, opening straight on the measurements form); else the
  // first size, out of stock, leaving "Add to bag" disabled as before.
  const openChooser = (item) => {
    if (cardSoldOut(item)) return;
    const availableSizes = SIZE_ORDER.filter((s) => (item.sizes || []).includes(s));
    const firstInStock = availableSizes.find((s) => !isOutOfStock(item, s));
    const firstSize = item.size_mode !== 'sized'
      ? 'FREE'
      : firstInStock || (item.custom_made ? 'CUSTOM' : availableSizes[0]);
    setChooseSize(firstSize);
    setChooseQty(1);
    // Prefill the custom form from the customer's own measurements only when the
    // page already has real values for them (magic-link customers carry none).
    const m = customer.measurements || {};
    setChooseMeas({
      ...(m.bust ? { bust: m.bust } : {}),
      ...(m.waist ? { waist: m.waist } : {}),
      ...(m.hip ? { hip: m.hip } : {}),
      ...(m.height ? { height: m.height } : {}),
    });
    setChooseErr('');
    setChoosing(item);
  };

  // Turn the chooser form into a bag line. Non-custom lines of the same piece
  // and size merge (capped); every custom line stays on its own.
  const confirmChoose = () => {
    const item = choosing;
    if (!item) return;
    const size = chooseSize;
    if (size === 'CUSTOM') {
      const req = ['bust', 'waist', 'hip', 'shoulder', 'top_length'];
      for (const k of req) {
        const n = Number(chooseMeas[k]);
        if (!(n > 0 && n <= 200)) {
          setChooseErr('Please enter valid measurements (each between 1 and 200).');
          return;
        }
      }
      if ((chooseMeas.notes || '').length > 300) {
        setChooseErr('Please keep notes under 300 characters.');
        return;
      }
    } else if (isOutOfStock(item, size)) {
      setChooseErr('Sorry, this size is out of stock.');
      return;
    }
    const num = (x) => (x === '' || x === undefined || x === null ? undefined : Number(x));
    const measurements = size === 'CUSTOM' ? {
      unit: 'cm',
      bust: num(chooseMeas.bust), waist: num(chooseMeas.waist), hip: num(chooseMeas.hip),
      shoulder: num(chooseMeas.shoulder), top_length: num(chooseMeas.top_length),
      ...(num(chooseMeas.sleeve_length) !== undefined ? { sleeve_length: num(chooseMeas.sleeve_length) } : {}),
      ...(num(chooseMeas.armhole) !== undefined ? { armhole: num(chooseMeas.armhole) } : {}),
      ...(num(chooseMeas.bottom_length) !== undefined ? { bottom_length: num(chooseMeas.bottom_length) } : {}),
      ...(num(chooseMeas.height) !== undefined ? { height: num(chooseMeas.height) } : {}),
      ...((chooseMeas.notes || '').trim() ? { notes: chooseMeas.notes.trim() } : {}),
    } : undefined;
    const qty = Math.max(1, Math.min(chooseQty, 10));

    setCart((c) => {
      if (size !== 'CUSTOM') {
        const ex = c.find((l) => l.pieceId === item.id && l.size === size);
        if (ex) {
          const capped = Math.min(10, ex.qty + qty);
          return c.map((l) => (l === ex ? { ...l, qty: capped } : l));
        }
      }
      return [...c, {
        lineId: `${item.id}-${size}-${Date.now()}`,
        pieceId: item.id, convexId: item.id, title: item.title,
        price: item.price, image_url: item.image_url, size, qty, measurements,
      }];
    });
    // Customer Activity Intelligence (Part 1): fire-and-forget tracking
    // side-effect, sequential but independent of setCart above — never
    // awaited, never gates or rolls back the actual bag add.
    trackCartAdd(customer.id, item.id);
    // Design spec: docs/superpowers/specs/2026-12-03-heart-wishlist-and-back-design.md
    // Adding a saved piece to the bag no longer removes it from the wishlist
    // — the heart stays filled; only the × on the wishlist page removes it.
    setChoosing(null);
  };

  // Change a bag line's quantity, holding it inside 1..10 (amendment 2026-11-24
  // — quantity is no longer stock-capped).
  const setLineQty = (lineId, q) => setCart((c) => c
    .map((l) => (l.lineId !== lineId ? l : { ...l, qty: Math.max(0, Math.min(q, 10)) }))
    .filter((l) => l.qty > 0));

  // Design spec: docs/superpowers/specs/2026-11-30-wishlist-and-bag-remove-design.md
  // Remove a bag line immediately — no confirmation.
  const removeLine = (lineId) => setCart((c) => c.filter((l) => l.lineId !== lineId));

  // Real checkout: send the purchase through Convex (server sources prices).
  // `method` maps to the payment preference the same way as before. On
  // success the bag clears and the existing success screen shows a receipt
  // built from the bag with zero points (no loyalty points on these purchases
  // yet). On failure the bag is kept and the reason is shown inside the
  // checkout panel. Either way we re-hydrate so size availability on the feed is fresh.
  const doCheckout = async (method) => {
    if (placing) return; // double-tap guard
    setPlacing(true);
    setCheckoutErr('');
    const bag = cart;
    const result = await placeOrderRemote({ lines: bag, paymentPreference: method === 'online' ? 'online' : 'offline' });
    setPlacing(false);
    if (lastAuthRef.id && lastAuthRef.token) {
      hydrateCustomerCatalogue(lastAuthRef.id, lastAuthRef.token, handleCatalogueSettled);
    }
    if (!result || !result.ok) {
      // Keep the bag; surface the reason inside the checkout modal. Close the
      // Razorpay sim so that modal is the one on screen.
      setPayOpen(false);
      setCheckoutErr((result && result.error) || 'Something went wrong — please try again.');
      return;
    }
    const sub = bag.reduce((s, l) => s + l.price * l.qty, 0);
    setLastOrder({
      id: String(result.orderId || ''),
      paymentMethod: method,
      finalTotal: sub,
      pointsEarned: 0,
      items: bag.map((l) => ({ catalogueItemId: l.pieceId, title: l.title, price: l.price })),
    });
    setCart([]); setCheckoutOpen(false); setPayOpen(false); setPoints(0); setView('success');
    goldBurst();
  };

  const submitGmb = () => {
    if (gmbStars < 1) return;
    const { bonus } = submitGmbReview(customer.id, gmbStars, gmbText.trim());
    setGmbOpen(false); setGmbStars(0); setGmbText('');
    goldBurst();
    setTimeout(() => alert(`✨ Thank you! Your review is now with our boutique — ${bonus} points on the way once approved.`), 250);
  };
  const submitProductRev = () => {
    if (!reviewing || reviewStars < 1) return;
    const { bonus } = submitProductReview(customer.id, reviewing.id, reviewStars, reviewText.trim());
    setReviewing(null); setReviewStars(0); setReviewText('');
    goldBurst();
    setTimeout(() => alert(`✨ Thank you! Your review is pending approval — ${bonus} points on the way once approved.`), 250);
  };

  const reviewableItems = myOrders.flatMap((o) => o.items || []).filter((i) => !reviewedItemIds.includes(i.catalogueItemId));
  // Design spec: docs/superpowers/specs/2026-11-30-wishlist-and-bag-remove-design.md
  // Map saved ids onto real catalogue pieces, preserving wishlistIds' newest-
  // first order; a deleted/missing piece has no catalogue match and is
  // skipped, so a deleted piece never shows in the wishlist.
  const wishlistItems = wishlistIds.map((id) => catalogue.find((c) => c.id === id)).filter(Boolean);
  const chat = customer.chat || [];

  return (
    <div className="min-h-screen bg-paper">
      {/* Header */}
      <header className="sticky top-0 z-40 bg-white/95 backdrop-blur border-b border-line">
        <div className="max-w-6xl mx-auto px-5 py-3 flex items-center justify-between">
          <img src={BRAND.logo} alt="85 Lansdowne" className="h-9 object-contain" />
          <div className="flex items-center gap-2">
            <button onClick={() => setView(view === 'wishlist' ? 'feed' : 'wishlist')} className="relative btn-outline !py-1.5 !px-3">
              Wishlist {wishlistIds.length > 0 && <span className="absolute -top-1.5 -right-1.5 bg-gold text-white text-[10px] h-5 w-5 flex items-center justify-center">{wishlistIds.length}</span>}
            </button>
            <button onClick={() => setView(view === 'cart' ? 'feed' : 'cart')} className="relative btn-outline !py-1.5 !px-3">
              Bag {cart.length > 0 && <span className="absolute -top-1.5 -right-1.5 bg-gold text-white text-[10px] h-5 w-5 flex items-center justify-center">{cart.reduce((s, i) => s + i.qty, 0)}</span>}
            </button>
            <button onClick={() => setView(view === 'orders' ? 'feed' : 'orders')} className="btn-outline !py-1.5 !px-3">
              Orders
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-5 pb-24">
        {view === 'feed' && (
          <>
            {/* Welcome + gold card */}
            <section className="flex flex-col md:flex-row md:items-end justify-between gap-6 py-10">
              <div>
                <div className="eyebrow mb-2">Your private boutique</div>
                <h1 className="luxe-title text-4xl md:text-5xl">Namaste, {first(customer.name)}</h1>
                <p className="text-steel mt-3 max-w-md text-sm leading-relaxed">
                  Curated pieces from the 85 Lansdowne atelier — reserved for you. Tap ♥ on anything you love.
                </p>
              </div>
              <div className="card bg-ink text-white px-7 py-6 w-full md:w-80 animate-goldPulse">
                <div className="text-[10px] tracking-luxe uppercase text-gold">Membership</div>
                <div className="luxe-title text-4xl mt-1 text-gold">{inrFull(customer.points)}</div>
                <div className="text-[11px] tracking-wide2 uppercase text-white/60 mt-1">active points</div>
                <div className="mt-4 flex items-center justify-between border-t border-white/15 pt-3">
                  <span className="text-[11px] tracking-wide2 uppercase text-white/60">Tier</span>
                  <span className="text-gold text-xs tracking-wide2 uppercase">{tierLabel(customer.tier)}</span>
                </div>
              </div>
            </section>

            {/* Google review banner */}
            <button onClick={() => setGmbOpen(true)} className="card w-full flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-6 py-5 hover:border-gold transition-colors cursor-pointer mb-10">
              <div className="text-left">
                <div className="eyebrow mb-1 text-gold">★ ★ ★ ★ ★ · Google</div>
                <div className="font-medium">Post a feedback on our Google page and earn <span className="text-gold">500 bonus points!</span></div>
              </div>
              <span className="btn-gold !py-2">Write review</span>
            </button>

            {/* Lookbook grid — gated on catalogueState (race-condition fix,
                2026-09-17; upgraded to a real success/failure/empty
                distinction 2026-09-19, see
                docs/superpowers/specs/2026-09-19-lookbook-staleness-permanent-fix-design.md)
                so a like/add-to-bag click can never target a seed-data id
                right before hydrateCustomerCatalogue swaps the real Convex
                catalogue in mid-session, AND so a genuine fetch failure is
                never silently masked by stale/seed data — the customer sees
                an explicit retry prompt instead. Only this grid waits; the
                membership card, Google review banner, and everything else
                above/below render unconditionally once customer resolves. */}
            {catalogueState === 'loading' && (
              <div className="py-16 text-center">
                <div className="eyebrow mb-3">Loading your lookbook…</div>
                <div className="luxe-title text-2xl text-gold animate-pulse">85 Lansdowne</div>
              </div>
            )}
            {catalogueState === 'error' && (
              <div className="py-16 text-center">
                <div className="eyebrow mb-3 text-gold">Couldn't load your lookbook right now</div>
                <p className="text-sm text-steel mb-5">Please check your connection and try again.</p>
                <button onClick={retryCatalogueHydration} className="btn-ink">Tap to retry</button>
              </div>
            )}
            {catalogueState === 'empty' && (
              <div className="py-16 text-center">
                <div className="eyebrow mb-3">No pieces added yet</div>
                <p className="text-sm text-steel">Your boutique is curating your lookbook — check back soon.</p>
              </div>
            )}
            {catalogueState === 'ready' && (
              <div className="grid grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-10">
                {catalogue.map((item) => (
                  <article key={item.id} className="animate-fadeUp group">
                    <div className="relative bg-mist overflow-hidden border border-line">
                      <ProductGallery piece={item} className="aspect-[3/4] w-full object-cover transition-transform duration-500 group-hover:scale-105" />
                      {/* Design spec: docs/superpowers/specs/2026-12-03-heart-wishlist-and-back-design.md */}
                      <button
                        onClick={() => toggleHeart(item)}
                        disabled={pendingHearts.has(item.id)}
                        className={cls('absolute top-3 right-3 h-9 w-9 bg-white/90 border border-line flex items-center justify-center text-lg transition-transform cursor-pointer hover:scale-110 disabled:opacity-60 disabled:cursor-default disabled:hover:scale-100', likeAnim === item.id && 'animate-pop')}
                        aria-label="Like"
                        aria-pressed={isWishlisted(item)}
                      >
                        <span className="text-gold">
                          <svg width="16" height="16" viewBox="0 0 24 24" fill={isWishlisted(item) ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78Z" />
                          </svg>
                        </span>
                      </button>
                      {item.likes > 0 && <div className="absolute bottom-3 left-3 bg-white/90 border border-line px-2 py-0.5 text-[10px] tracking-wide2 uppercase text-steel">{item.likes} loved</div>}
                    </div>
                    <div className="pt-4">
                      <div className="eyebrow text-[9px] mb-1">85 Lansdowne Atelier</div>
                      <h3 className="luxe-title text-lg leading-snug">{item.title}</h3>
                      <div className="flex items-center justify-between mt-2">
                        <span className="text-sm font-medium">{inr(item.price)}</span>
                        <button onClick={() => openChooser(item)} disabled={cardSoldOut(item)} className="btn-outline !py-1.5 !px-3 text-[9px] disabled:opacity-40">{cardSoldOut(item) ? 'Out of stock' : 'Add to bag'}</button>
                      </div>
                      <a href={waLink(item)} target="_blank" rel="noreferrer" className="btn-ghost w-full mt-3 !py-2 text-[9px] border-gold/50 text-gold hover:border-gold">
                        Inquire via WhatsApp ✆
                      </a>
                      <button type="button" onClick={() => bookVideoCall(item)} className="btn-ghost w-full mt-3 !py-2 text-[9px] border-gold/50 text-gold hover:border-gold">
                        {videoCallSending[item.id] ? 'Sending…' : 'Book a video call'}
                      </button>
                      {videoCallMsg[item.id] && <div className="text-xs text-steel mt-2">{videoCallMsg[item.id]}</div>}
                      {!videoCallMsg[item.id] && recentVideoCallIds.includes(item.id) && (
                        <div className="text-xs text-steel mt-2">You've already requested a video call for this piece. Our stylist will WhatsApp you shortly.</div>
                      )}
                      {videoCallErr[item.id] && <div className="text-xs text-gold font-medium mt-2">{videoCallErr[item.id]}</div>}
                      {wishlistErr[item.id] && <div className="text-xs text-gold font-medium mt-2">{wishlistErr[item.id]}</div>}
                    </div>
                  </article>
                ))}
              </div>
            )}

            {/* Product review block */}
            <section className="mt-16">
              <div className="eyebrow mb-1">Earn more points</div>
              <h2 className="luxe-title text-2xl mb-5">Review your past pieces</h2>
              {reviewableItems.length === 0 ? (
                <p className="text-sm text-steel">No pending product reviews — thank you! 🖤</p>
              ) : (
                <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
                  {reviewableItems.map((i, idx) => (
                    <div key={`${i.catalogueItemId}-${idx}`} className="card p-4 flex items-center gap-4">
                      <img src={catalogue.find((c) => c.id === i.catalogueItemId)?.image_url || ''} className="h-16 w-14 object-cover border border-line" alt="" />
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-medium truncate">{i.title}</div>
                        <div className="text-xs text-steel mt-1">{inr(i.price)}</div>
                        <button onClick={() => { setReviewing({ id: i.catalogueItemId, title: i.title }); setReviewStars(0); setReviewText(''); }} className="btn-outline !py-1 !px-3 text-[9px] mt-2">
                          Write review
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Chat history from boutique */}
            {chat.length > 0 && (
              <section className="mt-16 border-t border-line pt-10">
                <div className="eyebrow mb-1">From our atelier</div>
                <h2 className="luxe-title text-2xl mb-5">Messages from 85 Lansdowne</h2>
                <div className="space-y-3 max-w-2xl">
                  {chat.slice(0, 6).map((m) => (
                    <div key={m.id} className="bg-mist border border-line px-4 py-3 text-sm">
                      <div className="flex justify-between mb-1"><span className="text-gold text-[10px] tracking-wide2 uppercase">{m.from}</span><span className="text-steel text-xs">{new Date(m.ts).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}</span></div>
                      {m.text}
                    </div>
                  ))}
                </div>
              </section>
            )}
          </>
        )}

        {view === 'cart' && (
          <section className="py-10">
            <button type="button" onClick={() => setView('feed')} className="mb-4 inline-flex items-center gap-1 text-[11px] uppercase tracking-wide2 text-steel hover:text-gold transition-colors">← Back</button>
            <h1 className="luxe-title text-3xl mb-6">Your bag</h1>
            {cart.length === 0 ? (
              <div className="border border-dashed border-line py-16 text-center text-steel">
                <div className="text-3xl mb-2">🛍</div>Your bag is empty.
                <button onClick={() => setView('feed')} className="btn-ink mt-5">Return to lookbook</button>
              </div>
            ) : (
              <>
                <div className="space-y-3">
                  {cart.map((i) => (
                    <div key={i.lineId} className="card p-4 flex items-center gap-4">
                      <img src={i.image_url} alt="" className="h-20 w-16 object-cover border border-line" />
                      <div className="flex-1 min-w-0">
                        <div className="font-medium truncate">{i.title}</div>
                        {sizeLabel(i.size) && <div className="text-sm text-steel mt-1">{sizeLabel(i.size)}</div>}
                        <div className="text-sm text-steel mt-1">{inr(i.price)} × {i.qty}</div>
                      </div>
                      <div className="flex items-center gap-2">
                        <button onClick={() => setLineQty(i.lineId, i.qty - 1)} className="btn-ghost !px-3 !py-1">−</button>
                        <span className="w-6 text-center">{i.qty}</span>
                        <button onClick={() => setLineQty(i.lineId, i.qty + 1)} className="btn-ghost !px-3 !py-1">+</button>
                      </div>
                      <div className="w-24 text-right font-medium">{inr(i.price * i.qty)}</div>
                      <button onClick={() => removeLine(i.lineId)} className="text-steel hover:text-ink text-xl" aria-label="Remove">×</button>
                    </div>
                  ))}
                </div>
                <div className="flex items-center justify-between mt-6 max-w-md ml-auto">
                  <span className="eyebrow">Subtotal</span>
                  <span className="luxe-title text-2xl">{inr(subtotal)}</span>
                </div>
                <div className="flex justify-end mt-4 gap-3">
                  <button onClick={() => setView('feed')} className="btn-ghost">Continue shopping</button>
                  <button onClick={() => { setPoints(0); setPayMethod('online'); setCheckoutErr(''); setCheckoutOpen(true); }} className="btn-ink">Checkout</button>
                </div>
              </>
            )}
          </section>
        )}

        {view === 'wishlist' && (
          <section className="py-10">
            <button type="button" onClick={() => setView('feed')} className="mb-4 inline-flex items-center gap-1 text-[11px] uppercase tracking-wide2 text-steel hover:text-gold transition-colors">← Back</button>
            <h1 className="luxe-title text-3xl mb-6">Your wishlist</h1>
            {wishlistItems.length === 0 ? (
              <div className="border border-dashed border-line py-16 text-center text-steel">
                Your wishlist is empty.
                <div className="mt-5">
                  <button onClick={() => setView('feed')} className="btn-ghost">Continue shopping</button>
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                {wishlistItems.map((item) => (
                  <div key={item.id} className="card p-4 flex items-center gap-4">
                    <img src={item.image_url} alt="" className="h-20 w-16 object-cover border border-line" />
                    <div className="flex-1 min-w-0">
                      <div className="font-medium truncate">{item.title}</div>
                      <div className="text-sm text-steel mt-1">{inr(item.price)}</div>
                    </div>
                    <button onClick={() => openChooser(item)} disabled={cardSoldOut(item)} className="btn-outline !py-1.5 !px-3 text-[9px] disabled:opacity-40">{cardSoldOut(item) ? 'Out of stock' : 'Add to bag'}</button>
                    <button
                      onClick={() => { setWishlistIds((ids) => ids.filter((id) => id !== item.id)); removeFromWishlistRemote(item.id); }}
                      className="text-steel hover:text-ink text-xl"
                      aria-label="Remove"
                    >×</button>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {view === 'orders' && (
          <section className="py-10">
            <button type="button" onClick={() => setView('feed')} className="mb-4 inline-flex items-center gap-1 text-[11px] uppercase tracking-wide2 text-steel hover:text-gold transition-colors">← Back</button>
            <h1 className="luxe-title text-3xl mb-6">My Orders</h1>
            {ordersLoading && !ordersLoaded && <div className="text-sm text-steel">Loading…</div>}
            {!ordersLoading && ordersLoaded && lookbookOrders.length === 0 && (
              <div className="border border-dashed border-line py-16 text-center text-steel">
                No orders yet.
                <div className="mt-5">
                  <button onClick={() => setView('feed')} className="btn-ghost">Continue shopping</button>
                </div>
              </div>
            )}
            {ordersLoaded && lookbookOrders.length > 0 && (
              <div className="space-y-4">
                {lookbookOrders.map((order) => {
                  const cancelled = order.status === 'cancelled';
                  return (
                    <div key={order._id} className="card p-4">
                      <div className="flex items-center justify-between mb-3">
                        <span className="text-sm text-steel">{fmtDate(order.created_at)}</span>
                        <span className={cls('text-xs uppercase tracking-wide2', cancelled ? 'text-steel' : 'text-gold')}>
                          {cancelled ? 'Cancelled' : 'Placed'}
                        </span>
                      </div>
                      <div className="space-y-3">
                        {order.items.map((line, i) => {
                          const label = sizeLabel(line.size);
                          const currentIdx = ALTERATION_STATUSES.indexOf(line.alteration_status || 'requested');
                          return (
                            <div key={i} className="border-t border-line pt-3 first:border-0 first:pt-0">
                              <div className="font-medium">{line.title}</div>
                              <div className="text-sm text-steel mt-0.5">
                                {label ? `${label} · ` : ''}Qty {line.qty} · {inr(line.price_paise / 100)}
                              </div>
                              {line.size === 'CUSTOM' && !cancelled && (
                                <div className="flex items-start mt-3">
                                  {ALTERATION_STATUSES.map((s, idx) => {
                                    const done = idx <= currentIdx;
                                    // A later (grey) step never shows a date, even if the
                                    // merchant previously moved status forward through it and
                                    // then back (e.g. Done -> In process leaves a stale "done"
                                    // history entry). "Requested" with no history entry yet
                                    // falls back to the order's own created_at.
                                    const dateMs = done
                                      ? (latestHistoryDateForStep(line.alteration_history, s) ?? (idx === 0 ? order.created_at : null))
                                      : null;
                                    return (
                                      <div key={s} className="flex-1 flex flex-col items-center text-center">
                                        <div className="flex items-center w-full">
                                          {idx > 0 && <div className={cls('flex-1 h-px', idx <= currentIdx ? 'bg-gold' : 'bg-line')} />}
                                          <div className={cls('h-2.5 w-2.5 rounded-full shrink-0', done ? 'bg-gold' : 'bg-line')} />
                                          {idx < ALTERATION_STATUSES.length - 1 && <div className={cls('flex-1 h-px', idx < currentIdx ? 'bg-gold' : 'bg-line')} />}
                                        </div>
                                        <div className={cls('text-[9px] mt-1 leading-tight', done ? 'text-ink' : 'text-steel')}>
                                          {ALTERATION_STATUS_LABELS[s]}
                                        </div>
                                        {dateMs && <div className="text-[8px] text-steel leading-tight">{fmtDate(dateMs)}</div>}
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                              {line.size === 'CUSTOM' && line.alteration_note && (
                                <div className="text-xs text-steel mt-2 italic">Note from 85 Lansdowne: {line.alteration_note}</div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {view === 'success' && lastOrder && (
          <section className="py-16 max-w-lg mx-auto text-center">
            <div className="text-5xl mb-4">✨</div>
            <div className="eyebrow mb-2">85 Lansdowne · Order confirmed</div>
            <h1 className="luxe-title text-3xl mb-3">{lastOrder.paymentMethod === 'online' ? 'Payment successful' : 'Reserved in store'}</h1>
            <p className="text-steel text-sm mb-6">Final total <span className="text-ink font-medium">{inr(lastOrder.finalTotal)}</span>{lastOrder.pointsEarned > 0 && <> · You earned <span className="text-gold font-medium">+{lastOrder.pointsEarned}</span> points.</>}</p>
            <div className="card px-6 py-5 text-left text-sm">
              {lastOrder.items.map((i, idx) => (
                <div key={`${i.catalogueItemId}-${idx}`} className="flex justify-between py-2 border-b border-line last:border-0"><span>{i.title}</span><span>{inr(i.price)}</span></div>
              ))}
            </div>
            {lastOrder.paymentMethod === 'online' && <p className="text-xs text-steel mt-4">Razorpay · Order ID {lastOrder.id.slice(0, 8).toUpperCase()}</p>}
            <button onClick={() => { setView('feed'); }} className="btn-ink mt-8">Back to lookbook</button>
          </section>
        )}
      </main>

      {/* Checkout modal */}
      {checkoutOpen && (
        <div className="fixed inset-0 z-50 flex items-start justify-center bg-ink/30 p-4 overflow-y-auto" onClick={() => setCheckoutOpen(false)}>
          <div className="card bg-white w-full max-w-md my-6 animate-fadeUp" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between border-b border-line px-6 py-4">
              <h3 className="luxe-title text-lg">Checkout</h3>
              <button onClick={() => setCheckoutOpen(false)} className="text-steel hover:text-ink text-xl">×</button>
            </div>
            <div className="p-6 space-y-5">
              <div className="flex justify-between text-sm border-b border-line pb-3"><span className="text-steel">Subtotal</span><span>{inr(subtotal)}</span></div>
              <div className="flex justify-between text-sm font-medium"><span>Final total</span><span className="luxe-title text-xl">{inr(subtotal)}</span></div>
              <div className="space-y-2">
                <button onClick={() => setPayMethod('online')} className={cls('w-full border px-4 py-3 text-left text-sm', payMethod === 'online' ? 'border-ink bg-mist' : 'border-line hover:border-ink')}>
                  <div className="font-medium">Pay Online <span className="text-[9px] tracking-wide2 uppercase text-steel">· Razorpay</span></div>
                  <div className="text-xs text-steel mt-0.5">Cards · UPI · NetBanking</div>
                </button>
                <button onClick={() => setPayMethod('offline')} className={cls('w-full border px-4 py-3 text-left text-sm', payMethod === 'offline' ? 'border-ink bg-mist' : 'border-line hover:border-ink')}>
                  <div className="font-medium">Pay Offline & Reserve in Store</div>
                  <div className="text-xs text-steel mt-0.5">Cash / card swipe at the boutique</div>
                </button>
              </div>
              {checkoutErr && <div className="text-xs text-gold font-medium">{checkoutErr}</div>}
              <button
                onClick={() => (payMethod === 'online' ? setPayOpen(true) : doCheckout('offline'))}
                className="btn-ink w-full disabled:opacity-40"
                disabled={placing}
              >
                {payMethod === 'online' ? `Pay ${inr(subtotal)} online` : (placing ? 'Placing your order…' : `Reserve & pay at store`)}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Size & quantity chooser (Customer purchases, Step 3) */}
      {choosing && (
        <div className="fixed inset-0 z-50 flex items-start justify-center bg-ink/30 p-4 overflow-y-auto" onClick={() => setChoosing(null)}>
          <div className="card bg-white w-full max-w-md my-6 animate-fadeUp" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between border-b border-line px-6 py-4">
              <h3 className="luxe-title text-lg">{choosing.title}</h3>
              <button onClick={() => setChoosing(null)} className="text-steel hover:text-ink text-xl">×</button>
            </div>
            <div className="p-6 space-y-5">
              {choosing.size_mode === 'free' && (
                <div className="text-sm text-steel mt-1">Free size</div>
              )}
              {choosing.size_mode === 'sized' && (choosing.sizes || []).length > 0 && (
                <div>
                  <div className="label">Choose size</div>
                  <div className="flex gap-2 flex-wrap">
                    {SIZE_ORDER.filter((s) => (choosing.sizes || []).includes(s)).map((s) => (
                      <button key={s} onClick={() => { setChooseSize(s); setChooseQty(1); setChooseErr(''); }} className={cls('px-3 py-1.5 border text-[11px] tracking-wide2 uppercase transition-colors', chooseSize === s ? 'border-gold bg-gold-soft/40 text-ink' : 'border-line text-steel hover:border-gold')}>
                        {s}
                      </button>
                    ))}
                    {choosing.custom_made && (
                      <button onClick={() => { setChooseSize('CUSTOM'); setChooseQty(1); setChooseErr(''); }} className={cls('px-3 py-1.5 border text-[11px] tracking-wide2 uppercase transition-colors', chooseSize === 'CUSTOM' ? 'border-gold bg-gold-soft/40 text-ink' : 'border-line text-steel hover:border-gold')}>
                        Custom size
                      </button>
                    )}
                  </div>
                  {isOutOfStock(choosing, chooseSize) && <div className="text-xs text-steel mt-2">Out of stock</div>}
                </div>
              )}
              {chooseSize === 'CUSTOM' ? (
                <div className="grid sm:grid-cols-2 gap-3">
                  <div><label className="label">Bust (cm)</label><input className="input" type="number" value={chooseMeas.bust || ''} onChange={(e) => setChooseMeas({ ...chooseMeas, bust: e.target.value })} /></div>
                  <div><label className="label">Waist (cm)</label><input className="input" type="number" value={chooseMeas.waist || ''} onChange={(e) => setChooseMeas({ ...chooseMeas, waist: e.target.value })} /></div>
                  <div><label className="label">Hip (cm)</label><input className="input" type="number" value={chooseMeas.hip || ''} onChange={(e) => setChooseMeas({ ...chooseMeas, hip: e.target.value })} /></div>
                  <div><label className="label">Shoulder (cm)</label><input className="input" type="number" value={chooseMeas.shoulder || ''} onChange={(e) => setChooseMeas({ ...chooseMeas, shoulder: e.target.value })} /></div>
                  <div><label className="label">Length (cm)</label><input className="input" type="number" value={chooseMeas.top_length || ''} onChange={(e) => setChooseMeas({ ...chooseMeas, top_length: e.target.value })} /></div>
                  <div><label className="label">Sleeve length (cm)</label><input className="input" type="number" value={chooseMeas.sleeve_length || ''} onChange={(e) => setChooseMeas({ ...chooseMeas, sleeve_length: e.target.value })} /></div>
                  <div><label className="label">Armhole (cm)</label><input className="input" type="number" value={chooseMeas.armhole || ''} onChange={(e) => setChooseMeas({ ...chooseMeas, armhole: e.target.value })} /></div>
                  <div><label className="label">Bottom length (cm)</label><input className="input" type="number" value={chooseMeas.bottom_length || ''} onChange={(e) => setChooseMeas({ ...chooseMeas, bottom_length: e.target.value })} /></div>
                  <div><label className="label">Height (cm)</label><input className="input" type="number" value={chooseMeas.height || ''} onChange={(e) => setChooseMeas({ ...chooseMeas, height: e.target.value })} /></div>
                  <div className="sm:col-span-2"><label className="label">Notes</label><input className="input" value={chooseMeas.notes || ''} maxLength={300} onChange={(e) => setChooseMeas({ ...chooseMeas, notes: e.target.value })} /></div>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <button onClick={() => setChooseQty(Math.max(1, chooseQty - 1))} className="btn-ghost !px-3 !py-1">−</button>
                  <span className="w-6 text-center">{chooseQty}</span>
                  <button onClick={() => setChooseQty(Math.min(10, chooseQty + 1))} className="btn-ghost !px-3 !py-1">+</button>
                </div>
              )}
              {chooseErr && <div className="text-xs text-gold font-medium">{chooseErr}</div>}
              <button onClick={confirmChoose} disabled={chooseSize !== 'CUSTOM' && isOutOfStock(choosing, chooseSize)} className="btn-ink w-full disabled:opacity-40">Add to bag</button>
            </div>
          </div>
        </div>
      )}

      {/* Simulated Razorpay modal */}
      {payOpen && (
        <div className="fixed inset-0 z-[60] flex items-start justify-center bg-ink/40 p-4 overflow-y-auto" onClick={() => !paying && setPayOpen(false)}>
          <div className="w-full max-w-sm my-8 bg-white animate-fadeUp" onClick={(e) => e.stopPropagation()}>
            <div className="bg-[#3395FF] text-white px-5 py-4 flex items-center justify-between">
              <div className="flex items-center gap-2"><span className="text-lg">🔵</span><span className="font-medium tracking-wide">Razorpay</span></div>
              <span className="text-xs opacity-80">Trusted checkout</span>
            </div>
            <div className="p-5">
              <div className="flex justify-between items-center border-b border-line pb-4 mb-4">
                <div><div className="text-[10px] tracking-wide2 uppercase text-steel">85 Lansdowne</div><div className="font-medium text-sm">LoyaltyOS Order</div></div>
                <div className="luxe-title text-xl">{inr(finalTotal)}</div>
              </div>
              <div className="text-[10px] tracking-wide2 uppercase text-steel mb-2">Pay using</div>
              <div className="flex gap-2 mb-4">
                {['Card', 'UPI', 'NetBanking', 'Wallet'].map((m, i) => (
                  <span key={m} className={cls('flex-1 border py-2 text-center text-xs', i === 0 ? 'border-ink bg-mist font-medium' : 'border-line text-steel')}>{m}</span>
                ))}
              </div>
              <label className="label">Card number</label>
              <input className="input mb-3" placeholder="4242 4242 4242 4242" readOnly />
              <div className="grid grid-cols-2 gap-3 mb-4">
                <div><label className="label">Expiry</label><input className="input" placeholder="MM / YY" readOnly /></div>
                <div><label className="label">CVV</label><input className="input" placeholder="•••" readOnly /></div>
              </div>
              <button onClick={() => { setPaying(true); setTimeout(() => { setPaying(false); doCheckout('online'); }, 1400); }} className="btn-ink w-full" disabled={paying}>
                {paying ? 'Processing payment…' : `Pay ${inr(finalTotal)}`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Google review modal */}
      {gmbOpen && (
        <div className="fixed inset-0 z-50 flex items-start justify-center bg-ink/30 p-4 overflow-y-auto" onClick={() => setGmbOpen(false)}>
          <div className="card bg-white w-full max-w-md my-6 animate-fadeUp" onClick={(e) => e.stopPropagation()}>
            <div className="border-b border-line px-6 py-4 flex items-center gap-3">
              <div className="h-9 w-9 rounded-full bg-[#F4B400] flex items-center justify-center text-white font-bold">G</div>
              <div><div className="font-medium text-sm">Google Business Review</div><div className="text-xs text-steel">85 Lansdowne · Kolkata</div></div>
              <button onClick={() => setGmbOpen(false)} className="ml-auto text-steel hover:text-ink text-xl">×</button>
            </div>
            <div className="p-6">
              <div className="eyebrow mb-3">How was your experience?</div>
              <Stars value={gmbStars} onChange={setGmbStars} size={30} />
              <textarea className="input mt-4 min-h-[110px]" placeholder="Share your experience at 85 Lansdowne…" value={gmbText} onChange={(e) => setGmbText(e.target.value)} />
              <div className="flex items-center justify-between mt-4">
                <span className="text-xs text-gold font-medium">+500 points on submit</span>
                <button onClick={submitGmb} className="btn-gold" disabled={gmbStars < 1}>Submit to Google</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Product review modal */}
      {reviewing && (
        <div className="fixed inset-0 z-50 flex items-start justify-center bg-ink/30 p-4 overflow-y-auto" onClick={() => setReviewing(null)}>
          <div className="card bg-white w-full max-w-md my-6 animate-fadeUp" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between border-b border-line px-6 py-4">
              <h3 className="luxe-title text-lg">Review · {reviewing.title}</h3>
              <button onClick={() => setReviewing(null)} className="text-steel hover:text-ink text-xl">×</button>
            </div>
            <div className="p-6">
              <div className="eyebrow mb-3">Your rating</div>
              <Stars value={reviewStars} onChange={setReviewStars} size={26} />
              <textarea className="input mt-4 min-h-[100px]" placeholder="How does it fit? The fabric, the drape…" value={reviewText} onChange={(e) => setReviewText(e.target.value)} />
              <div className="flex items-center justify-between mt-4">
                <span className="text-xs text-gold font-medium">+150 points on submit</span>
                <button onClick={submitProductRev} className="btn-gold" disabled={reviewStars < 1}>Submit review</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

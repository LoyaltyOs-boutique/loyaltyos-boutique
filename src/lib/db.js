// In-browser persistence layer — mirrors the full relational schema (users, orders,
// pointsLedger, reviews, campaigns, tickets, events). Swappable for a real
// Express + Prisma backend later via the same function surface.
//
// AUTH BRIDGE (Step 3.5): secure auth delegates to Convex (convex/auth.ts).
// The UI (Login.jsx, App.jsx, merchant guards) calls these functions
// SYNCHRONOUSLY, so we keep the same names/signatures and return the local
// patient-era user object for rendering; the real bcrypt verification and the
// 256-bit session token live on the Convex backend (pleasant-cobra-560).
// Password is NEVER compared locally or stored in localStorage — the local
// user object serves as the session cache, and the Convex users row is updated
// with session_token/session_expiry when the browser is online.
import { buildSeed } from '../data/seed.js';
// Convex backend bridge (Step 3.5): one shared ConvexReactClient is created here
// lazily (and reused by the ConvexProvider in main.jsx) so auth functions can
// hit the live backend (pleasant-cobra-560) while the UI stays synchronous.
import { ConvexReactClient } from 'convex/react';
import { api } from '../../convex/_generated/api.js';
import { chunk } from './csvImport.js';

const KEY = 'loyaltyos85_v2';
const SEED_VERSION = 2;
let state = null;
let listeners = new Set();

function now() { return new Date().toISOString(); }
const uid = (p) => (p || 'x') + '_' + Math.random().toString(36).slice(2, 9);

function load() {
  if (state) return state;
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      // Re-seed if the stored shape is missing data or from an older build.
      if (parsed && parsed.meta && parsed.meta.version === SEED_VERSION && Array.isArray(parsed.events)) {
        state = parsed;
        return state;
      }
    }
  } catch (e) { /* corrupted → reseed */ }
  state = buildSeed();
  persist();
  return state;
}
function persist() { localStorage.setItem(KEY, JSON.stringify(state)); }
function emit() { persist(); listeners.forEach((l) => l()); }

export function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
export function getData() { return load(); }
export function resetDemo() { localStorage.removeItem(KEY); state = buildSeed(); emit(); }

const pushEvent = (userId, type, text) => {
  state.events.unshift({ id: uid('e'), userId, type, text, ts: now() });
  state.events = state.events.slice(0, 200);
};

/* ---------- Auth ---------- */
// One shared Convex client. main.jsx calls setConvexClient() with the same
// instance it wraps in <ConvexProvider>; if that hasn't happened yet (or when
// running without the provider), we lazily create our own from VITE_CONVEX_URL.
let sharedConvex = null;
let sharedUrl = '';
export function setConvexClient(client, url) { sharedConvex = client; sharedUrl = url || ''; }
function getConvex() {
  if (sharedConvex) return sharedConvex;
  const url = sharedUrl || (typeof import.meta !== 'undefined' && import.meta.env?.VITE_CONVEX_URL) || '';
  if (!url) return null;
  try { sharedConvex = new ConvexReactClient(url); } catch { sharedConvex = null; }
  return sharedConvex;
}

/** Returns the merchant from the local seed/search cache — NEVER compares password locally. */
function localMerchantByEmail(email) {
  const e = String(email || '').toLowerCase();
  return state.users.find((x) => x.role === 'merchant' && String(x.email || '').toLowerCase() === e) || null;
}

export function merchantLogin(email, password) {
  const u = localMerchantByEmail(email);
  // Security: wrong credentials MUST fail. Email not found or password mismatch
  // → return null so Login.jsx shows "Incorrect email or password." (demo seed
  // stores plaintext password_hash; real bcrypt compare happens server-side
  // once Convex auth is fully wired).
  if (!u) return null;
  if (u.password_hash !== password) return null;
  // Bridge to Convex WITHOUT awaiting: the UI contract is synchronous and we
  // must not change component behavior. When online, the real bcrypt check runs
  // server-side and the users row gets session_token/session_expiry — so the
  // dashboard Data -> users table now reflects the login.
  const client = getConvex();
  if (u && client) {
    try {
      client
        .mutation(api.auth.merchantLogin, { email, password })
        .then((res) => {
          if (res && res.token) {
            // Store the 256-bit Convex-issued token against the LOCAL user id so
            // the synchronous UI guards keep working.
            saveMerchantSession(u.id, res.token);
            const sIdx = state.users.findIndex((x) => x.id === u.id);
            if (sIdx >= 0) {
              // Merchant Session Lock bugfix (Task 1, step 9.5): stamp the REAL
              // Convex `_id` (res.user.id — same string-projected field
              // mergeConvexCustomer already keys off via cvx.id for customers)
              // onto the local row as `convexId`. Without this, convexUserId()
              // (used by merchantSessionArgs() for every locked call) has
              // nothing to resolve and silently sends the literal local seed
              // id ('owner') as `userId` to every merchant-only Convex function
              // — which fails v.id("users") validation and gets swallowed by
              // each bridge's .catch(), so the UI silently stays on stale
              // localStorage/seed data forever. Mirrors mergeConvexCustomer's
              // `convexId: cvx.id` precedent exactly.
              state.users[sIdx] = {
                ...state.users[sIdx],
                convexId: res.user?.id || state.users[sIdx].convexId,
                session_token: res.token,
                session_expiry: res.expiresAt,
              };
              persist();
            }
            // Centralized hydration trigger (Task 1, step 9.8): this is the
            // single moment a fresh login's real Convex session becomes
            // available — BEFORE any particular page has had a chance to
            // mount. Hydrate-on-page-mount was previously patched
            // individually into Dashboard.jsx/Catalogue.jsx/Customers.jsx
            // (224e328, aa7fe14), but the same gap kept resurfacing
            // page-by-page (Templates.jsx, PointsLedger.jsx, Campaigns.jsx,
            // Onboarding.jsx). Firing hydrateCustomers/hydrateCatalogue/
            // hydrateReviews HERE instead closes the whole bug class at its
            // source: every page — current and any future one — gets real
            // data as soon as login actually succeeds, with no per-page
            // useEffect required. Each hydrate function self-guards via its
            // own `xHydrating` flag, so this is safe to call alongside any
            // pre-existing per-page hydrate calls (no double-fetch races).
            // hydrateSettings() is intentionally NOT called here — its
            // underlying query is public and already unconditionally safe
            // without a session.
            hydrateCustomers();
            hydrateCatalogue();
            hydrateReviews();
          }
        })
        .catch(() => { /* offline — keep local demo flow */ });
    } catch { /* same */ }
  } else if (u) {
    // No Convex client available: issue a local random token so the demo still
    // logs in, but NEVER the plaintext password.
    saveMerchantSession(u.id);
  }
  return u;
}

/**
 * One-Device Login Lock (design spec 2026-09-28, decision 8, amendments 15,
 * 20, 24). The NEW async login path used ONLY by Login.jsx. Unlike the
 * synchronous merchantLogin above (kept byte-identical, still used nowhere on
 * the submit path once Login.jsx is updated), this AWAITS the Convex result
 * and returns a discriminated status so the caller navigates only after the
 * server confirms — no optimistic local-only login (amendment 20).
 *
 * Returns exactly one of:
 *   { status: 'ok', user }       — Convex returned { user, token, expiresAt }
 *   { status: 'invalid' }        — Convex returned null (no such merchant / wrong password)
 *   { status: 'locked' }         — Convex returned { locked: true } (another device is live)
 *   { status: 'unreachable' }    — no client, or the call threw/rejected
 *
 * Same-device recognition (amendment 24): passes the browser's current token
 * as currentToken when one exists, so a merchant re-signing-in from their own
 * live session is not refused by their own lock. The token is never logged.
 */
export async function merchantLoginAsync(email, password) {
  const client = getConvex();
  if (!client) return { status: 'unreachable' };

  // Include currentToken ONLY when it is a non-empty string, mirroring this
  // file's optional-arg convention (e.g. `...(channel ? { channel } : {})`).
  const currentToken = getMerchantSession()?.token;
  let res;
  try {
    res = await client.mutation(api.auth.merchantLogin, {
      email,
      password,
      ...(currentToken ? { currentToken } : {}),
    });
  } catch {
    return { status: 'unreachable' };
  }

  // { locked: true } is a truthy object — check it BEFORE any generic
  // truthiness test, or a refusal would be misread as a success.
  if (res && res.locked === true) return { status: 'locked' };
  if (!res || !res.token) return { status: 'invalid' };

  // Success: reconcile the Convex result to the LOCAL row by EMAIL (Appendix
  // B(d) — the real Convex _id does not equal the local seed id). If no local
  // row exists for that email, treat as unreachable and save nothing.
  const localRow = localMerchantByEmail(email);
  if (!localRow) return { status: 'unreachable' };

  // Reproduce every success-path side effect of merchantLogin's .then()
  // (Appendix A.2): persist the Convex token, stamp convexId/session fields on
  // the local row, then hydrate every merchant dataset.
  saveMerchantSession(localRow.id, res.token);
  const sIdx = state.users.findIndex((x) => x.id === localRow.id);
  if (sIdx >= 0) {
    state.users[sIdx] = {
      ...state.users[sIdx],
      convexId: res.user?.id || state.users[sIdx].convexId,
      session_token: res.token,
      session_expiry: res.expiresAt,
    };
    persist();
  }
  hydrateCustomers();
  hydrateCatalogue();
  hydrateReviews();
  return { status: 'ok', user: localRow };
}

/**
 * One-Device Login Lock (design spec 2026-09-28, decisions 7 + 9). Sends one
 * liveness heartbeat for the merchant shell. Reuses merchantSessionArgs() —
 * the SAME helper every locked call uses — so a logged-out caller yields null
 * and we skip the call. Returns:
 *   'skipped'  — no real Convex id yet (still a local seed id, never hydrated)
 *   'ok'       — heartbeat accepted
 *   'rejected' — server rejected the session (stale/rotated token) → caller may log out
 *   'error'    — anything else, incl. a transient network blip → caller must NOT log out
 */
export async function sendMerchantHeartbeat() {
  const client = getConvex();
  const args = merchantSessionArgs();
  if (!client || !args) return 'skipped';
  // No real Convex id yet (userId still the local seed value like 'owner'):
  // the backend's v.id("users") would reject it, so there is nothing to beat.
  const local = state.users.find((x) => x.id === getMerchantSession()?.id);
  if (!local || !local.convexId) return 'skipped';
  try {
    await client.mutation(api.auth.merchantHeartbeat, args);
    return 'ok';
  } catch (err) {
    return isSessionRejectedError(err) ? 'rejected' : 'error';
  }
}

/**
 * One-Device Login Lock (design spec 2026-09-28, decision 10). Best-effort
 * server-side logout — MUST NEVER THROW so signOut always completes locally.
 * Returns immediately (no Convex call) when there is no real Convex id or no
 * token; otherwise fires merchantLogout inside a try/catch and swallows any
 * failure.
 */
export async function merchantLogoutRemote() {
  const client = getConvex();
  const session = getMerchantSession();
  const token = session?.token;
  const local = state.users.find((x) => x.id === session?.id);
  const userId = local?.convexId;
  if (!client || !token || !userId) return;
  try {
    await client.mutation(api.auth.merchantLogout, { userId, token });
  } catch { /* best-effort — local logout already proceeds regardless */ }
}

export function merchantByEmail(email) {
  return localMerchantByEmail(email);
}
export function validateLookbook(id, token) {
  const u = state.users.find((x) => x.role === 'customer' && x.id === id && x.magic_token === token);
  if (!u) return null;

  // PRD §3.2 — Enforce 180-day expiry locally if the creation timestamp is known.
  // Missing timestamp preserves current behavior (token match only) for seed users.
  if (u.magic_token_created_at) {
    const expired = Date.now() > u.magic_token_created_at + 180 * 86400000;
    if (expired) return null;
  }

  return { ...u };
}
export function customerById(id) { return state.users.find((x) => x.id === id); }

/* ---------- Auth → Convex bridges (PRD §3.1/§3.2) ---------- */
/**
 * Issue/rotate a customer's magic link on Convex (PRD §3.2). Async — UI not yet wired.
 * Merchant Session Lock (Task 1, Step 9): switched from the deprecated
 * api.auth.generateMagicToken alias to api.auth.generateMagicTokenSelf — the
 * PUBLIC variant with byte-identical behavior (see convex/auth.ts's
 * deprecation comment on generateMagicToken). No session args needed here;
 * this bridge's own signature/callers are unaffected.
 */
export function generateMagicToken(mobile, baseUrl) {
  const client = getConvex();
  if (!client) return Promise.resolve(null);
  return client.mutation(api.auth.generateMagicTokenSelf, { mobile, baseUrl }).catch(() => null);
}
/** Validate a customer magic link against Convex (180-day expiry, PRD §3.2). Async. */
export function validateMagicToken(id, token, now) {
  const client = getConvex();
  if (!client) return Promise.resolve(null);
  return client.query(api.auth.validateMagicToken, { id, token, now }).catch(() => null);
}
/** Request a merchant password reset — real recovery email via Convex action (Step 3.7, PRD §3.1). Async. */
export function forgotPassword(email, baseUrl) {
  const client = getConvex();
  if (!client) return Promise.resolve({ ok: true });
  // forgotPassword is an ACTION (not a mutation) → invoke with client.action.
  // Always resolves {ok:true} for anti-enumeration; errors are logged for dev visibility.
  return client.action(api.auth.forgotPassword, { email, baseUrl }).catch((err) => {
    console.error('[forgotPassword] Convex action failed:', err);
    return { ok: true };
  });
}

/* ---------- Customer CRM → Convex bridge (Step 4.5, PRD Module 1) ---------- */
// Contract parity: function names mirror convex/customers.ts (Step 4) so the
// frontend surface stays identical. The components (Customers.jsx, Dashboard.jsx)
// call customers()/getData()/derivedMetrics()/addStaffNote SYNCHRONOUSLY, so we
// mirror the merchantLogin bridge pattern (Step 3.5): localStorage is the initial
// render, and a background hydrate merges live Convex rows into state and emits —
// the UI then re-renders with real backend data (e.g. Priya Sharma on
// pleasant-cobra-560) WITHOUT any component edits.
let crmHydrating = false;

// Convex store note/measurement/date shapes differ slightly from local ones.
const noteToLocal = (n) => ({
  id: n.id || uid('n'),
  text: n.text,
  ts: n.date ? new Date(n.date).toISOString() : now(),
  by: n.author || 'Owner',
});

// Map a Convex merchant customer row into the local user shape. For brand-new
// Convex-only customers we fabricate the local-only fields (magic_token, chat…)
// so every existing component feature (magic links, ledger, tags) keeps working.
function toLocalCustomer(c) {
  return {
    id: c.id, convexId: c.id, _isConvex: true,
    email: c.email ?? null,
    mobile: c.mobile ?? '',
    whatsapp: waDigits(c.mobile),
    name: c.name,
    points: c.points ?? 0,
    tier: c.tier ?? 'silver',
    birthday: c.birthday ?? null,
    anniversary: c.anniversary ?? null,
    custom_tags: c.custom_tags ?? [],
    whatsapp_consent: c.whatsapp_consent,
    measurements: c.measurements ?? {},
    staff_notes: (c.staff_notes || []).map(noteToLocal),
    password_hash: null,
    magic_token: c.magic_token ?? null,
    magic_token_created_at: c.magic_token_created_at ?? null,
    chat: [], location: null,
    role: 'customer',
  };
}

// Merge a single Convex customer sheet into state.users (idempotent). Matches by
// convexId → mobile → name so a re-hydrate refreshes instead of duplicating.
// Preserves the local id/magic_token/chat for UI features while stamping
// convexId so mutations always target the real Convex doc.
function mergeConvexCustomer(cvx, silent = false) {
  if (!cvx || !cvx.id) return false;
  const local = toLocalCustomer(cvx);
  const idx = state.users.findIndex((u) =>
    (u.convexId && u.convexId === cvx.id) ||
    (u.mobile && cvx.mobile && waDigits(u.mobile) === waDigits(cvx.mobile)) ||
    (u.name && cvx.name && String(u.name).trim().toLowerCase() === String(cvx.name).trim().toLowerCase())
  );
  if (idx >= 0) {
    const prev = state.users[idx];
    // PRD §3.2 — Careful merge: preserve existing local magic_token and its
    // timestamp if Convex projection has them; otherwise keep local values.
    // Never overwrite with null/undefined from Convex.
    state.users[idx] = {
      ...prev,
      ...local,
      id: prev.id,
      convexId: cvx.id,
      password_hash: prev.password_hash,
      magic_token: local.magic_token ?? prev.magic_token,
      magic_token_created_at: local.magic_token_created_at ?? prev.magic_token_created_at,
      whatsapp: prev.whatsapp || local.whatsapp,
      chat: prev.chat || [],
      location: prev.location,
    };
  } else {
    state.users.push(local);
  }
  if (!silent) emit();
  return true;
}

// Background hydrate (Step 4.5): pull the full customer list from Convex and
// merge it into the local state. Components keep their synchronous contract —
// initial render = localStorage seed, then emit() swaps in live Convex data.
export function hydrateCustomers() {
  if (crmHydrating) return;
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return;
  crmHydrating = true;
  client.query(api.customers.getCustomers, session)
    .then((rows) => {
      crmHydrating = false;
      if (!Array.isArray(rows)) return;
      let changed = false;
      for (const c of rows) changed = mergeConvexCustomer(c, true) || changed;
      if (changed) emit();
    })
    .catch(() => { crmHydrating = false; /* offline — stay on localStorage seed */ });
}
// Re-hydrate when a customer spreadsheet mutation succeeds so the list reflects
// the backend immediately. Returns the Convex sheet doc for chaining callers.
function refreshFromConvexSheet(doc) {
  mergeConvexCustomer(doc);
  return doc;
}

/**
 * Scaling Fix 1 frontend wiring (docs/superpowers/specs/2026-09-03-scaling-fixes-pre-ai-design.md):
 * server-side cursor pagination for the Customers.jsx default "all clients,
 * A-Z" view, via getCustomersPaginated (convex/customers.ts) instead of
 * hydrateCustomers()'s full unpaginated pull.
 *
 * Convex's .paginate() is cursor-based, not offset/page-number based — there
 * is no "give me page 3 directly" call, only "give me the page that follows
 * THIS cursor". Customers.jsx's Prev/Next footer never jumps to an arbitrary
 * page though, so a small forward-only cursor cache is enough: cursors[i] is
 * the cursor that PRODUCES page i (cursors[0] is always null — Convex's
 * "start from the beginning" cursor), filled in lazily as the merchant pages
 * forward for the first time. Paging Prev never needs a network call — the
 * cursor for a previously-visited page index is already cached.
 *
 * This cache is a separate, ephemeral, UI-driven module singleton — NOT part
 * of the persisted `state` object (unlike state.users) — a page reload always
 * starts back at page 0, same as the existing `page` useState in Customers.jsx
 * already resets on remount.
 */
// Shared page size for the paginated Customers.jsx default view. Kept EQUAL to
// `const PAGE = 6` in src/pages/merchant/Customers.jsx:22 — the two must stay in
// sync (they page the same cursor cache). Defined here (an allowed data-layer
// file) rather than imported from the protected page so hydrateAllMerchantData()
// can warm page 0 without editing Customers.jsx.
const CUSTOMERS_PAGE_SIZE = 6;

const paginatedCustomers = {
  cursors: [null], // cursors[i] = the Convex cursor that fetches page i; index 0 always starts fresh
  rowsByPage: new Map(), // pageIndex -> merchant-shaped customer rows (already run through toLocalCustomer via mergeConvexCustomer)
  isDoneByPage: new Map(), // pageIndex -> true once that page's fetch reports isDone (no further pages exist)
  fetchingPage: null, // pageIndex currently in flight, or null — guards duplicate concurrent fetches
};

/**
 * Fetch one page (0-indexed) of the A-Z customer list from Convex and merge
 * the rows into shared state, same background-hydrate + emit() pattern as
 * hydrateCustomers() above. Components read the result via
 * customersPage(pageIndex) below, which stays synchronous like every other
 * getter in this file — this function only fires the fetch and updates the
 * cache; re-render happens through the normal subscribe()/emit() flow.
 *
 * Self-guards against overlapping concurrent calls (e.g. the merchant
 * clicking Next twice fast) via `fetchingPage` — a second call for a
 * DIFFERENT page while one is in flight still queues normally since each
 * call only checks/sets its own page's fetch state below.
 */
export function hydrateCustomersPage(pageIndex, pageSize) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return;
  // Already have this page cached — nothing to fetch (Prev after a prior Next
  // reads straight from cache, no network round-trip).
  if (paginatedCustomers.rowsByPage.has(pageIndex)) return;
  // The cursor that produces this page isn't known yet (merchant jumped ahead
  // of a page that hasn't loaded) — cannot fetch out of sequence with a pure
  // forward cursor cache; Customers.jsx only ever asks for page-1-past-the-
  // furthest-loaded-so-far via Next, so this should not normally trigger.
  if (paginatedCustomers.cursors[pageIndex] === undefined) return;
  if (paginatedCustomers.fetchingPage === pageIndex) return;

  paginatedCustomers.fetchingPage = pageIndex;
  client.query(api.customers.getCustomersPaginated, {
    paginationOpts: { numItems: pageSize, cursor: paginatedCustomers.cursors[pageIndex] },
    ...session,
  })
    .then((result) => {
      paginatedCustomers.fetchingPage = null;
      if (!result || !Array.isArray(result.page)) return;
      // Merge each row into the shared state.users array (silent — one emit
      // at the end) so every other reader of customers()/state.users stays in
      // sync, exactly like hydrateCustomers()'s full-list merge above.
      for (const c of result.page) mergeConvexCustomer(c, true);
      paginatedCustomers.rowsByPage.set(pageIndex, result.page.map((c) => c.id));
      paginatedCustomers.isDoneByPage.set(pageIndex, result.isDone);
      if (!result.isDone) paginatedCustomers.cursors[pageIndex + 1] = result.continueCursor;
      emit();
    })
    .catch(() => { paginatedCustomers.fetchingPage = null; /* offline — page stays unloaded, caller keeps showing nothing new */ });
}

/**
 * Synchronous reader for one cached paginated page — mirrors customers()'s
 * synchronous contract. Returns { rows, isDone, loaded } where `rows` are the
 * full local customer objects (looked up live from state.users by id, so
 * edits made elsewhere — e.g. the profile modal's Save — are reflected
 * immediately without needing to re-fetch this page), `isDone` is whether
 * this is the last page (Convex's isDone flag, undefined = not yet known),
 * and `loaded` is false until hydrateCustomersPage(pageIndex, …) resolves at
 * least once for this index.
 */
export function customersPage(pageIndex) {
  const ids = paginatedCustomers.rowsByPage.get(pageIndex);
  if (!ids) return { rows: [], isDone: paginatedCustomers.isDoneByPage.get(pageIndex), loaded: false };
  const byId = new Map(state.users.map((u) => [u.id, u]));
  return {
    rows: ids.map((id) => byId.get(id)).filter(Boolean),
    isDone: paginatedCustomers.isDoneByPage.get(pageIndex),
    loaded: true,
  };
}

/**
 * Reset the paginated-page cache back to page 0 — called by Customers.jsx
 * whenever it switches INTO the default paginated view (mount, or coming
 * back from a search/filter that was using the full unpaginated list). The
 * cursor chain is only valid for a fixed page size and a stable underlying
 * A-Z ordering; starting over is simplest and matches the page-reset-to-0
 * behavior already required at every mode switch.
 */
export function resetCustomersPageCache() {
  paginatedCustomers.cursors = [null];
  paginatedCustomers.rowsByPage.clear();
  paginatedCustomers.isDoneByPage.clear();
  paginatedCustomers.fetchingPage = null;
}

/**
 * Shared, session-warmed cache for the two dropdown bridges that fetch fresh
 * per call into component-local useState and read no other shared state
 * (Templates.jsx's getCustomers(), Campaigns.jsx's getLookbooksForSelector()).
 *
 * Root cause of the reload/new-tab "empty dropdown" bug: those two pages' mount
 * effects run BEFORE the persisted session is resolvable, so their one-shot
 * fetch returns [] and never retries. hydrateAllMerchantData() (fired from
 * Shell.jsx once a valid session exists) populates this cache; the two bridges
 * below then return the warmed array instead of a cold []. Falls back to a
 * fresh fetch whenever the cache is still empty, so behavior is unchanged when
 * the warm-up hasn't run yet (e.g. direct call before Shell mounts).
 */
const selectorCache = {
  customers: null, // last successful getCustomers() result (array) or null = not yet warmed
  lookbooksSelector: null, // last successful getLookbooksForSelector() result (array) or null
};

/** Full customer list from Convex (async). Falls back to [] when offline/error/no session. */
export function getCustomers() {
  if (Array.isArray(selectorCache.customers)) return Promise.resolve(selectorCache.customers);
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve([]);
  return client.query(api.customers.getCustomers, session)
    .then((rows) => {
      if (Array.isArray(rows)) selectorCache.customers = rows;
      return Array.isArray(rows) ? rows : [];
    })
    .catch(() => []);
}

/** Full customer profile by Convex id (async). Falls back to null when offline/error/no session. */
export function getCustomerById(id) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve(null);
  return client.query(api.customers.getCustomerById, { id, ...session }).catch(() => null);
}

// Resolve the Convex `Id<"users">` for a UI-facing userId → keeps mutations valid
// for both hydrated Convex rows (convexId) and plain seed ids (passthrough).
const convexUserId = (userId) => {
  const u = state.users.find((x) => x.id === userId);
  return (u && u.convexId) || userId;
};

/**
 * Merchant Session Lock (Task 1, Step 9) — resolve the merchant's Convex
 * userId + session token for every now-locked backend call.
 *
 * getMerchantSession() (see bottom of this file) returns { id, token } where
 * `id` is the LOCAL user id used by the synchronous UI guards — NOT
 * necessarily the real Convex `_id` the backend's v.id("users") validator
 * expects. Reuses the existing convexUserId() mapper (same one
 * updateMeasurements/updateCustomTags/etc. already use) so a hydrated
 * merchant row's convexId is sent, falling back to passthrough when the
 * session id already IS the Convex id (matches convexUserId's own contract).
 *
 * Returns null when there is no session (never logged in, or the local
 * session cache was cleared) — every call site below must check for this
 * and fail the SAME WAY that file's existing offline/error convention does
 * (Promise.resolve([]) / Promise.resolve(null) / Promise.reject(...)), so a
 * logged-out caller looks identical to an offline one and never throws an
 * unhandled error into a component.
 */
function merchantSessionArgs() {
  const session = getMerchantSession();
  if (!session || !session.token) return null;
  return { userId: convexUserId(session.id), token: session.token };
}

// Design spec: docs/superpowers/specs/2026-09-25-lookbook-delete-design.md
// decision 8 — copied verbatim from Customers.jsx's isSessionRejected (kept
// byte-identical there, unchanged) so Lookbook Manager can detect the same
// stale/rotated-token rejection without importing a page component.
const SESSION_REJECTED_MESSAGES = ['Invalid session', 'Session expired', 'Not authenticated', 'Not authorized'];
function isSessionRejectedError(err) {
  const text = (typeof err?.data === 'string' ? err.data : '') || err?.message || '';
  return SESSION_REJECTED_MESSAGES.some((m) => text.includes(m));
}

/**
 * Turn any thrown/rejected error from a Lookbook Manager call into short,
 * clean text safe to show a merchant — never the raw Convex wrapper text.
 * Design spec: docs/superpowers/specs/2026-09-25-lookbook-delete-design.md
 * decision 8. Session-rejection case first (own fixed copy, no sign-out
 * here — the caller decides); otherwise prefers the ConvexError payload
 * (err.data), then a cleaned err.message with Convex's wrapper prefixes,
 * request-id/caller trailer, and stack lines stripped — same idea as
 * onboardCustomerRemote's catch handler above, extended to also strip the
 * "Server Error" / request-id / call-site trailer text that handler skips.
 */
export function friendlyError(err) {
  if (isSessionRejectedError(err)) {
    return 'Your session has ended because this account signed in somewhere else. Please sign out and sign in again.';
  }
  if (typeof err?.data === 'string' && err.data.length > 0) {
    return err.data;
  }
  const cleaned = String(err?.message || '')
    .replace(/^\[CONVEX[^\]]*\]\s*/, '')
    .replace(/\[Request ID:[^\]]*\]\s*/gi, '')
    .replace(/Server Error\s*/i, '')
    .replace(/(Uncaught ConvexError:\s*)+/gi, '')
    .replace(/\s+at\s+\S+\s*\([^)]*\)[\s\S]*$/i, '')
    .replace(/\s*Called by client.*$/is, '')
    .trim();
  return cleaned || 'Something went wrong — please try again.';
}

/**
 * Patch a customer's body-fit measurements on Convex (async).
 * Merchant Session Lock (Task 1, Step 9): convex/customers.ts's updateMeasurements
 * now reserves the arg name `userId` for the authenticated MERCHANT (session),
 * so the customer being patched must be sent as `customerId` instead — the
 * function signature/local param name here is UNCHANGED for callers.
 */
export function updateMeasurements(userId, measurements) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve(null);
  return client.mutation(api.customers.updateMeasurements, { customerId: convexUserId(userId), measurements, ...session })
    .then((updated) => (updated ? refreshFromConvexSheet(updated) : updated))
    .catch(() => null);
}

/**
 * Replace a customer's custom tags on Convex (async).
 * Same customerId rename as updateMeasurements above — `userId` in the
 * Convex args is now the merchant session's id, not the target customer's.
 */
export function updateCustomTags(userId, tags) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve(null);
  return client.mutation(api.customers.updateCustomTags, { customerId: convexUserId(userId), tags, ...session })
    .then((updated) => (updated ? refreshFromConvexSheet(updated) : updated))
    .catch(() => null);
}

/**
 * Update customer profile on Convex (async).
 * Same customerId rename as updateMeasurements/updateCustomTags above.
 */
export function updateCustomerProfile(userId, patch) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve(null);
  return client.mutation(api.customers.updateCustomerProfile, { customerId: convexUserId(userId), ...patch, ...session })
    .then((updated) => (updated ? refreshFromConvexSheet(updated) : updated))
    .catch(() => null);
}

/** Delight Queue — customers with a birthday within the next `days` days (async). */
export function getUpcomingBirthdays(days) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve([]);
  return client.query(api.customers.getUpcomingBirthdays, { days, ...session }).catch(() => []);
}

/** Delight Queue — customers with an anniversary within the next `days` days (async). */
export function getUpcomingAnniversaries(days) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve([]);
  return client.query(api.customers.getUpcomingAnniversaries, { days, ...session }).catch(() => []);
}

/**
 * Fetch a customer's current pending AI-generated WhatsApp draft for one
 * occasion (birthday/anniversary), if the daily drafts cron has already
 * produced one for today's occasion_date — see convex/customers.ts's
 * getDraftForCustomer (requireMerchantSession-gated, read-path-only).
 * Best-effort preview lookup, same resolve-to-null-on-any-failure shape as
 * getUpcomingBirthdays/getUpcomingAnniversaries above (never throws into the
 * caller) — a missing/failed draft lookup must fall back to the existing
 * fixed-text preview, not surface as an error.
 * occasionDate must be the raw "M-D" string (e.g. "8-27"), matching the
 * customer.birthday/customer.anniversary field convention already used by
 * recordMessageAction's callers — not the human-readable parseMD() display format.
 */
export function fetchCustomerDraft(customerId, occasion, occasionDate) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session || !occasionDate) return Promise.resolve(null);
  return client.query(api.customers.getDraftForCustomer, {
    customerId: convexUserId(customerId),
    occasion,
    occasionDate,
    ...session,
  }).catch(() => null);
}

/**
 * On-demand AI WhatsApp draft generation, WITH server-side caching (async).
 * MERCHANT-ONLY. See convex/ai.ts's generateMessageDraftPublic — the first
 * call for a given (customerId, occasion, occasionDate) tuple triggers one
 * real Gemini call and caches the result into the SAME ai_message_drafts
 * table the old nightly cron wrote to; every subsequent call for that exact
 * tuple returns the cached row instantly with zero Gemini calls. This fixes
 * the real gap in fetchCustomerDraft above (a read-only lookup of whatever
 * the nightly cron already produced): a customer created/updated AFTER the
 * cron already ran would never get a draft until the next night — this call
 * generates one immediately instead.
 *
 * occasionDate must be the raw "M-D" string (e.g. "8-27"), same convention
 * fetchCustomerDraft/recordMessageAction already use — not the
 * human-readable parseMD() display format.
 *
 * ERROR-HANDLING SHAPE — resolves to null on ANY failure (network error,
 * missing session, Gemini failure, etc.), deliberately matching
 * fetchCustomerDraft's resolve-to-null shape above rather than propagating a
 * real error like sendWhatsAppTemplateMessage does. Reasoning: unlike a send
 * action (where a swallowed error would hide a real failed WhatsApp send from
 * the merchant), this call only ever feeds the ApprovalModal's PREVIEW text —
 * the modal already has a well-established, always-correct fallback (today's
 * fixed-template text) for exactly this "no AI draft available" case. Every
 * other AI-drafting path in this codebase (fetchCustomerDraft here,
 * generateEventDraftRemote below) already resolves to null on failure for
 * the same reason — staying consistent with that established fail-gracefully
 * posture is more valuable here than surfacing a raw error the modal has no
 * specific UI for anyway.
 */
export async function generateMessageDraftRemote(customerId, customerName, tier, occasion, occasionDate, forceRegenerate = false) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session || !occasionDate) return null;
  try {
    return await client.action(api.ai.generateMessageDraftPublic, {
      customerId: convexUserId(customerId),
      customerName,
      tier,
      occasion,
      occasionDate,
      // Default false keeps every existing caller (e.g. Customers.jsx's
      // ApprovalModal) cache-first and behaviorally unchanged. Templates.jsx's
      // Regenerate control passes true to force a fresh, cache-overwriting draft.
      forceRegenerate,
      ...session,
    });
  } catch {
    return null;
  }
}

/**
 * generateMessageDraftManualRemote — 2026-09-14 bridge for Templates.jsx's
 * MANUAL customer-entry path (a typed-in name with no users row, so no
 * customerId/tier/occasionDate). Forwards to api.ai.generateMessageDraftManual,
 * which runs a live, uncached Gemini call each time (tier hardcoded "silver"
 * server-side). EXACT same fail-gracefully shape as generateMessageDraftRemote
 * above: resolves null on missing client/session or any thrown error, so the
 * caller falls back to the static template text — never throws.
 */
export async function generateMessageDraftManualRemote(customerName, occasion) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return null;
  try {
    return await client.action(api.ai.generateMessageDraftManual, {
      customerName,
      occasion,
      ...session,
    });
  } catch {
    return null;
  }
}

/**
 * generateCombinedMessageDraftRemote — 2026-09-18 bridge for the
 * Combined-Occasion AI Draft feature (docs/superpowers/specs/2026-09-18-combined-occasion-ai-draft-design.md).
 * Mirrors generateMessageDraftRemote's exact shape/error-handling above —
 * resolves to null on ANY failure (missing client/session, or a thrown
 * error), NEVER throws, so the caller (Customers.jsx's ApprovalModal
 * combined path) can fall back to its own fixed combined-template text. No
 * occasion/occasionDate args — see convex/ai.ts's generateCombinedMessageDraftPublic
 * doc comment for why this call is always live/uncached.
 */
export async function generateCombinedMessageDraftRemote(customerId, customerName, tier) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return null;
  try {
    return await client.action(api.ai.generateCombinedMessageDraftPublic, {
      customerName,
      tier,
      ...session,
    });
  } catch {
    return null;
  }
}

/**
 * generateActivitySummaryRemote — 2026-09-09 addition, bridge for on-demand
 * per-customer AI activity-summary generation (24h server-side cache) —
 * triggered from Shell.jsx's NotificationBell when the merchant clicks a
 * "weekly activity" bell notification. EXACT same bridge shape as
 * generateMessageDraftRemote above (resolve-to-null on ANY failure — offline,
 * missing session, or a genuine Gemini failure — never throws, since this
 * only ever feeds a popup with an established "no summary yet" fallback, not
 * a user-initiated send action that needs a surfaced error).
 */
export async function generateActivitySummaryRemote(customerId, customerName, tier) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return null;
  try {
    return await client.action(api.ai.generateActivitySummaryPublic, {
      customerId: convexUserId(customerId),
      customerName,
      tier,
      ...session,
    });
  } catch {
    return null;
  }
}

/**
 * Record an admin decision (Approve & Send → "sent", Cancel → "cancelled")
 * for one customer's birthday/anniversary occasion on a specific occasion_date
 * ("M-D" string, e.g. "8-27") — see docs/superpowers/specs/2026-08-26-message-action-tracking-design.md.
 * Same PROPAGATE-real-errors bridge pattern as sendWhatsAppTemplateMessage
 * above (no try/catch-and-swallow) — Customers.jsx needs to see the real
 * idempotency-rejection error (duplicate decision for the same tuple) to
 * show an inline message instead of silently doing nothing. Merchant Session
 * Lock (Task 1, Step 9): no `userId`/`customer_id` collision on this function
 * (Convex arg is `customer_id`, not `customerId`/`userId`), so no rename needed
 * — only the session args are added.
 */
export function recordMessageAction(customer_id, occasion, occasion_date, action, channel) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client) return Promise.reject(new Error('Offline — Convex is not connected.'));
  if (!session) return Promise.reject(new Error('Not logged in — please sign in again.'));
  return client.mutation(api.customers.recordMessageAction, {
    customer_id: convexUserId(customer_id),
    occasion,
    occasion_date,
    action,
    ...(channel ? { channel } : {}),
    ...session,
  }).then((result) => {
    // 2026-09-22 additive fix (Send All design spec, point 7): the individual
    // Approve & Send / Cancel flow never showed up in Recent Activity before
    // — this is the ONLY change to this function, a local-activity pushEvent
    // call after the mutation already resolved successfully. Does not alter
    // the resolved value, does not touch error handling above.
    const customer = customerById(customer_id);
    if (customer) {
      const actionLabel = action === 'sent' ? 'wish sent' : action === 'link_opened' ? 'wish opened in WhatsApp' : action === 'cancelled' ? 'wish cancelled' : action;
      pushEvent(customer.id, 'message_action', `${customer.name}'s ${occasion} ${actionLabel}`);
      emit();
    }
    return result;
  });
}

/**
 * Design spec: docs/superpowers/specs/2026-08-27-points-ledger-phase-b1-design.md
 *
 * Award (or deduct) points to a customer via the durable Convex awardPoints
 * mutation (convex/customers.ts) — replaces the local-only adjustPoints
 * function used by the Points Tool tab, which lost its changes on refresh
 * because it never reached Convex. Same PROPAGATE-real-errors bridge pattern
 * as recordMessageAction above (no try/catch-and-swallow) — PointsTool needs
 * to see the real rejection (e.g. offline, customer not found) to show an
 * inline message instead of silently doing nothing.
 *
 * awardPoints's Convex response is just the new numeric balance (not a full
 * customer doc), so — unlike updateMeasurements/updateCustomTags/
 * updateCustomerProfile above — refreshFromConvexSheet can't be used
 * directly here. Instead, on success, re-pull the full customer list via
 * hydrateCustomers() (same background-refresh mechanism used elsewhere) so
 * the balance shown in the UI reflects the real, persisted Convex value.
 */
export function awardPoints(customer_id, delta, reason_type, note) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client) return Promise.reject(new Error('Offline — Convex is not connected.'));
  if (!session) return Promise.reject(new Error('Not logged in — please sign in again.'));
  return client.mutation(api.customers.awardPoints, {
    customer_id: convexUserId(customer_id),
    delta,
    reason_type,
    ...(note ? { note } : {}),
    ...session,
  }).then((resulting_balance) => {
    hydrateCustomers();
    // Activity Ledger fix (2026-09-02): a manual award/deduction writes a
    // real row to Convex's points_ledger table, but customerLedger() only
    // reads the local state.pointsLedger array — re-pull this customer's
    // history immediately so the Ledger tab shows the new row without
    // needing a manual refresh (same background-refresh idea as
    // hydrateCustomers() above, scoped to just this one customer).
    hydratePointsHistory(customer_id);
    return resulting_balance;
  });
}

/**
 * Build Step 4 — three merchant bridges over convex/orderRequests.ts. Same
 * PROPAGATE-real-errors pattern as recordMessageAction/awardPoints above:
 * reject "Not logged in" with no session so the caller can show the real text
 * through friendlyError. The merchant functions take the session as top-level
 * userId/token args, so the merchantSessionArgs() result is spread straight in.
 */
export function fetchOrderRequestsByDate({ fromMs, toMs, cursor, numItems }) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client) return Promise.reject(new Error('Offline — Convex is not connected.'));
  if (!session) return Promise.reject(new Error('Not logged in — please sign in again.'));
  return client.query(api.orderRequests.getOrderRequestsByDate, {
    fromMs,
    toMs,
    paginationOpts: { numItems, cursor: cursor ?? null },
    ...session,
  });
}

export function searchOrderRequestsRemote(query) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client) return Promise.reject(new Error('Offline — Convex is not connected.'));
  if (!session) return Promise.reject(new Error('Not logged in — please sign in again.'));
  return client.query(api.orderRequests.searchOrderRequests, { query, ...session });
}

export function cancelOrderRequestRemote(orderId) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client) return Promise.reject(new Error('Offline — Convex is not connected.'));
  if (!session) return Promise.reject(new Error('Not logged in — please sign in again.'));
  return client.mutation(api.orderRequests.cancelOrderRequest, { orderId, ...session });
}

/**
 * Design spec: docs/superpowers/specs/2026-12-01-alteration-tracking-design.md
 * Shared label map for the 4 alteration statuses — used by the merchant
 * Orders page and the customer My Orders view so the wording stays in sync.
 */
export const ALTERATION_STATUS_LABELS = {
  requested: 'Requested',
  accepted: 'Accepted',
  in_process: 'In process',
  done: 'Done',
};

/**
 * Design spec: docs/superpowers/specs/2026-12-01-alteration-tracking-design.md
 * MERCHANT-ONLY. Updates the alteration status/remark of one CUSTOM line
 * inside an order (lineIndex into that order's items array). Same
 * PROPAGATE-real-errors shape as cancelOrderRequestRemote directly above —
 * returns the backend { ok, error } result, rejects on no session/offline.
 */
export function updateAlterationStatusRemote({ orderId, lineIndex, status, note }) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client) return Promise.reject(new Error('Offline — Convex is not connected.'));
  if (!session) return Promise.reject(new Error('Not logged in — please sign in again.'));
  return client.mutation(api.orderRequests.updateAlterationStatus, { orderId, lineIndex, status, note, ...session });
}

/**
 * Design spec: docs/superpowers/specs/2026-12-01-alteration-tracking-design.md
 * Fetch this customer's latest 50 orders, newest first (async). Magic-link
 * gated, same session shape as placeOrderRemote above. Resolves to [] on any
 * failure (no client, no session, or a thrown query) — this is a passive
 * display read, never something the customer needs an error for (same
 * posture as fetchMyWishlist).
 */
export function fetchMyOrdersRemote() {
  const client = getConvex();
  const session = getCustomerSession();
  if (!client || !session) return Promise.resolve([]);
  return client.query(api.orderRequests.getMyOrderRequests, {
    id: session.id,
    token: session.token,
  }).catch(() => []);
}

/**
 * Design spec: docs/superpowers/specs/2026-11-25-video-consultations-design.md
 * Three merchant bridges over convex/videoCalls.ts, written exactly like the
 * matching order-requests bridges directly above (same session handling,
 * same error style).
 */
export function fetchVideoCallRequestsByDate({ fromMs, toMs, cursor, numItems }) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client) return Promise.reject(new Error('Offline — Convex is not connected.'));
  if (!session) return Promise.reject(new Error('Not logged in — please sign in again.'));
  return client.query(api.videoCalls.getVideoCallRequestsByDate, {
    fromMs,
    toMs,
    paginationOpts: { numItems, cursor: cursor ?? null },
    ...session,
  });
}

export function searchVideoCallRequestsRemote(query) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client) return Promise.reject(new Error('Offline — Convex is not connected.'));
  if (!session) return Promise.reject(new Error('Not logged in — please sign in again.'));
  return client.query(api.videoCalls.searchVideoCallRequests, { query, ...session });
}

export function markVideoCallContactedRemote(requestId) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client) return Promise.reject(new Error('Offline — Convex is not connected.'));
  if (!session) return Promise.reject(new Error('Not logged in — please sign in again.'));
  return client.mutation(api.videoCalls.markVideoCallContacted, { requestId, ...session });
}

/**
 * Activity Ledger fix (2026-09-02) — getPointsHistory bridge + hydrate.
 *
 * Root cause: convex/customers.ts's awardPoints mutation writes every manual
 * points transaction to a durable points_ledger table, but NO query ever
 * read that table back out — customerLedger() (below) only ever saw
 * state.pointsLedger, a local array that awardPoints never touches (it's
 * populated only by optimistic local flows like the review-bonus push in
 * submitGmbReview/submitProductReview and the old local-only adjustPoints).
 * So manual awards were durable in the database but never appeared in the UI.
 *
 * Fix: convex/customers.ts now exposes getPointsHistory (merchant-only,
 * requireMerchantSession-gated, same pattern as every other locked query in
 * that file). This bridge fetches it and MERGES the rows into
 * state.pointsLedger (idempotent — matched by id, so re-hydrating never
 * duplicates a row), the same array customerLedger() already reads for its
 * 'points' kind rows — so the existing render logic in Customers.jsx's
 * Ledger component needs zero changes.
 *
 * Called per-customer (not globally like hydrateReviews) because points
 * history is scoped to whichever customer's Ledger tab is open — see the
 * Ledger component's useEffect in Customers.jsx.
 */
const pointsHistoryHydrating = new Set(); // customer ids currently in flight — avoid duplicate concurrent fetches
export function hydratePointsHistory(userId) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session || !userId) return;
  if (pointsHistoryHydrating.has(userId)) return;
  pointsHistoryHydrating.add(userId);
  client.query(api.customers.getPointsHistory, { customer_id: convexUserId(userId), ...session })
    .then((rows) => {
      pointsHistoryHydrating.delete(userId);
      if (!Array.isArray(rows)) return;
      let changed = false;
      for (const r of rows) {
        const idx = state.pointsLedger.findIndex((l) => l.id === r.id);
        if (idx >= 0) {
          if (JSON.stringify(state.pointsLedger[idx]) !== JSON.stringify(r)) {
            state.pointsLedger[idx] = r;
            changed = true;
          }
        } else {
          state.pointsLedger.push(r);
          changed = true;
        }
      }
      if (changed) emit();
    })
    .catch(() => { pointsHistoryHydrating.delete(userId); /* offline — stay on whatever local rows exist */ });
}

/**
 * Task 1, Step 9.9 — bulk CSV customer import bridge.
 *
 * Onboarding.jsx's CSV bulk-import previously called
 * `convex.mutation(api.customers.bulkCreateCustomers, ...)` DIRECTLY via
 * useConvex(), bypassing this file entirely. That call site was never wired
 * with Merchant Session Lock args, so every real attempt threw
 * ArgumentValidationError once Step 2 locked bulkCreateCustomers behind
 * requireMerchantSession(userId, token) — silently swallowed by a bare
 * `finally` with no `catch` in the component, leaving the merchant with no
 * error message and a reset button.
 *
 * 2026-09-23 CSV bulk onboarding design — the backend now accepts at most
 * 100 rows per call, so this bridge splits `rows` into chunks of 100 and
 * calls the mutation SEQUENTIALLY (never in parallel), aggregating
 * created/reactivated/skipped across every chunk. The "offline" and "not
 * logged in" checks still happen up front, before any network call. If a
 * chunk throws, hydrateCustomers() still runs (so the CRM reflects whatever
 * WAS created before the failure) and the function resolves — it does NOT
 * reject — with { ok: false, error, partial }, so the caller can show the
 * partial-progress message from the design spec ("N customers were already
 * created — importing the same file again is safe"). On full success it
 * resolves { ok: true, ...aggregatedResults }.
 */
export function bulkCreateCustomers(rows) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client) return Promise.reject(new Error('Offline — Convex is not connected.'));
  if (!session) return Promise.reject(new Error('Not logged in — please sign in again.'));

  const chunks = chunk(rows, 100);
  const created = [];
  const reactivated = [];
  const skipped = [];

  const runChunks = async () => {
    for (const part of chunks) {
      let res;
      try {
        res = await client.mutation(api.customers.bulkCreateCustomers, { rows: part, ...session });
      } catch (err) {
        hydrateCustomers();
        // Any rows saved before this failure make the warmed selection list stale.
        if (created.length > 0 || reactivated.length > 0) selectorCache.customers = null;
        return {
          ok: false,
          error: err?.message || 'Import failed — please try again.',
          partial: {
            created, reactivated, skipped,
            createdCount: created.length, reactivatedCount: reactivated.length, skippedCount: skipped.length,
          },
        };
      }
      created.push(...(res.created || []));
      reactivated.push(...(res.reactivated || []));
      skipped.push(...(res.skipped || []));
    }
    hydrateCustomers();
    // New or reactivated rows make the warmed selection list stale.
    if (created.length > 0 || reactivated.length > 0) selectorCache.customers = null;
    return {
      ok: true,
      created, reactivated, skipped,
      createdCount: created.length, reactivatedCount: reactivated.length, skippedCount: skipped.length,
    };
  };

  return runChunks();
}

/**
 * 2026-09-23 CSV bulk onboarding amendment — checkMobilesStatus bridge.
 *
 * The CSV preview used to trust the browser's local customer list to decide
 * "Already a customer" — but that list never drops a customer soft-deleted
 * elsewhere, so a mobile eligible for reactivation always showed as "Already
 * a customer" and the backend's (already correct) reactivation branch in
 * bulkCreateCustomers was unreachable from the real UI. This bridge instead
 * asks convex/customers.ts's checkMobilesStatus for real-time status.
 *
 * Same up-front offline/not-logged-in rejections as bulkCreateCustomers
 * above. checkMobilesStatus accepts at most 500 mobiles per call, so this
 * splits `mobiles` into chunks of 500 with the same chunk() helper and calls
 * the query SEQUENTIALLY per chunk, merging every chunk's active/deleted
 * lists into one combined { active: Set, deleted: Set }.
 *
 * Unlike bulkCreateCustomers's never-throw/partial-result contract, this
 * bridge THROWS on any chunk failure — the CSV preview has no meaningful
 * partial state to show (it hasn't imported anything yet), so the caller
 * needs a real error to display "could not check" instead of silently
 * building a preview off incomplete/wrong data.
 */
export async function checkMobilesStatusRemote(mobiles) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client) throw new Error('Offline — Convex is not connected.');
  if (!session) throw new Error('Not logged in — please sign in again.');

  const active = new Set();
  const deleted = new Set();
  for (const part of chunk(mobiles, 500)) {
    const res = await client.query(api.customers.checkMobilesStatus, { mobiles: part, ...session });
    for (const m of res?.active || []) active.add(m);
    for (const m of res?.deleted || []) deleted.add(m);
  }
  return { active, deleted };
}

/* ---------- Catalogue → Convex bridge (Step 6.2, PRD Module 2) ---------- */
// Contract parity: function names mirror convex/lookbooks.ts (Step 6) so the
// frontend surface (Catalogue.jsx) stays identical. Initial render = localStorage
// seed, then hydrateCatalogue() swaps in live Convex items.

export function allCatalogue() { return [...state.catalogueItems]; }

/** Full lookbook list from Convex (async). MERCHANT-ONLY (Merchant Session Lock). */
export function getLookbooks() {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve([]);
  return client.query(api.lookbooks.getLookbooks, session).catch(() => []);
}

/**
 * Full lookbook + items from Convex (async). PUBLIC — convex/lookbooks.ts's
 * getLookbookById takes no session args (used by public lookbook pages/PDF
 * preview too), so this bridge is left UNCHANGED per the Merchant Session
 * Lock design (only genuinely merchant-only functions get session args).
 */
export function getLookbookById(id) {
  const client = getConvex();
  if (!client) return Promise.resolve(null);
  return client.query(api.lookbooks.getLookbookById, { id }).catch(() => null);
}

/** Lookbook list for the Catalogue selector dropdown (async). Returns [{_id, name, kind}]. MERCHANT-ONLY. */
export function getLookbooksForSelector() {
  if (Array.isArray(selectorCache.lookbooksSelector)) return Promise.resolve(selectorCache.lookbooksSelector);
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve([]);
  return client.query(api.lookbooks.getLookbooksForSelector, session)
    .then((rows) => {
      if (Array.isArray(rows)) selectorCache.lookbooksSelector = rows;
      return Array.isArray(rows) ? rows : [];
    })
    .catch(() => []);
}

/**
 * Upload a PDF linesheet as a new PDF-kind lookbook (Gate 2, Step B).
 * `generatePdfUploadUrl` is an ACTION (not a mutation) — invoke with client.action,
 * same pattern as forgotPassword() above. Unlike forgotPassword (anti-enumeration,
 * always resolves ok:true), this bridge PROPAGATES real errors so the Catalogue.jsx
 * upload card can show the failure to the merchant instead of silently swallowing it
 * (see CLAUDE.md §12 lesson 4 — fallback only on network failure, not validation errors).
 * MERCHANT-ONLY (Merchant Session Lock) — a missing session rejects the same
 * way an offline client does (PROPAGATE-real-errors convention for this bridge).
 */
export function uploadPdfLookbook(file, filename, lookbookName) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client) return Promise.reject(new Error('Offline — Convex is not connected.'));
  if (!session) return Promise.reject(new Error('Not logged in — please sign in again.'));
  return client.action(api.lookbooks.generatePdfUploadUrl, { file, filename, lookbookName, ...session }).then((res) => {
    // A new PDF lookbook makes the warmed lookbook selection list stale.
    selectorCache.lookbooksSelector = null;
    return res;
  });
}

/**
 * Upload arbitrary media (video/image/PDF) for the Templates section's
 * Video/Image/PDF Send card (Phase 1, structure only). Same PROPAGATE-real-
 * errors bridge pattern as uploadPdfLookbook above — no silent fallback, no
 * DB row to persist to (Phase 1 has no template-media table; the caller only
 * needs the returned Blob URL to build the wa.me message text).
 * MERCHANT-ONLY (Merchant Session Lock) — same missing-session-rejects
 * convention as uploadPdfLookbook above.
 */
export function uploadTemplateMedia(file, filename, contentType) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client) return Promise.reject(new Error('Offline — Convex is not connected.'));
  if (!session) return Promise.reject(new Error('Not logged in — please sign in again.'));
  return client.action(api.templates.generateTemplateMediaUploadUrl, { file, filename, contentType, ...session });
}

/**
 * Current active Anniversary/Birthday card image URLs (Templates Phase 3).
 * Always resolves to real URLs (backend falls back to defaults) — falls
 * back to [] here only on network/offline failure, same as
 * getLookbooksForSelector above. PUBLIC — convex/settings.ts's
 * getTemplateCardUrls takes no session args (middleware.js OG-preview fail-
 * open path also depends on it), so this bridge is left UNCHANGED.
 */
export function getTemplateCardUrls() {
  const client = getConvex();
  if (!client) return Promise.resolve(null);
  return client.query(api.settings.getTemplateCardUrls).catch(() => null);
}

/**
 * Replace one card type's active image URL (Templates Phase 3). Same
 * PROPAGATE-real-errors pattern as uploadTemplateMedia/uploadPdfLookbook —
 * no silent fallback, so the merchant sees a real failure instead of a
 * silently-ignored replace. MERCHANT-ONLY (Merchant Session Lock) — same
 * missing-session-rejects convention as uploadPdfLookbook/uploadTemplateMedia.
 */
export function setTemplateCardUrl(type, url) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client) return Promise.reject(new Error('Offline — Convex is not connected.'));
  if (!session) return Promise.reject(new Error('Not logged in — please sign in again.'));
  return client.mutation(api.settings.setTemplateCardUrl, { type, url, ...session });
}

/**
 * Fetch the approved WhatsApp template metadata (name + language) for
 * Anniversary/Birthday (WhatsApp Cloud API integration). Always resolves to
 * a real object with both keys — `{ anniversary: null, birthday: null }` is
 * the normal/expected "no template configured yet" state, not an error.
 * Same query-with-catch-null pattern as getTemplateCardUrls above.
 */
export function getWhatsAppTemplates() {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve(null);
  return client.query(api.settings.getWhatsAppTemplates, session).catch(() => null);
}

/**
 * Fetch the merchant-configured promo copy (Discount%, Coupon Code, Valid
 * Days) for Anniversary/Birthday. Always resolves to the full merged shape
 * — `{anniversary:{...}, birthday:{...}}`, all-empty-string is the normal
 * "not set yet" state, not an error. Same query-with-catch-null pattern as
 * getTemplateCardUrls/getWhatsAppTemplates above. MERCHANT-ONLY.
 */
export function getWhatsAppTemplateConfig() {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve(null);
  return client.query(api.settings.getWhatsAppTemplateConfig, session).catch(() => null);
}

/**
 * Save one moment type's promo config (Discount%, Coupon Code, Valid Days),
 * leaving the other moment type untouched (read-merge-write on the Convex
 * side). Same PROPAGATE-real-errors bridge pattern as setTemplateCardUrl/
 * uploadTemplateMedia above — no try/catch-and-swallow, so Templates.jsx
 * can show a real failure instead of a silently-ignored save. MERCHANT-ONLY
 * (Merchant Session Lock) — same missing-session-rejects convention.
 */
export function setWhatsAppTemplateConfig(type, config) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client) return Promise.reject(new Error('Offline — Convex is not connected.'));
  if (!session) return Promise.reject(new Error('Not logged in — please sign in again.'));
  return client.mutation(api.settings.setWhatsAppTemplateConfig, { type, config, ...session });
}

/**
 * Send a pre-approved WhatsApp template message via the Cloud API
 * (convex/whatsapp.ts). Same PROPAGATE-real-errors bridge pattern as
 * uploadTemplateMedia/setTemplateCardUrl above — no try/catch-and-swallow
 * here. Templates.jsx decides what to do on failure (fall back to the
 * existing wa.me link-open), this bridge just forwards the Convex action
 * call and its real success/error shape. MERCHANT-ONLY (Merchant Session
 * Lock) — same missing-session-rejects convention as setTemplateCardUrl.
 */
export function sendWhatsAppTemplateMessage(to, templateName, languageCode, imageUrl, bodyParams) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client) return Promise.reject(new Error('Offline — Convex is not connected.'));
  if (!session) return Promise.reject(new Error('Not logged in — please sign in again.'));
  return client.action(api.whatsapp.sendWhatsAppTemplateMessage, {
    to,
    templateName,
    languageCode,
    ...(imageUrl ? { imageUrl } : {}),
    ...(bodyParams ? { bodyParams } : {}),
    ...session,
  });
}

/**
 * Send a free-form WhatsApp service message (only valid inside an open 24h
 * customer service window — convex/whatsapp.ts, Decision 1: no session
 * tracking, the real Meta rejection IS the signal). Same PROPAGATE-real-
 * errors bridge pattern as sendWhatsAppTemplateMessage above. MERCHANT-ONLY
 * (Merchant Session Lock) — same missing-session-rejects convention.
 */
export function sendWhatsAppServiceMessage(to, type, text, imageUrl) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client) return Promise.reject(new Error('Offline — Convex is not connected.'));
  if (!session) return Promise.reject(new Error('Not logged in — please sign in again.'));
  return client.action(api.whatsapp.sendWhatsAppServiceMessage, {
    to,
    type,
    ...(text ? { text } : {}),
    ...(imageUrl ? { imageUrl } : {}),
    ...session,
  });
}

/**
 * sendAllUpcomingOccasionMessagesRemote — 2026-09-22 bridge for the "Send
 * All" bulk AI-drafted WhatsApp outreach feature (Birthdays/Anniversaries
 * tomorrow tabs). See docs/superpowers/specs/2026-09-22-send-all-bulk-whatsapp-design.md
 * and convex/whatsapp.ts's sendAllUpcomingOccasionMessages for the full
 * design/implementation.
 *
 * Same null-on-failure, never-throw bridge shape as generateMessageDraftRemote/
 * generateCombinedMessageDraftRemote above (NOT the propagate-real-errors
 * shape sendWhatsAppTemplateMessage/recordMessageAction use) — the confirmation
 * modal this feeds needs a single "something went wrong, nothing was sent"
 * fallback rather than a thrown error, since a genuinely partial-send state is
 * already fully described by the resolved `results` array on success.
 *
 * Today (no Meta-approved template configured yet, D-17) this always
 * resolves to `{ ok:false, reason:'no_template', sent:0, skipped:0, failed:0,
 * results:[] }` — see the Convex action's own doc comment for why that is the
 * ONLY reachable path right now, and is not an error state.
 *
 * Design spec point 6: on a real send completing (future state, once a
 * template exists), loop through the returned results and call the existing
 * LOCAL pushEvent() helper once per successful send, so Send All sends
 * appear in this merchant browser's Recent Activity exactly like every other
 * locally-tracked action today. pushEvent is a private module-scoped helper
 * (never exported — see its definition near the top of this file), so that
 * loop lives HERE rather than in the calling component, which has no access
 * to it.
 */
export async function sendAllUpcomingOccasionMessagesRemote() {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return null;
  try {
    const res = await client.action(api.whatsapp.sendAllUpcomingOccasionMessages, { ...session });
    if (res?.ok && Array.isArray(res.results)) {
      let pushed = false;
      res.results.forEach((r) => {
        if (r.status === 'sent') {
          // Resolve the Convex _id back to the local slug-style id so this
          // event groups under the real customer row, same key every other
          // pushEvent call site in this file uses.
          const local = state.users.find((u) => u.convexId === r.customerId || u.id === r.customerId);
          pushEvent(local ? local.id : r.customerId, 'message_action', `${r.name}'s ${r.occasion} wish sent (Send All)`);
          pushed = true;
        }
      });
      if (pushed) emit();
    }
    return res;
  } catch {
    return null;
  }
}

/**
 * Fetch a single catalogue piece by its Convex id (async). PUBLIC — called
 * from PublicPiece.jsx with NO merchant logged in, so this must never
 * require a session.
 *
 * Merchant Session Lock (Task 1, Step 9) fix: this bridge PREVIOUSLY walked
 * every lookbook client-side via api.lookbooks.getLookbooks +
 * getLookbookById(id) (the "no backend query exists for a lone item"
 * comment above was true at the time it was written) — but getLookbooks is
 * now MERCHANT-ONLY (requires userId/token), so that walk would always
 * resolve null for an anonymous public visitor once Steps 1-8 deployed.
 * convex/lookbooks.ts's getCatalogueItemById (added alongside the lock,
 * explicitly documented as "the server-side counterpart to this client
 * helper") is a genuinely PUBLIC, O(1) query — switch to it directly instead
 * of the now-broken multi-lookbook scan. lookup_id/lookbook_title are no
 * longer attached (the O(1) query has no reason to also fetch the parent
 * lookbook); PublicPiece.jsx does not read those fields today.
 */
export function getCatalogueItemById(pieceId) {
  const client = getConvex();
  if (!client) return Promise.resolve(null);
  return client.query(api.lookbooks.getCatalogueItemById, { id: pieceId }).catch(() => null);
}

/** Create lookbook on Convex (async). MERCHANT-ONLY (Merchant Session Lock). */
export function createLookbook(args) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve({ ok: false });
  return client.mutation(api.lookbooks.createLookbook, { ...args, ...session }).then((res) => {
    // A new lookbook makes the warmed lookbook selection list stale.
    selectorCache.lookbooksSelector = null;
    return res;
  }).catch(() => ({ ok: false }));
}

/** Patch lookbook on Convex (async). MERCHANT-ONLY (Merchant Session Lock). */
export function updateLookbook(id, patch) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve(null);
  return client.mutation(api.lookbooks.updateLookbook, { id, ...patch, ...session }).catch(() => null);
}

/**
 * Soft-delete lookbook + its pieces on Convex (async). MERCHANT-ONLY.
 * Design spec: docs/superpowers/specs/2026-09-25-lookbook-delete-design.md
 * decision 7 — no optimistic local change; local state is only touched
 * after the backend confirms. On success, the deleted lookbook's pieces are
 * pruned from local state, the lookbook-selector cache is invalidated (so
 * Campaigns/Templates re-fetch instead of reusing the stale list), and a
 * fresh catalogue fetch is forced (bypassing hydrateCatalogue's in-flight
 * guard — see its own comment) so the catalogue view stays correct even if the page's
 * own mount-time hydrate was still running. On failure the promise rejects
 * with the original error so the caller can show friendlyError(err).
 */
export function deleteLookbook(id) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.reject(new Error('Not logged in — please sign in again.'));
  return client.mutation(api.lookbooks.deleteLookbook, { id, ...session }).then((res) => {
    state.catalogueItems = state.catalogueItems.filter((i) => i.lookbook_id !== id);
    selectorCache.lookbooksSelector = null;
    emit();
    hydrateCatalogue(true);
    return res;
  });
}

/** Add catalogue item with optimistic update + Convex write-through (Step 6.2). */
export function addCatalogueItem({ title, price, image_url, instagram_link, source, lookbook_id, media, size_mode, sizes, out_of_stock_sizes, out_of_stock, custom_made }) {
  // Design spec: docs/superpowers/specs/2026-09-25-product-gallery-design.md —
  // when a gallery is provided, the cover mirrors media[0].url, same as the backend.
  if (Array.isArray(media) && media.length > 0) image_url = media[0].url;
  // 0. Guard the missing-session case BEFORE the optimistic write. When a Convex
  // client exists but there is no merchant session, the item would otherwise be
  // added to the local UI and silently never persist — it vanishes on the next
  // hydrate with no error. Surface a clear error instead so nothing is lost.
  // (When client is null — pure offline/demo — we intentionally fall through to
  // local-only, same as every other bridge in this file.)
  const client = getConvex();
  const addSession = merchantSessionArgs();
  if (client && !addSession) {
    return { ok: false, error: 'Your session has expired — please refresh and log in again to add items.' };
  }

  // 1. Optimistic update (INR price for local UI)
  const item = {
    id: uid('it'),
    handle: uid('it').toLowerCase(),
    title,
    price: Number(price) || 0,
    image_url: image_url || '',
    instagram_link: instagram_link || '',
    source: source || 'manual',
    likes: 0,
    likedBy: [], // per-customer like toggle state (bug fix — see likeItem())
    lookbook_id,
    media, // Design spec: docs/superpowers/specs/2026-09-25-product-gallery-design.md
    // Amendment: docs/superpowers/specs/2026-11-24-sizes-availability-amendment.md
    // Amendment: docs/superpowers/specs/2026-11-25-custom-made-and-video-call-notice-amendment.md
    size_mode,
    sizes,
    out_of_stock_sizes,
    out_of_stock,
    custom_made,
  };
  state.catalogueItems.unshift(item);
  pushEvent('owner', 'catalogue', `New lookbook item added · ${title} (₹${item.price})`);
  emit();

  // 2. Convex write-through (PAISE integer). MERCHANT-ONLY (Merchant Session
  // Lock) — both the lookbook lookup and the insert now require the
  // merchant's session; skip the write-through entirely (keep the local
  // optimistic item) when no merchant is logged in, same as every other
  // "no session → stay on local/offline state" bridge in this file.
  // (client/addSession resolved above, before the optimistic write.)
  if (client && addSession) {
    // Pass lookbook_id only when the caller supplied one. When it is missing the
    // backend now routes the piece into the merchant's own home catalogue, so no
    // client-side lookbook lookup is needed anymore.
    client.mutation(api.lookbooks.addCatalogueItem, {
      ...(lookbook_id ? { lookbook_id } : {}),
      title,
      price: Math.round((Number(price) || 0) * 100),
      image_url: image_url || '',
      instagram_link: instagram_link || undefined,
      ...(media ? { media } : {}), // Design spec: docs/superpowers/specs/2026-09-25-product-gallery-design.md
      // Amendment: docs/superpowers/specs/2026-11-24-sizes-availability-amendment.md —
      // always send size_mode; the backend ignores size fields without it.
      ...(size_mode ? { size_mode } : {}),
      ...(sizes ? { sizes } : {}),
      ...(out_of_stock_sizes ? { out_of_stock_sizes } : {}),
      ...(out_of_stock !== undefined ? { out_of_stock } : {}),
      // Amendment: docs/superpowers/specs/2026-11-25-custom-made-and-video-call-notice-amendment.md
      ...(custom_made !== undefined ? { custom_made } : {}),
      ...addSession,
    }).then((cvxId) => {
      // Stamp the real ID so subsequent deletes/updates target Convex
      const idx = state.catalogueItems.findIndex((i) => i.id === item.id);
      if (idx >= 0) {
        state.catalogueItems[idx].convexId = cvxId;
        state.catalogueItems[idx].id = cvxId; // Swap local ID for Convex ID
        // Notify subscribers too, not persist alone: the merchant's per-piece
        // Edit buttons key off the real Convex id, so a fresh add must re-render
        // right away rather than waiting for a reload.
        emit();
      }
    }).catch(() => { /* offline — keep local */ });
  }
  return item;
}

/**
 * Patch catalogue item on Convex (async). MERCHANT-ONLY.
 * Design spec: docs/superpowers/specs/2026-09-25-product-gallery-design.md —
 * no optimistic local change; local state is only touched after the backend
 * confirms, so the "Edit photos" caller can keep the merchant's in-progress
 * edits on screen until a real success. Rejects on failure (missing session
 * or a thrown mutation) so the caller can show friendlyError(err), matching
 * deleteLookbook/removeCatalogueItem's convention elsewhere in this file.
 */
export function updateCatalogueItem(id, patch) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.reject(new Error('Not logged in — please sign in again.'));
  const p = { ...patch };
  if (p.price !== undefined) p.price = Math.round(Number(p.price) * 100);
  return client.mutation(api.lookbooks.updateCatalogueItem, { id, ...p, ...session }).then(() => {
    const idx = state.catalogueItems.findIndex((i) => i.id === id || i.convexId === id);
    if (idx >= 0) {
      // Mirrors the backend: sending media alone still moves the cover, so the
      // local image_url is derived from media[0].url the same way, not left stale.
      if (Array.isArray(p.media)) {
        state.catalogueItems[idx].media = p.media;
        state.catalogueItems[idx].image_url = p.media[0].url;
      } else if (p.image_url !== undefined) {
        state.catalogueItems[idx].image_url = p.image_url;
      }
      // Amendment: docs/superpowers/specs/2026-11-24-sizes-availability-amendment.md —
      // mirror the saved size availability onto the local item, same as above.
      // Amendment: docs/superpowers/specs/2026-11-25-custom-made-and-video-call-notice-amendment.md —
      // the merchant UI always sends size_mode together with a complete set of
      // size fields for the new mode (Catalogue.jsx), so when size_mode is sent
      // the other four fields are replaced wholesale from the patch (including
      // `undefined`) rather than merged one-by-one — otherwise a field left
      // over from the OLD mode (e.g. sizes after switching to Free size) would
      // stay stale in local state until the next hydrate.
      if (p.size_mode !== undefined) {
        state.catalogueItems[idx].size_mode = p.size_mode;
        state.catalogueItems[idx].sizes = p.sizes;
        state.catalogueItems[idx].out_of_stock_sizes = p.out_of_stock_sizes;
        state.catalogueItems[idx].out_of_stock = p.out_of_stock;
        state.catalogueItems[idx].custom_made = p.custom_made;
      } else {
        if (p.sizes !== undefined) state.catalogueItems[idx].sizes = p.sizes;
        if (p.out_of_stock_sizes !== undefined) state.catalogueItems[idx].out_of_stock_sizes = p.out_of_stock_sizes;
        if (p.out_of_stock !== undefined) state.catalogueItems[idx].out_of_stock = p.out_of_stock;
        if (p.custom_made !== undefined) state.catalogueItems[idx].custom_made = p.custom_made;
      }
      emit();
    }
  });
}

/**
 * Delete item on Convex (async). MERCHANT-ONLY.
 * Design spec: docs/superpowers/specs/2026-09-25-lookbook-delete-design.md
 * decision 9 — stays a permanent delete, unchanged, but a Convex-backed
 * piece is now removed from local state only AFTER the backend confirms
 * (previously removed on click regardless of whether the write actually
 * succeeded, so an expired session silently left a ghost row that came
 * back on the next refresh). A purely local/offline-only piece (never
 * synced to Convex — no convexId) has nothing to await and is removed
 * synchronously, same as before. Rejects on failure so the caller can show
 * friendlyError(err) and leave the row in place.
 */
export function removeCatalogueItem(id) {
  const item = state.catalogueItems.find((i) => i.id === id);
  const convexId = item ? (item.convexId || (String(id).startsWith('it_') ? null : id)) : null;

  if (!convexId) {
    state.catalogueItems = state.catalogueItems.filter((i) => i.id !== id);
    emit();
    return Promise.resolve();
  }

  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.reject(new Error('Not logged in — please sign in again.'));

  return client.mutation(api.lookbooks.deleteCatalogueItem, { id: convexId, ...session }).then(() => {
    state.catalogueItems = state.catalogueItems.filter((i) => i.id !== id);
    emit();
  });
}

/**
 * Background hydrate catalogue items from all lookbooks (Step 6.2). MERCHANT-ONLY.
 * `force` (design spec: docs/superpowers/specs/2026-09-25-lookbook-delete-design.md
 * decision 7) — bypasses the in-flight guard below. Without it, a call that
 * lands while another hydrate is already running is dropped entirely, which
 * is fine for the module-load/mount-time callers (a later hydrate will
 * eventually run) but not for the post-delete refresh, which must always
 * start a fresh fetch. Every existing caller passes no argument, so `force`
 * is undefined/falsy there and behavior is unchanged.
 */
let catalogueHydrating = false;
export function hydrateCatalogue(force) {
  if (catalogueHydrating && !force) return;
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return;
  catalogueHydrating = true;

  client.query(api.lookbooks.getLookbooks, session)
    .then(async (lookbooks) => {
      if (!Array.isArray(lookbooks)) { catalogueHydrating = false; return; }
      const allItems = [];
      for (const lb of lookbooks) {
        const detail = await client.query(api.lookbooks.getLookbookById, { id: lb._id });
        if (detail && detail.items) {
          allItems.push(...detail.items.map((i) => ({
            id: i._id,
            convexId: i._id,
            handle: i._id.toLowerCase(),
            title: i.title,
            price: (i.price || 0) / 100, // Paise to INR
            image_url: i.image_url,
            instagram_link: i.instagram_link || '',
            source: lb.source || 'manual',
            likes: 0,
            likedBy: [], // per-customer like toggle state (bug fix — see likeItem())
            lookbook_id: lb._id,
            media: i.media, // Design spec: docs/superpowers/specs/2026-09-25-product-gallery-design.md
            // Amendment: docs/superpowers/specs/2026-11-24-sizes-availability-amendment.md
            // Amendment: docs/superpowers/specs/2026-11-25-custom-made-and-video-call-notice-amendment.md
            size_mode: i.size_mode,
            sizes: i.sizes,
            out_of_stock_sizes: i.out_of_stock_sizes,
            out_of_stock: i.out_of_stock,
            custom_made: i.custom_made,
          })));
        }
      }
      if (allItems.length > 0) {
        state.catalogueItems = allItems;
        emit();
      }
      catalogueHydrating = false;
    })
    .catch(() => { catalogueHydrating = false; });
}

// Customer-side catalogue hydration (parallel/additive to hydrateCatalogue()
// above, which is merchant-session-gated and can never succeed in a real
// customer's browser). A customer authenticates via magic link (id + token),
// not a merchant session, so this bridge calls the dedicated
// getCustomerCatalogue query (already validates the magic link server-side)
// and maps the result onto the same catalogue-item shape the rest of the app
// expects (handle/likes/likedBy are client-only derived fields, matching the
// hydrateCatalogue() convention above).
let customerCatalogueHydrating = false;
// `onSettled` (optional — outcome-reporting contract, 2026-09-19 permanent
// staleness fix; see docs/superpowers/specs/2026-09-19-lookbook-staleness-
// permanent-fix-design.md). Previously this was a bare no-arg callback that
// fired identically on success AND every failure branch, so Lookbook.jsx's
// boolean `catalogueReady` gate could never distinguish "real data loaded"
// from "fetch silently failed, still showing stale/seed data". Now it
// always fires with a result object so the caller can react correctly:
//   { ok: true }                          — genuine success, items.length > 0
//   { ok: false, reason: 'empty' }        — genuine success, but the
//                                            merchant simply has 0 items
//                                            (NOT an error — see Lookbook.jsx)
//   { ok: false, reason: 'no-client' }    — Convex client not available
//   { ok: false, reason: 'no-array' }     — response wasn't an array (e.g.
//                                            an auth failure returning null)
//   { ok: false, reason: 'error' }        — fetch threw/rejected
export function hydrateCustomerCatalogue(id, token, onSettled) {
  if (customerCatalogueHydrating) return;
  const client = getConvex();
  if (!client) { if (onSettled) onSettled({ ok: false, reason: 'no-client' }); return; }
  customerCatalogueHydrating = true;

  client.query(api.lookbooks.getCustomerCatalogue, { id, token })
    .then((items) => {
      customerCatalogueHydrating = false;
      if (!Array.isArray(items)) { if (onSettled) onSettled({ ok: false, reason: 'no-array' }); return; }
      if (items.length === 0) { if (onSettled) onSettled({ ok: false, reason: 'empty' }); return; }
      const mappedItems = items.map((i) => ({
        ...i,
        handle: i.id.toLowerCase(),
        likes: 0,
        likedBy: [], // per-customer like toggle state (see likeItem())
      }));
      state.catalogueItems = mappedItems;
      emit();
      if (onSettled) onSettled({ ok: true });
    })
    .catch(() => { customerCatalogueHydrating = false; if (onSettled) onSettled({ ok: false, reason: 'error' }); });
}

/* ---------- Customer actions ---------- */
// Like/unlike TOGGLE (bug fix — 2026-09-02): previously this was a bare
// counter increment with no per-customer uniqueness, so N clicks by the SAME
// customer on the SAME item created N separate activity-feed rows and
// inflated the "X loved" badge by N (see Lookbook.jsx bug report — "Taposi
// liked Fancy dress" appeared 9x with the same timestamp). Fixed by keying
// state on the (customer, item) pair via item.likedBy: a customer's first
// like adds them to likedBy (count++, ONE activity event) and their SECOND
// click on the same item un-likes it (removes them, count--, no new event —
// unlike is a state change, not a "liked" action, so it should not spam the
// merchant feed). Re-liking after an unlike is a fresh "first like" again
// and creates exactly one new event, matching the toggle mental model.
export function likeItem(userId, itemId) {
  const item = state.catalogueItems.find((i) => i.id === itemId);
  const user = state.users.find((u) => u.id === userId);
  if (!item || !user) return;

  // Migrate legacy items (seeded before this fix) that have no likedBy array yet.
  if (!Array.isArray(item.likedBy)) item.likedBy = [];

  const alreadyLiked = item.likedBy.includes(userId);
  if (alreadyLiked) {
    // Unlike: remove this customer, decrement counter. No new feed event —
    // removing a like is not something the merchant needs to be notified of.
    // Customer Activity Intelligence (Part 1): matching that same "unlike is
    // a state change, not an activity" reasoning, no trackActivity row is
    // written on this branch either — see design doc §b.1.
    item.likedBy = item.likedBy.filter((id) => id !== userId);
    item.likes = Math.max(0, (item.likes || 0) - 1);
  } else {
    // First like from this customer for this item: record + notify once.
    item.likedBy.push(userId);
    item.likes = (item.likes || 0) + 1;
    pushEvent(userId, 'like', `${user.name} liked ${item.title} ♥`);
  }
  emit();

  // Customer Activity Intelligence (Part 1, design doc §b.1): fire a
  // fire-and-forget Convex tracking write on the genuine first-like branch
  // ONLY — never blocks/delays the local toggle above (already committed via
  // emit()), and any failure is fully swallowed so it can never surface to
  // the customer. Requires a real Convex customer id (the customer's own
  // browser has no merchant session — see activity.ts's auth note).
  if (!alreadyLiked) {
    const client = getConvex();
    const customerConvexId = user.convexId || (user._isConvex ? user.id : null);
    const itemConvexId = item.convexId || (item._isConvex ? item.id : null);
    if (client && customerConvexId) {
      try {
        client.mutation(api.activity.trackActivity, {
          customerId: customerConvexId,
          action: 'like',
          ...(itemConvexId ? { catalogueItemId: itemConvexId } : {}),
        }).catch(() => { /* tracking failure must never surface to the customer */ });
      } catch { /* same */ }
    }
  }
}

/**
 * Customer Activity Intelligence (Part 1, design doc §b.1) — fire-and-forget
 * cart_add tracking, called from Lookbook.jsx's existing addToCart handler
 * alongside (never instead of, never gating) its own setCart(...) call. The
 * cart itself stays a plain useState — this is strictly an additive tracking
 * side-effect, matching the design doc's explicit "not Option A" decision.
 */
export function trackCartAdd(userId, itemId) {
  const client = getConvex();
  const user = state.users.find((u) => u.id === userId);
  const item = state.catalogueItems.find((i) => i.id === itemId);
  const customerConvexId = user && (user.convexId || (user._isConvex ? user.id : null));
  const itemConvexId = item && (item.convexId || (item._isConvex ? item.id : null));
  if (!client || !customerConvexId) return;
  try {
    client.mutation(api.activity.trackActivity, {
      customerId: customerConvexId,
      action: 'cart_add',
      ...(itemConvexId ? { catalogueItemId: itemConvexId } : {}),
    }).catch(() => { /* tracking failure must never surface to the customer */ });
  } catch { /* same */ }
}

/**
 * Customer Activity Intelligence (Part 1, design doc §b.2) — fire-and-forget
 * lookbook_view tracking, called once from a mount-only effect on the
 * customer's personal lookbook page (Lookbook.jsx). `lookbookId` is optional
 * (a whole-catalogue view has no single lookbook to attribute to).
 */
export function trackLookbookView(userId, lookbookId) {
  const client = getConvex();
  const user = state.users.find((u) => u.id === userId);
  const customerConvexId = user && (user.convexId || (user._isConvex ? user.id : null));
  if (!client || !customerConvexId) return;
  try {
    client.mutation(api.activity.trackActivity, {
      customerId: customerConvexId,
      action: 'lookbook_view',
      ...(lookbookId ? { lookbookId } : {}),
    }).catch(() => { /* tracking failure must never surface to the customer */ });
  } catch { /* same */ }
}
export function adjustPoints(userId, delta, reason) {
  const user = state.users.find((u) => u.id === userId);
  if (!user) return null;
  user.points = Math.max(0, user.points + delta);
  state.pointsLedger.unshift({ id: uid('l'), userId, action: 'adjustment', points: delta, reason, createdAt: now() });
  pushEvent(userId, 'points', `${user.name} points adjusted ${delta >= 0 ? '+' : ''}${delta} · ${reason}`);
  emit();
  return user.points;
}
export function addStaffNote(userId, text, by) {
  const user = state.users.find((u) => u.id === userId);
  if (!user) return;
  // Local-first (Step 4.5): the UI contract is synchronous — render the note
  // instantly, then persist it to Convex in the background and refresh the row.
  user.staff_notes = [{ id: uid('n'), text, ts: now(), by: by || 'Owner' }, ...user.staff_notes];
  emit();
  const client = getConvex();
  const convexId = user.convexId || (user._isConvex ? user.id : null);
  // Merchant Session Lock (Task 1, Step 9): convex/customers.ts's addStaffNote
  // now reserves `userId` for the authenticated MERCHANT session — the target
  // customer must be sent as `customerId` (was incorrectly `userId: convexId`).
  const session = merchantSessionArgs();
  if (client && convexId && session) {
    try {
      client.mutation(api.customers.addStaffNote, { customerId: convexId, text, author: by || 'Owner', ...session })
        .then((updated) => { if (updated) refreshFromConvexSheet(updated); })
        .catch(() => { /* offline — local note stays */ });
    } catch { /* same */ }
  }
}

/* ---------- Checkout ---------- */
export function checkout({ userId, items, pointsApplied, paymentMethod }) {
  const user = state.users.find((u) => u.id === userId);
  if (!user) return null;
  const subtotal = items.reduce((s, i) => s + i.price * (i.qty || 1), 0);
  const rule = state.settings.tiers[user.tier] || state.settings.tiers.global;
  const pointsEarned = Math.round((subtotal * (rule.purchasePercent || 5)) / 100);
  const finalTotal = Math.max(0, subtotal - pointsApplied);
  const order = {
    id: uid('o'), userId, subtotal, pointsApplied, discountValue: pointsApplied,
    paymentMethod, finalTotal, pointsEarned, items: items.map((i) => ({ catalogueItemId: i.id, title: i.title, price: i.price })),
    createdAt: now(),
  };
  state.orders.unshift(order);
  if (pointsApplied > 0) {
    user.points -= pointsApplied;
    state.pointsLedger.unshift({ id: uid('l'), userId, action: 'redeemed', points: pointsApplied, reason: 'Checkout · points discount', createdAt: now() });
  }
  user.points += pointsEarned;
  state.pointsLedger.unshift({ id: uid('l'), userId, action: 'earned', points: pointsEarned, reason: `Purchase · ${items[0]?.title || 'order'} (${rule.purchasePercent}% rule)`, createdAt: now() });
  pushEvent(userId, 'purchase', `${user.name} placed an order · ${items[0]?.title || 'lookbook'} ${paymentMethod === 'online' ? 'paid online' : 'reserved in store'} ₹${finalTotal.toLocaleString('en-IN')}`);
  emit();

  // Convex write-through. Merchant Session Lock (Task 1, Step 9): convex/
  // orders.ts's createOrder now reserves `userId` for the authenticated
  // MERCHANT session, so the customer this order is FOR must be sent as
  // `customerId` (not `user_id` as this call incorrectly sent before —
  // createOrder's target-customer arg was already named `customerId`, this
  // call site was passing the wrong key even pre-lock; fixed here alongside
  // adding the required session args).
  const client = getConvex();
  const checkoutSession = merchantSessionArgs();
  if (client && checkoutSession) {
    client.mutation(api.orders.createOrder, {
      customerId: convexUserId(userId),
      subtotal_paise: Math.round(subtotal * 100),
      payment_method: paymentMethod === 'online' ? 'online' : 'offline',
      points_applied: pointsApplied,
      ...checkoutSession,
    }).catch((err) => console.error('[checkout] Convex mutation failed:', err));
  }

  return order;
}

/**
 * Send a real customer purchase to Convex (async). Magic-link gated, NOT a
 * merchant call — the customer's own browser carries only the 180-day magic
 * link, read the same way hydrateCustomerCatalogue's caller reads it (the
 * saved customer session's id + token). Mirrors the backend request mutation:
 * sends id, token, items and the payment choice only, and NEVER a price — the
 * server sources every price from the database (D9).
 * Design spec: docs/superpowers/specs/2026-11-15-customer-orders-design.md.
 *
 * `lines` are the bag lines built on Lookbook.jsx; each carries the piece's
 * Convex id, chosen size, qty and (for CUSTOM only) measurements. Returns the
 * server result shape unchanged, or a friendly failure for the no-session and
 * network-failure cases.
 */
export function placeOrderRemote({ lines, paymentPreference }) {
  const client = getConvex();
  const session = getCustomerSession();
  if (!client || !session) {
    return Promise.resolve({ ok: false, error: 'Please reopen your link from WhatsApp.' });
  }
  const items = lines.map((l) => ({
    catalogue_item_id: l.convexId,
    size: l.size,
    qty: l.qty,
    ...(l.size === 'CUSTOM' && l.measurements ? { measurements: l.measurements } : {}),
  }));
  return client.mutation(api.orderRequests.placeOrderRequest, {
    id: session.id,
    token: session.token,
    items,
    payment_preference: paymentPreference,
  }).catch((err) => ({ ok: false, error: friendlyError(err) }));
}

/**
 * Design spec: docs/superpowers/specs/2026-11-25-video-consultations-design.md
 * Send a real customer video-call request to Convex (async). Magic-link
 * gated, NOT a merchant call — same session shape as placeOrderRemote
 * directly above (the saved customer session's id + token).
 */
export function requestVideoCallRemote(catalogueItemId) {
  const client = getConvex();
  const session = getCustomerSession();
  if (!client || !session) {
    return Promise.resolve({ ok: false, error: 'Please reopen your link from WhatsApp.' });
  }
  return client.mutation(api.videoCalls.requestVideoCall, {
    id: session.id,
    token: session.token,
    catalogue_item_id: catalogueItemId,
  }).catch((err) => ({ ok: false, error: friendlyError(err) }));
}

/**
 * Amendment: docs/superpowers/specs/2026-11-25-custom-made-and-video-call-notice-amendment.md
 * Fetch the catalogue_item_ids this customer requested a video call for in
 * the last 24 hours (async). Magic-link gated, same session shape as
 * requestVideoCallRemote directly above. Resolves to [] on any failure (no
 * client, no session, or a thrown query) — this is a passive display check,
 * never something the customer needs an error for.
 */
export function fetchMyRecentVideoCallRequests() {
  const client = getConvex();
  const session = getCustomerSession();
  if (!client || !session) return Promise.resolve([]);
  return client.query(api.videoCalls.getMyRecentVideoCallRequests, {
    id: session.id,
    token: session.token,
  }).catch(() => []);
}

/**
 * Design spec: docs/superpowers/specs/2026-11-30-wishlist-and-bag-remove-design.md
 * Save a piece to the customer's wishlist (async). Magic-link gated, same
 * session shape as requestVideoCallRemote above.
 */
export function addToWishlistRemote(catalogueItemId) {
  const client = getConvex();
  const session = getCustomerSession();
  if (!client || !session) {
    return Promise.resolve({ ok: false, error: 'Please reopen your link from WhatsApp.' });
  }
  return client.mutation(api.wishlist.addToWishlist, {
    id: session.id,
    token: session.token,
    catalogue_item_id: catalogueItemId,
  }).catch((err) => ({ ok: false, error: friendlyError(err) }));
}

/**
 * Design spec: docs/superpowers/specs/2026-11-30-wishlist-and-bag-remove-design.md
 * Remove a piece from the customer's wishlist (async). Magic-link gated,
 * same session shape as addToWishlistRemote directly above.
 */
export function removeFromWishlistRemote(catalogueItemId) {
  const client = getConvex();
  const session = getCustomerSession();
  if (!client || !session) {
    return Promise.resolve({ ok: false, error: 'Please reopen your link from WhatsApp.' });
  }
  return client.mutation(api.wishlist.removeFromWishlist, {
    id: session.id,
    token: session.token,
    catalogue_item_id: catalogueItemId,
  }).catch((err) => ({ ok: false, error: friendlyError(err) }));
}

/**
 * Design spec: docs/superpowers/specs/2026-11-30-wishlist-and-bag-remove-design.md
 * Fetch this customer's saved catalogue_item_ids, newest first (async).
 * Magic-link gated, same session shape as addToWishlistRemote above.
 * Resolves to [] on any failure (no client, no session, or a thrown query) —
 * this is a passive display read, never something the customer needs an
 * error for.
 */
export function fetchMyWishlist() {
  const client = getConvex();
  const session = getCustomerSession();
  if (!client || !session) return Promise.resolve([]);
  return client.query(api.wishlist.getMyWishlist, {
    id: session.id,
    token: session.token,
  }).catch(() => []);
}

/** Get all orders (async). MERCHANT-ONLY (Merchant Session Lock). */
export function getOrders() {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve([]);
  return client.query(api.orders.getOrders, session).catch(() => []);
}

/** Get orders for today (async). MERCHANT-ONLY (Merchant Session Lock). */
export function getTodayOrders() {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve([]);
  return client.query(api.orders.getTodayOrders, session).catch(() => []);
}

/** Get today's summary (async). MERCHANT-ONLY (Merchant Session Lock). */
export function getTodaySummary() {
  const client = getConvex();
  const session = merchantSessionArgs();
  const empty = { order_count: 0, revenue_paise: 0, points_issued: 0, points_redeemed: 0 };
  if (!client || !session) return Promise.resolve(empty);
  return client.query(api.orders.getTodaySummary, session).catch(() => empty);
}
/* ---------- Reviews → Convex bridge (Step 8.2) ---------- */
// Contract parity: function names mirror convex/reviews.ts (Step 8.1) so the
// frontend surface stays identical. Components (Dashboard.jsx, Customers.jsx,
// Lookbook.jsx) call pendingGmbReviews()/setReviewStatus()/submitGmbReview()/
// submitProductReview() SYNCHRONOUSLY, so we use the local-first bridge pattern
// (Steps 4.5/5.5/6.2/7.2): localStorage is the initial render, and a background
// hydrate merges live Convex rows into state and emits — the UI then re-renders
// with real backend data WITHOUT any component edits.

// Map local platform → Convex type
const platformToType = (platform) => {
  if (platform === 'gmb') return 'gmb';
  if (platform === 'in-app') return 'product';
  return 'testimonial';
};

// Map Convex type → local platform
const typeToPlatform = (type) => {
  if (type === 'gmb') return 'gmb';
  if (type === 'product') return 'in-app';
  return 'testimonial';
};

// Map local status → Convex status
const localToConvexStatus = (status) => {
  if (status === 'resolved') return 'declined';
  return status;
};

// Convert a Convex review doc to local shape
function toLocalReview(cvx) {
  return {
    id: cvx._id,
    convexId: cvx._id,
    _isConvex: true,
    userId: cvx.user_id,
    catalogueItemId: null, // Convex doesn't have this field yet
    platform: typeToPlatform(cvx.type),
    stars: cvx.rating ?? 5,
    review_text: cvx.text,
    status: cvx.status,
    // points_awarded is authoritative from Convex (convex/reviews.ts: 0 at
    // createReview, real tier-rule value at approveReview — see schema.ts
    // reviews.points_awarded). Carrying it through here is what lets the
    // Ledger tab in Customers.jsx show the REAL "+N" points for a review row
    // instead of "+undefined" (state.reviews rows never had a `points` field
    // by design — that lives on a separate state.pointsLedger row).
    points_awarded: cvx.points_awarded,
    createdAt: new Date(cvx.created_at).toISOString(),
  };
}

// Merge a single Convex review into state.reviews (idempotent).
// Matches by convexId so a re-hydrate refreshes instead of duplicating.
function mergeConvexReview(cvx, silent = false) {
  if (!cvx || !cvx._id) return false;
  const local = toLocalReview(cvx);
  const idx = state.reviews.findIndex((r) => r.convexId === cvx._id);
  if (idx >= 0) {
    const prev = state.reviews[idx];
    // Anti-regression guard (2026-09-02, Activity Ledger bugfix): hydrateReviews()
    // only ever fetches PENDING rows (api.reviews.getPendingReviews, by_status
    // index). If that fetch is still in flight (or a stale re-render calls this
    // merge) at the same time a merchant approves/declines the SAME review, the
    // pending-only snapshot must never be allowed to downgrade a row that local
    // state already knows is approved/declined back to "pending" — Convex's own
    // DB is already correct (approveReview/declineReview are atomic mutations),
    // this is purely about not letting a stale local merge race stomp a newer
    // local optimistic update. A review's status only ever moves pending ->
    // approved/declined, never backwards, so skipping a pending-status incoming
    // update when local is already resolved is always safe/correct.
    if (prev.status !== 'pending' && cvx.status === 'pending') {
      if (!silent) emit();
      return true;
    }
    // Keep local id for UI features; take authoritative fields + convexId from backend.
    state.reviews[idx] = {
      ...prev,
      ...local,
      id: prev.id,
      convexId: cvx._id,
    };
  } else {
    state.reviews.unshift(local);
  }
  if (!silent) emit();
  return true;
}

// Background hydrate (Step 8.2): pull reviews from Convex and merge into local state.
// Components keep their synchronous contract — initial render = localStorage seed,
// then emit() swaps in live Convex data.
//
// Bugfix (2026-09-02, Activity Ledger missing approved reviews on a genuinely
// fresh session — e.g. new device / cleared localStorage): this used to call
// ONLY api.reviews.getPendingReviews (by_status == "pending" index), so an
// already-approved review with a real points_awarded value never made it into
// state.reviews unless it happened to be approved earlier IN THIS SAME browser
// session (where the optimistic setReviewStatus() update already put it
// there). Fetching approved rows too — via the existing, already
// requireMerchantSession-gated api.reviews.getReviews query (convex/reviews.ts,
// unmodified call-site, just passing status:"approved" like the getReviews()
// bridge function a few lines below already supports) — closes that gap with
// no new Convex function needed. mergeConvexReview's anti-regression guard
// (added alongside this fix) means merging these two fetches' results in
// either sequence is always safe: an approved row is never downgraded back to
// pending by a stale pending-only snapshot.
let reviewsHydrating = false;
export function hydrateReviews() {
  if (reviewsHydrating) return;
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return;
  reviewsHydrating = true;
  Promise.all([
    client.query(api.reviews.getPendingReviews, session).catch(() => []),
    client.query(api.reviews.getReviews, { status: 'approved', ...session }).catch(() => []),
  ])
    .then(([pending, approved]) => {
      reviewsHydrating = false;
      const rows = [...(Array.isArray(pending) ? pending : []), ...(Array.isArray(approved) ? approved : [])];
      let changed = false;
      for (const r of rows) changed = mergeConvexReview(r, true) || changed;
      if (changed) emit();
    })
    .catch(() => { reviewsHydrating = false; /* offline — stay on localStorage seed */ });
}

/** Full pending reviews from Convex (async). Falls back to [] when offline/error/no session. */
export function getPendingReviews() {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve([]);
  return client.query(api.reviews.getPendingReviews, session).catch(() => []);
}

/** Full reviews with optional status filter from Convex (async). MERCHANT-ONLY. */
export function getReviews({ status }) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve([]);
  return client.query(api.reviews.getReviews, { status, ...session }).catch(() => []);
}

/** Approve review on Convex (async). Returns { ok, points_awarded }. MERCHANT-ONLY. */
export function approveReview(id) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve({ ok: false });
  return client.mutation(api.reviews.approveReview, { id, ...session }).catch(() => ({ ok: false }));
}

/** Decline review on Convex (async). Returns { ok }. MERCHANT-ONLY. */
export function declineReview(id) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve({ ok: false });
  return client.mutation(api.reviews.declineReview, { id, ...session }).catch(() => ({ ok: false }));
}

/** Create review on Convex (async). Returns Convex review doc. */
export function createReview(review) {
  const client = getConvex();
  if (!client) return Promise.resolve(null);
  return client.mutation(api.reviews.createReview, review).catch(() => null);
}

/* ---------- Reviews (local-first, components call these SYNCHRONOUSLY) ---------- */
// These functions keep the EXACT same signatures and return shapes so components need ZERO changes.
// They do optimistic local updates, then write through to Convex in the background.

export function submitGmbReview(userId, stars, review_text) {
  const user = state.users.find((u) => u.id === userId);
  if (!user) return null;
  const rule = state.settings.tiers[user.tier] || state.settings.tiers.global;
  const bonus = rule.gmbPoints;

  // 1. Optimistic local create — PENDING ONLY.
  // Security fix (2026-09-02, Medium #2): a review must NOT credit real
  // points or read as approved until a merchant genuinely approves it via
  // the Reviews queue (convex/reviews.ts approveReview, merchant-session
  // gated). points_awarded stays 0 here — matching Convex's own createReview
  // truth (status 'pending', points_awarded 0) — so nothing is pre-stamped
  // with the bonus amount pending customers haven't actually earned yet. The
  // Activity Ledger's "+N" display only ever reads points_awarded once it is
  // a real positive value stamped by approveReview, so hiding it here (via 0)
  // is consistent with that filter, not a regression of it.
  const review = { id: uid('r'), userId, catalogueItemId: null, platform: 'gmb', stars, review_text, status: 'pending', points_awarded: 0, createdAt: now() };
  state.reviews.unshift(review);
  pushEvent(userId, 'review', `${user.name} posted a Google review (${stars}★) — awaiting approval`);
  emit();

  // 2. Convex write-through
  const client = getConvex();
  if (client) {
    client.mutation(api.reviews.createReview, {
      user_id: user.convexId || userId,
      type: 'gmb',
      text: review_text,
      rating: stars,
    }).then((cvxReview) => {
      if (cvxReview) {
        // Stamp the real Convex ID so subsequent approve/decline targets the backend
        const idx = state.reviews.findIndex((r) => r.id === review.id);
        if (idx >= 0) {
          state.reviews[idx].convexId = cvxReview._id;
          state.reviews[idx].id = cvxReview._id;
          persist();
        }
      }
    }).catch(() => { /* offline — keep local */ });
  }

  return { bonus, review };
}

export function submitProductReview(userId, catalogueItemId, stars, review_text) {
  const user = state.users.find((u) => u.id === userId);
  const item = state.catalogueItems.find((i) => i.id === catalogueItemId);
  if (!user || !item) return null;
  const rule = state.settings.tiers[user.tier] || state.settings.tiers.global;
  const bonus = rule.productReviewPoints;

  // 1. Optimistic local create — PENDING ONLY (same fix + reasoning as
  // submitGmbReview above: no pre-credited points, no fake approved status
  // until a merchant genuinely approves via the Reviews queue).
  const review = { id: uid('r'), userId, catalogueItemId, platform: 'in-app', stars, review_text, status: 'pending', points_awarded: 0, createdAt: now() };
  state.reviews.unshift(review);
  pushEvent(userId, 'review', `${user.name} reviewed ${item.title} (${stars}★) — awaiting approval`);
  emit();

  // 2. Convex write-through
  const client = getConvex();
  if (client) {
    client.mutation(api.reviews.createReview, {
      user_id: user.convexId || userId,
      type: 'product',
      text: review_text,
      rating: stars,
    }).then((cvxReview) => {
      if (cvxReview) {
        const idx = state.reviews.findIndex((r) => r.id === review.id);
        if (idx >= 0) {
          state.reviews[idx].convexId = cvxReview._id;
          state.reviews[idx].id = cvxReview._id;
          persist();
        }
      }
    }).catch(() => { /* offline — keep local */ });
  }

  return { bonus, review };
}

export function setReviewStatus(id, status) {
  const r = state.reviews.find((x) => x.id === id);
  if (!r) return;

  // 1. Optimistic local update
  const prevStatus = r.status;
  r.status = status;
  const user = state.users.find((u) => u.id === r.userId);
  if (user) pushEvent(user.id, 'review', `${user.name}'s Google review ${status}`);
  emit();

  // 2. Convex write-through (only for pending → approved/declined transitions)
  // Merchant Session Lock (Task 1, Step 9): approveReview/declineReview are
  // MERCHANT-ONLY — skip the write-through (local status stays, same as the
  // existing offline convention) when no merchant session is available.
  if (prevStatus === 'pending' && (status === 'approved' || status === 'declined' || status === 'resolved')) {
    const client = getConvex();
    const convexId = r.convexId || (r._isConvex ? r.id : null);
    const session = merchantSessionArgs();
    if (client && convexId && session) {
      const cvxStatus = localToConvexStatus(status);
      if (cvxStatus === 'approved') {
        client.mutation(api.reviews.approveReview, { id: convexId, ...session })
          .then((res) => {
            if (res && res.ok) {
              // Bugfix (2026-09-02, Activity Ledger / Recent Activity not
              // showing approved reviews): approveReview's mutation result is
              // ONLY { ok, points_awarded } — it does NOT return the full
              // Convex review doc (no user_id/type/text/rating/created_at).
              // The previous code spread the LOCAL row (`r`) plus a couple of
              // fields and routed it through refreshFromConvexReview() ->
              // mergeConvexReview() -> toLocalReview(), which reads Convex's
              // snake_case field names (cvx.created_at etc). Those fields were
              // never present on that fabricated object, so
              // `new Date(cvx.created_at).toISOString()` threw
              // "RangeError: Invalid time value" — silently swallowed by the
              // trailing .catch() below, meaning points_awarded was NEVER
              // corrected past its submission-time 0. Since customerLedger()
              // only shows reviews with points_awarded > 0 (by design, see
              // that function's comment), the review never appeared in the
              // Activity Ledger even though status had already flipped to
              // "approved" locally.
              //
              // Fix: patch the REAL local row directly with the two fields
              // Convex actually confirmed (status + the authoritative
              // points_awarded) — `r` is a live reference into state.reviews
              // (found via state.reviews.find at the top of this function),
              // so no re-lookup or fake-doc reconstruction is needed.
              r.status = 'approved';
              r.points_awarded = res.points_awarded;
              emit();
            }
          })
          .catch(() => { /* offline — local status stays */ });
      } else {
        // declined or resolved → Convex 'declined'. No points involved, so no
        // points_awarded correction is needed here — just confirm status
        // (already set optimistically above; re-affirming is a harmless no-op
        // and keeps this branch parallel/readable with the approve branch).
        client.mutation(api.reviews.declineReview, { id: convexId, ...session })
          .then(() => {
            r.status = 'declined';
            emit();
          })
          .catch(() => { /* offline — local status stays */ });
      }
    }
  }
}

/* ---------- Campaigns ---------- */
export function dispatchCampaign({ title, creative_url, message_body, audience_segment, targets }) {
  const campaign = {
    id: uid('cp'), title, creative_url: creative_url || '', message_body,
    audience_segment, sent_count: targets.length, clicks_count: 0, sentAt: now(),
  };
  state.campaigns.unshift(campaign);
  targets.forEach((u) => {
    const body = message_body.replace(/\{client_name\}/g, u.name.split(' ')[0]);
    u.chat = [...(u.chat || []), { id: uid('c'), from: '85 Lansdowne', text: body, ts: now(), campaign: title }];
  });
  pushEvent('owner', 'campaign', `Campaign "${title}" dispatched to ${targets.length} clients`);
  emit();
  return campaign;
}

/* ---------- Tickets & settings ---------- */
export function createTicket({ ownerId, category, priority, message }) {
  const t = { id: uid('t'), ownerId, category, priority, message, status: 'open', createdAt: now() };
  state.tickets.unshift(t);
  emit();
  return t;
}

/* ---------- Settings → Convex bridge (Step 5.5, PRD §8) ---------- */
// Contract parity: the Settings UI (Settings.jsx) calls saveTierSettings
// SYNCHRONOUSLY with a per-tier patch { key: value } and reads
// db.settings.tiers[tierKey][key]. So we keep that exact surface: local-first
// render via emit(), then a background Convex write-through (mirroring the
// merchantLogin bridge pattern from Step 3.5 and the CRM bridge from Step 4.5).
// When online, api.settings.* (convex/settings.ts, pleasant-cobra-560) is the
// source of truth; the localStorage copy is the offline/seed cache.

// Compute the FULL UI-model loyalty_rules payload from local state — the exact
// shape convex/settings.ts loyaltyRulesValidator accepts (tiers keyed by
// global|silver|gold|platinum with purchasePercent/birthdayBonus/gmbPoints/
// productReviewPoints/on). Missing tiers fall back to the seed defaults so the
// backend always receives a complete, valid document.
const loyaltyRulesPayload = () => ({
  tiers: {
    global: { ...(state.settings.tiers.global || {}) },
    silver: { ...(state.settings.tiers.silver || {}) },
    gold: { ...(state.settings.tiers.gold || {}) },
    platinum: { ...(state.settings.tiers.platinum || {}) },
  },
});

// Re-hydrate the local settings cache from the Convex merged settings doc
// (background, after a write-through or hydrate succeeds). Keeps db.settings in
// sync so components reading it synchronously always render the backend truth.
function refreshSettingsFromConvex(merged) {
  if (!merged || !merged.loyalty_rules || !merged.loyalty_rules.tiers) return false;
  state.settings.tiers = merged.loyalty_rules.tiers;
  emit();
  return true;
}

/**
 * Persist a tier-rule patch. SYNCHRONOUS local-first (the UI contract):
 * update the in-memory/localStorage copy instantly, then write the full
 * loyalty_rules payload to Convex in the background and refresh from the
 * backend's merged response. Never breaks the UI when offline.
 */
export function saveTierSettings(tierKey, patch) {
  if (!state.settings.tiers[tierKey]) return;
  state.settings.tiers[tierKey] = { ...state.settings.tiers[tierKey], ...patch };
  emit();
  const client = getConvex();
  // Merchant Session Lock (Task 1, Step 9): updateSettings is MERCHANT-ONLY —
  // skip the write-through (local tier settings stay in effect, same as the
  // existing offline convention) when no merchant session is available.
  const session = merchantSessionArgs();
  if (client && session) {
    try {
      client
        .mutation(api.settings.updateSettings, { settings: loyaltyRulesPayload(), ...session })
        .then((merged) => refreshSettingsFromConvex(merged))
        .catch(() => { /* offline — local tier settings stay in effect */ });
    } catch { /* same */ }
  }
}

/**
 * Seed the local settings cache from Convex (Step 5.5 hydration bridge).
 * Called once on module load (like hydrateCustomers in Step 4.5): renders the
 * localStorage seed instantly, then swaps in live Convex settings when the
 * query resolves. If Convex has never had loyalty_rules written
 * (updated_at.loyalty_rules === null), the local seed is written through to
 * Convex so the backend becomes the source of truth with identical values.
 *
 * getSettings itself is PUBLIC (no session args — untouched below); only the
 * conditional "seed Convex when empty" follow-up call is a write
 * (updateSettings) and is MERCHANT-ONLY, so it needs a session and is
 * skipped (keep seed, same as offline) when no merchant is logged in.
 */
let settingsHydrating = false;
export function hydrateSettings() {
  if (settingsHydrating) return;
  const client = getConvex();
  if (!client) return;
  settingsHydrating = true;
  client.query(api.settings.getSettings)
    .then((merged) => {
      settingsHydrating = false;
      if (!merged || !merged.loyalty_rules || !merged.loyalty_rules.tiers) return;
      // First successful hydrate → if Convex was empty, seed it with local values
      // so the settings page stays pixel-identical while Convex becomes the truth.
      if (merged.updated_at && merged.updated_at.loyalty_rules === null) {
        const session = merchantSessionArgs();
        if (!session) return; // no merchant logged in — keep seed, try again next hydrate
        client.mutation(api.settings.updateSettings, { settings: loyaltyRulesPayload(), ...session })
          .then((seeded) => { if (seeded) refreshSettingsFromConvex(seeded); })
          .catch(() => { /* offline — keep seed */ });
        return;
      }
      refreshSettingsFromConvex(merged);
    })
    .catch(() => { settingsHydrating = false; /* offline — stay on localStorage seed */ });
}

/** Full effective settings from Convex (async). Falls back to null when offline/error. PUBLIC — untouched. */
export function getSettings() {
  const client = getConvex();
  if (!client) return Promise.resolve(null);
  return client.query(api.settings.getSettings).catch(() => null);
}

/** Update a global WhatsApp message template on Convex (async, PRD §8). MERCHANT-ONLY. */
export function updateTemplate(templateKey, text) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve(null);
  return client.mutation(api.settings.updateTemplate, { templateKey, text, ...session }).catch(() => null);
}

/** Restore defaults on Convex (async) — deletes all settings docs, defaults fallback. MERCHANT-ONLY. */
export function resetSettings() {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve(null);
  return client.mutation(api.settings.resetSettings, session).catch(() => null);
}

/* ---------- Derived ---------- */
export function customers() { return state.users.filter((u) => u.role === 'customer'); }
// Widened by design (docs/superpowers/specs/2026-09-30-dashboard-real-data-design.md):
// returns every pending review, any platform — name kept as-is for callers.
export function pendingGmbReviews() { return state.reviews.filter((r) => r.status === 'pending'); }
export function activityFeed() { return state.events.slice(0, 40); }

// Design spec: docs/superpowers/specs/2026-09-30-dashboard-real-data-design.md
// SEPARATE module-scoped cache for the real customer-activity feed pulled
// from api.dashboard.getRecentCustomerActivity — kept OUT of state.events on
// purpose (never persisted to localStorage, never written by pushEvent) so
// this stays a pure read-time merge, same local-first hydrate-then-subscribe
// shape as hydrateActiveCustomers()/activeCustomers() and the dashboard
// summary cache above.
let recentActivityCache = []; // RAW server rows: {id, customerId, customerName, kind, itemTitle?, createdAt} — converted on read, not on fetch
let recentActivityHydrating = false;

// The Dashboard ACTION map (src/pages/merchant/Dashboard.jsx) only defines
// icons for purchase/review/points/campaign/like/catalogue/message_action.
// Map each server `kind` onto the closest existing key on purpose (rather
// than leaning on Dashboard.jsx:181's `ACTION[e.type] || ACTION.purchase`
// fallback for everything): like -> like (exact), review -> review (exact),
// cart_add -> purchase (adding to a cart is the closest purchase-funnel
// signal the current icon set has), lookbook_view -> catalogue (a lookbook
// IS the catalogue experience), event_link_click -> campaign (an event link
// click is a response to a merchant-sent campaign/message).
// video_call_requested (design spec 2026-11-25) -> purchase, same bucket as
// order_placed/cart_add directly above — all three are piece-tied customer
// interest signals and this icon set has no dedicated "consultation" key.
// wishlist_add (design spec 2026-11-30) -> purchase, same reasoning again —
// a wishlist save is another piece-tied customer interest signal.
const ACTIVITY_KIND_TO_LOCAL_TYPE = {
  like: 'like',
  review: 'review',
  cart_add: 'purchase',
  lookbook_view: 'catalogue',
  event_link_click: 'campaign',
  order_placed: 'purchase',
  video_call_requested: 'purchase',
  wishlist_add: 'purchase',
};

// Short plain-English text per activity kind — omits the item name whenever
// itemTitle is missing/undefined so a row never literally reads "undefined".
function activityItemText(kind, itemTitle) {
  const withItem = (verb) => (itemTitle ? `${verb} ${itemTitle}` : verb);
  if (kind === 'like') return withItem('Liked');
  if (kind === 'cart_add') return itemTitle ? `Added ${itemTitle} to cart` : 'Added an item to cart';
  if (kind === 'lookbook_view') return 'Viewed a lookbook';
  if (kind === 'event_link_click') return 'Opened an event link';
  if (kind === 'order_placed') return itemTitle ? `Placed an order · ${itemTitle}` : 'Placed an order';
  if (kind === 'video_call_requested') return itemTitle ? `Requested a video call · ${itemTitle}` : 'Requested a video call';
  if (kind === 'wishlist_add') return itemTitle ? `Added to wishlist · ${itemTitle}` : 'Added to wishlist';
  return 'Submitted a review'; // kind === 'review'
}

// Convert one server activity row into the local pushEvent() shape
// ({id, userId, type, text, ts}). customerId is the server's Convex user id
// — resolved to the matching local row's convexId (mergeConvexCustomer
// stamps convexId while keeping the pre-existing local id, see that
// function's comment) so the SAME db.users.find(u => u.id === X) lookup
// Dashboard.jsx/Customers.jsx already use resolves a real name. Items with
// no matching local row are skipped entirely — never fabricated.
function toLocalActivityEvent(item, usersByConvexId) {
  const localUser = usersByConvexId.get(item.customerId);
  if (!localUser) return null;
  return {
    id: item.id,
    userId: localUser.id,
    type: ACTIVITY_KIND_TO_LOCAL_TYPE[item.kind] || 'purchase',
    text: activityItemText(item.kind, item.itemTitle),
    ts: new Date(item.createdAt).toISOString(),
  };
}

/**
 * Background hydrate: pull the newest real customer-activity rows from
 * Convex and replace recentActivityCache with the RAW server rows
 * (unconverted — still {id, customerId, customerName, kind, itemTitle?,
 * createdAt}), then emit(). Conversion to the local event shape now happens
 * at READ time in recentActivityByCustomer() below, not here — this hydrate
 * runs concurrently with hydrateCustomers() from hydrateAllMerchantData(),
 * and converting here against whichever state.users snapshot happens to
 * exist at THIS exact moment could permanently skip rows for customers that
 * simply hadn't merged in yet. Deferring conversion to the read that already
 * re-runs on every emit() removes that race entirely. Same self-guard +
 * fail-silently ("offline — keep last-known cache") convention as
 * hydrateDashboardSummary() above. Never writes into state.events /
 * localStorage.
 */
export function hydrateRecentCustomerActivity() {
  if (recentActivityHydrating) return;
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return;
  recentActivityHydrating = true;
  client.query(api.dashboard.getRecentCustomerActivity, { limit: 50, ...session })
    .then((rows) => {
      recentActivityHydrating = false;
      if (!Array.isArray(rows)) return;
      recentActivityCache = rows;
      emit();
    })
    .catch(() => { recentActivityHydrating = false; /* offline — keep last-known cache */ });
}

/**
 * Dashboard "Recent activity" redesign — one row per customer instead of
 * one row per event. Derives from state.events PLUS the RAW
 * recentActivityCache rows above, converted to the local event shape RIGHT
 * HERE using whatever state.users looks like on THIS call (no new Convex
 * round-trip either way — the raw rows were already pulled by
 * hydrateRecentCustomerActivity()). Doing the customerId -> local-user match
 * at read time instead of at fetch time means a call that runs after
 * hydrateCustomers() finishes will pick up customers that merged in later,
 * every emit() already re-runs this, so a not-yet-merged customer's rows
 * simply appear once their record shows up — no reload needed, no race
 * against which hydrate call lands first: group events by userId, keep only
 * each customer's single MOST RECENT event as that row's preview, then sort
 * the resulting per-customer rows by that timestamp descending — so
 * whichever customer did something most recently overall sits at the top,
 * regardless of how many other events they have piled up underneath.
 *
 * The 'owner'/'system' pseudo-events (pushEvent('owner', ...) for catalogue
 * adds / campaign dispatches) are kept as their own row — they are not tied
 * to a real customer id, so they group under the literal 'owner' key exactly
 * like any other id would; db.users has no 'owner' role='customer' row so
 * Dashboard's name lookup already falls back to "Boutique" for these, same
 * as the old flat feed did.
 */
export function recentActivityByCustomer() {
  const usersByConvexId = new Map(state.users.filter((u) => u.convexId).map((u) => [u.convexId, u]));
  const convertedCache = recentActivityCache
    .map((item) => toLocalActivityEvent(item, usersByConvexId))
    .filter(Boolean);
  const seenIds = new Set();
  const combined = [];
  for (const e of state.events) {
    if (seenIds.has(e.id)) continue;
    seenIds.add(e.id);
    combined.push(e);
  }
  for (const e of convertedCache) {
    if (seenIds.has(e.id)) continue;
    seenIds.add(e.id);
    combined.push(e);
  }
  const latestByUser = new Map(); // userId -> most recent event for that user
  for (const e of combined) {
    const prev = latestByUser.get(e.userId);
    if (!prev || (e.ts || '') > (prev.ts || '')) latestByUser.set(e.userId, e);
  }
  return [...latestByUser.values()].sort((a, b) => (b.ts || '').localeCompare(a.ts || ''));
}
export function customerLedger(userId) {
  const ledger = state.pointsLedger.filter((l) => l.userId === userId).map((l) => ({ ...l, kind: 'points' }));
  const orders = state.orders.filter((o) => o.userId === userId).map((o) => ({ ...o, kind: 'order' }));
  // Activity Ledger fix (2026-09-02): only show reviews that have actually
  // been approved. A freshly submitted review sits at points_awarded: 0
  // until the merchant approves it (convex/reviews.ts createReview sets 0,
  // approveReview sets the real tier-bonus value — see toLocalReview's
  // comment in this file). Including a still-pending review here produced a
  // useless "+0" placeholder row with no real information; the merchant
  // already sees pending reviews in the separate Reviews approval queue
  // (pendingGmbReviews(), rendered in Customers.jsx's "reviews" filter tab),
  // so hiding them from this tab loses nothing — it just removes noise.
  // Approved reviews (points_awarded > 0) are unaffected and still show
  // their real "+N" value via the existing render logic in Customers.jsx.
  const reviews = state.reviews
    .filter((r) => r.userId === userId && (r.points_awarded ?? 0) > 0)
    .map((r) => ({ ...r, kind: 'review' }));
  return [...orders, ...reviews, ...ledger].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}
export function derivedMetrics() {
  const cs = customers();
  const loyaltyRevenue = state.orders.reduce((s, o) => s + o.finalTotal, 0);
  const localPointsIssued = state.pointsLedger.filter((l) => l.action === 'earned').reduce((s, l) => s + l.points, 0);
  // Prefer the real Convex-wide counts once hydrateDashboardSummary() has
  // filled the cache — NEVER add the server and local values together (one
  // or the other, never both, per the design's anti-double-counting rule).
  // Cache empty (not yet hydrated, or offline) → keep the existing local calc.
  const totalCustomers = dashboardSummaryCache ? dashboardSummaryCache.totalCustomers : cs.length;
  const pointsIssued = dashboardSummaryCache ? dashboardSummaryCache.pointsIssued : localPointsIssued;
  return {
    totalCustomers,
    loyaltyRevenue,
    pointsIssued,
    pendingReviews: pendingGmbReviews().length,
    birthdaysToday: cs.filter((c) => c.birthday === todayMD()).length,
    anniversariesToday: cs.filter((c) => c.anniversary === todayMD()).length,
  };
}
function todayMD() { const d = new Date(); return `${d.getMonth() + 1}-${d.getDate()}`; }

/* ---------- Sessions (180-day customer, merchant) ---------- */
const CUST_KEY = 'loyaltyos_customer_session';
const MERC_KEY = 'loyaltyos_merchant_session';
export function saveCustomerSession(id, token) { localStorage.setItem(CUST_KEY, JSON.stringify({ id, token, ts: Date.now() })); }
export function getCustomerSession() {
  try {
    const s = JSON.parse(localStorage.getItem(CUST_KEY));
    if (!s) return null;
    if (Date.now() - s.ts > 180 * 864e5) { localStorage.removeItem(CUST_KEY); return null; }
    return validateLookbook(s.id, s.token) ? s : null;
  } catch { return null; }
}
export function clearCustomerSession() { localStorage.removeItem(CUST_KEY); }
// Merchant session: stores ONLY the 256-bit token issued by Convex + an id.
// The password is never stored here (or anywhere in the browser).
export function saveMerchantSession(id, token) {
  localStorage.setItem(MERC_KEY, JSON.stringify({ id, token: token || null, ts: Date.now() }));
}
export function getMerchantSession() {
  try {
    const s = JSON.parse(localStorage.getItem(MERC_KEY));
    if (!s) return null;
    // Session cache: return the local user when a session token exists.
    // (Server-side expiry is enforced by Convex auth on the next step when we
    //  fully swap session checks to the backend. The UI guards remain local.)
    return state.users.find((u) => u.id === s.id && u.role === 'merchant') ? s : null;
  } catch { return null; }
}
export function clearMerchantSession() { localStorage.removeItem(MERC_KEY); }

/* ---------- Virtual Events (Phase 5, Feature C) — Campaigns.jsx "Event Setter" bridge ---------- */
// Thin wrappers over convex/events.ts, same merchantSessionArgs() pattern as
// createLookbook/getLookbooksForSelector above — MERCHANT-ONLY, session-gated,
// local-first-render-free (events have no local/offline seed, so a missing
// session or client simply yields an empty list / a null result, matching
// this file's existing offline convention).

/** List events, soonest-first (async). MERCHANT-ONLY. */
export function getEvents() {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve([]);
  return client.query(api.events.getEvents, session).catch(() => []);
}

/** Create a draft event on Convex (async). MERCHANT-ONLY. */
export function createEvent(args) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve({ ok: false });
  return client.mutation(api.events.createEvent, { ...args, ...session })
    .then((doc) => (doc ? { ok: true, event: doc } : { ok: false }))
    .catch(() => ({ ok: false }));
}

/**
 * Ask Gemini to draft an event invitation message (async). MERCHANT-ONLY.
 *
 * FIX: convex/events.ts's generateEventDraft is an `internalAction`, not a
 * public `action` — internal Convex functions are never exposed on the
 * generated `api.*` surface, so there was no `api.events.generateEventDraft`
 * for a client to call at all (this used to throw "Could not find public
 * function" regardless of whether GEMINI_API_KEY was set). Fixed by adding
 * generateEventDraftPublic, a thin public wrapper in convex/events.ts that
 * mirrors dispatchEvent's session-guard-then-delegate shape (checkMerchantSession
 * then ctx.runAction into the real internal action). This call site now
 * points at that wrapper and passes through the merchant session it requires.
 */
export async function generateEventDraftRemote(eventId, eventTitle) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return null;
  try {
    return await client.action(api.events.generateEventDraftPublic, { eventId, eventTitle, ...session });
  } catch {
    return null;
  }
}

/** Dispatch an event's WhatsApp invitations (async). MERCHANT-ONLY. */
export function dispatchEventRemote(eventId) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve({ ok: false });
  return client.action(api.events.dispatchEvent, { eventId, ...session })
    .then((res) => ({ ok: true, ...res }))
    .catch((err) => ({ ok: false, error: err?.message || 'Dispatch failed.' }));
}

/* ---------- Dashboard Notifications (bell icon) → Convex bridge ---------- */
// Design spec: docs/superpowers/specs/2026-09-04-dashboard-notifications-design.md
// Contract parity: function names mirror convex/notifications.ts. Same
// local-first hydrate-then-subscribe/emit shape as hydrateCustomers()/
// customers() above — Shell.jsx calls hydrateNotifications() on mount (fire
// the fetch) and notifications() synchronously (read the cached result),
// re-rendering via the same subscribe()/emit() flow every other bridge in
// this file already uses. Unlike customers()/state.users, notifications have
// no localStorage/offline seed (seed.js is out of scope — see CLAUDE.md
// 5.4 — and this data is 100% merchant-internal, generated only by the daily
// cron), so the cache lives in a module-scoped array here, the same idea as
// the paginatedCustomers cache above, not a new state.* field.
let notificationsCache = [];
let notificationsHydrating = false;

/**
 * Background hydrate: pull the last-30-days notification rows from Convex
 * and replace the local cache, then emit() so Shell.jsx's useDb()-style
 * subscribe() re-renders with the real unseen count / row list. Self-guards
 * against overlapping concurrent calls, same as hydrateCatalogue()/
 * hydrateCustomers() above.
 */
export function hydrateNotifications() {
  if (notificationsHydrating) return;
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return;
  notificationsHydrating = true;
  client.query(api.notifications.getNotifications, session)
    .then((rows) => {
      notificationsHydrating = false;
      if (!Array.isArray(rows)) return;
      notificationsCache = rows;
      emit();
    })
    .catch(() => { notificationsHydrating = false; /* offline — keep last-known cache */ });
}

/** Synchronous reader for the cached notification rows (newest-first, as returned by Convex). */
export function notifications() { return notificationsCache; }

/**
 * Mark every currently-cached row seen (called when the bell panel opens).
 * Optimistically flips the local cache to seen:true first (so the red dot
 * clears immediately without waiting on the round-trip), then confirms with
 * Convex and re-hydrates to pick up anything that arrived in between.
 */
export function markAllSeenRemote() {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve({ ok: false });
  notificationsCache = notificationsCache.map((n) => ({ ...n, seen: true }));
  emit();
  return client.mutation(api.notifications.markAllSeen, session)
    .then((res) => { hydrateNotifications(); return { ok: true, ...res }; })
    .catch((err) => ({ ok: false, error: err?.message || 'Could not mark notifications seen.' }));
}

/**
 * Delete one notification row (kebab menu → Delete). Optimistically removes
 * it from the local cache first, then confirms with Convex. Only ever
 * touches the notifications table server-side (convex/notifications.ts) —
 * never the underlying birthday/anniversary customer data.
 */
export function deleteNotificationRemote(notificationId) {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return Promise.resolve({ ok: false });
  notificationsCache = notificationsCache.filter((n) => n._id !== notificationId);
  emit();
  return client.mutation(api.notifications.deleteNotification, { notificationId, ...session })
    .catch((err) => { hydrateNotifications(); return { ok: false, error: err?.message || 'Delete failed.' }; });
}

/* ---------- Customer Activity Intelligence Part 3b (Dashboard section) → Convex bridge ---------- */
// Design spec: docs/superpowers/specs/2026-09-07-customer-activity-intelligence-design.md
// Part 3a (commit 8e0323a) built the merchant-guarded convex/ai.ts:getActiveCustomers
// query. This bridge wires it into the app the same local-first hydrate-then-subscribe
// shape as hydrateNotifications()/notifications() above: a module-scoped cache array,
// a background hydrate function that fires the Convex query and emit()s on success, and
// a synchronous reader Dashboard.jsx can call on every render via useDb()'s subscribe().
let activeCustomersCache = [];
let activeCustomersHydrating = false;

/**
 * Background hydrate: pull the last-7-days active-customer rows (name +
 * activity count + latestSummary, already sorted most-active-first by the
 * query itself) from Convex and replace the local cache, then emit() so
 * Dashboard's useDb()-style subscribe() re-renders. Self-guards against
 * overlapping concurrent calls, same as hydrateNotifications() above.
 */
export function hydrateActiveCustomers() {
  if (activeCustomersHydrating) return;
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return;
  activeCustomersHydrating = true;
  client.query(api.ai.getActiveCustomers, session)
    .then((rows) => {
      activeCustomersHydrating = false;
      if (!Array.isArray(rows)) return;
      activeCustomersCache = rows;
      emit();
    })
    .catch(() => { activeCustomersHydrating = false; /* offline — keep last-known cache */ });
}

/** Synchronous reader for the cached active-customer rows (most-active-first, as returned by Convex). */
export function activeCustomers() { return activeCustomersCache; }

/* ---------- Delight Desk real-data bridge (Dashboard summary + activity) ---------- */
// Design spec: docs/superpowers/specs/2026-09-30-dashboard-real-data-design.md
// Same local-first hydrate-then-subscribe shape as hydrateActiveCustomers()/
// activeCustomers() directly above: a module-scoped cache, a background
// hydrate function that self-guards against overlapping calls and leaves the
// cache untouched on any failure ("offline — keep last-known cache"), and a
// synchronous reader consumed inside derivedMetrics() below. Dashboard.jsx is
// not edited — it keeps calling derivedMetrics()/recentActivityByCustomer()
// exactly as before; only their internals change.
let dashboardSummaryCache = null; // null = not yet hydrated (keep local calc); else {totalCustomers, pointsIssued}
let dashboardSummaryHydrating = false;

/**
 * Background hydrate: pull the real merchant-wide {totalCustomers,
 * pointsIssued} counts from Convex and replace the summary cache, then
 * emit() so Dashboard's useDb()-style subscribe() re-renders. Self-guards
 * against overlapping concurrent calls, same as hydrateActiveCustomers().
 */
export function hydrateDashboardSummary() {
  if (dashboardSummaryHydrating) return;
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return;
  dashboardSummaryHydrating = true;
  client.query(api.dashboard.getDashboardSummary, session)
    .then((res) => {
      dashboardSummaryHydrating = false;
      if (!res) return;
      dashboardSummaryCache = { totalCustomers: res.totalCustomers, pointsIssued: res.pointsIssued };
      emit();
    })
    .catch(() => { dashboardSummaryHydrating = false; /* offline — keep last-known cache */ });
}

/* ---------- Client onboarding & magic links ---------- */
const mdFromDate = (iso) => {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getMonth() + 1}-${d.getDate()}`;
};
const slugify = (s) =>
  (s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'client';
const genToken = () => {
  try {
    return (crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '').slice(0, 12));
  } catch {
    return Array.from({ length: 44 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
  }
};
export function waDigits(n) { return String(n || '').replace(/[^0-9]/g, ''); }

/**
 * Core local onboarding: creates the customer row + a local magic token and
 * returns { user, magicLink } — the synchronous contract the /join
 * self-onboarding flow and same-browser demo rely on (shape is NEVER changed).
 */
function createLocalCustomer({ name, whatsapp, calling, birthday, anniversary, city, country, note }) {
  const existing = customers();
  let id = slugify(name);
  let n = 1;
  while (existing.some((c) => c.id === id)) { id = `${slugify(name)}-${n++}`; }
  const token = genToken();
  const user = {
    id,
    email: null,
    mobile: waDigits(whatsapp || calling),
    whatsapp: waDigits(whatsapp),
    password_hash: null,
    magic_token: token,
    role: 'customer',
    name: (name || 'New Client').trim(),
    points: 0,
    birthday: mdFromDate(birthday),
    anniversary: mdFromDate(anniversary),
    tier: 'silver',
    custom_tags: [],
    measurements: {},
    staff_notes: note ? [{ id: uid('n'), text: note, ts: now(), by: 'Onboarding' }] : [],
    chat: [],
    location: { city: city || '', country: country || 'India' },
  };
  state.users.push(user);
  pushEvent(user.id, 'onboard', `${user.name} onboarded · magic link issued`);
  emit();
  const magicLink = `/lookbook?id=${id}&token=${token}`;
  return { user, magicLink };
}

/**
 * Onboarding (Join flow): creates a local profile (synchronous) then triggers
 * a Convex write-through (async) to persist the customer (mobile-unique check).
 * Keeps sync return shape so /join doesn't need to be async.
 */
export function onboardCustomer(f) {
  const mobile = waDigits(f.whatsapp || f.calling);
  const digits = mobile.replace(/\D/g, '');
  if (digits.length !== 10) return { error: "Please enter a valid 10-digit mobile number" };

  const local = createLocalCustomer(f);
  const client = getConvex();
  if (client) {
    client
      .mutation(api.customers.createCustomer, {
        mobile,
        name: (f.name || 'New Client').trim(),
        ...(f.birthday ? { birthday: mdFromDate(f.birthday) } : {}),
        ...(f.anniversary ? { anniversary: mdFromDate(f.anniversary) } : {}),
      })
      .then((res) => {
        if (res.ok) {
          syncMagicLinkCustomer(res.customer, local.user.magic_token, res.id);
          // A new customer means the warmed selection list is now stale.
          selectorCache.customers = null;
        }
      })
      .catch(() => { /* offline — keep local */ });
  }
  return local;
}

/**
 * Merchant Client Onboarding (magic-link fix): creates the customer on Convex
 * (createCustomer — unique per WhatsApp number) and rotates a BACKEND-issued
 * magic token (generateMagicToken). The returned link is keyed to the Convex
 * user id, so the client can open their PERSONAL MODULE directly from ANY
 * device — Lookbook.jsx validates via api.auth.validateMagicToken instead of
 * the local-only sync check. Falls back to the local link when Convex is
 * unreachable (same-browser demo keeps working).
 */
export async function onboardCustomerRemote(f, options = {}) {
  const client = getConvex();
  if (!client) return createLocalCustomer(f);

  // Scope A (merchant Onboarding form): send the merchant session so the
  // VVIP guard in convex/customers.ts accepts a ticked VVIP box, and surface
  // real backend errors instead of the silent local fallback. The public
  // /join path never passes options.asMerchant, so it keeps the old behaviour.
  const asMerchant = options.asMerchant === true;
  const session = merchantSessionArgs();
  // A VVIP tick with no signed-in merchant can never pass the backend guard —
  // stop before any network call and tell the merchant to sign in again.
  if (asMerchant && f.vvip && !session) {
    return { error: 'Not logged in — please sign in again.' };
  }

  const mobile = waDigits(f.whatsapp || f.calling);
  try {
    // One WhatsApp number = ONE profile (createCustomer refuses duplicates and
    // returns the existing id — re-onboarding then just rotates the token).
    const created = await client.mutation(api.customers.createCustomer, {
      mobile,
      name: (f.name || 'New Client').trim(),
      ...(f.birthday ? { birthday: mdFromDate(f.birthday) } : {}),
      ...(f.anniversary ? { anniversary: mdFromDate(f.anniversary) } : {}),
      ...(f.whatsapp_consent ? { whatsapp_consent: true } : {}),
      // Phase 5 (Feature C, Virtual Events + VVIP) — mirrors whatsapp_consent's
      // "only send when truthy" shape immediately above.
      ...(f.vvip ? { vvip: true } : {}),
      // Merchant session — the backend only checks it when vvip is true, so a
      // signed-in merchant sends it for every onboarding (harmless otherwise).
      ...(asMerchant && session ? session : {}),
    });
    // IMPROVEMENT: Handle existing customer (no dup) -> rotate token.
    if (created && !created.ok) {
        return { error: created.error };
    }
    
    // If it's a duplicate or new, we proceed to magic token generation.
    // If it's a new customer, created.id is the new one.
    // If it's existing, created.existingId is the existing one.
    const cvxId = created && (created.id || created.existingId);

    // Rotate/issue the 256-bit magic token on Convex (180-day validity).
    // Merchant Session Lock (Task 1, Step 9): switched from the deprecated
    // api.auth.generateMagicToken alias to api.auth.generateMagicTokenSelf —
    // the PUBLIC variant with byte-identical behavior (see convex/auth.ts's
    // deprecation comment on generateMagicToken).
    const linkRes = await client.mutation(api.auth.generateMagicTokenSelf, {
      mobile,
      ...(typeof location !== 'undefined' ? { baseUrl: location.origin } : {}),
    });
    if (!linkRes || !linkRes.user || !cvxId) return { error: 'Customer saved, but the magic link could not be created. Please try again.' };

    // BUG FIX: generateMagicTokenSelf's linkRes.user goes through auth.ts's
    // toPublicUser projection, which has no whatsapp_consent/vvip fields (it's
    // shared with merchant login, which has no business returning those) — so
    // using it as-is here left the just-onboarded local row with
    // whatsapp_consent/vvip undefined until the next hydrateCustomers() call
    // self-healed it from createCustomer's own (correct) response. Patch the
    // two fields back in from created.customer, which already carries the
    // true saved values (including the upgrade-only re-onboarding path),
    // before this reaches syncMagicLinkCustomer/toLocalCustomer.
    const userForSync = created && created.customer
      ? { ...linkRes.user, whatsapp_consent: created.customer.whatsapp_consent, vvip: created.customer.vvip }
      : linkRes.user;

    // Stamp a local row keyed by the CONVEX id so likes/checkout/ledger and
    // the same-browser session all target the backend-backed customer. The
    // result card preserves the merchant-entered city/country via fallback.
    const synced = syncMagicLinkCustomer(userForSync, linkRes.token, cvxId, {
      location: { city: f.city || '', country: f.country || 'India' },
    });
    if (!synced) return { error: 'Customer saved, but the magic link could not be created. Please try again.' };

    // BUG FIX: the onboarding form's "Staff note (optional)" field (f.note)
    // used to be silently dropped here — createCustomer's Convex args have no
    // note field, so it never reached the database, and the CRM's Staff Notes
    // tab showed "No private notes yet" even when a note was typed at
    // onboarding time. Reuse the EXISTING, already-working addStaffNote
    // bridge (same one the CRM's own "Add Note" button calls) as a SECOND
    // call right after customer creation succeeds — this keeps createCustomer
    // (a public, unguarded function reachable from /join) untouched, and
    // writes the note in the exact same { text, date/ts, author } shape the
    // Staff Notes tab already renders. Only fires when a note was actually
    // typed; a brand-new customer (only-just synced) always has an empty
    // local staff_notes array, so no merge/duplicate-check is needed here.
    if (f.note && f.note.trim()) {
      addStaffNote(synced.id, f.note.trim(), 'Onboarding');
    }

    // A new/reactivated customer means the warmed customer selection list is
    // now stale — drop it so the next read re-fetches from Convex.
    selectorCache.customers = null;

    return {
      user: synced,
      magicLink: `/lookbook?id=${linkRes.user.id}&token=${linkRes.token}`,
    };
  } catch (err) {
    // Scope A: the merchant form surfaces the real error (e.g. the VVIP guard)
    // instead of faking a local-only success. Prefer the ConvexError payload
    // (err.data), then a cleaned err.message with Convex's wrapper prefixes
    // stripped, then a plain fallback.
    if (asMerchant) {
      let message;
      if (typeof err.data === 'string' && err.data.length > 0) {
        message = err.data;
      } else if (err.message) {
        message = err.message
          .replace(/^\[CONVEX[^\]]*\]/, '')
          .replace(/^Uncaught ConvexError:/, '')
          .trim();
      }
      return { error: message || 'Something went wrong — please try again.' };
    }
    return createLocalCustomer(f); // offline / Convex error → same-browser local link (unchanged)
  }
}

/**
 * Upsert the local view of a Convex-validated customer, keyed by their Convex
 * id, and stamp the validated magic token so this browser validates locally on
 * subsequent visits (180-day session + instant likes/checkout). Returns the
 * merged local-shaped row, or null when no id is available.
 */
export function syncMagicLinkCustomer(publicUser, token, cvxId, fallback) {
  const id = String((publicUser && publicUser.id) || cvxId || '');
  if (!id) return null;
  const base = {
    ...toLocalCustomer({ ...publicUser, id }),
    magic_token: token,
    magic_token_created_at: publicUser.magic_token_created_at || null,
    convexId: id,
  };
  const idx = state.users.findIndex((u) => u.id === id || u.convexId === id);
  if (idx >= 0) {
    state.users[idx] = {
      ...state.users[idx],
      ...base,
      id,
      location: state.users[idx].location || (fallback && fallback.location) || null,
    };
  } else {
    state.users.push({ ...base, location: (fallback && fallback.location) || null });
  }
  emit();
  return state.users.find((u) => u.id === id) || null;
}
export const waMessage = (user, magicLink) =>
  `Namaste ${(user.name || '').split(' ')[0]}, welcome to 85 Lansdowne 🖤 Your personal boutique link is ready — tap it when you're ready to browse:\n${location.origin}${magicLink}`;

/**
 * Merchant hydrate-on-mount bundle (2026-09-15, merchant-hydration-fix spec).
 *
 * The one convenience call Shell.jsx fires once per valid session token (on
 * fresh login, reload, AND new tab) to close the persisted-session reload gap:
 * hydration previously fired only from merchantLogin()'s success handler
 * (never on a reload that restores the session from localStorage) and from
 * module import (which runs BEFORE the session is resolvable → silent no-op).
 *
 * Bundles the full warm set:
 *   1. hydrateCustomers()          → full A-Z list → drives the `Showing X of Y` count
 *   2. hydrateCatalogue()          → Lookbook Manager items
 *   3. hydrateReviews()            → Dashboard + CRM reviews
 *   4. hydrateCustomersPage(0, …)  → the PAGINATED page-0 cache Customers.jsx
 *                                    actually renders — the missing warm that
 *                                    caused "56 of … but 0 rows" on reload
 *   5. hydrateSettings()           → loyalty tier rules (public query, always safe)
 *   6. selectorCache warm          → Templates' customer dropdown + Campaigns'
 *                                    designer dropdown, which fetch fresh per
 *                                    call and read only selectorCache (see
 *                                    getCustomers/getLookbooksForSelector) — so
 *                                    warming the cache here reaches both pages
 *                                    WITHOUT editing Templates.jsx/Campaigns.jsx
 *   7. hydrateDashboardSummary()   → real totalCustomers/pointsIssued counts
 *                                    for derivedMetrics() (Delight Desk cards)
 *   8. hydrateRecentCustomerActivity() → real like/cart/view/click/review rows
 *                                    merged into recentActivityByCustomer()
 *
 * Every hydrate callee self-guards via its own `xHydrating` flag, so this is
 * idempotent and race-safe alongside merchantLogin()'s existing trigger and the
 * module-load calls below. Skips entirely when no valid merchant session exists.
 */
export function hydrateAllMerchantData() {
  const client = getConvex();
  const session = merchantSessionArgs();
  if (!client || !session) return; // no valid merchant session — nothing to warm

  hydrateCustomers();
  hydrateCatalogue();
  hydrateReviews();
  hydrateCustomersPage(0, CUSTOMERS_PAGE_SIZE);
  hydrateSettings();
  hydrateDashboardSummary();
  hydrateRecentCustomerActivity();

  // Warm the selector cache the two dropdown bridges read from FIRST. Fetched
  // directly (not via getCustomers()/getLookbooksForSelector()) so a stale empty
  // cache can't short-circuit the warm; success overwrites the cache, failure
  // leaves it as-is so the next real call falls back to a fresh fetch.
  client.query(api.customers.getCustomers, session)
    .then((rows) => { if (Array.isArray(rows)) selectorCache.customers = rows; })
    .catch(() => { /* offline — bridge falls back to fresh fetch */ });
  client.query(api.lookbooks.getLookbooksForSelector, session)
    .then((rows) => { if (Array.isArray(rows)) selectorCache.lookbooksSelector = rows; })
    .catch(() => { /* offline — bridge falls back to fresh fetch */ });
}

// Eagerly load on module import so a fresh page load (e.g. straight to /login)
// can read `state` without a prior getData() call. Placed here — after `state` is
// initialized to null — to avoid a temporal-dead-zone access inside load().
state = load();
// Step 4.5 CRM bridge: after the eager load, hydrate the customer list from
// Convex in the background. Pages reading customers()/derivedMetrics() render
// the localStorage seed instantly, then emit() swaps in the live Convex rows
// (merchant CRM + Delight Desk) as soon as the query resolves.
hydrateCustomers();
// Step 5.5 Settings bridge: hydrate loyalty_rules from Convex in the background
// too. /merchant/settings renders the localStorage seed instantly, then swaps
// in the live Convex settings (with a seed-on-first-hydrate when Convex is
// empty) — same hydration approach as the CRM bridge above.
hydrateSettings();
// Step 6.2 Catalogue bridge: hydrate catalogue items from Convex in the
// background. /merchant/catalogue renders the localStorage seed instantly, then
// swaps in the live Convex items as lookbooks are fetched.
hydrateCatalogue();
// Step 8.2 Reviews bridge: hydrate pending reviews from Convex in the
// background. /merchant/dashboard and /merchant/customers render the
// localStorage seed instantly, then swap in live Convex reviews.
hydrateReviews();
// Dashboard Notifications bridge: hydrate the bell panel's data in the
// background too, same no-op-until-session-exists guard as the bridges
// above (merchantSessionArgs() returns null before login, so this is a
// harmless early no-op on a fresh /login page load).
hydrateNotifications();
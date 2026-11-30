import { mutation, query } from "./_generated/server";
import { v } from "convex/values";
import { rateLimiter } from "./rateLimits";

/**
 * LoyaltyOS Boutique — Wishlist backend.
 * Design spec: docs/superpowers/specs/2026-11-30-wishlist-and-bag-remove-design.md
 *
 * This file owns the NEW wishlist_items table only, mirroring
 * convex/videoCalls.ts's patterns exactly (magic-link validation, rate
 * limiting, activity row) — no existing table or function is touched.
 *
 * All three functions below are PUBLIC and magic-link gated (same validation
 * shape as videoCalls.requestVideoCall / getMyRecentVideoCallRequests) — the
 * customer's own browser carries no merchant session.
 */

const MAGIC_LINK_DAYS = 180; // PRD §3.2 — same lifespan as auth.ts / videoCalls.ts
const DAY_MS = 86_400_000;
const MAX_WISHLIST_SIZE = 100;

/**
 * addToWishlist — PUBLIC, magic-link gated. Validates the caller exactly
 * like requestVideoCall, applies the wishlistByCustomer rate limit, then
 * checks the piece exists and is not deleted. Saving an already-saved piece
 * returns { ok:true, alreadySaved:true } and writes nothing (no duplicate
 * row). A customer at the 100-piece cap gets { ok:false, error } with
 * nothing written. Otherwise inserts the wishlist_items row and exactly one
 * customer_activity_events row (action "wishlist_add"). Never writes a
 * notifications row. Never returns another customer's data.
 */
export const addToWishlist = mutation({
  args: {
    id: v.string(),
    token: v.string(),
    catalogue_item_id: v.id("catalogue_items"),
  },
  handler: async (ctx, { id, token, catalogue_item_id }) => {
    // --- Magic-link validation (mirrors videoCalls.requestVideoCall) ---
    const customer = await ctx.db
      .query("users")
      .withIndex("by_magic_token", (q) => q.eq("magic_token", token))
      .first();
    if (!customer || customer.role !== "customer") {
      return { ok: false, error: "We could not verify your link. Please reopen it from WhatsApp." };
    }
    if (String(customer._id) !== id) {
      return { ok: false, error: "We could not verify your link. Please reopen it from WhatsApp." };
    }
    if (customer.is_deleted === true) {
      return { ok: false, error: "We could not verify your link. Please reopen it from WhatsApp." };
    }
    const createdAt = customer.magic_token_created_at;
    if (!createdAt || Number.isNaN(createdAt)) {
      return { ok: false, error: "Your link has expired. Please ask the boutique for a new one." };
    }
    if (Date.now() > createdAt + MAGIC_LINK_DAYS * DAY_MS) {
      return { ok: false, error: "Your link has expired. Please ask the boutique for a new one." };
    }

    // --- Rate limit (non-throwing, same convention as requestVideoCall) ---
    const rl = await rateLimiter.limit(ctx, "wishlistByCustomer", { key: String(customer._id) });
    if (!rl.ok) {
      return { ok: false, error: "Too many requests in a short time — please try again in a minute.", rateLimited: true };
    }

    // --- Piece must exist and not be deleted ---
    const item = await ctx.db.get(catalogue_item_id);
    if (!item || item.is_deleted === true) {
      return { ok: false, error: "This piece is no longer available." };
    }

    // --- Existing wishlist rows for this customer (duplicate check + cap) ---
    const existing = await ctx.db
      .query("wishlist_items")
      .withIndex("by_customer_item", (q) => q.eq("customer_id", customer._id))
      .collect();

    const alreadySaved = existing.some((row) => row.catalogue_item_id === catalogue_item_id);
    if (alreadySaved) {
      return { ok: true, alreadySaved: true };
    }

    if (existing.length >= MAX_WISHLIST_SIZE) {
      return { ok: false, error: "Your wishlist is full (100 pieces)." };
    }

    await ctx.db.insert("wishlist_items", {
      customer_id: customer._id,
      catalogue_item_id,
      created_at: Date.now(),
    });

    // One activity row so Recent Activity / weekly scoring / AI summary see
    // it, same as video_call_requested. Never a notifications row.
    await ctx.db.insert("customer_activity_events", {
      customer_id: customer._id,
      action: "wishlist_add",
      catalogue_item_id,
      created_at: Date.now(),
    });

    return { ok: true, alreadySaved: false };
  },
});

/**
 * removeFromWishlist — PUBLIC, magic-link gated. Validates the caller
 * exactly like addToWishlist, applies the same rate limit, then deletes this
 * customer's row for that piece if one exists. Removing a piece that is not
 * saved is a silent no-op (ok:true, removed:false). Never touches another
 * customer's rows — the delete target is found via the by_customer_item
 * index keyed on this customer's own _id. No activity row.
 */
export const removeFromWishlist = mutation({
  args: {
    id: v.string(),
    token: v.string(),
    catalogue_item_id: v.id("catalogue_items"),
  },
  handler: async (ctx, { id, token, catalogue_item_id }) => {
    // --- Magic-link validation (mirrors addToWishlist) ---
    const customer = await ctx.db
      .query("users")
      .withIndex("by_magic_token", (q) => q.eq("magic_token", token))
      .first();
    if (!customer || customer.role !== "customer") {
      return { ok: false, error: "We could not verify your link. Please reopen it from WhatsApp." };
    }
    if (String(customer._id) !== id) {
      return { ok: false, error: "We could not verify your link. Please reopen it from WhatsApp." };
    }
    if (customer.is_deleted === true) {
      return { ok: false, error: "We could not verify your link. Please reopen it from WhatsApp." };
    }
    const createdAt = customer.magic_token_created_at;
    if (!createdAt || Number.isNaN(createdAt)) {
      return { ok: false, error: "Your link has expired. Please ask the boutique for a new one." };
    }
    if (Date.now() > createdAt + MAGIC_LINK_DAYS * DAY_MS) {
      return { ok: false, error: "Your link has expired. Please ask the boutique for a new one." };
    }

    // --- Rate limit (non-throwing, same as addToWishlist) ---
    const rl = await rateLimiter.limit(ctx, "wishlistByCustomer", { key: String(customer._id) });
    if (!rl.ok) {
      return { ok: false, error: "Too many requests in a short time — please try again in a minute.", rateLimited: true };
    }

    // --- Delete this customer's row for this piece, if any ---
    const row = await ctx.db
      .query("wishlist_items")
      .withIndex("by_customer_item", (q) =>
        q.eq("customer_id", customer._id).eq("catalogue_item_id", catalogue_item_id),
      )
      .first();

    if (!row) {
      return { ok: true, removed: false };
    }

    await ctx.db.delete(row._id);
    return { ok: true, removed: true };
  },
});

/**
 * getMyWishlist — PUBLIC, magic-link gated. Validates the caller exactly
 * like addToWishlist, then returns ONLY the catalogue_item_id values this
 * customer has saved, newest first — skipping any piece that is now deleted
 * or missing. Returns [] on any invalid-link condition instead of throwing,
 * since this is a passive display read, not an action the customer is
 * trying to take (same posture as getMyRecentVideoCallRequests).
 */
export const getMyWishlist = query({
  args: {
    id: v.string(),
    token: v.string(),
  },
  handler: async (ctx, { id, token }) => {
    // --- Magic-link validation (mirrors getMyRecentVideoCallRequests) ---
    const customer = await ctx.db
      .query("users")
      .withIndex("by_magic_token", (q) => q.eq("magic_token", token))
      .first();
    if (!customer || customer.role !== "customer") return [];
    if (String(customer._id) !== id) return [];
    if (customer.is_deleted === true) return [];
    const createdAt = customer.magic_token_created_at;
    if (!createdAt || Number.isNaN(createdAt)) return [];
    if (Date.now() > createdAt + MAGIC_LINK_DAYS * DAY_MS) return [];

    const rows = await ctx.db
      .query("wishlist_items")
      .withIndex("by_customer_created_at", (q) => q.eq("customer_id", customer._id))
      .order("desc")
      .collect();

    const ids = [];
    for (const row of rows) {
      const item = await ctx.db.get(row.catalogue_item_id);
      if (item && item.is_deleted !== true) {
        ids.push(row.catalogue_item_id);
      }
    }
    return ids;
  },
});

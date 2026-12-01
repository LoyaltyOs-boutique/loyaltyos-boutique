import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

/**
 * LoyaltyOS Boutique — Convex schema
 * Source        : PRD §6 Database / Relational Data Model
 * Design spec   : docs/superpowers/specs/2026-08-06-loyaltyos-design.md
 * Amendment     : docs/superpowers/specs/2026-08-07-convex-amendment-design.md (Express/PG → Convex)
 *
 * CURRENCY INVARIANT (Global Constraint, from Task 2 points engine):
 *   All money fields are INTEGER PAISE — never floats.
 *   ₹1 = 100 paise · ₹23,500 = 2,350,000 paise.
 *   Earning rate: 1 pt per ₹100 = 10,000 paise spent, floored.
 *   Redemption: 1 pt = ₹1 = 100 paise.
 *
 * TIER ENUM: PRD §6 users.tier = 'silver' | 'gold' | 'platinum'
 * (Task 2 points engine's ivory/champagne/noir are display-layer names in the
 *  approved design spec; the stored enum follows PRD + this schema spec.)
 *
 * AUTH (Step 3): PRD §3.1 merchant email+password (bcrypt) with self-service
 * forgot-password reset link; PRD §3.2 customer zero-login crypto magic-link.
 *   - password_hash        : bcrypt hash (never plaintext)
 *   - magic_token          : 256-bit hex, valid 180 days (PRD §3.2)
 *   - magic_token_created_at: epoch ms for the 180-day expiry check
 *   - session_token/expiry : merchant login session, 7 days
 *   - reset_token/expiry   : forgot-password token, 24h
 * All tokens are cryptographically random (32 bytes → 64 hex chars).
 */
export default defineSchema({
  /** PRD §6 Table `users` — customers + merchant(s). */
  users: defineTable({
    email: v.optional(v.string()), // unique; required for merchant, optional for customer (normalized lowercase)
    mobile: v.string(), // unique customer lookup key (Billing Desk searches by phone)
    password_hash: v.optional(v.string()), // merchant only — bcrypt hash (PRD §3.1)
    magic_token: v.optional(v.string()), // customer zero-login magic-link token (256-bit hex)
    magic_token_created_at: v.optional(v.number()), // epoch ms — 180-day magic-link expiry (PRD §3.2)
    reset_token: v.optional(v.string()), // forgot-password token (256-bit hex)
    reset_expiry: v.optional(v.number()), // epoch ms — reset token expiry (24h)
    session_token: v.optional(v.string()), // merchant session token (256-bit hex)
    session_expiry: v.optional(v.number()), // epoch ms — merchant session expiry (7 days)
    session_last_seen: v.optional(v.number()), // epoch ms — one-device-lock liveness heartbeat (last merchant activity)
    role: v.union(v.literal("customer"), v.literal("merchant")),
    name: v.string(),
    // Scaling Fix 1 — lowercased mirror of `name`, kept in sync on every name
    // write (createCustomer / bulkCreateCustomers / updateCustomerProfile).
    // The `by_role_name_lower` index sorts on this so getCustomersPaginated
    // streams customers in the SAME case-insensitive A-Z order that
    // getCustomers produces in-memory via localeCompare. Optional at the type
    // level for schema flexibility; in practice every customer row carries it,
    // since all name write-paths keep it current.
    name_lower: v.optional(v.string()),
    points: v.optional(v.number()), // default 0 — treat missing as 0 in app code (Convex has no field defaults)
    birthday: v.optional(v.string()),
    anniversary: v.optional(v.string()),
    // Scaling Fix 3 — zero-padded "MM-DD" mirrors of birthday/anniversary,
    // kept in sync on every write (createCustomer / bulkCreateCustomers /
    // updateCustomerProfile). birthday/anniversary above allow both "8-1"
    // and "08-01" for the same real date (parseMD's regex accepts both),
    // which sorts incorrectly and inconsistently in a raw string index.
    // These _md fields always store the zero-padded form, so the
    // by_role_birthday_md / by_role_anniversary_md indexes below can range-read
    // the "next N days" window directly instead of scanning every customer row.
    birthday_md: v.optional(v.string()),
    anniversary_md: v.optional(v.string()),
    tier: v.optional(
      v.union(v.literal("silver"), v.literal("gold"), v.literal("platinum")),
    ),
    // Phase 5 (Feature C, Virtual Events) — VVIP-only event access flag,
    // mirrors whatsapp_consent's optional-boolean shape directly below.
    // Set from the Onboarding.jsx "Mark as VVIP client" checkbox (separate,
    // later frontend task — this field only adds the storage slot).
    vvip: v.optional(v.boolean()),
    custom_tags: v.optional(v.array(v.string())), // e.g. "Saree Enthusiast", "Needs Care"
    whatsapp_consent: v.optional(v.boolean()), // Gate 1 — customer opted in to WhatsApp messages
    is_deleted: v.optional(v.boolean()), // Gate 1 — soft-delete flag; missing/false = active
    measurements: v.optional(
      v.object({
        bust: v.optional(v.number()),
        waist: v.optional(v.number()),
        hip: v.optional(v.number()),
        height: v.optional(v.string()),
        blouse_size: v.optional(v.string()),
      }),
    ),
    staff_notes: v.optional(
      v.array(
        v.object({
          text: v.string(),
          date: v.number(),
          author: v.optional(v.string()),
        }),
      ),
    ),
  })
    .index("by_mobile", ["mobile"]) // Billing Desk phone lookup; duplicate mobile = unique in app logic
    .index("by_email", ["email"]) // merchant login + forgot-password lookup (PRD §3.1)
    .index("by_magic_token", ["magic_token"]) // magic-link validation (PRD §3.2)
    .index("by_tier", ["tier"]) // campaign segmentation by loyalty tier
    // Scaling Fix 1 — sorted pagination for the CRM customer list. Equality on
    // `role` + range on `name_lower` lets getCustomersPaginated stream
    // customers in case-insensitive A-Z order (matching getCustomers'
    // in-memory localeCompare sort) without a full-table .collect() + .sort().
    // Indexing on `name_lower` (not `name`) is required: Convex indexes sort by
    // raw byte order (all uppercase before any lowercase), which would NOT
    // match getCustomers' case-insensitive localeCompare ordering.
    .index("by_role_name_lower", ["role", "name_lower"])
    // Scaling Fix 3 — same shape as by_role_name_lower: equality on `role` +
    // range on the zero-padded _md mirror lets findUpcoming (customers.ts)
    // fetch the "next N days" birthday/anniversary window via an indexed
    // range read instead of a full-table scan + per-row parseMD().
    .index("by_role_birthday_md", ["role", "birthday_md"])
    .index("by_role_anniversary_md", ["role", "anniversary_md"])
    // Phase 5 (Feature C, Virtual Events) — dispatchEvent's recipient lookup.
    // Field order follows the SAME convention as by_role_birthday_md /
    // by_role_anniversary_md directly above: the equality-filtered
    // discriminator that partitions the large, mixed-population `users`
    // table (merchants + customers) goes FIRST (`role`), exactly like those
    // two indexes put `role` before the range/equality field that follows.
    // `whatsapp_consent` is next — every dispatch (VVIP or not) always
    // filters on it, so it narrows the `role`-partitioned set down to the
    // consented subset for both event types. `vvip` is last — it is ONLY
    // constrained when the event being dispatched has vvip_only === true;
    // for a non-VVIP event, dispatchEvent still range/equality-reads the
    // same index prefix (role, whatsapp_consent) and simply omits the third
    // .eq("vvip", ...) clause, which Convex compound indexes support
    // natively (a query can use any leading prefix of an index). This
    // "widest/most-selective discriminator first" ordering (Option 2 from
    // the design doc's (g) discussion) gives BOTH dispatch paths a pure
    // indexed read with zero in-memory filtering over the users table.
    .index("by_role_consent_vvip", ["role", "whatsapp_consent", "vvip"]),

  /** PRD §6 Table `lookbooks` — designer collection groups. */
  lookbooks: defineTable({
    title: v.string(), // e.g. "Autumn Collection 2026"
    designer: v.string(),
    source: v.union(
      v.literal("manual"),
      v.literal("pdf"),
      v.literal("csv"),
      v.literal("instagram"),
    ),
    created_at: v.optional(v.number()),
    // Gate 2 (Step A) — distinguishes a designer-lookbook from a future PDF-lookbook
    // for the Catalogue.jsx selector dropdown. Missing/undefined on existing rows =
    // treated as "catalogue" grouping (unaffected), same optional-field pattern as
    // reviews.catalogue_item_id above.
    kind: v.optional(
      v.union(v.literal("catalogue"), v.literal("designer"), v.literal("pdf")),
    ),
    // Gate 2 (Step B) — public Vercel Blob URL for a PDF-kind lookbook
    // (kind: "pdf"). Optional: only set when a PDF was actually uploaded via
    // lookbooks.generatePdfUploadUrl -> createPdfLookbook; catalogue/designer
    // lookbooks never set this field.
    pdf_url: v.optional(v.string()),
    // Design spec: docs/superpowers/specs/2026-09-25-lookbook-delete-design.md
    // Soft-delete pair (decision 1) — missing/false = active, same optional-field
    // pattern as users.is_deleted above. Kept so a later archive/unarchive
    // feature can restore a lookbook by clearing both fields.
    is_deleted: v.optional(v.boolean()),
    deleted_at: v.optional(v.number()),
  }),

  /** PRD §6 Table `catalogue_items` — items inside a lookbook. */
  catalogue_items: defineTable({
    lookbook_id: v.id("lookbooks"),
    title: v.string(),
    price: v.number(), // PAISE (₹12,500 → 1,250,000)
    image_url: v.string(),
    instagram_link: v.optional(v.string()),
    size: v.optional(v.string()), // Gate 2 — e.g. "S", "M", "L", "Free Size"
    colour: v.optional(v.string()), // Gate 2 — e.g. "Ivory", "Blush"
    // Design spec: docs/superpowers/specs/2026-11-15-customer-orders-design.md (D1)
    // Amendment: docs/superpowers/specs/2026-11-24-sizes-availability-amendment.md
    // How a piece is sized for customer ordering:
    //   "sized" = merchant picks which of S/M/L/XL/XXL (`sizes`) the piece comes
    //             in, size selector shown, CUSTOM allowed, individual sizes can
    //             be flagged out of stock via `out_of_stock_sizes`
    //   "free"  = "Free size" label, quantity only, no size selector, single
    //             `out_of_stock` flag
    //   "one"   = "One size" label, quantity only, no size selector, single
    //             `out_of_stock` flag — differs from "free" only in label
    //   unset   = legacy piece — treated as Free size everywhere (behaves as before)
    // Optional so every existing row stays valid and unchanged.
    size_mode: v.optional(v.union(v.literal("sized"), v.literal("free"), v.literal("one"))),
    // "sized" pieces only — which sizes the piece is available in. At least
    // one required when size_mode is "sized" (enforced in lookbooks.ts).
    sizes: v.optional(
      v.array(v.union(v.literal("S"), v.literal("M"), v.literal("L"), v.literal("XL"), v.literal("XXL"))),
    ),
    // "sized" pieces only — subset of `sizes` the merchant has marked out of
    // stock. The customer sees these sizes but cannot order them.
    out_of_stock_sizes: v.optional(
      v.array(v.union(v.literal("S"), v.literal("M"), v.literal("L"), v.literal("XL"), v.literal("XXL"))),
    ),
    // "free"/"one" pieces only — single out-of-stock flag (no per-size choice
    // since the customer never picks a size on these pieces).
    out_of_stock: v.optional(v.boolean()),
    // Amendment: docs/superpowers/specs/2026-11-25-custom-made-and-video-call-notice-amendment.md
    // "sized" pieces only — when true, the piece also offers Custom size
    // (measurements form) alongside (or instead of) its chosen S/M/L/XL/XXL.
    // Never set on a "free" piece (enforced in lookbooks.ts).
    custom_made: v.optional(v.boolean()),
    // Stock no longer counted or decremented (2026-11-24 amendment) — field
    // kept, unused, so every existing document stays valid.
    stock: v.optional(
      v.object({
        M: v.optional(v.number()),
        L: v.optional(v.number()),
        XL: v.optional(v.number()),
        XXL: v.optional(v.number()),
        FREE: v.optional(v.number()),
      }),
    ),
    // Design spec: docs/superpowers/specs/2026-09-25-lookbook-delete-design.md
    // Soft-delete pair (decision 1) — set by deleteLookbook's cascade when the
    // parent lookbook is deleted; missing/false = active.
    is_deleted: v.optional(v.boolean()),
    deleted_at: v.optional(v.number()),
    // Design spec: docs/superpowers/specs/2026-09-25-product-gallery-design.md
    // Optional ordered gallery (decision 1) — media[0] is always the cover and
    // is mirrored into image_url (which stays required), so every existing
    // reader — OG preview, cards, AI — keeps working unchanged for legacy
    // single-photo pieces that never set this field.
    media: v.optional(
      v.array(
        v.object({
          url: v.string(),
          type: v.union(v.literal("image"), v.literal("video")),
        }),
      ),
    ),
  }).index("by_lookbook", ["lookbook_id"]),

  /**
   * Design spec: docs/superpowers/specs/2026-11-15-customer-orders-design.md (D4)
   *
   * order_requests — customer-placed orders from the magic-link lookbook, with
   * chosen size, quantity and optional custom-size measurements. A NEW table,
   * deliberately SEPARATE from `orders`: that table and all 9+ of its readers
   * (points, revenue, AI purchase summary, platformStats) are not touched. No
   * loyalty points are awarded for these orders yet (D6 — deferred to Razorpay).
   *
   * Prices are stored in PAISE (server reads them from catalogue_items, never
   * trusts the browser — D9). payment_status is always "not_collected" until
   * Razorpay exists (D10). Measurements are saved on the order only, never
   * written back to the customer profile (D7).
   */
  order_requests: defineTable({
    customer_id: v.id("users"),
    items: v.array(
      v.object({
        catalogue_item_id: v.id("catalogue_items"),
        title: v.string(), // snapshot of the piece title at order time
        price_paise: v.number(), // PAISE — server-sourced from catalogue_items.price
        // "NONE" = legacy piece (no size, stored as FREE going forward);
        // "FREE" = free-size piece; "ONE" = one-size piece;
        // S/M/L/XL/XXL = sized piece; "CUSTOM" = made-to-order.
        // Amendment: docs/superpowers/specs/2026-11-24-sizes-availability-amendment.md
        size: v.union(
          v.literal("S"),
          v.literal("M"),
          v.literal("L"),
          v.literal("XL"),
          v.literal("XXL"),
          v.literal("FREE"),
          v.literal("ONE"),
          v.literal("CUSTOM"),
          v.literal("NONE"),
        ),
        qty: v.number(), // integer 1..10
        // Present only for CUSTOM lines (D7/D8). unit records cm or in.
        measurements: v.optional(
          v.object({
            unit: v.union(v.literal("cm"), v.literal("in")),
            bust: v.number(),
            waist: v.number(),
            hip: v.number(),
            shoulder: v.number(),
            top_length: v.number(),
            sleeve_length: v.optional(v.number()),
            armhole: v.optional(v.number()),
            bottom_length: v.optional(v.number()),
            height: v.optional(v.number()),
            notes: v.optional(v.string()),
          }),
        ),
        // Design spec: docs/superpowers/specs/2026-12-01-alteration-tracking-design.md
        // Present only for CUSTOM lines. Missing on an old CUSTOM line is read
        // as "requested" (the automatic default) by the reading code, not
        // backfilled. Optional so every existing row stays valid.
        alteration_status: v.optional(
          v.union(
            v.literal("requested"),
            v.literal("accepted"),
            v.literal("in_process"),
            v.literal("done"),
          ),
        ),
        // Merchant's free-text remark for this alteration line (max 300
        // chars, trimmed, enforced in orderRequests.ts). Shown to the
        // customer as "Note from 85 Lansdowne".
        alteration_note: v.optional(v.string()),
        // epoch ms — Date.now() at the last status/remark update.
        alteration_updated_at: v.optional(v.number()),
        // Append-only log of status/remark changes, capped to the latest 20
        // entries (enforced in orderRequests.ts) so the document stays small.
        alteration_history: v.optional(
          v.array(
            v.object({
              status: v.union(
                v.literal("requested"),
                v.literal("accepted"),
                v.literal("in_process"),
                v.literal("done"),
              ),
              note: v.optional(v.string()),
              at: v.number(), // epoch ms
            }),
          ),
        ),
      }),
    ),
    subtotal_paise: v.number(), // PAISE — sum of price_paise * qty across lines
    payment_preference: v.union(v.literal("online"), v.literal("offline")),
    payment_status: v.literal("not_collected"), // always this until Razorpay (D10)
    status: v.union(v.literal("placed"), v.literal("cancelled")),
    cancelled_at: v.optional(v.number()), // epoch ms — set only when cancelled
    created_at: v.number(), // epoch ms — Date.now() at placement
    // Lowercased concatenation of customer name + mobile + all titles, used by
    // the search_orders full-text index for the merchant Orders tab search (D11).
    search_text: v.string(),
  })
    // Date-window read for the merchant Orders tab (newest first).
    .index("by_created_at", ["created_at"])
    // Per-customer history, same shape as points_ledger/activity "equality then
    // range" convention.
    .index("by_customer_created_at", ["customer_id", "created_at"])
    // Full-text search over the stored search_text for the Orders tab search box.
    .searchIndex("search_orders", { searchField: "search_text" }),

  /**
   * Design spec: docs/superpowers/specs/2026-11-25-video-consultations-design.md
   *
   * video_call_requests — a customer's request (from the magic-link lookbook)
   * for a video call about one piece. Deliberately a NEW table, same shape
   * convention as `order_requests` directly above (own customer_id/created_at/
   * search_text, own by_created_at + by_customer_created_at indexes, own
   * search index) — no existing table or reader is touched. `product_title`
   * is a snapshot of the piece's title at request time, same reasoning as
   * order_requests.items[].title. `status` starts "new"; the merchant's
   * "Video call via WhatsApp" button flips it to "contacted" and sets
   * contacted_at — there is no further status after that.
   */
  video_call_requests: defineTable({
    customer_id: v.id("users"),
    catalogue_item_id: v.id("catalogue_items"),
    product_title: v.string(), // snapshot of the piece title at request time
    status: v.union(v.literal("new"), v.literal("contacted")),
    contacted_at: v.optional(v.number()), // epoch ms — set only when contacted
    created_at: v.number(), // epoch ms — Date.now() at request time
    // Lowercased concatenation of customer name + mobile + product title,
    // same convention as order_requests.search_text.
    search_text: v.string(),
  })
    // Date-window read for the merchant Video Consultations tab (newest first).
    .index("by_created_at", ["created_at"])
    // Per-customer history + 24h duplicate-request check, same "equality then
    // range" convention as order_requests.by_customer_created_at.
    .index("by_customer_created_at", ["customer_id", "created_at"])
    // Full-text search over the stored search_text for the tab's search box.
    .searchIndex("search_video_calls", { searchField: "search_text" }),

  /**
   * Design spec: docs/superpowers/specs/2026-11-30-wishlist-and-bag-remove-design.md
   *
   * wishlist_items — a customer's saved-for-later pieces from the magic-link
   * lookbook, so the wishlist survives a reopened link on any device. A NEW
   * table, same ownership convention as order_requests/video_call_requests
   * (own customer_id, own indexes) — no existing table or reader is touched.
   * One row per (customer, piece); addToWishlist/removeFromWishlist enforce
   * no-duplicate and silent-no-op semantics in code, not in the schema.
   */
  wishlist_items: defineTable({
    customer_id: v.id("users"),
    catalogue_item_id: v.id("catalogue_items"),
    created_at: v.number(), // epoch ms — Date.now() at save
  })
    // Per-customer, newest-first read for getMyWishlist — same "equality
    // then range" convention as order_requests.by_customer_created_at.
    .index("by_customer_created_at", ["customer_id", "created_at"])
    // Exact (customer, piece) lookup for the duplicate check in
    // addToWishlist and the delete target in removeFromWishlist.
    .index("by_customer_item", ["customer_id", "catalogue_item_id"]),

  /** PRD §6 Table `orders` — POS/hybrid checkouts; atomic with points application. */
  orders: defineTable({
    user_id: v.id("users"),
    subtotal: v.number(), // PAISE
    points_applied: v.optional(v.number()), // points redeemed at checkout
    discount_value: v.number(), // PAISE (points_applied × 100)
    payment_method: v.union(v.literal("online"), v.literal("offline")),
    final_total: v.number(), // PAISE
    points_earned: v.number(), // earnForAmount(subtotal) × tier multiplier, floored
    created_at: v.number(),
  })
    .index("by_user", ["user_id"])
    // Scaling Fix 2 (docs/superpowers/specs/2026-09-03-scaling-fixes-pre-ai-design.md
    // Addendum 2026-09-04) — lets getTodayOrdersInternal range-read orders
    // created_at >= startOfToday via .withIndex(...) instead of a full-table
    // .filter() scan. created_at is a required, always-populated v.number()
    // epoch-ms timestamp (Date.now() at insert), so no backfill is needed.
    .index("by_created_at", ["created_at"]),

  /** PRD §6 Table `campaigns` — WhatsApp broadcast + creative flyer campaigns. */
  campaigns: defineTable({
    title: v.string(),
    creative_url: v.string(),
    message_body: v.string(),
    audience_segment: v.object({
      tiers: v.optional(v.array(v.string())), // ["silver","gold","platinum"]
      min_points: v.optional(v.number()),
      custom_tags: v.optional(v.array(v.string())),
    }),
    sent_count: v.optional(v.number()),
    clicks_count: v.optional(v.number()),
    sent_at: v.optional(v.number()),
  }),

  /**
   * Step 5 — PRD §8 Settings (centralized).
   * Singleton-per-key pattern: exactly ONE document per settings group,
   * keyed by `key` ("tier_rules" | "templates" | "general"). `value` holds
   * the full JSON payload for that group (defaults + overrides merged in
   * convex/settings.ts). Upserted via the `by_key` index so the table stays
   * bounded (max one row per known key) — scalable and simple for callers.
   */
  settings: defineTable({
    key: v.string(), // "tier_rules" | "templates" | "general"
    value: v.any(), // JSON payload for that settings group
    updated_at: v.number(), // epoch ms — last write (mutations set Date.now())
    updated_by: v.optional(v.string()), // actor identifier (e.g. merchant email) when known
    }).index("by_key", ["key"]), // singleton lookup per settings group

  /** PRD Module 3 — Reviews & Testimonials. */
  reviews: defineTable({
    user_id: v.id("users"),
    type: v.union(v.literal("product"), v.literal("gmb"), v.literal("testimonial")),
    text: v.string(),
    rating: v.optional(v.number()),
    status: v.union(v.literal("pending"), v.literal("approved"), v.literal("declined")),
    points_awarded: v.optional(v.number()),
    catalogue_item_id: v.optional(v.id("catalogue_items")), // which product this review is about (type "product" only)
    created_at: v.number(),
  })
    .index("by_user", ["user_id"])
    .index("by_status", ["status"]),

  /**
   * Design spec: docs/superpowers/specs/2026-08-26-message-action-tracking-design.md
   *
   * message_actions — admin decision-log for birthday/anniversary WhatsApp
   * reminders. Recording a "sent"/"link_opened"/"cancelled" row here for a
   * given (customer_id, occasion, occasion_date) hides that customer from the
   * "Birthdays tomorrow" / "Anniversaries tomorrow" Delight Queue lists
   * (see customers.ts getUpcomingBirthdays / getUpcomingAnniversaries).
   *
   * `occasion_date` is an "M-D" string (e.g. "8-27") — not a full date — so
   * the row naturally stops matching once the year rolls over and the
   * customer reappears in next year's queue. No cleanup/cron job needed.
   *
   * P2-4 fix (2026-09-09) — `action` additively widened with a third literal,
   * "link_opened": a wa.me link-open only proves "we handed the merchant a
   * pre-filled draft" (the merchant still has to tap Send inside WhatsApp
   * themselves) — NOT the same confirmation level as a genuinely-succeeded
   * Cloud API send, which Meta's API actually acknowledged. Recording both
   * cases as "sent" was misleading: the merchant could close WhatsApp without
   * sending and the system would have no way to know. "link_opened" now
   * covers BOTH the primary wa.me path (Customers.jsx sendViaWaLink) AND the
   * Cloud-API-fails-and-falls-back-to-wa.me branch (sendViaCloudApi's catch
   * block); "sent" is now reserved exclusively for a genuinely-confirmed
   * Cloud API success (sendViaCloudApi's try block). Purely additive — the
   * existing "sent"/"cancelled" literals and every existing row are
   * unaffected. Safe for dedup: hasDecidedAction (customers.ts) only checks
   * row EXISTENCE for this tuple, never inspects `action`'s value.
   */
  message_actions: defineTable({
    customer_id: v.id("users"),
    occasion: v.union(v.literal("birthday"), v.literal("anniversary")),
    occasion_date: v.string(), // "M-D" e.g. "8-27" — matches parseMD's format in customers.ts
    action: v.union(v.literal("sent"), v.literal("link_opened"), v.literal("cancelled")),
    decided_at: v.number(), // epoch ms
    channel: v.optional(v.union(v.literal("cloud_api"), v.literal("wa_fallback"))), // only meaningful for action:"sent"/"link_opened"
  })
    // Exclusion lookup used by getUpcomingBirthdays/getUpcomingAnniversaries —
    // named after the exact field tuple, matching this file's by_<field(s)> convention.
    .index("by_customer_occasion_date", ["customer_id", "occasion", "occasion_date"]),

  /**
   * Design spec: docs/superpowers/specs/2026-08-27-points-ledger-phase-b1-design.md
   *
   * points_ledger — durable, append-only audit trail for every points change
   * (manual awards + future automated ones), replacing the local-only,
   * refresh-losing array in src/lib/db.js's Points Tool tab. Each row is one
   * transaction: written by convex/customers.ts's awardPoints mutation
   * alongside the users.points patch (same mutation = atomic).
   *
   * reason_type:
   *   "normal" | "birthday" | "anniversary" — selectable in manual admin UIs
   *   "testimonial" — reserved for the automated review-approval flow
   *                   (reviews.ts approveReview) only, not manual UIs
   *   "purchase"    — reserved for the existing order-checkout flow
   *                   (orders.ts createOrder) only, not manual UIs
   * (Phase B1 does not enforce this split at the mutation level — see
   * awardPoints's own comment — it is enforced by which callers exist.)
   */
  points_ledger: defineTable({
    customer_id: v.id("users"),
    delta: v.number(), // signed points change (positive = award, negative = deduction)
    reason_type: v.union(
      v.literal("normal"),
      v.literal("birthday"),
      v.literal("anniversary"),
      v.literal("testimonial"),
      v.literal("purchase"),
    ),
    note: v.optional(v.string()),
    resulting_balance: v.number(), // customer's points AFTER this transaction (post-clamp)
    created_by: v.union(v.literal("admin"), v.literal("system")),
    created_at: v.number(), // epoch ms
  })
    // Per-customer history lookup (Activity Ledger tab, future task) — matches
    // this file's by_<field> index-naming convention.
    .index("by_customer", ["customer_id"]),

  /**
   * Design spec: docs/superpowers/specs/2026-09-04-phase3-whatsapp-ai-drafts-design.md
   * Architecture spec: docs/superpowers/specs/2026-09-03-ai-automation-architecture-design.md:17
   *
   * ai_message_drafts — Gemini-generated WhatsApp draft text for an upcoming
   * birthday/anniversary, written ONLY by the daily crons.ts cron
   * (generateDailyDrafts -> ai.ts generateMessageDraft). Draft-creation only
   * (Phase 3 Option 3, design doc §c) — sending/approval wiring is a deferred,
   * separate task. A cron only ever writes status:"pending"; "used"/
   * "discarded" are reserved for that later wiring, not set by this table's
   * writer today.
   *
   * `occasion_date` mirrors message_actions' "M-D" string convention (e.g.
   * "8-27") — see message_actions' own comment above — so the
   * by_customer_occasion_date index below can use the exact same tuple shape
   * for the "don't regenerate an existing draft" duplicate check.
   */
  ai_message_drafts: defineTable({
    customer_id: v.id("users"),
    occasion: v.union(v.literal("birthday"), v.literal("anniversary")),
    occasion_date: v.string(),
    draft_text: v.string(),
    generated_at: v.number(), // epoch ms
    status: v.union(v.literal("pending"), v.literal("used"), v.literal("discarded")),
  })
    // Duplicate-prevention + single-draft lookup for a given
    // (customer, occasion, occasion_date) tuple — mirrors message_actions'
    // by_customer_occasion_date index shape/style exactly (same field order,
    // same naming convention).
    .index("by_customer_occasion_date", ["customer_id", "occasion", "occasion_date"]),

  /**
   * Design spec: docs/superpowers/specs/2026-09-04-phase5-virtual-events-vvip-design.md
   * Architecture spec: docs/superpowers/specs/2026-09-03-ai-automation-architecture-design.md §4
   *
   * events — Phase 5 (Feature C) virtual-event records. A merchant creates a
   * draft event (designer, date/time, description, optional VVIP-only gate),
   * optionally generates an AI draft message (convex/events.ts
   * generateEventDraft, reusing ai.ts's callGemini), then explicitly clicks
   * "Dispatch Event" to WhatsApp-send the join link to the right recipient
   * set. `status` flips "draft" -> "dispatched" only on that explicit click —
   * see design doc (e) "Nothing auto-sends": there is no cron/time-triggered
   * send anywhere in this feature.
   *
   * `event_datetime` (epoch ms) is also the sole input to getEventAccess's
   * unlock computation (event_datetime - 5min) — the SEND and the UNLOCK are
   * two independent mechanisms that must never be conflated (design doc (e)).
   */
  events: defineTable({
    designer_name: v.string(),
    event_datetime: v.number(), // epoch ms — event start; also drives getEventAccess's 5-min-before unlock window
    vvip_only: v.boolean(), // true = dispatchEvent restricts recipients to consented VVIP customers only
    description: v.string(),
    draft_text: v.optional(v.string()), // AI-generated (or merchant-edited) WhatsApp message body
    status: v.union(v.literal("draft"), v.literal("dispatched")),
    created_at: v.number(), // epoch ms — Date.now() at insert
  })
    // "Upcoming events" range read — see design doc (a): events is a small,
    // single-purpose table (unlike users, no mixed-population equality
    // prefix is needed), so a plain range index on the date field alone is
    // sufficient for getEvents' indexed "soonest first" query with no
    // full-table scan.
    .index("by_event_datetime", ["event_datetime"]),

  /**
   * Design spec: docs/superpowers/specs/2026-09-04-dashboard-notifications-design.md
   *
   * notifications — merchant-internal, non-AI daily birthday/anniversary
   * reminders shown via a bell icon on the merchant Dashboard. Written ONLY
   * by the daily crons.ts cron (generateDailyNotifications), which reuses
   * the SAME internal.customers.findUpcomingInternal read
   * generateDailyDrafts already calls (crons.ts) — no new scanning path on
   * `users`. Unlike ai_message_drafts, this feature never messages a
   * customer (no WhatsApp send, no consent gate, no Gemini call) — it only
   * informs the merchant.
   *
   * `occasion_date` mirrors message_actions'/ai_message_drafts' "M-D" string
   * convention (e.g. "8-27") — same tuple shape for the dedup index below.
   *
   * Customer Activity Intelligence Part 2/3 (design spec
   * docs/superpowers/specs/2026-09-07-customer-activity-intelligence-design.md
   * §b.5) additively widens `occasion` with a third value, "weekly_activity",
   * for the weekly "most active this week" bell notification generated by
   * crons.ts's generateWeeklyActivityNotifications. For that occasion value,
   * `occasion_date` holds the week's Monday date in the SAME "M-D" string
   * convention (e.g. "9-8") rather than a birthday/anniversary date — no
   * field type changes, so the by_customer_occasion_date dedup index and
   * every existing birthday/anniversary read (getNotifications, markAllSeen,
   * deleteNotification, the bell UI) stay byte-identical and unaffected.
   */
  notifications: defineTable({
    customer_id: v.id("users"),
    occasion: v.union(v.literal("birthday"), v.literal("anniversary"), v.literal("weekly_activity")),
    occasion_date: v.string(), // "M-D" string, e.g. "8-27" (or that week's Monday for weekly_activity)
    message: v.string(),
    created_at: v.number(), // epoch ms
    seen: v.boolean(),
  })
    // Dedup check in the daily generator — mirrors hasExistingDraft's tuple
    // lookup (crons.ts) and message_actions'/ai_message_drafts'
    // by_customer_occasion_date convention exactly (same field order/naming).
    .index("by_customer_occasion_date", ["customer_id", "occasion", "occasion_date"])
    // Equality-only prefix on `seen` — efficient "unseen count" reads, same
    // "narrow with an equality field first" style as by_role_consent_vvip.
    .index("by_seen", ["seen"])
    // Range-read "not expired" (< 30 days old) rows — same shape as orders'
    // by_created_at index (schema.ts:184).
    .index("by_created_at", ["created_at"]),

  /**
   * Design spec: docs/superpowers/specs/2026-09-07-customer-activity-intelligence-design.md
   *
   * customer_activity_events — real, durable per-customer tracking of the
   * four non-purchase engagement signals (cart_add, like, lookbook_view,
   * event_link_click), replacing today's frontend-only like/cart state with
   * real Convex persistence. Written ONLY by convex/activity.ts's
   * trackActivity mutation, which is deliberately PUBLIC/unguarded (no
   * requireMerchantSession) — the caller is always the customer's own
   * browser, which has no merchant token (customers authenticate via a
   * completely separate magic-link mechanism, see auth.ts's
   * validateMagicToken). Same posture as createReview/generateMagicTokenSelf.
   *
   * Purchases are explicitly NOT duplicated here — purchase history is read
   * directly from the existing `orders` table (by_user index) by the future
   * per-customer activity-summary function. One source of truth per concern.
   */
  customer_activity_events: defineTable({
    customer_id: v.id("users"),
    action: v.union(
      v.literal("cart_add"),
      v.literal("like"),
      v.literal("lookbook_view"),
      v.literal("event_link_click"),
      // Design spec: docs/superpowers/specs/2026-11-15-customer-orders-design.md (D12)
      // Inserted by orderRequests.placeOrderRequest so Recent Activity, the
      // weekly most-active scoring and the AI activity summary include orders.
      // Not written by activity.ts trackActivity (that mutation is unchanged).
      v.literal("order_placed"),
      // Design spec: docs/superpowers/specs/2026-11-25-video-consultations-design.md
      // Inserted by videoCalls.requestVideoCall, same reasoning as
      // order_placed directly above — Recent Activity, the weekly
      // most-active scoring and the AI activity summary include it with no
      // further code change (neither reader filters by action type).
      v.literal("video_call_requested"),
      // Design spec: docs/superpowers/specs/2026-11-30-wishlist-and-bag-remove-design.md
      // Inserted by wishlist.addToWishlist, same reasoning as
      // video_call_requested directly above.
      v.literal("wishlist_add"),
    ),
    catalogue_item_id: v.optional(v.id("catalogue_items")), // cart_add / like / order_placed / video_call_requested / wishlist_add
    lookbook_id: v.optional(v.id("lookbooks")),              // lookbook_view
    event_id: v.optional(v.id("events")),                    // event_link_click
    created_at: v.number(), // epoch ms
  })
    // Primary read pattern: "this customer's activity in [start, now]" for
    // the future daily summary + weekly most-active scan. Equality prefix on
    // customer_id, then a range on created_at — same "equality field first"
    // index style as by_role_birthday_md / by_customer_occasion_date above.
    .index("by_customer_created_at", ["customer_id", "created_at"])
    // Secondary read pattern: a future weekly cron needs "all activity in
    // the last 7 days across all customers" to find who's active — a
    // range-only index on created_at (mirrors orders' by_created_at,
    // schema.ts:184) avoids a full-table scan for that global scan.
    .index("by_created_at", ["created_at"]),

  /**
   * Design spec: docs/superpowers/specs/2026-09-07-customer-activity-intelligence-design.md §b.3
   *
   * customer_activity_summaries — one row PER CUSTOMER, upserted (overwritten)
   * on each daily refresh, never accumulated as history. Holds the latest
   * Gemini-generated activity summary text for that customer, written ONLY by
   * convex/crons.ts's generateDailyActivitySummaries cron (via
   * convex/ai.ts's generateCustomerActivitySummary + the upsert mutation in
   * ai.ts).
   *
   * Deliberately a SEPARATE table from `ai_message_drafts`, not a reuse of
   * it, even though both are Gemini-generated text rows written by a daily
   * cron — per the design doc's own §b.3 reasoning: a WhatsApp draft
   * (customer-facing, sendable, one row per occasion-date awaiting merchant
   * approve/discard) and an internal activity summary (merchant-facing only,
   * NEVER sent to the customer, always just "the latest state" not a queue
   * of pending items) are different concepts with different consumers and
   * different lifecycle semantics (upsert-latest vs. append-and-triage) —
   * the same reasoning the design doc gives for keeping this out of
   * getCustomerIntelligenceProfile too. Confirmed this table's shape matches
   * that reasoning: no `status` field (nothing to approve/discard, unlike
   * ai_message_drafts), one row per customer_id (not per occasion/date).
   */
  customer_activity_summaries: defineTable({
    customer_id: v.id("users"),
    summary_text: v.string(),
    generated_at: v.number(), // epoch ms — Date.now() at each (re)generation
  })
    // Single-row-per-customer upsert + latest-lookup — same "equality-only
    // point lookup" style as points_ledger's by_customer index, but here the
    // upsert mutation additionally uses this index to find (and patch) any
    // existing row instead of always inserting a new one.
    .index("by_customer", ["customer_id"]),
});

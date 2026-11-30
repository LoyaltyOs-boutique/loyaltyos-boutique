Title: Wishlist + remove from bag (85 Lansdowne)
Customer side (personal magic-link lookbook):
- Each piece gets a wishlist button next to the heart (like) button, same square style. Tap to save, tap again to remove. The heart (like) keeps working exactly as today.
- The wishlist is saved in the backend, so it stays on any device and after reopening the link.
- A new "WISHLIST" button in the top bar next to "BAG", same style, with a count badge like the bag.
- WISHLIST opens a "Your wishlist" view listing each saved piece: photo, name, price, "Add to bag" and a remove (×) button.
- "Add to bag" opens the same size chooser as on the lookbook (Free size / Sizes / Custom made). Once the piece is added to the bag it is removed from the wishlist. The customer then checks out from the Bag exactly as today.
- Every bag line gets a remove (×) button that removes it immediately (no confirmation).
- Deleted pieces never show in the wishlist.
Merchant side:
- Recent Activity shows "Added to wishlist · <product>" and the weekly activity / AI summary counts wishlist adds (count only). No bell notification.
Rules:
- Saving the same piece twice does not create a duplicate. Removing a piece that is not saved does nothing.
- Rate limited per customer. A customer can keep at most 100 pieces in the wishlist.

## Files

Backend (this task):
- convex/schema.ts — new `wishlist_items` table (by_customer_created_at, by_customer_item indexes); `customer_activity_events.action` widened with `"wishlist_add"`.
- convex/rateLimits.ts — new `wishlistByCustomer` token-bucket limiter (30/minute, capacity 30).
- convex/wishlist.ts (new) — `addToWishlist`, `removeFromWishlist`, `getMyWishlist`, mirroring convex/videoCalls.ts's magic-link validation and rate-limit patterns.
- convex/dashboard.ts — `ActivityItem.kind` widened with `"wishlist_add"` for Recent Activity.
- convex/ai.ts — `getRecentActivityCountsInternal` counts `wishlist_add` rows into `wishlistAdds`; `generateCustomerActivitySummary`'s activity sentence includes the wishlist-add count.

Frontend (next task, not part of this backend build):
- Wishlist/bag button, badge, "Your wishlist" view, Add-to-bag size chooser reuse, bag-line remove (×) buttons.

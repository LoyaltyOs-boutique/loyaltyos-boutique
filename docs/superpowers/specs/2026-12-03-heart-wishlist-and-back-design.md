# Heart = Like + Wishlist, and Back buttons (2026-12-03)
- Each lookbook card keeps ONE heart button. The separate wishlist (bookmark) button is removed.
- The heart is an outline (no fill) by default and filled gold when the piece is in the customer's wishlist. Fill follows the backend wishlist (wishlistIds) only, so it survives reload and other devices. Old likes stay stored for merchant analytics but do not fill the heart.
- Tap on an empty heart: add to wishlist (addToWishlist) AND record one like (activity "like"), unless this page session already recorded a like for that piece.
- Tap on a filled heart: remove from wishlist only. Likes are never written on removal (likes have no backend unlike).
- While a heart request is in flight, that heart is disabled (no double count). On a wishlist failure the fill rolls back and the existing error text shows; a like failure never surfaces.
- Adding a piece to the bag (from the lookbook or the wishlist page) no longer removes it from the wishlist; the heart stays filled. The × on the wishlist page still removes it.
- Merchant Recent Activity, dashboard kinds and the AI activity summary keep counting likes and wishlist adds separately — no backend change.
- Bag, Wishlist and My Orders views get a "← Back" link at the top-left above the heading that returns to the lookbook feed without changing the bag or wishlist. The success view does not get one.
- Header WISHLIST / BAG / ORDERS buttons and the "N loved" badge are unchanged.

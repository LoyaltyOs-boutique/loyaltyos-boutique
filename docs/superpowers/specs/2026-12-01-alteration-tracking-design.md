# Alteration Tracking + My Orders (2026-12-01)
- An alteration line is any order line whose size is CUSTOM (existing Custom size with measurements). No new customer option.
- Statuses: requested (default, automatic) → accepted → in_process → done. Labels: Requested, Accepted, In process, Done. Done is the final step.
- Merchant can set any status (including moving backward to fix mistakes) and write a free-text remark (max 300 chars, trimmed). Every update stores a timestamp and appends to a history (keep the latest 20 entries).
- Updates are refused on cancelled orders and on non-CUSTOM lines.
- Old CUSTOM lines with no status are treated as requested when read.
- Merchant Orders page: CUSTOM lines show an "Alteration" tag and an "Update alteration" inline toggle (same pattern as "View measurements") with status pills, remark box and Save. No modal.
- Customer lookbook: header button (label "My Orders", or "Orders" if it does not fit at 375px) opens a My Orders view: the customer's latest 50 orders, newest first, with date, pieces, size, qty and Cancelled state. Each CUSTOM line shows a tracker (completed steps gold, rest grey) and the remark as "Note from 85 Lansdowne". Cancelled orders show "Cancelled" and no tracker.
- Remark is always shown to the customer when present. No bell notification, no WhatsApp message, no activity row. No rate limit on the merchant update (merchant-only, like cancel).
- Data model: optional fields on each items[] line: alteration_status, alteration_note, alteration_updated_at, alteration_history. Existing rows stay valid, no backfill.

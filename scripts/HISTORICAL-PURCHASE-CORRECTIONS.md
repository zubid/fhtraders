# Historical purchase corrections

Run `supabase/migrations/20261219143000_allow_historical_purchase_corrections.sql` after the existing 17 December migration. It installs updated trigger functions and an admin-only review table; installing it does not edit any existing financial or stock records.

- The most recent unmodified receipt still reverses exactly to its prior stock/cost.
- Historical edits and deletions now apply the net stock difference rather than rejecting them. Current weighted average is recalculated only if the starting receipt and subsequent purchase/sale movements can be matched unambiguously to stock and cost audit events.
- If the movement history is incomplete, the prior average is retained and an open costing review is recorded. Historical sale snapshots are not rewritten automatically. If a corrected sequence temporarily has insufficient stock, the current cost follows the existing weighted-average rule and the historical shortfall is explicitly recorded.
- Admins can see outstanding reviews on Purchases. Reconcile those reviews before relying on historical profitability for affected products. Payment/Vault restrictions, admin policies, duplicate guards, and exact-receipt costing stay intact.
- Apply via the database SQL editor in one transaction and verify the migration succeeds before testing edits or deletions. The SQL regression test in `tests/db/purchase_cost_integrity.test.sql` is for an isolated database.

No production invoice identifiers, amounts, or product data are embedded in this migration.
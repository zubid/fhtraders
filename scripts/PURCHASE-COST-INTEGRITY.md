> Update: the 19 December historical purchase corrections migration supersedes the historical edit/removal block. See [Historical purchase corrections](HISTORICAL-PURCHASE-CORRECTIONS.md) for the current behavior.

# Purchase cost integrity — 17 December 2026

## Deployment
1. Pause purchase and sales entry briefly. Run `supabase/migrations/20261217140000_purchase_cost_integrity.sql` in the **production database SQL editor**, once. It installs guards but does not rewrite existing financial data. A failed statement rolls back the transaction. This migration is checked into GitHub because the cloud DB connector does not apply DDL to repositories with Drizzle migrations.
2. Confirm the SQL finishes; verify `trg_purchase_item_update` and `trg_purchase_cost_version` exist. The app can be published separately: the price warning and desktop fix are independent of the migration.
3. Run `tests/db/purchase_cost_integrity.test.sql` against an isolated test DB, never through live purchase entry.

Latest untouched receipts can be reversed exactly using the stored pre-receipt cost and quantity. Older records without an unambiguous audit basis or with intervening stock/valuation changes are protected from destructive price edits/removals. Cost-neutral quantity-only corrections are allowed only with sufficient current stock and auditable unchanged valuation. Any blocked correction needs a reviewed ledger reconciliation, not a bypass.

Historical cost repairs are a separate, private operational task; never commit production identifiers or financial data into this public repository. Other historical costs require independent evidence before correction.

The UI warns at a fourfold cost difference (including bag-versus-kg mistakes); it permits explicit confirmation for genuine price changes.

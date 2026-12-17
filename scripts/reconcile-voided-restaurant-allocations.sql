-- FHTraders: reconcile the confirmed 17 Dec 2026 voided-restaurant-invoice allocations.
-- Run as database administrator, preferably before recording more payments.
-- This script modifies only derived sales.amount_received / trigger-derived payment_status;
-- no receipts, invoice totals, inventory, cash/vault records or linked payments are changed.
-- A mismatch stops the transaction instead of guessing how much money was received.
BEGIN;
LOCK TABLE public.sales, public.payments, public.vault_adjustments IN SHARE ROW EXCLUSIVE MODE;

DO $repair$
DECLARE
  acct record;
  inv record;
  ledger_total numeric;
  active_paid numeric;
  archived_paid numeric;
  refunded numeric;
  remaining numeric;
  applied numeric;
  newest_id uuid;
BEGIN
  FOR acct IN SELECT * FROM (VALUES
    ('dffff0b6-504a-4b7e-88ef-ab4e4e946e96'::uuid, 261266.49::numeric),
    ('f1edc798-bc86-49d8-8a82-8316f9efad68'::uuid, 4065.00::numeric)
  ) AS t(restaurant_id, expected_archived_paid)
  LOOP
    IF EXISTS (SELECT 1 FROM public.sales
      WHERE restaurant_id=acct.restaurant_id AND (source <> 'manual' OR pos_business_day_id IS NOT NULL)) THEN
      RAISE EXCEPTION 'Unexpected POS/closed-day sales for %, repair stopped', acct.restaurant_id;
    END IF;

    SELECT COALESCE(sum(amount),0) INTO ledger_total
      FROM public.payments WHERE restaurant_id=acct.restaurant_id;
    SELECT COALESCE(sum(v.amount),0) INTO refunded
      FROM public.vault_adjustments v JOIN public.sales s ON s.id=v.sale_id
      WHERE s.restaurant_id=acct.restaurant_id AND v.adjustment_type='customer_refund';
    IF refunded <> 0 THEN
      RAISE EXCEPTION 'Account % has recorded refunds (%); reconcile refund history before repairing allocations',acct.restaurant_id,refunded;
    END IF;

    SELECT COALESCE(sum(amount_received) FILTER (WHERE NOT is_voided),0),
           COALESCE(sum(amount_received) FILTER (WHERE is_voided),0)
      INTO active_paid,archived_paid
      FROM public.sales WHERE restaurant_id=acct.restaurant_id;

    IF archived_paid=0 AND abs(ledger_total-active_paid)<0.005 THEN
      RAISE NOTICE 'Account % is already reconciled',acct.restaurant_id;
      CONTINUE;
    END IF;
    IF round(archived_paid,2) <> acct.expected_archived_paid
       OR abs(ledger_total-active_paid-archived_paid)>=0.005 THEN
      RAISE EXCEPTION 'Unexpected amounts for % (ledger %, active %, archived %); all repairs rolled back',acct.restaurant_id,ledger_total,active_paid,archived_paid;
    END IF;
    IF EXISTS (SELECT 1 FROM public.payments p JOIN public.sales s ON s.id=p.sale_id
      WHERE s.restaurant_id=acct.restaurant_id AND s.is_voided) THEN
      RAISE EXCEPTION 'Unexpected payment linked to voided invoice for %, repair stopped',acct.restaurant_id;
    END IF;

    -- Reallocate only the money trapped on voided invoices. Keep every other paid
    -- invoice's allocation intact, and use the established FIFO order.
    remaining := ledger_total-active_paid;
    UPDATE public.sales SET amount_received=0
      WHERE restaurant_id=acct.restaurant_id AND is_voided AND amount_received<>0;

    FOR inv IN SELECT id,grand_total,amount_received FROM public.sales
      WHERE restaurant_id=acct.restaurant_id AND NOT is_voided AND grand_total>amount_received
      ORDER BY sale_date,created_at,id FOR UPDATE
    LOOP
      EXIT WHEN remaining<=0;
      applied := LEAST(remaining,inv.grand_total-inv.amount_received);
      UPDATE public.sales SET amount_received=amount_received+applied WHERE id=inv.id;
      remaining := remaining-applied;
    END LOOP;

    -- A genuine unspent advance stays as a customer credit, using the system's
    -- existing convention of storing excess credit on the latest active invoice.
    IF remaining>0 THEN
      SELECT id INTO newest_id FROM public.sales
        WHERE restaurant_id=acct.restaurant_id AND NOT is_voided
        ORDER BY sale_date DESC,created_at DESC,id DESC LIMIT 1 FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'No active invoice to retain account credit for %',acct.restaurant_id; END IF;
      UPDATE public.sales SET amount_received=amount_received+remaining WHERE id=newest_id;
    END IF;

    IF abs(ledger_total-(SELECT COALESCE(sum(amount_received),0) FROM public.sales
      WHERE restaurant_id=acct.restaurant_id AND NOT is_voided))>=0.005
      OR EXISTS (SELECT 1 FROM public.sales WHERE restaurant_id=acct.restaurant_id AND is_voided AND amount_received<>0)
    THEN
      RAISE EXCEPTION 'Post-repair allocation check failed for %',acct.restaurant_id;
    END IF;
  END LOOP;

  -- Prevent an old web/desktop client from allocating receipts to an archived
  -- sale again. Refuse to install the guard if any unexpected archived amounts exist.
  IF EXISTS (SELECT 1 FROM public.sales WHERE is_voided AND amount_received<>0) THEN
    RAISE EXCEPTION 'Unexpected archived sale carrying a payment; all repairs rolled back';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
     WHERE conrelid='public.sales'::regclass AND conname='sales_voided_has_no_receipts') THEN
    ALTER TABLE public.sales ADD CONSTRAINT sales_voided_has_no_receipts
      CHECK (NOT is_voided OR amount_received=0);
  END IF;
END
$repair$;
COMMIT;

-- Verification: ledger receipts, active allocations and outstanding/credit.
WITH billed AS (
  SELECT restaurant_id,
         COALESCE(sum(grand_total) FILTER (WHERE NOT is_voided),0) AS invoiced,
         COALESCE(sum(amount_received) FILTER (WHERE NOT is_voided),0) AS active_allocated,
         COALESCE(sum(amount_received) FILTER (WHERE is_voided),0) AS archived_allocated
  FROM public.sales GROUP BY restaurant_id
), receipts AS (
  SELECT restaurant_id, sum(amount) AS received FROM public.payments GROUP BY restaurant_id
)
SELECT r.name,round(b.invoiced,2) AS active_invoiced,
       round(COALESCE(p.received,0),2) AS ledger_received,
       round(b.active_allocated,2) AS active_allocated,
       round(b.archived_allocated,2) AS archived_allocated,
       round(GREATEST(0,b.invoiced-COALESCE(p.received,0)),2) AS outstanding,
       round(GREATEST(0,COALESCE(p.received,0)-b.invoiced),2) AS customer_credit
FROM public.restaurants r JOIN billed b ON b.restaurant_id=r.id
LEFT JOIN receipts p ON p.restaurant_id=r.id
WHERE r.id IN ('dffff0b6-504a-4b7e-88ef-ab4e4e946e96','f1edc798-bc86-49d8-8a82-8316f9efad68')
ORDER BY r.name;

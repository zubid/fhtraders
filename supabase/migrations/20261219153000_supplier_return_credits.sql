-- Supplier returns are credit notes, not refunds unless money is actually received.
-- Preserve original purchase totals, cash payment amounts and payment history.
-- No existing finance/stock data is rewritten by installation.
BEGIN;
SET LOCAL lock_timeout='10s';
LOCK TABLE public.purchases,public.purchase_items,public.inventory_adjustments IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE public.purchases ADD COLUMN IF NOT EXISTS supplier_credit_applied numeric NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS public.supplier_return_credits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  supplier_id uuid NOT NULL REFERENCES public.suppliers(id) ON DELETE RESTRICT,
  purchase_id uuid NOT NULL REFERENCES public.purchases(id) ON DELETE RESTRICT,
  inventory_adjustment_id uuid NOT NULL UNIQUE REFERENCES public.inventory_adjustments(id) ON DELETE RESTRICT,
  product_id uuid NOT NULL REFERENCES public.products(id) ON DELETE RESTRICT,
  quantity numeric NOT NULL CHECK (quantity>0),
  unit_price numeric NOT NULL CHECK (unit_price>=0),
  return_value numeric NOT NULL CHECK (return_value>=0),
  cash_refund numeric NOT NULL DEFAULT 0 CHECK(cash_refund>=0 AND cash_refund<=return_value),
  credit_amount numeric GENERATED ALWAYS AS (return_value-cash_refund) STORED,
  applied_amount numeric NOT NULL DEFAULT 0 CHECK(applied_amount>=0 AND applied_amount<=return_value-cash_refund),
  return_date date NOT NULL DEFAULT ((now() AT TIME ZONE 'Asia/Karachi')::date),
  reason text NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS public.supplier_return_credit_allocations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  credit_id uuid NOT NULL REFERENCES public.supplier_return_credits(id) ON DELETE RESTRICT,
  purchase_id uuid NOT NULL REFERENCES public.purchases(id) ON DELETE RESTRICT,
  amount numeric NOT NULL CHECK(amount>0),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid
);
CREATE INDEX IF NOT EXISTS idx_supplier_return_credits_supplier ON public.supplier_return_credits(supplier_id,return_date,id);
CREATE INDEX IF NOT EXISTS idx_supplier_return_credit_allocations_credit ON public.supplier_return_credit_allocations(credit_id);
CREATE INDEX IF NOT EXISTS idx_supplier_return_credit_allocations_purchase ON public.supplier_return_credit_allocations(purchase_id);
ALTER TABLE public.supplier_return_credits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.supplier_return_credit_allocations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.supplier_return_credits,public.supplier_return_credit_allocations FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.supplier_return_credits,public.supplier_return_credit_allocations TO authenticated;
DROP POLICY IF EXISTS "Read supplier return credits" ON public.supplier_return_credits;
CREATE POLICY "Read supplier return credits" ON public.supplier_return_credits FOR SELECT TO authenticated USING(true);
DROP POLICY IF EXISTS "Read supplier return credit allocations" ON public.supplier_return_credit_allocations;
CREATE POLICY "Read supplier return credit allocations" ON public.supplier_return_credit_allocations FOR SELECT TO authenticated USING(true);

-- Do not silently reinterpret a legacy return which reduced historical headers.
DO $$
BEGIN
 IF EXISTS(SELECT 1 FROM public.inventory_adjustments a WHERE a.adjustment_type='supplier_return'
   AND NOT EXISTS(SELECT 1 FROM public.supplier_return_credits c WHERE c.inventory_adjustment_id=a.id)) THEN
   RAISE EXCEPTION 'Legacy supplier returns exist. Reconcile them before installing supplier return credits.';
 END IF;
END;
$$;

-- Derived credit on the invoice is validated against the immutable allocations,
-- not user-entered amount_paid. Cash/vault calculations continue to use amount_paid.
CREATE OR REPLACE FUNCTION public.guard_supplier_credit_applied()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  SELECT coalesce(sum(a.amount),0) INTO NEW.supplier_credit_applied
    FROM public.supplier_return_credit_allocations a WHERE a.purchase_id=NEW.id;
  IF TG_OP='UPDATE' AND NEW.supplier_id IS DISTINCT FROM OLD.supplier_id AND
    (NEW.supplier_credit_applied>0 OR EXISTS(SELECT 1 FROM public.supplier_return_credits c WHERE c.purchase_id=OLD.id))
    THEN RAISE EXCEPTION 'Supplier cannot be changed after supplier returns or credit allocations'; END IF;
  IF NEW.supplier_credit_applied>0 AND NEW.grand_total<coalesce(NEW.amount_paid,0)+NEW.supplier_credit_applied-0.01
    THEN RAISE EXCEPTION 'Invoice total cannot be less than its cash payments plus applied supplier credit'; END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS a_supplier_credit_applied_guard ON public.purchases;
CREATE TRIGGER a_supplier_credit_applied_guard BEFORE INSERT OR UPDATE ON public.purchases
FOR EACH ROW EXECUTE FUNCTION public.guard_supplier_credit_applied();

CREATE OR REPLACE FUNCTION public.set_purchase_payment_status()
RETURNS trigger LANGUAGE plpgsql SET search_path TO 'public' AS $$
BEGIN
  IF coalesce(NEW.amount_paid,0)+coalesce(NEW.supplier_credit_applied,0)<=0 THEN NEW.payment_status:='unpaid';
  ELSIF coalesce(NEW.amount_paid,0)+coalesce(NEW.supplier_credit_applied,0)>=NEW.grand_total THEN NEW.payment_status:='paid';
  ELSE NEW.payment_status:='partial'; END IF;
  RETURN NEW;
END;
$$;

-- Apply only verified supplier return credits. Unrelated legacy overpayments are
-- NOT assumed to be usable credit. Serialize by supplier and lock targets FIFO.
CREATE OR REPLACE FUNCTION public.apply_supplier_return_credits(p_supplier_id uuid,p_preferred_purchase_id uuid DEFAULT NULL)
RETURNS numeric LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE target record; credit record; due numeric; allocation numeric; total_applied numeric:=0;
BEGIN
  IF p_supplier_id IS NULL THEN RETURN 0; END IF;
  PERFORM 1 FROM public.suppliers WHERE id=p_supplier_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN 0; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.supplier_return_credits c WHERE c.supplier_id=p_supplier_id AND c.credit_amount>c.applied_amount)
    THEN RETURN 0; END IF;
  FOR target IN SELECT p.id,p.grand_total,p.amount_paid,p.supplier_credit_applied
    FROM public.purchases p WHERE p.supplier_id=p_supplier_id
      AND p.grand_total>p.amount_paid+p.supplier_credit_applied
    ORDER BY CASE WHEN p.id=p_preferred_purchase_id THEN 0 ELSE 1 END,p.purchase_date,p.created_at,p.id
    FOR UPDATE OF p
  LOOP
    due:=greatest(0,target.grand_total-target.amount_paid-target.supplier_credit_applied);
    FOR credit IN SELECT c.id,c.credit_amount,c.applied_amount
      FROM public.supplier_return_credits c WHERE c.supplier_id=p_supplier_id AND c.credit_amount>c.applied_amount
      ORDER BY c.return_date,c.created_at,c.id FOR UPDATE OF c
    LOOP
      EXIT WHEN due<=0;
      allocation:=least(due,credit.credit_amount-credit.applied_amount);
      IF allocation>0 THEN
        INSERT INTO public.supplier_return_credit_allocations(credit_id,purchase_id,amount,created_by)
          VALUES(credit.id,target.id,allocation,auth.uid());
        UPDATE public.supplier_return_credits SET applied_amount=applied_amount+allocation WHERE id=credit.id;
        UPDATE public.purchases SET supplier_credit_applied=supplier_credit_applied+allocation WHERE id=target.id;
        due:=due-allocation; total_applied:=total_applied+allocation;
      END IF;
    END LOOP;
    EXIT WHEN NOT EXISTS(SELECT 1 FROM public.supplier_return_credits c WHERE c.supplier_id=p_supplier_id AND c.credit_amount>c.applied_amount);
  END LOOP;
  RETURN total_applied;
END;
$$;

CREATE OR REPLACE FUNCTION public.apply_supplier_credit_on_new_purchase()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE h public.purchases%ROWTYPE; line_total numeric;
BEGIN
  SELECT * INTO h FROM public.purchases WHERE id=NEW.purchase_id;
  IF NOT FOUND OR h.supplier_id IS NULL OR h.grand_total<=h.amount_paid+h.supplier_credit_applied
    OR NOT EXISTS(SELECT 1 FROM public.supplier_return_credits c WHERE c.supplier_id=h.supplier_id AND c.credit_amount>c.applied_amount)
    THEN RETURN NEW; END IF;
  SELECT coalesce(sum(i.line_total),0) INTO line_total FROM public.purchase_items i WHERE i.purchase_id=h.id;
  -- Do not allocate real credit to an empty/orphaned invoice header.
  IF abs(line_total-h.grand_total)<0.01 THEN PERFORM public.apply_supplier_return_credits(h.supplier_id,NULL); END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_apply_supplier_credit_new_purchase ON public.purchases;
DROP TRIGGER IF EXISTS a_apply_supplier_credit_new_purchase ON public.purchase_items;
CREATE TRIGGER a_apply_supplier_credit_new_purchase AFTER INSERT ON public.purchase_items
FOR EACH ROW EXECUTE FUNCTION public.apply_supplier_credit_on_new_purchase();

CREATE OR REPLACE FUNCTION public.record_supplier_return(
  p_purchase_id uuid,p_product_id uuid,p_quantity numeric,p_reason text,
  p_vault_user_id uuid DEFAULT NULL,p_cash_refund numeric DEFAULT 0
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE p public.purchases%ROWTYPE; i public.purchase_items%ROWTYPE;
  supplier uuid; returned numeric; amt numeric; stock numeric; refund numeric:=coalesce(p_cash_refund,0); adjustment uuid;
BEGIN
  IF auth.uid() IS NULL OR NOT public.has_role(auth.uid(),'admin') THEN RAISE EXCEPTION 'Admin access required'; END IF;
  IF NULLIF(btrim(p_reason),'') IS NULL THEN RAISE EXCEPTION 'Reason is required'; END IF;
  IF p_quantity IS NULL OR p_quantity<=0 OR p_quantity::text IN ('NaN','Infinity','-Infinity')
    THEN RAISE EXCEPTION 'Return quantity must be a positive finite number'; END IF;
  SELECT supplier_id INTO supplier FROM public.purchases WHERE id=p_purchase_id;
  IF NOT FOUND OR supplier IS NULL THEN RAISE EXCEPTION 'Purchase must have a valid supplier'; END IF;
  PERFORM 1 FROM public.suppliers WHERE id=supplier FOR NO KEY UPDATE;
  SELECT * INTO p FROM public.purchases WHERE id=p_purchase_id FOR UPDATE;
  IF NOT FOUND OR p.supplier_id IS DISTINCT FROM supplier THEN RAISE EXCEPTION 'Purchase changed; reload'; END IF;
  IF (SELECT count(*) FROM public.purchase_items WHERE purchase_id=p.id AND product_id=p_product_id)<>1
    THEN RAISE EXCEPTION 'Purchase item missing or duplicated; reconcile purchase first'; END IF;
  SELECT * INTO STRICT i FROM public.purchase_items WHERE purchase_id=p.id AND product_id=p_product_id;
  SELECT coalesce(sum(quantity),0) INTO returned FROM public.inventory_adjustments
    WHERE purchase_id=p.id AND product_id=p_product_id AND adjustment_type='supplier_return';
  IF returned+p_quantity>i.quantity THEN RAISE EXCEPTION 'Return quantity exceeds purchased quantity remaining'; END IF;
  amt:=p_quantity*i.unit_price;
  IF refund<0 OR refund>amt OR refund::text IN ('NaN','Infinity','-Infinity') THEN RAISE EXCEPTION 'Invalid cash refund'; END IF;
  IF refund>0 THEN
    PERFORM 1 FROM public.vault_users WHERE id=p_vault_user_id AND is_active AND vault_type='business_cash' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Select an active Business Cash Vault receiving the actual cash refund'; END IF;
  END IF;
  SELECT current_stock INTO STRICT stock FROM public.products WHERE id=i.product_id FOR UPDATE;
  IF stock<p_quantity THEN RAISE EXCEPTION 'Not enough stock to return to supplier'; END IF;
  UPDATE public.products SET current_stock=current_stock-p_quantity WHERE id=i.product_id RETURNING current_stock INTO stock;
  INSERT INTO public.stock_movements(product_id,movement_type,quantity,balance_after,reference_type,reference_id)
    VALUES(i.product_id,'out',p_quantity,stock,'supplier_return',p.id);
  INSERT INTO public.inventory_adjustments(adjustment_type,purchase_id,product_id,quantity,amount,vault_user_id,reason,created_by)
    VALUES('supplier_return',p.id,i.product_id,p_quantity,amt,CASE WHEN refund>0 THEN p_vault_user_id ELSE NULL END,btrim(p_reason),auth.uid())
    RETURNING id INTO adjustment;
  INSERT INTO public.supplier_return_credits(supplier_id,purchase_id,inventory_adjustment_id,product_id,quantity,unit_price,return_value,cash_refund,reason,created_by)
    VALUES(supplier,p.id,adjustment,i.product_id,p_quantity,i.unit_price,amt,refund,btrim(p_reason),auth.uid());
  IF refund>0 THEN
    INSERT INTO public.vault_adjustments(vault_user_id,adjustment_type,amount,purchase_id,reason,created_by)
      VALUES(p_vault_user_id,'supplier_refund',refund,p.id,btrim(p_reason),auth.uid());
  END IF;
  PERFORM public.apply_supplier_return_credits(supplier,p.id);
END;
$$;

CREATE OR REPLACE FUNCTION public.record_supplier_payment(p_supplier_id uuid, p_amount numeric, p_method text, p_payment_date date, p_note text DEFAULT NULL::text, p_preferred_purchase_id uuid DEFAULT NULL::uuid, p_vault_user_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  target public.purchases%ROWTYPE;
  linked_total numeric;
  allocation numeric;
  remaining numeric := p_amount;
  total_outstanding numeric;
  allocation_count integer := 0;
  transaction_id uuid := gen_random_uuid();
BEGIN
  IF auth.uid() IS NULL OR NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'Admin access required';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 OR p_amount::text IN ('NaN','Infinity','-Infinity') THEN
    RAISE EXCEPTION 'Amount must be greater than zero';
  END IF;
  IF p_payment_date IS NULL THEN
    RAISE EXCEPTION 'Payment date is required';
  END IF;
  IF p_payment_date > CURRENT_DATE THEN
    RAISE EXCEPTION 'Supplier payments cannot be future dated';
  END IF;
  IF NULLIF(btrim(p_method), '') IS NULL THEN
    RAISE EXCEPTION 'Payment method is required';
  END IF;
  PERFORM 1 FROM public.suppliers WHERE id=p_supplier_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Supplier does not exist'; END IF;
  -- Lock the Vault so its validity cannot change during this transaction.
  PERFORM 1 FROM public.vault_users
    WHERE id = p_vault_user_id AND is_active AND vault_type = 'business_cash'
    FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A valid active Business Cash Vault is required';
  END IF;

  -- Apply genuine return credits first. These allocations never create a cash payment.
  PERFORM public.apply_supplier_return_credits(p_supplier_id,p_preferred_purchase_id);
  IF p_preferred_purchase_id IS NOT NULL THEN
    SELECT * INTO target FROM public.purchases
      WHERE id = p_preferred_purchase_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Purchase does not exist'; END IF;
    IF target.supplier_id IS DISTINCT FROM p_supplier_id THEN
      RAISE EXCEPTION 'Purchase does not belong to the selected Supplier';
    END IF;

    SELECT COALESCE(sum(amount), 0) INTO linked_total
      FROM public.supplier_payments WHERE purchase_id = target.id;
    IF linked_total > target.amount_paid + 0.01 THEN
      RAISE EXCEPTION 'This Purchase has inconsistent linked payment history and must be reconciled before another payment can be recorded.';
    END IF;
    IF target.vault_user_id IS NOT NULL
       AND target.vault_user_id <> p_vault_user_id
       AND linked_total < target.amount_paid - 0.01 THEN
      RAISE EXCEPTION 'This Purchase has incomplete historical Vault attribution and must be reconciled before a multi-Vault payment can be recorded.';
    END IF;
    allocation := GREATEST(target.grand_total - target.amount_paid - target.supplier_credit_applied, 0);
    IF p_amount > allocation + 0.001 THEN
      RAISE EXCEPTION 'Payment exceeds this Purchase''s balance due';
    END IF;
    IF allocation <= 0 THEN RAISE EXCEPTION 'Purchase is fully paid'; END IF;

    INSERT INTO public.supplier_payments
      (supplier_id, purchase_id, amount, method, payment_date, note, created_by, vault_user_id, payment_transaction_id)
    VALUES
      (p_supplier_id, target.id, p_amount, btrim(p_method), p_payment_date,
       NULLIF(btrim(p_note), ''), auth.uid(), p_vault_user_id, transaction_id);
    UPDATE public.purchases SET
      amount_paid = amount_paid + p_amount,
      vault_user_id = CASE
        WHEN amount_paid = 0 AND vault_user_id IS NULL THEN p_vault_user_id
        ELSE vault_user_id
      END
    WHERE id = target.id;
    allocation_count := 1;
    remaining := 0;
  ELSE
    -- Lock every candidate in FIFO order before validating the supplier total.
    PERFORM 1 FROM public.purchases
      WHERE supplier_id = p_supplier_id AND grand_total > amount_paid + supplier_credit_applied
      ORDER BY purchase_date, created_at, id FOR UPDATE;
    SELECT COALESCE(sum(GREATEST(grand_total - amount_paid - supplier_credit_applied, 0)), 0)
      INTO total_outstanding FROM public.purchases WHERE supplier_id = p_supplier_id;
    IF p_amount > total_outstanding + 0.001 THEN
      RAISE EXCEPTION 'Payment exceeds the Supplier''s total outstanding balance';
    END IF;

    FOR target IN
      SELECT * FROM public.purchases
      WHERE supplier_id = p_supplier_id AND grand_total > amount_paid + supplier_credit_applied
      ORDER BY purchase_date, created_at, id
    LOOP
      EXIT WHEN remaining <= 0.001;
      SELECT COALESCE(sum(amount), 0) INTO linked_total
        FROM public.supplier_payments WHERE purchase_id = target.id;
      IF linked_total > target.amount_paid + 0.01 THEN
        RAISE EXCEPTION 'This Purchase has inconsistent linked payment history and must be reconciled before another payment can be recorded.';
      END IF;
      IF target.vault_user_id IS NOT NULL
         AND target.vault_user_id <> p_vault_user_id
         AND linked_total < target.amount_paid - 0.01 THEN
        RAISE EXCEPTION 'This Purchase has incomplete historical Vault attribution and must be reconciled before a multi-Vault payment can be recorded.';
      END IF;
      allocation := LEAST(remaining, target.grand_total - target.amount_paid - target.supplier_credit_applied);
      INSERT INTO public.supplier_payments
        (supplier_id, purchase_id, amount, method, payment_date, note, created_by, vault_user_id, payment_transaction_id)
      VALUES
        (p_supplier_id, target.id, allocation, btrim(p_method), p_payment_date,
         NULLIF(btrim(p_note), ''), auth.uid(), p_vault_user_id, transaction_id);
      UPDATE public.purchases SET
        amount_paid = amount_paid + allocation,
        vault_user_id = CASE
          WHEN amount_paid = 0 AND vault_user_id IS NULL THEN p_vault_user_id
          ELSE vault_user_id
        END
      WHERE id = target.id;
      remaining := remaining - allocation;
      allocation_count := allocation_count + 1;
    END LOOP;
    IF remaining > 0.001 THEN
      RAISE EXCEPTION 'Payment could not be fully allocated';
    END IF;
  END IF;

  RETURN jsonb_build_object('amount', p_amount, 'allocation_count', allocation_count);
END $function$;
REVOKE EXECUTE ON FUNCTION public.guard_supplier_credit_applied(),public.apply_supplier_return_credits(uuid,uuid),public.apply_supplier_credit_on_new_purchase() FROM PUBLIC,anon,authenticated;
REVOKE EXECUTE ON FUNCTION public.record_supplier_return(uuid,uuid,numeric,text,uuid,numeric),
  public.record_supplier_payment(uuid,numeric,text,date,text,uuid,uuid) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.record_supplier_return(uuid,uuid,numeric,text,uuid,numeric),
  public.record_supplier_payment(uuid,numeric,text,date,text,uuid,uuid) TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;

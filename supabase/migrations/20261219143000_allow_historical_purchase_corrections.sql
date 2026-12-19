-- FHTraders: allow historical purchase correction without silently inventing costs.
-- Installation changes no existing purchase, sale, payment, or inventory records.
-- Requires 20261217140000_purchase_cost_integrity.sql.
BEGIN;
SET LOCAL lock_timeout='10s';
LOCK TABLE public.purchase_items,public.products IN SHARE ROW EXCLUSIVE MODE;

-- Preserve an explicit, admin-visible review record when a historical correction
-- cannot establish current valuation or affects previously booked costs.
CREATE TABLE IF NOT EXISTS public.purchase_cost_correction_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_id uuid NOT NULL,
  purchase_item_id uuid NOT NULL,
  purchase_reference text,
  product_id uuid NOT NULL,
  product_name text NOT NULL,
  old_quantity numeric NOT NULL,
  new_quantity numeric NOT NULL,
  old_unit_price numeric NOT NULL,
  new_unit_price numeric,
  stock_before numeric NOT NULL,
  stock_after numeric NOT NULL,
  avg_before numeric NOT NULL,
  avg_after numeric NOT NULL,
  valuation_replayed boolean NOT NULL,
  historical_shortfall numeric NOT NULL DEFAULT 0,
  reason text NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz
);
ALTER TABLE public.purchase_cost_correction_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.purchase_cost_correction_reviews FROM PUBLIC,anon,authenticated;
GRANT SELECT ON public.purchase_cost_correction_reviews TO authenticated;
DROP POLICY IF EXISTS "Admins read purchase cost reviews" ON public.purchase_cost_correction_reviews;
CREATE POLICY "Admins read purchase cost reviews" ON public.purchase_cost_correction_reviews
FOR SELECT TO authenticated USING (public.has_role(auth.uid(),'admin'));
CREATE INDEX IF NOT EXISTS idx_pending_purchase_cost_reviews
  ON public.purchase_cost_correction_reviews(created_at DESC) WHERE reviewed_at IS NULL;

-- Only replay simple, uniquely auditable purchase/sale history. No assumption
-- about missing cost, adjustments, reversals, or movement ordering. In an
-- ambiguous case the caller makes the quantity correction but retains the
-- existing valuation and opens a review. Never rewrite closed or other sales.
CREATE OR REPLACE FUNCTION public.replay_purchase_cost_correction(
  p_old public.purchase_items, p_new_quantity numeric,p_new_price numeric,
  p_current_stock numeric,p_current_avg numeric
)
RETURNS TABLE(valuation_replayed boolean,corrected_avg numeric,historical_shortfall numeric,review_reason text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE
  b public.purchase_cost_basis%ROWTYPE;
  original_stock numeric; original_avg numeric; revised_stock numeric; revised_avg numeric;
  next_stock numeric; next_avg numeric; receipt_price numeric; shortage numeric:=0;
  event_count bigint; change_count bigint; candidates bigint; movement record; audit_change record;
BEGIN
  valuation_replayed:=false; corrected_avg:=p_current_avg; historical_shortfall:=0;
  review_reason:='Incomplete or ambiguous valuation history; current average cost retained pending review.';
  SELECT * INTO b FROM public.purchase_cost_basis WHERE purchase_item_id=p_old.id;
  IF b.purchase_item_id IS NULL OR b.product_id IS DISTINCT FROM p_old.product_id
    OR b.purchase_id IS DISTINCT FROM p_old.purchase_id
    OR b.receipt_quantity IS DISTINCT FROM p_old.quantity OR b.receipt_price IS DISTINCT FROM p_old.unit_price
    OR b.stock_after IS DISTINCT FROM b.stock_before+p_old.quantity
    OR b.avg_after IS DISTINCT FROM public.purchase_receipt_average(b.stock_before,b.avg_before,p_old.quantity,p_old.unit_price)
    THEN RETURN NEXT; RETURN; END IF;

  -- Prove basis against the original receipt, not a later edited snapshot.
  IF (SELECT count(*) FROM public.stock_movements m WHERE m.product_id=p_old.product_id AND m.created_at=p_old.created_at)<>1
    OR NOT EXISTS (SELECT 1 FROM public.stock_movements m WHERE m.product_id=p_old.product_id
      AND m.reference_id=p_old.purchase_id AND m.reference_type='purchase' AND m.movement_type='in'
      AND m.quantity=p_old.quantity AND m.balance_after=b.stock_after AND m.created_at=p_old.created_at)
    OR (SELECT count(*) FROM public.activity_logs a WHERE a.entity_type='products' AND a.entity_id=p_old.product_id
       AND a.action='update' AND a.created_at=p_old.created_at
       AND (a.old_data->'current_stock' IS DISTINCT FROM a.new_data->'current_stock'
         OR a.old_data->'avg_cost' IS DISTINCT FROM a.new_data->'avg_cost'))<>1
    OR NOT EXISTS (SELECT 1 FROM public.activity_logs a WHERE a.entity_type='products' AND a.entity_id=p_old.product_id
       AND a.action='update' AND a.created_at=p_old.created_at
       AND (a.old_data->>'current_stock')::numeric=b.stock_before AND (a.old_data->>'avg_cost')::numeric=b.avg_before
       AND (a.new_data->>'current_stock')::numeric=b.stock_after AND (a.new_data->>'avg_cost')::numeric=b.avg_after)
    THEN RETURN NEXT; RETURN; END IF;

  -- Every later stock/average change must correspond to exactly one supported movement.
  SELECT count(*) INTO event_count FROM public.stock_movements m
    WHERE m.product_id=p_old.product_id AND m.created_at>p_old.created_at;
  SELECT count(*) INTO change_count FROM public.activity_logs a
    WHERE a.entity_type='products' AND a.entity_id=p_old.product_id AND a.action='update' AND a.created_at>p_old.created_at
    AND (a.old_data->'current_stock' IS DISTINCT FROM a.new_data->'current_stock'
      OR a.old_data->'avg_cost' IS DISTINCT FROM a.new_data->'avg_cost');
  IF event_count<>change_count OR event_count>10000 THEN RETURN NEXT; RETURN; END IF;

  original_stock:=b.stock_after; original_avg:=b.avg_after;
  revised_stock:=b.stock_before+p_new_quantity;
  revised_avg:=CASE WHEN p_new_quantity=0 THEN b.avg_before
    ELSE public.purchase_receipt_average(b.stock_before,b.avg_before,p_new_quantity,p_new_price) END;
  shortage:=greatest(0,-revised_stock);

  FOR movement IN SELECT m.* FROM public.stock_movements m
    WHERE m.product_id=p_old.product_id AND m.created_at>p_old.created_at ORDER BY m.created_at,m.id
  LOOP
    IF movement.quantity IS NULL OR movement.quantity<=0
      OR (SELECT count(*) FROM public.stock_movements m WHERE m.product_id=p_old.product_id AND m.created_at=movement.created_at)<>1
      THEN RETURN NEXT; RETURN; END IF;
    SELECT count(*) INTO candidates FROM public.activity_logs a
      WHERE a.entity_type='products' AND a.entity_id=p_old.product_id AND a.action='update' AND a.created_at=movement.created_at
      AND (a.old_data->'current_stock' IS DISTINCT FROM a.new_data->'current_stock'
        OR a.old_data->'avg_cost' IS DISTINCT FROM a.new_data->'avg_cost');
    IF candidates<>1 THEN RETURN NEXT; RETURN; END IF;
    SELECT (a.old_data->>'current_stock')::numeric AS stock_before,(a.old_data->>'avg_cost')::numeric AS avg_before,
      (a.new_data->>'current_stock')::numeric AS stock_after,(a.new_data->>'avg_cost')::numeric AS avg_after INTO audit_change
      FROM public.activity_logs a
      WHERE a.entity_type='products' AND a.entity_id=p_old.product_id AND a.action='update' AND a.created_at=movement.created_at
      AND (a.old_data->'current_stock' IS DISTINCT FROM a.new_data->'current_stock'
        OR a.old_data->'avg_cost' IS DISTINCT FROM a.new_data->'avg_cost');
    IF audit_change.stock_before IS DISTINCT FROM original_stock OR audit_change.avg_before IS DISTINCT FROM original_avg
      THEN RETURN NEXT; RETURN; END IF;

    IF movement.reference_type='purchase' AND movement.movement_type='in' THEN
      SELECT count(*),min(i.unit_price) INTO candidates,receipt_price FROM public.purchase_items i
        WHERE i.purchase_id=movement.reference_id AND i.product_id=p_old.product_id
          AND i.quantity=movement.quantity AND i.created_at=movement.created_at;
      IF candidates<>1 OR receipt_price IS NULL OR receipt_price<0 THEN RETURN NEXT; RETURN; END IF;
      next_stock:=original_stock+movement.quantity;
      next_avg:=public.purchase_receipt_average(original_stock,original_avg,movement.quantity,receipt_price);
      revised_avg:=public.purchase_receipt_average(revised_stock,revised_avg,movement.quantity,receipt_price);
      revised_stock:=revised_stock+movement.quantity;
    ELSIF movement.reference_type='sale' AND movement.movement_type='out' THEN
      -- A sale reduces stock but not the product weighted-average cost.
      IF (SELECT count(*) FROM public.sale_items i JOIN public.sales s ON s.id=i.sale_id
        WHERE i.sale_id=movement.reference_id AND i.product_id=p_old.product_id AND i.quantity=movement.quantity
          AND s.is_voided IS FALSE)<>1 THEN RETURN NEXT; RETURN; END IF;
      next_stock:=original_stock-movement.quantity; next_avg:=original_avg;
      revised_stock:=revised_stock-movement.quantity;
      shortage:=greatest(shortage,-revised_stock);
    ELSE RETURN NEXT; RETURN; END IF;

    IF audit_change.stock_after IS DISTINCT FROM next_stock OR audit_change.avg_after IS DISTINCT FROM next_avg
      OR movement.balance_after IS DISTINCT FROM next_stock THEN RETURN NEXT; RETURN; END IF;
    original_stock:=next_stock; original_avg:=next_avg;
  END LOOP;

  IF original_stock IS DISTINCT FROM p_current_stock OR original_avg IS DISTINCT FROM p_current_avg
    OR revised_stock IS DISTINCT FROM p_current_stock+p_new_quantity-p_old.quantity
    THEN RETURN NEXT; RETURN; END IF;
  valuation_replayed:=true; corrected_avg:=revised_avg; historical_shortfall:=shortage;
  review_reason:=CASE WHEN shortage>0 THEN
    'Current valuation recalculated; corrected history has an inventory shortfall. Existing sale costs require review.'
    ELSE 'Current valuation recalculated from verified movements. Existing historical sale costs retained for review.' END;
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_purchase_cost_correction_review(
  p_old public.purchase_items,p_new_qty numeric,p_new_price numeric,
  p_stock_before numeric,p_stock_after numeric,p_avg_before numeric,p_avg_after numeric,
  p_replayed boolean,p_shortage numeric,p_reason text
)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE ref text; product_label text;
BEGIN
  SELECT p.reference_no INTO ref FROM public.purchases p WHERE p.id=p_old.purchase_id;
  IF ref IS NULL THEN
    SELECT coalesce(a.new_data->>'reference_no',a.old_data->>'reference_no') INTO ref
      FROM public.activity_logs a WHERE a.entity_type='purchases' AND a.entity_id=p_old.purchase_id
      AND coalesce(a.new_data->>'reference_no',a.old_data->>'reference_no') IS NOT NULL
      ORDER BY a.created_at DESC LIMIT 1;
  END IF;
  SELECT name INTO STRICT product_label FROM public.products WHERE id=p_old.product_id;
  INSERT INTO public.purchase_cost_correction_reviews(purchase_id,purchase_item_id,purchase_reference,product_id,product_name,
    old_quantity,new_quantity,old_unit_price,new_unit_price,stock_before,stock_after,avg_before,avg_after,
    valuation_replayed,historical_shortfall,reason,created_by)
  VALUES(p_old.purchase_id,p_old.id,ref,p_old.product_id,product_label,p_old.quantity,p_new_qty,
    p_old.unit_price,p_new_price,p_stock_before,p_stock_after,p_avg_before,p_avg_after,p_replayed,p_shortage,p_reason,auth.uid());
END;
$$;

CREATE OR REPLACE FUNCTION public.on_purchase_item_delete()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE b public.purchase_cost_basis%ROWTYPE; old_stock numeric; old_avg numeric; new_stock numeric; new_avg numeric; rev bigint; replay record; needs_review boolean:=false;
BEGIN
  SELECT current_stock,avg_cost INTO STRICT old_stock,old_avg FROM public.products WHERE id=OLD.product_id FOR UPDATE;
  SELECT * INTO b FROM public.purchase_cost_basis WHERE purchase_item_id=OLD.id;
  SELECT coalesce((SELECT revision FROM public.purchase_cost_versions WHERE product_id=OLD.product_id),0) INTO rev;
  IF b.purchase_item_id IS NOT NULL AND b.product_id=OLD.product_id AND b.purchase_id=OLD.purchase_id
    AND b.receipt_quantity=OLD.quantity AND b.receipt_price=OLD.unit_price AND b.revision=rev
    AND b.stock_after=old_stock AND b.avg_after=old_avg THEN
    -- Exact inverse of the latest uninterrupted receipt, including zero/negative prior stock.
    new_stock := b.stock_before; new_avg := b.avg_before;
  ELSE
    SELECT * INTO STRICT replay FROM public.replay_purchase_cost_correction(OLD::public.purchase_items,0,OLD.unit_price,old_stock,old_avg);
    new_stock:=old_stock-OLD.quantity; new_avg:=replay.corrected_avg; needs_review:=true;
  END IF;
  UPDATE public.products SET current_stock=new_stock,avg_cost=new_avg WHERE id=OLD.product_id
    RETURNING current_stock INTO new_stock;
  DELETE FROM public.purchase_cost_basis WHERE purchase_item_id=OLD.id;
  INSERT INTO public.stock_movements(product_id,movement_type,quantity,balance_after,reference_type,reference_id)
    VALUES(OLD.product_id,'out',OLD.quantity,new_stock,'purchase_reversal',OLD.purchase_id);
  IF needs_review THEN
    PERFORM public.record_purchase_cost_correction_review(OLD::public.purchase_items,0,NULL,old_stock,new_stock,old_avg,new_avg,
      replay.valuation_replayed,replay.historical_shortfall,replay.review_reason);
  END IF;
  RETURN OLD;
END;
$$;


CREATE OR REPLACE FUNCTION public.on_purchase_item_update()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE b public.purchase_cost_basis%ROWTYPE; old_stock numeric; old_avg numeric; new_stock numeric; new_avg numeric; rev bigint; delta numeric; exact_basis boolean; replay record; needs_review boolean:=false;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.product_id IS DISTINCT FROM OLD.product_id OR NEW.purchase_id IS DISTINCT FROM OLD.purchase_id THEN
    RAISE EXCEPTION 'Purchase item identity cannot be changed directly; remove/add through the purchase editor';
  END IF;
  IF NEW.quantity IS NOT DISTINCT FROM OLD.quantity AND NEW.unit_price IS NOT DISTINCT FROM OLD.unit_price THEN RETURN NEW; END IF;
  SELECT current_stock,avg_cost INTO STRICT old_stock,old_avg FROM public.products WHERE id=OLD.product_id FOR UPDATE;
  SELECT * INTO b FROM public.purchase_cost_basis WHERE purchase_item_id=OLD.id;
  SELECT coalesce((SELECT revision FROM public.purchase_cost_versions WHERE product_id=OLD.product_id),0) INTO rev;
  exact_basis := b.purchase_item_id IS NOT NULL AND b.product_id=OLD.product_id AND b.purchase_id=OLD.purchase_id
    AND b.receipt_quantity=OLD.quantity AND b.receipt_price=OLD.unit_price AND b.revision=rev
    AND b.stock_after=old_stock AND b.avg_after=old_avg;
  delta := NEW.quantity-OLD.quantity;
  IF exact_basis THEN
    new_stock := b.stock_before+NEW.quantity;
    new_avg := public.purchase_receipt_average(b.stock_before,b.avg_before,NEW.quantity,NEW.unit_price);
  ELSIF NEW.unit_price=OLD.unit_price AND old_avg=OLD.unit_price AND old_stock>=0 AND old_stock+delta>=0
    -- Require an auditable original receipt and no intervening average-cost change.
    AND EXISTS (SELECT 1 FROM public.activity_logs a WHERE a.entity_type='products' AND a.entity_id=OLD.product_id
      AND a.action='update' AND a.created_at=OLD.created_at
      AND (a.old_data->>'current_stock')::numeric+OLD.quantity=(a.new_data->>'current_stock')::numeric
      AND (a.new_data->>'avg_cost')::numeric=OLD.unit_price)
    AND NOT EXISTS (SELECT 1 FROM public.activity_logs a WHERE a.entity_type='products' AND a.entity_id=OLD.product_id
      AND a.action='update' AND a.created_at>OLD.created_at
      AND a.old_data->'avg_cost' IS DISTINCT FROM a.new_data->'avg_cost') THEN
    -- Present-day quantity correction at unchanged current weighted cost.
    -- No retrospective revaluation and no full receipt deletion/reinsertion.
    new_stock := old_stock+delta; new_avg := old_avg;
  ELSE
    SELECT * INTO STRICT replay FROM public.replay_purchase_cost_correction(OLD::public.purchase_items,NEW.quantity,NEW.unit_price,old_stock,old_avg);
    new_stock:=old_stock+delta; new_avg:=replay.corrected_avg; needs_review:=true;
  END IF;
  UPDATE public.products SET current_stock=new_stock,avg_cost=new_avg WHERE id=OLD.product_id
    RETURNING current_stock,avg_cost INTO new_stock,new_avg;
  SELECT coalesce((SELECT revision FROM public.purchase_cost_versions WHERE product_id=NEW.product_id),0) INTO rev;
  IF exact_basis THEN
    UPDATE public.purchase_cost_basis SET receipt_quantity=NEW.quantity,receipt_price=NEW.unit_price,
      stock_after=new_stock,avg_after=new_avg,revision=rev WHERE purchase_item_id=OLD.id;
  ELSE
    DELETE FROM public.purchase_cost_basis WHERE purchase_item_id=OLD.id;
  END IF;
  IF delta<>0 THEN
    INSERT INTO public.stock_movements(product_id,movement_type,quantity,balance_after,reference_type,reference_id)
      VALUES(OLD.product_id,CASE WHEN delta>0 THEN 'in' ELSE 'out' END,abs(delta),new_stock,
        CASE WHEN delta>0 THEN 'purchase' ELSE 'purchase_reversal' END,OLD.purchase_id);
  END IF;
  IF needs_review THEN
    PERFORM public.record_purchase_cost_correction_review(OLD::public.purchase_items,NEW.quantity,NEW.unit_price,old_stock,new_stock,old_avg,new_avg,
      replay.valuation_replayed,replay.historical_shortfall,replay.review_reason);
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.replay_purchase_cost_correction(public.purchase_items,numeric,numeric,numeric,numeric),
  public.record_purchase_cost_correction_review(public.purchase_items,numeric,numeric,numeric,numeric,numeric,numeric,boolean,numeric,text),
  public.on_purchase_item_delete(),public.on_purchase_item_update() FROM PUBLIC,anon,authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;

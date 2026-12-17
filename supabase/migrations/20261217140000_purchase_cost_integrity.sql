-- FHTraders purchase costing integrity. Deploy to PostgreSQL (Lovable Cloud).
-- No existing purchase/payment/sale/stock records are changed by installation.
-- New receipts store their exact prior valuation. Older receipts without an
-- intact basis may only be corrected at unchanged, homogeneous current cost.
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE public.purchase_items, public.products IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE IF NOT EXISTS public.purchase_cost_versions (
  product_id uuid PRIMARY KEY REFERENCES public.products(id) ON DELETE CASCADE,
  revision bigint NOT NULL CHECK (revision >= 0)
);
CREATE TABLE IF NOT EXISTS public.purchase_cost_basis (
  purchase_item_id uuid PRIMARY KEY,
  product_id uuid NOT NULL REFERENCES public.products(id) ON DELETE CASCADE,
  purchase_id uuid NOT NULL,
  receipt_quantity numeric NOT NULL,
  receipt_price numeric NOT NULL,
  stock_before numeric NOT NULL,
  avg_before numeric NOT NULL,
  stock_after numeric NOT NULL,
  avg_after numeric NOT NULL,
  revision bigint NOT NULL
);
ALTER TABLE public.purchase_cost_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_cost_basis ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.purchase_cost_versions,public.purchase_cost_basis FROM PUBLIC,anon,authenticated;

-- All mutations of inventory quantity/value invalidate the old receipt basis,
-- including sales, returns, manual adjustments, and offline sync. A change which
-- is subsequently undone still invalidates it; comparing stock alone is unsafe.
CREATE OR REPLACE FUNCTION public.bump_purchase_cost_version()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  IF NEW.current_stock IS DISTINCT FROM OLD.current_stock OR NEW.avg_cost IS DISTINCT FROM OLD.avg_cost THEN
    INSERT INTO public.purchase_cost_versions(product_id,revision) VALUES(NEW.id,1)
    ON CONFLICT(product_id) DO UPDATE SET revision=purchase_cost_versions.revision+1;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_purchase_cost_version ON public.products;
CREATE TRIGGER trg_purchase_cost_version BEFORE UPDATE OF current_stock,avg_cost ON public.products
FOR EACH ROW EXECUTE FUNCTION public.bump_purchase_cost_version();

CREATE OR REPLACE FUNCTION public.purchase_receipt_average(p_stock numeric,p_avg numeric,p_quantity numeric,p_price numeric)
RETURNS numeric LANGUAGE sql IMMUTABLE STRICT SET search_path TO 'public' AS $$
  SELECT CASE WHEN p_stock > 0 AND p_stock+p_quantity > 0
    THEN (p_stock*p_avg+p_quantity*p_price)/(p_stock+p_quantity)
    ELSE p_price END
$$;

-- Normalize receipt totals before stock is changed, and reject bad numbers
-- (including PostgreSQL numeric NaN/Infinity). Existing rows are untouched.
CREATE OR REPLACE FUNCTION public.validate_purchase_item_cost()
RETURNS trigger LANGUAGE plpgsql SET search_path TO 'public' AS $$
BEGIN
  IF NEW.quantity IS NULL OR NEW.unit_price IS NULL OR NEW.quantity<=0 OR NEW.unit_price<0
      OR NEW.quantity::text IN ('NaN','Infinity','-Infinity')
      OR NEW.unit_price::text IN ('NaN','Infinity','-Infinity') THEN
    RAISE EXCEPTION 'Purchase quantity must be positive and unit cost must be finite and nonnegative';
  END IF;
  NEW.line_total := NEW.quantity*NEW.unit_price;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_validate_purchase_item_cost ON public.purchase_items;
CREATE TRIGGER trg_validate_purchase_item_cost BEFORE INSERT OR UPDATE ON public.purchase_items
FOR EACH ROW EXECUTE FUNCTION public.validate_purchase_item_cost();

CREATE OR REPLACE FUNCTION public.on_purchase_item_insert()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE old_stock numeric; old_avg numeric; new_stock numeric; new_avg numeric; rev bigint;
BEGIN
  SELECT current_stock,avg_cost INTO STRICT old_stock,old_avg FROM public.products WHERE id=NEW.product_id FOR UPDATE;
  IF (SELECT count(*) FROM public.purchase_items WHERE purchase_id=NEW.purchase_id AND product_id=NEW.product_id)>1 THEN
    RAISE EXCEPTION 'Duplicate product in purchase; use a single line per product';
  END IF;
  new_stock := old_stock+NEW.quantity;
  new_avg := public.purchase_receipt_average(old_stock,old_avg,NEW.quantity,NEW.unit_price);
  UPDATE public.products SET current_stock=new_stock,avg_cost=new_avg WHERE id=NEW.product_id
    RETURNING current_stock,avg_cost INTO new_stock,new_avg;
  SELECT coalesce((SELECT revision FROM public.purchase_cost_versions WHERE product_id=NEW.product_id),0) INTO rev;
  INSERT INTO public.purchase_cost_basis(purchase_item_id,product_id,purchase_id,receipt_quantity,receipt_price,stock_before,avg_before,stock_after,avg_after,revision)
    VALUES(NEW.id,NEW.product_id,NEW.purchase_id,NEW.quantity,NEW.unit_price,old_stock,old_avg,new_stock,new_avg,rev);
  INSERT INTO public.stock_movements(product_id,movement_type,quantity,balance_after,reference_type,reference_id)
    VALUES(NEW.product_id,'in',NEW.quantity,new_stock,'purchase',NEW.purchase_id);
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.on_purchase_item_delete()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE b public.purchase_cost_basis%ROWTYPE; old_stock numeric; old_avg numeric; new_stock numeric; new_avg numeric; rev bigint;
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
    RAISE EXCEPTION USING MESSAGE='Purchase cost protection: this receipt predates the valuation safeguard or stock has changed since the receipt. Historical item removal requires a reviewed stock/cost reconciliation.';
  END IF;
  UPDATE public.products SET current_stock=new_stock,avg_cost=new_avg WHERE id=OLD.product_id
    RETURNING current_stock INTO new_stock;
  DELETE FROM public.purchase_cost_basis WHERE purchase_item_id=OLD.id;
  INSERT INTO public.stock_movements(product_id,movement_type,quantity,balance_after,reference_type,reference_id)
    VALUES(OLD.product_id,'out',OLD.quantity,new_stock,'purchase_reversal',OLD.purchase_id);
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION public.on_purchase_item_update()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE b public.purchase_cost_basis%ROWTYPE; old_stock numeric; old_avg numeric; new_stock numeric; new_avg numeric; rev bigint; delta numeric; exact_basis boolean;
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
    RAISE EXCEPTION USING MESSAGE='Purchase cost protection: stock/valuation has changed since this receipt. Cost-changing historical edits require a reviewed stock/cost reconciliation.';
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
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_purchase_item_update ON public.purchase_items;
CREATE TRIGGER trg_purchase_item_update AFTER UPDATE ON public.purchase_items
FOR EACH ROW EXECUTE FUNCTION public.on_purchase_item_update();

-- Legacy backfill is intentionally narrow: a single latest receipt with an
-- unambiguous audit record whose before/after values still match. No estimated
-- prior average is ever invented. Ambiguous history stays protected.
WITH latest AS (
  SELECT DISTINCT ON (product_id) product_id,reference_id,quantity,balance_after,reference_type,created_at
  FROM public.stock_movements ORDER BY product_id,created_at DESC,id DESC
), candidates AS (
  SELECT i.id AS item_id,i.product_id,i.purchase_id,i.quantity,i.unit_price,
    (a.old_data->>'current_stock')::numeric AS stock_before,(a.old_data->>'avg_cost')::numeric AS avg_before,
    p.current_stock AS stock_after,p.avg_cost AS avg_after,
    count(*) OVER (PARTITION BY i.id) AS matches
  FROM latest m
  JOIN public.products p ON p.id=m.product_id
  JOIN public.purchase_items i ON i.purchase_id=m.reference_id AND i.product_id=m.product_id
    AND i.quantity=m.quantity AND i.created_at=m.created_at
  JOIN public.activity_logs a ON a.entity_type='products' AND a.entity_id=m.product_id
    AND a.action='update' AND a.created_at=m.created_at
  WHERE m.reference_type='purchase' AND p.current_stock=m.balance_after
    AND a.old_data ? 'current_stock' AND a.old_data ? 'avg_cost'
    AND a.new_data ? 'current_stock' AND a.new_data ? 'avg_cost'
    AND (a.old_data->>'current_stock')::numeric+i.quantity=p.current_stock
    AND (a.new_data->>'current_stock')::numeric=p.current_stock
    AND (a.new_data->>'avg_cost')::numeric=p.avg_cost
    AND public.purchase_receipt_average((a.old_data->>'current_stock')::numeric,
      (a.old_data->>'avg_cost')::numeric,i.quantity,i.unit_price)=p.avg_cost
    AND (SELECT count(*) FROM public.stock_movements sm WHERE sm.product_id=m.product_id AND sm.created_at=m.created_at)=1
    AND (SELECT count(*) FROM public.purchase_items pi WHERE pi.purchase_id=i.purchase_id AND pi.product_id=i.product_id)=1
    AND (SELECT count(*) FROM public.activity_logs aa WHERE aa.entity_type='products' AND aa.entity_id=m.product_id
      AND aa.action='update' AND aa.created_at=m.created_at
      AND (aa.old_data->'current_stock' IS DISTINCT FROM aa.new_data->'current_stock'
        OR aa.old_data->'avg_cost' IS DISTINCT FROM aa.new_data->'avg_cost'))=1
    AND NOT EXISTS (SELECT 1 FROM public.activity_logs aa WHERE aa.entity_type='products' AND aa.entity_id=m.product_id
      AND aa.action='update' AND aa.created_at>m.created_at
      AND (aa.old_data->'current_stock' IS DISTINCT FROM aa.new_data->'current_stock'
        OR aa.old_data->'avg_cost' IS DISTINCT FROM aa.new_data->'avg_cost'))
    AND NOT EXISTS (SELECT 1 FROM public.purchase_cost_versions v WHERE v.product_id=m.product_id)
)
INSERT INTO public.purchase_cost_basis(purchase_item_id,product_id,purchase_id,receipt_quantity,receipt_price,stock_before,avg_before,stock_after,avg_after,revision)
SELECT item_id,product_id,purchase_id,quantity,unit_price,stock_before,avg_before,stock_after,avg_after,0
FROM candidates WHERE matches=1 ON CONFLICT(purchase_item_id) DO NOTHING;

-- Deny direct client execution of internal trigger functions; triggers retain access.
REVOKE EXECUTE ON FUNCTION public.bump_purchase_cost_version(),public.validate_purchase_item_cost(),
  public.on_purchase_item_insert(),public.on_purchase_item_delete(),public.on_purchase_item_update() FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION public.edit_purchase_atomic(p_id uuid, p_supplier uuid, p_date date, p_notes text, p_items jsonb, p_expected jsonb, p_header jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE h purchases%ROWTYPE; actual jsonb; t numeric; paid numeric; r record;
BEGIN
IF auth.uid() IS NULL OR NOT has_role(auth.uid(),'admin') THEN RAISE EXCEPTION 'Administrator required'; END IF;
SELECT * INTO h FROM purchases WHERE id=p_id FOR UPDATE;
IF NOT FOUND OR to_jsonb(h) IS DISTINCT FROM p_header THEN RAISE EXCEPTION 'Purchase changed; reload'; END IF;
SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'product_id',product_id,'quantity',quantity,'unit_price',unit_price) ORDER BY id),'[]'::jsonb) INTO actual FROM purchase_items WHERE purchase_id=p_id;
IF actual IS DISTINCT FROM p_expected THEN RAISE EXCEPTION 'Items changed; reload'; END IF;
IF p_supplier IS NULL OR p_date IS NULL OR jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items)=0 THEN RAISE EXCEPTION 'Invalid purchase'; END IF;
IF EXISTS(SELECT 1 FROM jsonb_to_recordset(p_items) x(product_id uuid,quantity numeric,unit_price numeric) WHERE product_id IS NULL OR quantity IS NULL OR unit_price IS NULL OR quantity<=0 OR unit_price<=0 OR quantity::text IN ('NaN','Infinity','-Infinity') OR unit_price::text IN ('NaN','Infinity','-Infinity')) OR (SELECT count(DISTINCT (x->>'product_id')::uuid) FROM jsonb_array_elements(p_items) x)<>jsonb_array_length(p_items) THEN RAISE EXCEPTION 'Invalid or duplicate items'; END IF;
SELECT sum(quantity*unit_price) INTO t FROM jsonb_to_recordset(p_items) x(product_id uuid,quantity numeric,unit_price numeric);
SELECT coalesce(sum(amount),0) INTO paid FROM supplier_payments WHERE purchase_id=p_id;
IF greatest(paid,coalesce(h.amount_paid,0))>t+0.005 OR (greatest(paid,coalesce(h.amount_paid,0))>0 AND p_supplier IS DISTINCT FROM h.supplier_id) THEN RAISE EXCEPTION 'Resolve payments first'; END IF;
IF EXISTS(SELECT 1 FROM purchase_items WHERE purchase_id=p_id GROUP BY product_id HAVING count(*)>1) THEN RAISE EXCEPTION 'Reconcile duplicate items first'; END IF;
PERFORM id FROM products WHERE id IN (SELECT product_id FROM purchase_items WHERE purchase_id=p_id UNION SELECT (x->>'product_id')::uuid FROM jsonb_array_elements(p_items) x) ORDER BY id FOR UPDATE;
-- Update existing product lines in place: the costing trigger calculates only the net change.
DELETE FROM purchase_items i WHERE purchase_id=p_id AND NOT EXISTS(SELECT 1 FROM jsonb_to_recordset(p_items) x(product_id uuid,quantity numeric,unit_price numeric) WHERE x.product_id=i.product_id);
UPDATE purchase_items i SET quantity=x.quantity,unit_price=x.unit_price,line_total=x.quantity*x.unit_price
FROM jsonb_to_recordset(p_items) x(product_id uuid,quantity numeric,unit_price numeric)
WHERE i.purchase_id=p_id AND i.product_id=x.product_id AND (i.quantity IS DISTINCT FROM x.quantity OR i.unit_price IS DISTINCT FROM x.unit_price);
INSERT INTO purchase_items(purchase_id,product_id,quantity,unit_price,line_total) SELECT p_id,x.product_id,x.quantity,x.unit_price,x.quantity*x.unit_price FROM jsonb_to_recordset(p_items) x(product_id uuid,quantity numeric,unit_price numeric) WHERE NOT EXISTS(SELECT 1 FROM purchase_items i WHERE i.purchase_id=p_id AND i.product_id=x.product_id);
IF (SELECT count(*) FROM purchase_items WHERE purchase_id=p_id)<>jsonb_array_length(p_items) OR (SELECT sum(line_total) FROM purchase_items WHERE purchase_id=p_id) IS DISTINCT FROM t THEN RAISE EXCEPTION 'Item verification failed'; END IF;
UPDATE purchases SET supplier_id=p_supplier,purchase_date=p_date,notes=p_notes,grand_total=t,payment_status=CASE WHEN coalesce(amount_paid,0)=0 THEN 'unpaid' WHEN amount_paid>=t-0.005 THEN 'paid' ELSE 'partial' END WHERE id=p_id;
IF NOT FOUND THEN RAISE EXCEPTION 'Update failed'; END IF;
END $function$;
REVOKE EXECUTE ON FUNCTION public.edit_purchase_atomic(uuid,uuid,date,text,jsonb,jsonb,jsonb) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.edit_purchase_atomic(uuid,uuid,date,text,jsonb,jsonb,jsonb) TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;

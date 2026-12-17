-- Run only against an isolated PostgreSQL test database after applying migration.
-- All fixture writes roll back. No live business records are required.
\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE p uuid:=gen_random_uuid(); h uuid:=gen_random_uuid(); h2 uuid:=gen_random_uuid(); i uuid:=gen_random_uuid(); i2 uuid:=gen_random_uuid();
BEGIN
  INSERT INTO public.products(id,name,sku,unit,current_stock,avg_cost) VALUES(p,'Cost test fixture','TEST-'||p,'kg',40,100);
  INSERT INTO public.purchases(id,reference_no,grand_total) VALUES(h,'TEST-'||h,50000),(h2,'TEST-'||h2,0);
  INSERT INTO public.purchase_items(id,purchase_id,product_id,quantity,unit_price,line_total) VALUES(i,h,p,10,5000,50000);
  IF NOT EXISTS(SELECT 1 FROM public.products WHERE id=p AND current_stock=50 AND avg_cost=1080) THEN RAISE EXCEPTION 'Wrong initial receipt valuation'; END IF;
  DELETE FROM public.purchase_items WHERE id=i;
  IF NOT EXISTS(SELECT 1 FROM public.products WHERE id=p AND current_stock=40 AND avg_cost=100) THEN RAISE EXCEPTION 'FAIL incorrect bag-price reversal'; END IF;

  INSERT INTO public.purchase_items(id,purchase_id,product_id,quantity,unit_price,line_total) VALUES(i,h,p,12,100,1200);
  UPDATE public.purchase_items SET quantity=10,unit_price=200 WHERE id=i;
  IF NOT EXISTS(SELECT 1 FROM public.products WHERE id=p AND current_stock=50 AND abs(avg_cost-(40*100+10*200)::numeric/50)<0.000001) THEN RAISE EXCEPTION 'FAIL update applied wrong average or quantity'; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.purchase_items WHERE id=i AND line_total=2000) THEN RAISE EXCEPTION 'FAIL updated line total'; END IF;
  BEGIN
    INSERT INTO public.purchase_items(purchase_id,product_id,quantity,unit_price,line_total) VALUES(h,p,1,200,200);
    RAISE EXCEPTION 'FAIL duplicate accepted';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM NOT LIKE 'Duplicate product in purchase%' THEN RAISE; END IF;
  END;
  -- Unrelated inventory movement (e.g. sale) must invalidate exact reversal.
  UPDATE public.products SET current_stock=current_stock-3 WHERE id=p;
  BEGIN
    DELETE FROM public.purchase_items WHERE id=i;
    RAISE EXCEPTION 'FAIL historical delete accepted';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM NOT LIKE 'Purchase cost protection:%' THEN RAISE; END IF;
  END;
  BEGIN
    UPDATE public.purchase_items SET unit_price=9999 WHERE id=i;
    RAISE EXCEPTION 'FAIL historical edit accepted';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM NOT LIKE 'Purchase cost protection:%' THEN RAISE; END IF;
  END;
  IF NOT EXISTS(SELECT 1 FROM public.products WHERE id=p AND current_stock=47 AND abs(avg_cost-(40*100+10*200)::numeric/50)<0.000001) OR
     NOT EXISTS(SELECT 1 FROM public.purchase_items WHERE id=i AND quantity=10 AND unit_price=200 AND line_total=2000) THEN
    RAISE EXCEPTION 'FAIL rejected operations changed record';
  END IF;
  -- Fresh receipt to a nonpositive stock resets to its own purchase price.
  UPDATE public.products SET current_stock=-1,avg_cost=5000 WHERE id=p;
  INSERT INTO public.purchase_items(id,purchase_id,product_id,quantity,unit_price,line_total) VALUES(i2,h2,p,20,100,2000);
  IF NOT EXISTS(SELECT 1 FROM public.products WHERE id=p AND current_stock=19 AND avg_cost=100) THEN RAISE EXCEPTION 'FAIL negative stock average'; END IF;
  DELETE FROM public.purchase_items WHERE id=i2;
  IF NOT EXISTS(SELECT 1 FROM public.products WHERE id=p AND current_stock=-1 AND avg_cost=5000) THEN RAISE EXCEPTION 'FAIL negative stock reversal'; END IF;
  RAISE NOTICE 'PASS purchase cost integrity';
END;
$$;
ROLLBACK;

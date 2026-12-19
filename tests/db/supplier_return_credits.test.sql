-- Isolated test DB only; rolls back all fixtures. Requires an admin and active cash vault.
\set ON_ERROR_STOP on
BEGIN;
DO $$
DECLARE u uuid; v uuid; s uuid:=gen_random_uuid(); p uuid:=gen_random_uuid(); h uuid:=gen_random_uuid(); h2 uuid:=gen_random_uuid(); n bigint;
BEGIN
  SELECT user_id INTO u FROM public.user_roles WHERE role='admin' LIMIT 1;
  SELECT id INTO v FROM public.vault_users WHERE is_active AND vault_type='business_cash' LIMIT 1;
  IF u IS NULL OR v IS NULL THEN RAISE EXCEPTION 'Test admin and active cash vault required'; END IF;
  PERFORM set_config('request.jwt.claims',json_build_object('sub',u,'role','authenticated')::text,true);
  PERFORM set_config('request.jwt.claim.sub',u::text,true);
  INSERT INTO public.suppliers(id,name) VALUES(s,'Supplier credit test');
  INSERT INTO public.products(id,name,sku,unit,current_stock,avg_cost) VALUES(p,'Credit test product','TEST-'||p,'pcs',0,0);
  INSERT INTO public.purchases(id,reference_no,supplier_id,grand_total,amount_paid) VALUES(h,'TEST-'||h,s,1000,0);
  INSERT INTO public.purchase_items(purchase_id,product_id,quantity,unit_price,line_total) VALUES(h,p,10,100,1000);
  PERFORM public.record_supplier_payment(s,1000,'cash',CURRENT_DATE,'Test original payment',h,v);
  PERFORM public.record_supplier_return(h,p,2,'Returned two items',NULL,0);
  IF NOT EXISTS(SELECT 1 FROM public.purchases WHERE id=h AND grand_total=1000 AND amount_paid=1000 AND supplier_credit_applied=0)
    OR NOT EXISTS(SELECT 1 FROM public.supplier_return_credits WHERE purchase_id=h AND return_value=200 AND cash_refund=0 AND applied_amount=0)
    OR EXISTS(SELECT 1 FROM public.vault_adjustments WHERE purchase_id=h AND adjustment_type='supplier_refund')
    OR NOT EXISTS(SELECT 1 FROM public.products WHERE id=p AND current_stock=8)
    THEN RAISE EXCEPTION 'FAIL paid return / no cash'; END IF;
  INSERT INTO public.purchases(id,reference_no,supplier_id,grand_total,amount_paid) VALUES(h2,'TEST-'||h2,s,300,0);
  INSERT INTO public.purchase_items(purchase_id,product_id,quantity,unit_price,line_total) VALUES(h2,p,3,100,300);
  IF NOT EXISTS(SELECT 1 FROM public.purchases WHERE id=h2 AND supplier_credit_applied=200 AND amount_paid=0 AND payment_status='partial')
    OR NOT EXISTS(SELECT 1 FROM public.supplier_return_credits WHERE purchase_id=h AND applied_amount=200)
    THEN RAISE EXCEPTION 'FAIL automatic credit allocation'; END IF;
  BEGIN
    PERFORM public.record_supplier_payment(s,101,'cash',CURRENT_DATE,'Test overpayment',h2,v);
    RAISE EXCEPTION 'FAIL excessive cash payment accepted';
  EXCEPTION WHEN OTHERS THEN IF SQLERRM NOT LIKE 'Payment exceeds this Purchase%' THEN RAISE; END IF; END;
  PERFORM public.record_supplier_payment(s,100,'cash',CURRENT_DATE,'Test net payment',h2,v);
  IF NOT EXISTS(SELECT 1 FROM public.purchases WHERE id=h2 AND supplier_credit_applied=200 AND amount_paid=100 AND payment_status='paid')
    OR (SELECT sum(amount) FROM public.supplier_payments WHERE supplier_id=s)<>1100 THEN
    RAISE EXCEPTION 'FAIL credit applied as cash or paid status wrong'; END IF;
  RAISE NOTICE 'PASS paid supplier return, no cash refund, credit application and net payment';
END;
$$;
ROLLBACK;

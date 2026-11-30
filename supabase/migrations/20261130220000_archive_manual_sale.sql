BEGIN;
CREATE OR REPLACE FUNCTION public.archive_sale(p_sale_id uuid,p_reason text,p_password text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public AS $$
DECLARE s public.sales%ROWTYPE; r record; b numeric;
BEGIN
 IF auth.uid() IS NULL OR NOT public.has_role(auth.uid(),'admin') THEN RAISE EXCEPTION 'Admin access required'; END IF;
 PERFORM public._pos_guard(p_password,p_reason);
 SELECT * INTO s FROM public.sales WHERE id=p_sale_id AND source='manual' AND NOT is_voided FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Active manual sale not found'; END IF;
 IF COALESCE(s.amount_received,0)<>0 OR EXISTS(SELECT 1 FROM public.payments WHERE sale_id=s.id) THEN RAISE EXCEPTION 'Resolve linked payments before archiving this invoice'; END IF;
 IF EXISTS(SELECT 1 FROM public.sale_items WHERE sale_id=s.id GROUP BY product_id HAVING count(*)>1) THEN RAISE EXCEPTION 'Reconcile duplicate items first'; END IF;
 FOR r IN SELECT i.product_id,i.quantity-COALESCE((SELECT sum(a.quantity) FROM public.inventory_adjustments a WHERE a.sale_id=s.id AND a.product_id=i.product_id AND a.adjustment_type='sale_return'),0) qty FROM public.sale_items i WHERE i.sale_id=s.id ORDER BY i.product_id LOOP
 IF r.qty<0 THEN RAISE EXCEPTION 'Invalid return history'; END IF;
 IF r.qty>0 THEN
 UPDATE public.products SET current_stock=current_stock+r.qty WHERE id=r.product_id RETURNING current_stock INTO b;
 IF NOT FOUND THEN RAISE EXCEPTION 'Product missing'; END IF;
 INSERT INTO public.stock_movements(product_id,movement_type,quantity,balance_after,reference_type,reference_id) VALUES(r.product_id,'in',r.qty,b,'sale_reversal',s.id);
 END IF;
 END LOOP;
 UPDATE public.sales SET is_voided=true,voided_at=now(),voided_by=auth.uid(),void_reason=btrim(p_reason) WHERE id=s.id;
 RETURN jsonb_build_object('id',s.id,'invoice_no',s.invoice_no);
END $$;
REVOKE ALL ON FUNCTION public.archive_sale(uuid,text,text) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.archive_sale(uuid,text,text) TO authenticated;
NOTIFY pgrst,'reload schema';
COMMIT;
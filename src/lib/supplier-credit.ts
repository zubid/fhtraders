import { supabase } from "@/integrations/supabase/client";
import { PAYMENT_METHODS, METHOD_LABELS } from "@/lib/credit";

export { PAYMENT_METHODS, METHOD_LABELS };

export type PurchaseBalance = {
  id: string;
  grand_total: number;
  amount_paid: number;
  supplier_credit_applied?: number;
  purchase_date: string;
  reference_no: string;
};

export function purchaseBalance(p: { grand_total: number; amount_paid: number; supplier_credit_applied?: number | null }): number {
  return Math.max(0, Number(p.grand_total) - Number(p.amount_paid) - Number(p.supplier_credit_applied ?? 0));
}

export async function paySupplier(opts: {
  supplierId: string;
  amount: number;
  method: string;
  date: string;
  note?: string;
  purchaseId?: string;
  vaultUserId?: string;
}) {
  const { supplierId, amount, method, date, note, purchaseId, vaultUserId } = opts;
  if (amount <= 0) throw new Error("Amount must be greater than zero");

  const { data, error } = await supabase.rpc("record_supplier_payment", {
    p_supplier_id: supplierId,
    p_amount: amount,
    p_method: method,
    p_payment_date: date,
    p_note: (note || null) as any,
    p_preferred_purchase_id: (purchaseId ?? null) as any,
    p_vault_user_id: (vaultUserId || null) as any,
  });
  if (error) throw error;
  return data;
}

export type SupplierReturnCredit = {
  id: string; supplier_id: string; purchase_id: string; product_id: string;
  return_date: string; created_at: string; quantity: number; unit_price: number;
  return_value: number; cash_refund: number; credit_amount: number; applied_amount: number;
  reason: string; purchases?: {reference_no: string} | null; products?: {name: string; unit?: string} | null;
};
export type SupplierReturnAllocation = {
  id: string; credit_id: string; purchase_id: string; amount: number; created_at: string;
  purchases?: {reference_no: string} | null;
};
export async function fetchSupplierReturnAllocations(creditIds: string[]): Promise<SupplierReturnAllocation[]> {
  const rows: SupplierReturnAllocation[] = [];
  for (let start=0; start<creditIds.length; start+=100) {
    for (let offset=0;;offset+=500) {
      const {data,error}=await (supabase as any).from("supplier_return_credit_allocations")
        .select("id,credit_id,purchase_id,amount,created_at,purchases(reference_no)")
        .in("credit_id",creditIds.slice(start,start+100)).order("id").range(offset,offset+499);
      if(error) throw error;
      rows.push(...(data??[]));
      if((data??[]).length<500) break;
    }
  }
  return rows.sort((a,b)=>a.created_at.localeCompare(b.created_at)||a.id.localeCompare(b.id));
}
export function availableSupplierCredit(credits: SupplierReturnCredit[]) {
  return credits.reduce((sum, r) => sum + Math.max(0, Number(r.credit_amount) - Number(r.applied_amount)), 0);
}
export async function fetchSupplierReturnCredits(supplierId?: string, purchaseId?: string): Promise<SupplierReturnCredit[]> {
  const rows: SupplierReturnCredit[] = [];
  for (let offset=0;;offset+=500) {
    let q=(supabase as any).from("supplier_return_credits").select("*, purchases(reference_no), products(name,unit)").order("id").range(offset,offset+499);
    if (supplierId) q=q.eq("supplier_id",supplierId);
    if (purchaseId) q=q.eq("purchase_id",purchaseId);
    const {data,error}=await q;
    if (error) throw error;
    rows.push(...(data??[]));
    if ((data??[]).length<500) return rows;
  }
}
export function supplierNetBalances(purchases: any[], credits: SupplierReturnCredit[]) {
  const balances=new Map<string,number>();
  for (const p of purchases) if (p.supplier_id) balances.set(p.supplier_id,(balances.get(p.supplier_id)??0)+purchaseBalance(p));
  for (const c of credits) balances.set(c.supplier_id,(balances.get(c.supplier_id)??0)-Math.max(0,Number(c.credit_amount)-Number(c.applied_amount)));
  return balances;
}

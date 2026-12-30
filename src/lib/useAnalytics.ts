import { fetchSupplierReturnCredits, supplierNetBalances } from "./supplier-credit";
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { rangeForPreset, type Preset } from "./date-range";
import { fetchRestaurantReceiptRows } from "./credit";
import { fetchAllPages } from "./pagination";
import { purchaseCashEvents, vaultTotals } from "./vault-accounting";

export function useDateRange(initial: Preset = "month") {
  const [preset, setPreset] = useState<Preset>(initial);
  const [custom, setCustom] = useState(rangeForPreset(initial));
  const range = preset === "custom" ? custom : rangeForPreset(preset);
  return { preset, setPreset, custom, setCustom, range };
}

const query = async (table: string, select: string, dateField?: string, from?: string, to?: string) =>
  fetchAllPages<any>((start, end) => {
    let q: any = (supabase.from(table as any) as any).select(select);
    if (dateField && from && to) q = q.gte(dateField, from).lte(dateField, to);
    return q.order("id").range(start, end);
  });

export function useAnalytics(from: string, to: string) {
  const sales = useQuery({ queryKey: ["report-sales", from, to], queryFn: () => query("sales", "id,sale_date,invoice_no,grand_total,amount_received,total_cost,source,customer_name,is_voided,restaurants(name),sale_items(quantity,line_total,cost_price,products(name,categories(name)))", "sale_date", from, to) });
  const purchases = useQuery({ queryKey: ["report-purchases", from, to], queryFn: () => query("purchases", "id,purchase_date,reference_no,grand_total,amount_paid,suppliers(name)", "purchase_date", from, to) });
  const expenses = useQuery({ queryKey: ["report-expenses", from, to], queryFn: () => query("expenses", "id,expense_date,type,amount,description,expense_categories(name,accounting_class),employees(name),vault_users(name)", "expense_date", from, to) });
  const payments = useQuery({ queryKey: ["report-payments", from, to], queryFn: () => query("payments", "id,payment_date,amount,method,note,restaurants(name),sales(invoice_no),vault_users(name)", "payment_date", from, to) });
  const allSales = useQuery({ queryKey: ["report-current-receivables"], queryFn: () => fetchAllPages<any>((from,to) => supabase.from("sales").select("id,restaurant_id,grand_total,amount_received,source,customer_name,is_voided,restaurants(name)").order("id").range(from,to)) });
  const restaurantReceipts = useQuery({ queryKey: ["report-restaurant-receipts"], queryFn: () => fetchRestaurantReceiptRows() });
  const allPurchases = useQuery({ queryKey: ["report-current-payables"], queryFn: () => fetchAllPages<any>((from,to)=>(supabase.from("purchases") as any).select("*,suppliers(name)").order("id").range(from,to)) });
  const returnCredits = useQuery({queryKey:["supplier-return-credits"],queryFn:()=>fetchSupplierReturnCredits()});
  const products = useQuery({ queryKey: ["report-current-inventory"], queryFn: () => query("products", "id,name,current_stock,avg_cost,reorder_level,categories(name)") });
  const vaultUsers = useQuery({ queryKey: ["report-vault-users"], queryFn: () => query("vault_users", "id,opening_balance,vault_type") });
  const topups = useQuery({ queryKey: ["report-vault-topups"], queryFn: () => query("vault_topups", "vault_user_id,amount") });
  const vaultPurchases = useQuery({ queryKey: ["report-vault-purchases"], queryFn: () => query("purchases", "id,vault_user_id,amount_paid,purchase_date") });
  const vaultExpenses = useQuery({ queryKey: ["report-vault-expenses"], queryFn: () => query("expenses", "vault_user_id,amount") });
  const allPayments = useQuery({ queryKey: ["report-vault-receipts"], queryFn: () => query("payments", "vault_user_id,amount") });
  const supplierPayments = useQuery({ queryKey: ["report-vault-supplier-payments"], queryFn: () => query("supplier_payments", "id,purchase_id,vault_user_id,amount,payment_date") });
  const periodTopups = useQuery({ queryKey: ["report-period-topups", from, to], queryFn: () => query("vault_topups", "vault_user_id,amount,topup_date,vault_users(name)", "topup_date", from, to) });
  const refundAdjustments = useQuery({ queryKey: ["report-vault-refund-adjustments"], queryFn: () => query("vault_adjustments", "vault_user_id,amount,adjustment_type,created_at") });
  const cashMovements = useQuery({ queryKey: ["report-vault-cash-movements"], queryFn: () => query("vault_cash_movements", "source_vault_user_id,destination_vault_user_id,amount,movement_type,movement_date,voided_at") });
  const periodOwnerDistributions = useQuery({ queryKey: ["report-owner-distributions", from, to], queryFn: () => query("vault_cash_movements", "amount,movement_type,movement_date,voided_at", "movement_date", from, to) });

  const derived = useMemo(() => {
    const s = (sales.data ?? []).filter((x:any)=>!x.is_voided), p = purchases.data ?? [], ex = expenses.data ?? [], receipts = payments.data ?? [];
    const totalSales = s.reduce((sum, row) => sum + Number(row.grand_total), 0);
    const totalCost = s.reduce((sum, row) => {
      const itemCost = (row.sale_items ?? []).reduce((n: number, item: any) => n + Number(item.cost_price) * Number(item.quantity), 0);
      return sum + ((row.sale_items ?? []).length ? itemCost : Number(row.total_cost));
    }, 0);
    const expenseClass = (row: any): "opex" | "capex" => row.type === "salary" || row.expense_categories?.accounting_class !== "capex" ? "opex" : "capex";
    const totalCashExpenseOutflow = ex.reduce((sum, row) => sum + Number(row.amount), 0);
    const grossProfit = totalSales - totalCost;
    const totalPurchases = p.reduce((sum, row) => sum + Number(row.grand_total), 0);
    const margin = totalSales > 0 ? grossProfit / totalSales * 100 : 0;
    const accountRows = new Map<string, {name:string,sales:number,received:number,outstanding:number}>();
    for (const row of (allSales.data ?? []).filter((x:any)=>!x.is_voided)) {
      const key = row.restaurant_id ?? "walk-in";
      const x = accountRows.get(key) ?? {name:row.restaurants?.name ?? (row.source === "pos" ? "Walk-in / POS" : "Unknown"),sales:0,received:0,outstanding:0};
      x.sales += Number(row.grand_total);
      // Walk-in POS has no restaurant ledger. Keep its invoice-level balances.
      if (!row.restaurant_id) {
        x.received += Number(row.amount_received);
        x.outstanding += Math.max(Number(row.grand_total)-Number(row.amount_received),0);
      }
      accountRows.set(key,x);
    }
    for (const receipt of restaurantReceipts.data ?? []) {
      if (!receipt.restaurant_id) continue;
      const account = accountRows.get(receipt.restaurant_id);
      if (account) account.received += Number(receipt.amount);
    }
    for (const [key,account] of accountRows) {
      if (key !== "walk-in") account.outstanding = Math.max(0,account.sales-account.received);
    }
    const outstanding = [...accountRows.values()].reduce((sum,row)=>sum+row.outstanding,0);
    const supplierNets=supplierNetBalances(allPurchases.data??[],returnCredits.data??[]);
    const supplierPayables=[...supplierNets.values()].reduce((sum,balance)=>sum+Math.max(0,balance),0);
    const customerCashReceived = receipts.reduce((sum, row) => sum + Number(row.amount), 0);
    const generalOperatingExpenses = ex.filter((row) => row.type !== "salary" && expenseClass(row) === "opex").reduce((sum, row) => sum + Number(row.amount), 0);
    const salaries = ex.filter((row) => row.type === "salary").reduce((sum, row) => sum + Number(row.amount), 0);
    const operatingExpenses = generalOperatingExpenses + salaries;
    const capitalExpenditure = ex.filter((row) => row.type !== "salary" && expenseClass(row) === "capex").reduce((sum, row) => sum + Number(row.amount), 0);

    const purchaseEvents = purchaseCashEvents(vaultPurchases.data ?? [], supplierPayments.data ?? []);
    const vaultBalance = (user: any) => Number(user.opening_balance) + vaultTotals(user.id, {
      topups: topups.data ?? [], receipts: allPayments.data ?? [], expenses: vaultExpenses.data ?? [],
      purchaseEvents, movements: cashMovements.data ?? [], refunds: refundAdjustments.data ?? [],
    }).net;
    const currentCashOnHand = (vaultUsers.data ?? []).filter((u:any)=>u.vault_type !== "owner_cash").reduce((total,user)=>total+vaultBalance(user),0);
    const ownerCashBalance = (vaultUsers.data ?? []).filter((u:any)=>u.vault_type === "owner_cash").reduce((total,user)=>total+vaultBalance(user),0);
    const inventory = (products.data ?? []).map((row) => ({ ...row, inventoryValue: Number(row.current_stock) * Number(row.avg_cost) }));
    const inventoryAtCost = inventory.reduce((sum, row) => sum + row.inventoryValue, 0);
    const netWorkingCapital = currentCashOnHand + outstanding + inventoryAtCost - supplierPayables;
    const restaurantReceivables = [...accountRows.values()].sort((a,b)=>b.outstanding-a.outstanding);
    const supplierPayableSummary = [...(allPurchases.data ?? []).reduce((map: Map<string, any>, row: any) => { const name=row.suppliers?.name ?? "Unknown"; const x=map.get(name) ?? {name,purchases:0,paid:0,outstanding:0}; x.purchases += Number(row.grand_total); x.paid += Number(row.amount_paid); x.outstanding = Math.max(0,supplierNets.get(row.supplier_id)??0); return map.set(name,x); }, new Map()).values()].sort((a:any,b:any)=>b.outstanding-a.outstanding);
    const inventoryByCategory = [...inventory.reduce((map: Map<string, number>, row: any) => { const name=row.categories?.name ?? "Uncategorized"; return map.set(name,(map.get(name) ?? 0)+row.inventoryValue); }, new Map()).entries()].map(([name,value])=>({name,value})).sort((a,b)=>b.value-a.value);
    const receiptMethods = [...receipts.reduce((map: Map<string,number>, row:any)=>map.set(row.method ?? "other",(map.get(row.method ?? "other") ?? 0)+Number(row.amount)),new Map()).entries()].map(([name,value])=>({name,value}));
    const expenseBreakdown = (classification: "opex" | "capex") => [...ex.filter((row:any) => expenseClass(row) === classification).reduce((map: Map<string,number>, row:any) => { const name=row.type === "salary" ? "Salaries" : (row.expense_categories?.name ?? "General / Uncategorized"); return map.set(name,(map.get(name) ?? 0)+Number(row.amount)); },new Map()).entries()].map(([name,value])=>({name,value})).sort((a,b)=>b.value-a.value);
    const opexBreakdown = expenseBreakdown("opex");
    const capexBreakdown = expenseBreakdown("capex");
    const topupTotal = (periodTopups.data ?? []).reduce((n,row)=>n+Number(row.amount),0);
    const attributedPurchaseSpend = purchaseEvents.filter(row => row.date >= from && row.date <= to).reduce((n,row)=>n+row.amount,0);
    const ownerDistributions = (periodOwnerDistributions.data ?? []).filter((x:any)=>!x.voided_at && x.movement_type==="owner_distribution").reduce((n:number,x:any)=>n+Number(x.amount),0);
    const periodSupplierRefunds = (refundAdjustments.data ?? []).filter(row => row.adjustment_type === "supplier_refund" && String(row.created_at).slice(0,10) >= from && String(row.created_at).slice(0,10) <= to).reduce((sum,row) => sum + Number(row.amount),0);
    const periodCustomerRefunds = (refundAdjustments.data ?? []).filter(row => row.adjustment_type === "customer_refund" && String(row.created_at).slice(0,10) >= from && String(row.created_at).slice(0,10) <= to).reduce((sum,row) => sum + Number(row.amount),0);
    const netCashMovement = customerCashReceived + topupTotal + periodSupplierRefunds - periodCustomerRefunds - attributedPurchaseSpend - operatingExpenses - capitalExpenditure - ownerDistributions;

    const byRestaurant = new Map<string, { name: string; sales: number; cost: number; orders: number }>();
    const byCategory = new Map<string, { revenue: number; cost: number }>();
    s.forEach((sale) => {
      const name = sale.restaurants?.name ?? (sale.source === "pos" ? "Walk-in / POS" : "Unknown");
      const row = byRestaurant.get(name) ?? { name, sales: 0, cost: 0, orders: 0 };
      row.sales += Number(sale.grand_total); row.cost += Number(sale.total_cost); row.orders += 1; byRestaurant.set(name, row);
      (sale.sale_items ?? []).forEach((item: any) => { const category = item.products?.categories?.name ?? "Uncategorized"; const c = byCategory.get(category) ?? { revenue: 0, cost: 0 }; c.revenue += Number(item.line_total); c.cost += Number(item.quantity) * Number(item.cost_price); byCategory.set(category, c); });
    });
    const byProduct: { name: string; qty: number; revenue: number }[] = [];
    const productMap = new Map<string, { name: string; qty: number; revenue: number }>();
    s.forEach((sale) => (sale.sale_items ?? []).forEach((item: any) => { const name=item.products?.name ?? "Unknown"; const row=productMap.get(name) ?? {name,qty:0,revenue:0}; row.qty += Number(item.quantity); row.revenue += Number(item.line_total); productMap.set(name,row); }));
    byProduct.push(...[...productMap.values()].sort((a,b)=>b.revenue-a.revenue).slice(0,8));
    const trend: { date: string; sales: number; purchases: number }[] = [];
    const dayMap = new Map<string, { sales: number; purchases: number }>();
    s.forEach((row) => { const day=dayMap.get(row.sale_date) ?? {sales:0,purchases:0}; day.sales += Number(row.grand_total); dayMap.set(row.sale_date,day); });
    p.forEach((row) => { const day=dayMap.get(row.purchase_date) ?? {sales:0,purchases:0}; day.purchases += Number(row.grand_total); dayMap.set(row.purchase_date,day); });
    trend.push(...[...dayMap].sort((a,b)=>a[0].localeCompare(b[0])).map(([date,v])=>({date:date.slice(5),...v})));
    return { totalSales, totalCost, totalPurchases, margin, orders: s.length, trend, byProduct, operatingExpenses, capitalExpenditure, generalOperatingExpenses, salaries, totalCashExpenseOutflow, opexBreakdown, capexBreakdown, grossProfit, operatingProfit: grossProfit - operatingExpenses, outstanding, supplierPayables, customerCashReceived, currentCashOnHand, ownerCashBalance, ownerDistributions, inventoryAtCost, netWorkingCapital, inventory, inventoryByCategory, restaurantReceivables, supplierPayableSummary, receiptMethods, topupTotal, attributedPurchaseSpend, netCashMovement,
      sales: s, purchases: p, expenses: ex, payments: receipts,
      byRestaurant: [...byRestaurant.values()].map((r) => ({ ...r, profit: r.sales - r.cost })).sort((a, b) => b.sales - a.sales),
      byCategory: [...byCategory].map(([name, v]) => ({ name, ...v, profit: v.revenue - v.cost })).sort((a, b) => b.revenue - a.revenue),
    };
  }, [sales.data, purchases.data, expenses.data, payments.data, allSales.data, restaurantReceipts.data, allPurchases.data, returnCredits.data, products.data, vaultUsers.data, topups.data, vaultPurchases.data, vaultExpenses.data, allPayments.data, supplierPayments.data, periodTopups.data, cashMovements.data, refundAdjustments.data, periodOwnerDistributions.data, from, to]);

  const queries = [sales, purchases, expenses, payments, allSales, restaurantReceipts, allPurchases, returnCredits, products, vaultUsers, topups, vaultPurchases, vaultExpenses, allPayments, supplierPayments, periodTopups, cashMovements, refundAdjustments, periodOwnerDistributions];
  return { ...derived, isLoading: queries.some((q) => q.isPending), receivablesError: queries.some(q => q.isError) };
}

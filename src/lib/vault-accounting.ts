/**
 * Shared cash attribution for vault balances and statements.
 * Preserve the established all-time rule: a normal purchase contributes its
 * header amount_paid; a multi-vault purchase contributes its linked payments.
 * Use the actual dated allocations wherever available, and label any remaining
 * legacy header amount as an estimate dated to the purchase. Do not count
 * unlinked historical payments a second time.
 */
export type CashPurchase = {
  id: string; purchase_date: string; vault_user_id: string | null;
  amount_paid: number | string | null; reference_no?: string;
  suppliers?: { name: string } | null;
};
export type CashSupplierPayment = {
  id: string; purchase_id: string | null; vault_user_id: string | null;
  amount: number | string; payment_date: string;
  suppliers?: { name: string } | null;
};
export type PurchaseCashEvent = {
  id: string; purchaseId: string; vaultId: string | null; date: string;
  amount: number; reference: string; kind: "Supplier payment" | "Legacy purchase amount";
};
export function purchaseCashEvents(purchases: readonly CashPurchase[], payments: readonly CashSupplierPayment[]): PurchaseCashEvent[] {
  const byPurchase = new Map<string, CashSupplierPayment[]>();
  for (const payment of payments) {
    if (!payment.purchase_id) continue;
    const group = byPurchase.get(payment.purchase_id) ?? [];
    group.push(payment);
    byPurchase.set(payment.purchase_id, group);
  }
  const events: PurchaseCashEvent[] = [];
  for (const purchase of purchases) {
    const linked = byPurchase.get(purchase.id) ?? [];
    const vaults = new Set(linked.map(p => p.vault_user_id).filter(Boolean));
    const reference = [purchase.reference_no ?? purchase.id, purchase.suppliers?.name].filter(Boolean).join(" · ");
    const addPayment = (p: CashSupplierPayment, amount: number) => {
      if (amount !== 0) events.push({id: p.id, purchaseId: purchase.id, vaultId: p.vault_user_id, date: p.payment_date || purchase.purchase_date, amount, reference, kind: "Supplier payment"});
    };
    if (vaults.size > 1) {
      // Split purchases are attributed only to their actual linked vaults.
      for (const payment of linked) if (payment.vault_user_id) addPayment(payment, Number(payment.amount));
      continue;
    }
    let remaining = Number(purchase.amount_paid ?? 0);
    const matching = linked.filter(p => p.vault_user_id === purchase.vault_user_id)
      .sort((a, b) => a.payment_date.localeCompare(b.payment_date) || a.id.localeCompare(b.id));
    // Never subtract the supplier-payment row AND the purchase header.
    // An inconsistent legacy allocation must not be displayed as a made-up
    // partial payment. Preserve the header as a clearly labeled estimate.
    const matchingTotal = matching.reduce((sum, payment) => sum + Number(payment.amount), 0);
    if (matching.every(payment => Number(payment.amount) >= 0) && matchingTotal <= remaining + 1e-8) {
      for (const payment of matching) addPayment(payment, Number(payment.amount));
      remaining -= matchingTotal;
    }
    if (Math.abs(remaining) > 1e-8) events.push({
      id: "legacy-" + purchase.id, purchaseId: purchase.id, vaultId: purchase.vault_user_id,
      date: purchase.purchase_date, amount: remaining, reference, kind: "Legacy purchase amount",
    });
  }
  return events;
}

export function vaultTotals(id: string, data: {
  topups: readonly any[]; receipts: readonly any[]; expenses: readonly any[];
  purchaseEvents: readonly PurchaseCashEvent[]; movements: readonly any[]; refunds: readonly any[];
}) {
  const sum = (rows: readonly any[], predicate: (row: any) => boolean) =>
    rows.filter(predicate).reduce((n, row) => n + Number(row.amount), 0);
  const assigned = (row: any) => row.vault_user_id === id;
  const topup = sum(data.topups, assigned);
  const received = sum(data.receipts, assigned);
  const purchaseSpend = sum(data.purchaseEvents, row => row.vaultId === id);
  const expenseSpend = sum(data.expenses, assigned);
  const cashIn = sum(data.movements, row => !row.voided_at && row.destination_vault_user_id === id)
    + sum(data.refunds, row => assigned(row) && row.adjustment_type === "supplier_refund");
  const cashOut = sum(data.movements, row => !row.voided_at && row.source_vault_user_id === id)
    + sum(data.refunds, row => assigned(row) && row.adjustment_type === "customer_refund");
  return { topup, received, purchaseSpend, expenseSpend, spend: purchaseSpend + expenseSpend, cashIn, cashOut,
    net: topup + received + cashIn - cashOut - purchaseSpend - expenseSpend };
}

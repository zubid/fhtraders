import { supabase } from "@/integrations/supabase/client";
import { beginRestaurantPaymentAttempt, finishRestaurantPaymentAttempt, isDefinitePaymentRejection, type RestaurantPaymentInput } from "@/lib/restaurant-payment-attempt";

export type PaymentStatus = "paid" | "partial" | "unpaid";

export const PAYMENT_METHODS = ["cash", "bank", "upi", "other"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const METHOD_LABELS: Record<string, string> = {
  cash: "Cash",
  bank: "Bank",
  upi: "UPI",
  other: "Other",
};

export type SaleBalance = {
  id: string;
  grand_total: number;
  amount_received: number;
  sale_date: string;
  invoice_no: string;
  created_at?: string;
};

export function saleBalance(s: { grand_total: number; amount_received: number }): number {
  return Math.max(0, Number(s.grand_total) - Number(s.amount_received));
}

type RestaurantBalanceSale = {
  restaurant_id: string | null;
  grand_total: number;
  amount_received: number;
  is_voided?: boolean | number | null;
};

/** Match the restaurant profile: net invoice balances per account, excluding voided sales.
 * Clamp only after applying credits across all active invoices, not invoice by invoice.
 */
export function restaurantOutstandingBalances(sales: readonly RestaurantBalanceSale[]): Map<string, number> {
  const totals = new Map<string, { billed: number; received: number }>();
  for (const sale of sales) {
    if (!sale.restaurant_id || sale.is_voided) continue;
    const total = totals.get(sale.restaurant_id) ?? { billed: 0, received: 0 };
    total.billed += Number(sale.grand_total);
    total.received += Number(sale.amount_received);
    totals.set(sale.restaurant_id, total);
  }
  return new Map([...totals].map(([id, total]) => [id, Math.max(0, total.billed - total.received)]));
}

/** Read every active restaurant invoice rather than relying on the API row limit. */
export async function fetchRestaurantBalanceSales(): Promise<RestaurantBalanceSale[]> {
  const sales: RestaurantBalanceSale[] = [];
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await supabase.from("sales")
      .select("id,restaurant_id,grand_total,amount_received,is_voided")
      .eq("is_voided", false)
      .not("restaurant_id", "is", null)
      .order("id")
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    sales.push(...(data ?? []));
    if (!data || data.length < pageSize) return sales;
  }
}

export type RestaurantReceipt = {
  id: string;
  restaurant_id: string | null;
  sale_id: string | null;
  amount: number;
  payment_date: string;
  created_at: string;
  method: string;
  note: string | null;
  sales?: { invoice_no: string } | null;
};

export async function fetchAllPages<T>(fetchPage: (from: number, to: number) => PromiseLike<{data: T[] | null; error: unknown}>): Promise<T[]> {
  const rows: T[] = [];
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    const {data, error} = await fetchPage(offset, offset + pageSize - 1);
    if (error) throw error;
    rows.push(...(data ?? []));
    if (!data || data.length < pageSize) return rows;
  }
}

/** Payments are the actual receipt ledger; customer cash refunds reduce net receipts.
 * General/FIFO receipts continue to count after an invoice is voided.
 */
export async function fetchRestaurantReceiptRows(restaurantId?: string): Promise<RestaurantReceipt[]> {
  const [payments, refunds] = await Promise.all([
    fetchAllPages<any>((from, to) => {
      let q = supabase.from("payments").select("id, restaurant_id, sale_id, amount, payment_date, created_at, method, note, sales(invoice_no)").not("restaurant_id", "is", null);
      if (restaurantId) q = q.eq("restaurant_id", restaurantId);
      return q.order("id").range(from, to);
    }),
    fetchAllPages<any>((from, to) => {
      let q = supabase.from("vault_adjustments").select("id, amount, sale_id, reason, created_at, sales!inner(restaurant_id,invoice_no)").eq("adjustment_type", "customer_refund").not("sales.restaurant_id", "is", null);
      if (restaurantId) q = q.eq("sales.restaurant_id", restaurantId);
      return q.order("id").range(from, to);
    }),
  ]);
  const refundDate = new Intl.DateTimeFormat("sv-SE", {timeZone:"Asia/Karachi",year:"numeric",month:"2-digit",day:"2-digit"});
  return [...payments, ...refunds.map(r => ({
    id: "refund-" + r.id, restaurant_id: r.sales.restaurant_id, sale_id: r.sale_id,
    amount: -Number(r.amount), payment_date: refundDate.format(new Date(r.created_at)),
    created_at: r.created_at, method: "refund", note: r.reason, sales: {invoice_no:r.sales.invoice_no},
  }))].sort(compareReceiptOrder);
}

export function compareReceiptOrder(a: RestaurantReceipt, b: RestaurantReceipt): number {
  return a.payment_date.localeCompare(b.payment_date) || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);
}

export function restaurantLedgerBalances(sales: readonly RestaurantBalanceSale[], receipts: readonly Pick<RestaurantReceipt, "restaurant_id" | "amount">[]): Map<string, number> {
  const totals = new Map<string, number>();
  for (const sale of sales) {
    if (!sale.restaurant_id || sale.is_voided) continue;
    totals.set(sale.restaurant_id, (totals.get(sale.restaurant_id) ?? 0) + Number(sale.grand_total));
  }
  for (const receipt of receipts) {
    if (!receipt.restaurant_id) continue;
    totals.set(receipt.restaurant_id, (totals.get(receipt.restaurant_id) ?? 0) - Number(receipt.amount));
  }
  return totals;
}

export function netReceived(receipts: readonly {amount: number}[]): number {
  return receipts.reduce((sum, receipt) => sum + Number(receipt.amount), 0);
}

export async function fetchCloudRestaurantBalances(): Promise<Map<string, number>> {
  const [sales, receipts] = await Promise.all([fetchRestaurantBalanceSales(), fetchRestaurantReceiptRows()]);
  return restaurantLedgerBalances(sales, receipts);
}

/**
 * Distribute a received amount across sales.
 * If preferSaleId is provided, that sale is paid first, remainder flows FIFO (oldest first).
 * Returns the list of sales whose amount_received must be updated.
 */
export function distributePayment(
  sales: SaleBalance[],
  amount: number,
  preferSaleId?: string,
): { id: string; amount_received: number }[] {
  let remaining = amount;
  const updates: { id: string; amount_received: number }[] = [];
  const ordered = [...sales].sort((a, b) => a.sale_date.localeCompare(b.sale_date) || (a.created_at ?? "").localeCompare(b.created_at ?? "") || a.id.localeCompare(b.id));
  const queue = preferSaleId
    ? [
        ...ordered.filter((s) => s.id === preferSaleId),
        ...ordered.filter((s) => s.id !== preferSaleId),
      ]
    : ordered;

  for (const s of queue) {
    if (remaining <= 0) break;
    const due = saleBalance(s);
    if (due <= 0) continue;
    const applied = Math.min(due, remaining);
    updates.push({ id: s.id, amount_received: Number(s.amount_received) + applied });
    remaining -= applied;
  }
  // Any leftover (overpayment) is added to the preferred sale, or the newest sale.
  if (remaining > 0.0001) {
    const target =
      (preferSaleId && sales.find((s) => s.id === preferSaleId)) ||
      ordered[ordered.length - 1];
    if (target) {
      const existing = updates.find((u) => u.id === target.id);
      if (existing) existing.amount_received += remaining;
      else updates.push({ id: target.id, amount_received: Number(target.amount_received) + remaining });
    }
  }
  return updates;
}

/**
 * Rebuild amount_received for every sale of a restaurant from scratch, by replaying
 * every remaining row in the payments ledger (oldest first) through distributePayment.
 *
 * This is the single source of truth for sale balances. It must be called after ANY
 * change to the payments table for a restaurant (insert, edit, or delete) so that
 * amount_received / payment_status can never drift out of sync with the ledger —
 * including when a payment is deleted after it had already been split across
 * multiple invoices via FIFO.
 */
export async function recomputeRestaurantBalances(restaurantId: string | null) {
  if (!restaurantId) return; // POS (walk-in) payments are not tied to a restaurant
  const [sales, receipts] = await Promise.all([
    fetchAllPages<SaleBalance>((from, to) => supabase.from("sales")
      .select("id, grand_total, amount_received, sale_date, invoice_no, created_at")
      .eq("restaurant_id", restaurantId).eq("is_voided", false)
      .order("id").range(from, to)),
    fetchRestaurantReceiptRows(restaurantId),
  ]);
  // Replaying payments against present-day invoice totals must use net cash,
  // excluding actual refunds. Remove refunded credit from the newest receipts
  // first, preserving earlier preferred-invoice allocations as far as possible.
  let refunds = receipts.filter(r => r.amount < 0).reduce((n, r) => n - Number(r.amount), 0);
  const payments = receipts.filter(r => r.amount > 0).map(r => ({...r}));
  for (let i = payments.length - 1; i >= 0 && refunds > 0; i--) {
    const removed = Math.min(Number(payments[i].amount), refunds);
    payments[i].amount = Number(payments[i].amount) - removed;
    refunds -= removed;
  }
  if (refunds > 0.005) throw new Error("Customer refunds exceed recorded receipts; reconcile the ledger first.");
  const state = new Map<string, SaleBalance>(sales.map(s => [s.id, {...s, amount_received: 0}]));
  for (const p of payments) {
    const updates = distributePayment([...state.values()], Number(p.amount), p.sale_id ?? undefined);
    for (const u of updates) {
      const existing = state.get(u.id);
      if (existing) existing.amount_received = u.amount_received;
    }
  }

  // Only write rows whose value actually changed, but it's cheap/safe to just write all.
  const original = new Map((sales ?? []).map((s: any) => [s.id, Number(s.amount_received)]));
  const toWrite = Array.from(state.values()).filter(
    (s) => Math.abs(Number(s.amount_received) - (original.get(s.id) ?? 0)) > 0.0001,
  );

  for (const s of toWrite) {
    const { error } = await supabase
      .from("sales")
      .update({ amount_received: s.amount_received })
      .eq("id", s.id).eq("is_voided", false);
    if (error) throw error;
  }
}

/**
 * Record one receipt and its invoice allocations in a single existing database
 * transaction. The desktop RPC accepts a nullable device_id for online clients.
 * A stable operation ID is retained if the response is lost, so a retry cannot
 * insert a second receipt. Never compensate by deleting a committed payment.
 */
export async function recordPayment(opts: RestaurantPaymentInput) {
  const { restaurantId, amount, method, date, note, saleId, vaultUserId } = opts;
  if (!Number.isFinite(amount) || amount <= 0) throw new Error("Amount must be greater than zero");
  if (!restaurantId || !date || !method) throw new Error("Restaurant, payment date and method are required");
  if (!vaultUserId) throw new Error("A Business Cash Vault is required for every new Restaurant Payment");

  const operationId = beginRestaurantPaymentAttempt(opts);
  try {
    const { data, error } = await (supabase.rpc as any)("sync_restaurant_payment", {
      p_operation_id: operationId,
      p_device_id: null,
      p_local_payment_id: operationId,
      p_restaurant_id: restaurantId,
      p_amount: amount,
      p_method: method,
      p_payment_date: date,
      p_note: note?.trim() || null,
      p_preferred_sale_id: saleId ?? null,
      p_vault_user_id: vaultUserId,
    });
    if (error) throw error;
    if (!data?.id) throw new Error("Server did not return a payment confirmation");
    finishRestaurantPaymentAttempt(opts, operationId);
    return data;
  } catch (error) {
    if (isDefinitePaymentRejection(error)) {
      // PostgreSQL rejected the transaction; it did not commit a receipt.
      finishRestaurantPaymentAttempt(opts, operationId);
      throw error;
    }
    // Transport failures can happen after commit. Keep the operation ID.
    throw new Error("Could not confirm payment. Retry with exactly the same details to confirm the receipt; the same transaction ID prevents duplication. Check Payment History before changing anything.");
  }
}

/** Delete a payment from the ledger, then recompute balances for the restaurant. */
export async function deletePayment(paymentId: string, restaurantId: string | null) {
  const { error } = await supabase.from("payments").delete().eq("id", paymentId);
  if (error) throw error;
  await recomputeRestaurantBalances(restaurantId);
}

/** Edit an existing payment (amount / date / method / note / target invoice), then recompute. */
export async function updatePayment(
  paymentId: string,
  restaurantId: string | null,
  fields: {
    amount?: number;
    method?: string;
    date?: string;
    note?: string;
    saleId?: string | null;
    vaultUserId?: string | null;
  },
) {
  if (fields.amount !== undefined && fields.amount <= 0) {
    throw new Error("Amount must be greater than zero");
  }
  const { error } = await supabase
    .from("payments")
    .update({
      ...(fields.amount !== undefined ? { amount: fields.amount } : {}),
      ...(fields.method !== undefined ? { method: fields.method } : {}),
      ...(fields.date !== undefined ? { payment_date: fields.date } : {}),
      ...(fields.note !== undefined ? { note: fields.note || null } : {}),
      ...(fields.saleId !== undefined ? { sale_id: fields.saleId } : {}),
      ...(fields.vaultUserId !== undefined ? { vault_user_id: fields.vaultUserId || null } : {}),
    })
    .eq("id", paymentId);
  if (error) throw error;
  await recomputeRestaurantBalances(restaurantId);
}

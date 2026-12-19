import { createFileRoute, useNavigate, Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ArrowLeft, Trash2, Loader2, Search, AlertTriangle } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { getLastPurchasePrices } from "@/lib/last-purchase-prices";
import { METHOD_LABELS, PAYMENT_METHODS, recordPayment } from "@/lib/credit";
import { useUnsavedChangesGuard } from "@/hooks/useUnsavedChangesGuard";
import { PageHeader } from "@/components/app/PageHeader";
import { formatCurrency, formatNumber } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { createDesktopNormalSale, getDesktopNormalSaleData } from "@/lib/desktop-sales";
import { isDesktop } from "@/lib/desktop-pos";

export const Route = createFileRoute("/_authenticated/sales_/new")({
  component: NewSale,
});

type Line = { product_id: string; name: string; unit: string; quantity: number; unit_price: number; stock: number; cost: number; price_mode: "amount" | "percent"; markup_percent: number };

function NewSale() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [restaurantId, setRestaurantId] = useState("");
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [discountValue, setDiscountValue] = useState(0);
  const [discountMode, setDiscountMode] = useState<"amount" | "percent">("amount");
  const [tax, setTax] = useState(0);
  const [notes, setNotes] = useState("");
  const [received, setReceived] = useState(0);
  const [paymentMethod, setPaymentMethod] = useState<string>("cash");
  const [vaultUserId, setVaultUserId] = useState("");
  const [lines, setLines] = useState<Line[]>([]);
  const [term, setTerm] = useState("");
  const defaultDate = useMemo(() => new Date().toISOString().slice(0, 10), []);
  const isDirty = !!restaurantId || lines.length > 0 || discountValue !== 0 || tax !== 0 || !!notes.trim() || received !== 0 || date !== defaultDate;
  const { allowNavigation } = useUnsavedChangesGuard(isDirty);
  const desktop = isDesktop();

  const { data: restaurants } = useQuery({
    queryKey: ["restaurants-active"],
    queryFn: async () => desktop ? (await getDesktopNormalSaleData())?.restaurants ?? [] : (await supabase.from("restaurants").select("id,name").eq("is_active", true).order("name")).data ?? [],
  });
  const { data: lastPurchasePrices = {} } = useQuery({
    queryKey: ["last-purchase-prices"],
    queryFn: getLastPurchasePrices,
  });

  const { data: products } = useQuery({
    queryKey: ["products-sale"],
    queryFn: async () => desktop ? (await getDesktopNormalSaleData())?.products ?? [] :
      (await supabase.from("products").select("id,name,unit,sku,current_stock,avg_cost,categories(name)").order("name")).data ?? [],
  });
  const { data: vaultUsers } = useQuery({
    queryKey: ["vault_users_active"],
    queryFn: async () => desktop ? (await getDesktopNormalSaleData())?.vaults ?? [] :
      ((await (supabase.from("vault_users" as any) as any)
        .select("id,name")
        .eq("is_active", true)
        .eq("vault_type", "business_cash")
        .order("name")).data ?? []) as any[],
  });

  const defaultReceiptVault = useMemo(
    () => (vaultUsers ?? []).find((v: any) => v.name.trim().toLowerCase() === "profit or rotator vault")?.id ?? "",
    [vaultUsers],
  );
  const receiptVaultId = vaultUserId || defaultReceiptVault;

  const results = useMemo(() => {
    if (!term.trim()) return [];
    const s = term.toLowerCase();
    return (products ?? [])
      .filter((p: any) =>
        p.name.toLowerCase().includes(s) ||
        p.sku.toLowerCase().includes(s) ||
        (p.categories?.name ?? "").toLowerCase().includes(s),
      )
      .slice(0, 8);
  }, [products, term]);

  const addLine = (p: any) => {
    if (lines.some((l) => l.product_id === p.id)) { setTerm(""); return; }
    setLines([...lines, { product_id: p.id, name: p.name, unit: p.unit, quantity: 1, unit_price: 0, stock: Number(p.current_stock), cost: Number(lastPurchasePrices[p.id] ?? p.avg_cost), price_mode: "amount", markup_percent: 0 }]);
    setTerm("");
  };
  const updateLine = (i: number, patch: Partial<Line>) => setLines(lines.map((l, idx) => {
    if (idx !== i) return l;
    const next = { ...l, ...patch };
    if (next.price_mode === "percent") {
      next.unit_price = Number((next.cost * (1 + (Number(next.markup_percent) || 0) / 100)).toFixed(2));
    }
    return next;
  }));
  const removeLine = (i: number) => setLines(lines.filter((_, idx) => idx !== i));

  const subtotal = lines.reduce((s, l) => s + l.quantity * l.unit_price, 0);
  const discount = discountMode === "percent"
    ? Math.max(0, Math.min(100, Number(discountValue) || 0)) * subtotal / 100
    : Math.max(0, Number(discountValue) || 0);
  const grandTotal = Math.max(0, subtotal - discount + tax);
  const hasOverstock = lines.some((l) => l.quantity > l.stock);

  const save = useMutation({
    mutationFn: async () => {
      if (!restaurantId) throw new Error("Select a restaurant before saving this sale.");
      if (!date) throw new Error("Select a sale date before saving this sale.");
      if (lines.length === 0) throw new Error("Add at least one product.");
      if (lines.some((l) => l.quantity <= 0)) throw new Error("Quantity must be greater than zero for every item.");
      if (lines.some((l) => l.unit_price <= 0)) throw new Error("Selling price must be greater than zero for every item.");
      if (hasOverstock) throw new Error("One or more items exceed available stock.");
      if (received < 0) throw new Error("Initial Payment cannot be negative.");
      if (received > grandTotal) throw new Error("Initial Payment cannot exceed the Grand Total.");
      if (received > 0 && !paymentMethod) throw new Error("Select a Payment Method.");
      if (received > 0 && !receiptVaultId) throw new Error("Select the Business Cash Vault that received this payment.");
      if (desktop) {
        const sale = await createDesktopNormalSale({
          restaurant_id: restaurantId, sale_date: date,
          items: lines.map((l) => ({ product_id: l.product_id, quantity: l.quantity, unit_price: l.unit_price })),
          discount, tax, notes: notes || null, received,
          payment_method: received > 0 ? paymentMethod : null,
          vault_user_id: received > 0 ? receiptVaultId : null,
        });
        return { paymentWarning: false, offlineLocal: sale.sync_status !== "synced" };
      }
      const { data: sale, error: sErr } = await supabase
        .from("sales")
        .insert({ restaurant_id: restaurantId, sale_date: date, subtotal, discount, tax, grand_total: grandTotal, amount_received: 0, notes: notes || null })
        .select("id").single();
      if (sErr) throw sErr;
      const items = lines.map((l) => ({
        sale_id: sale.id, product_id: l.product_id,
        quantity: l.quantity, unit_price: l.unit_price, line_total: l.quantity * l.unit_price,
      }));
      const { error: iErr } = await supabase.from("sale_items").insert(items);
      if (iErr) throw iErr;
      // capture cost total from sale_items after triggers set cost_price
      const { data: saved } = await supabase.from("sale_items").select("quantity,cost_price").eq("sale_id", sale.id);
      const totalCost = (saved ?? []).reduce((s, x) => s + Number(x.quantity) * Number(x.cost_price), 0);
      await supabase.from("sales").update({ total_cost: totalCost }).eq("id", sale.id);
      if (received > 0) {
        try {
          await recordPayment({
            restaurantId,
            saleId: sale.id,
            amount: received,
            method: paymentMethod,
            date,
            note: "Initial payment at sale",
            vaultUserId: receiptVaultId,
          });
        } catch {
          return { paymentWarning: true, offlineLocal: false };
        }
      }
      return { paymentWarning: false, offlineLocal: false };
    },
    onSuccess: ({ paymentWarning, offlineLocal }: any) => {
      qc.invalidateQueries();
      if (paymentWarning) {
        toast.error("Sale was saved, but the initial payment was not confirmed. Check Payment History and the invoice balance before retrying the same receipt.", { duration: 12000 });
      } else {
        toast.success(offlineLocal ? "Sale saved locally · stock deducted · sync queued" : "Sale saved · stock deducted");
      }
      allowNavigation();
      navigate({ to: "/sales" });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <div>
      <Button variant="ghost" size="sm" asChild className="mb-2"><Link to="/sales"><ArrowLeft className="mr-1 h-4 w-4" />Back</Link></Button>
      <PageHeader title="New Sale" description="Record a stock-out transaction" />
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader><CardTitle className="text-base">Items</CardTitle></CardHeader>
          <CardContent>
            <div className="relative mb-4 max-w-md">
              <Search className="absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input className="pl-9" placeholder="Search product by name, SKU or category..." value={term} onChange={(e) => setTerm(e.target.value)} />
              {results.length > 0 && (
                <div className="absolute z-20 mt-1 w-full overflow-hidden rounded-lg border border-border bg-popover shadow-lg">
                  {results.map((p: any) => (
                    <button key={p.id} type="button" onClick={() => addLine(p)}
                      className="flex w-full items-center justify-between px-3 py-2 text-left text-sm hover:bg-accent hover:text-accent-foreground">
                      <span><span className="font-medium">{p.name}</span><span className="ml-2 text-xs text-muted-foreground">{p.sku} · {p.categories?.name ?? ""}</span></span>
                      <span className={`text-xs ${Number(p.current_stock) <= 0 ? "text-destructive" : "text-muted-foreground"}`}>{formatNumber(p.current_stock)} {p.unit}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            {lines.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border py-10 text-center text-sm text-muted-foreground">Search and add products above.</div>
            ) : (
              <Table>
                <TableHeader><TableRow><TableHead>Product</TableHead><TableHead>Qty</TableHead><TableHead>Price</TableHead><TableHead className="text-right">Total</TableHead><TableHead></TableHead></TableRow></TableHeader>
                <TableBody>
                  {lines.map((l, i) => {
                    const over = l.quantity > l.stock;
                    const belowCost = l.cost > 0 && l.unit_price > 0 && l.unit_price < l.cost;
                    return (
                      <TableRow key={l.product_id}>
                        <TableCell className="font-medium">{l.name}<div className="text-xs text-muted-foreground">Available: {formatNumber(l.stock)} {l.unit}</div></TableCell>
                        <TableCell>
                          <Input type="number" min="0" step="any" className={`w-24 ${over ? "border-destructive" : ""}`} value={l.quantity} onChange={(e) => updateLine(i, { quantity: +e.target.value })} />
                          {over && <span className="mt-1 flex items-center gap-1 text-xs text-destructive"><AlertTriangle className="h-3 w-3" />Exceeds stock</span>}
                        </TableCell>
                        <TableCell>
                          <div className="flex gap-1">
                            {l.price_mode === "amount" ? (
                              <Input type="number" min="0" step="0.01" className={`w-24 ${belowCost ? "border-destructive" : ""}`} placeholder="0.00" value={l.unit_price || ""} onChange={(e) => updateLine(i, { unit_price: +e.target.value })} />
                            ) : (
                              <Input type="number" min="0" step="0.01" className="w-24" placeholder="%" value={l.markup_percent || ""} onChange={(e) => updateLine(i, { markup_percent: +e.target.value })} />
                            )}
                            <Select value={l.price_mode} onValueChange={(v) => updateLine(i, { price_mode: v as any })}>
                              <SelectTrigger className="w-16 px-2"><SelectValue /></SelectTrigger>
                              <SelectContent>
                                <SelectItem value="amount">Amt</SelectItem>
                                <SelectItem value="percent">%</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                          {belowCost && <div className="mt-1 flex items-center gap-1 text-xs text-destructive"><AlertTriangle className="h-3 w-3" />Below last purchase price: {formatCurrency(l.cost)} (allowed)</div>}
                          {l.cost > 0 && !belowCost && (
                            <div className="mt-1 text-xs text-muted-foreground">
                              Last purchase: {formatCurrency(l.cost)}
                              {l.price_mode === "percent" && l.unit_price > 0 && <> · Price: {formatCurrency(l.unit_price)}</>}
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="text-right font-medium">{formatCurrency(l.quantity * l.unit_price)}</TableCell>
                        <TableCell><Button variant="ghost" size="icon" onClick={() => removeLine(i)}><Trash2 className="h-4 w-4 text-destructive" /></Button></TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-base">Details</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label>Restaurant *</Label>
              <Select value={restaurantId} onValueChange={setRestaurantId}>
                <SelectTrigger><SelectValue placeholder="Select restaurant" /></SelectTrigger>
                <SelectContent>{(restaurants ?? []).map((r: any) => <SelectItem key={r.id} value={r.id}>{r.name}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-2"><Label>Sale Date *</Label><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
            <div className="space-y-2">
              <Label>Discount</Label>
              <div className="flex gap-2">
                <Input type="number" step="0.01" min="0" value={discountValue} onChange={(e) => setDiscountValue(+e.target.value)} />
                <Select value={discountMode} onValueChange={(v) => setDiscountMode(v as any)}>
                  <SelectTrigger className="w-28"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="amount">Amount</SelectItem>
                    <SelectItem value="percent">%</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {discountMode === "percent" && subtotal > 0 && (
                <p className="text-xs text-muted-foreground">= {formatCurrency(discount)} off {formatCurrency(subtotal)}</p>
              )}
            </div>
            <div className="space-y-2"><Label>Tax</Label><Input type="number" step="0.01" value={tax} onChange={(e) => setTax(+e.target.value)} /></div>
            <div className="space-y-2"><Label>Notes</Label><Input value={notes} onChange={(e) => setNotes(e.target.value)} /></div>
            <div className="space-y-2">
              <Label>Initial Payment Received</Label>
              <Input type="number" min="0" step="0.01" value={received} onChange={(e) => setReceived(+e.target.value)} />
              <p className="text-xs text-muted-foreground">Leave 0 to record the full amount as credit.</p>
            </div>
            {received > 0 && <>
              <div className="space-y-2"><Label>Payment Method *</Label><Select value={paymentMethod} onValueChange={setPaymentMethod}><SelectTrigger><SelectValue placeholder="Select method" /></SelectTrigger><SelectContent>{PAYMENT_METHODS.map((method) => <SelectItem key={method} value={method}>{METHOD_LABELS[method]}</SelectItem>)}</SelectContent></Select></div>
              <div className="space-y-2"><Label>Received By (Business Vault) *</Label><Select value={receiptVaultId} onValueChange={setVaultUserId}><SelectTrigger><SelectValue placeholder="Select a Business Cash Vault" /></SelectTrigger><SelectContent>{(vaultUsers ?? []).map((vault: any) => <SelectItem key={vault.id} value={vault.id}>{vault.name}</SelectItem>)}</SelectContent></Select></div>
            </>}
            <div className="space-y-1 border-t border-border pt-4 text-sm">
              <div className="flex justify-between"><span>Subtotal</span><span>{formatCurrency(subtotal)}</span></div>
              <div className="flex justify-between"><span>Discount</span><span>-{formatCurrency(discount)}</span></div>
              <div className="flex justify-between"><span>Tax</span><span>{formatCurrency(tax)}</span></div>
              <div className="flex justify-between text-lg font-bold"><span>Grand Total</span><span>{formatCurrency(grandTotal)}</span></div>
              <div className="flex justify-between text-success"><span>Received</span><span>{formatCurrency(Math.min(received, grandTotal))}</span></div>
              <div className="flex justify-between font-semibold text-destructive"><span>Balance (credit)</span><span>{formatCurrency(Math.max(0, grandTotal - received))}</span></div>
            </div>
            <Button className="w-full" onClick={() => save.mutate()} disabled={save.isPending || hasOverstock || received < 0 || received > grandTotal || (received > 0 && (!paymentMethod || !receiptVaultId))}>
              {save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Save Sale
            </Button>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

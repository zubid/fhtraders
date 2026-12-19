import { createFileRoute, useNavigate, Link } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, ArrowLeft, Trash2, Loader2 } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useUnsavedChangesGuard } from "@/hooks/useUnsavedChangesGuard";
import { PageHeader } from "@/components/app/PageHeader";
import { purchaseCostOutliers, confirmPurchaseCostOutliers } from "@/lib/purchase-cost-check";
import { formatCurrency, formatDate } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ProductSearchPicker } from "@/components/app/ProductSearchPicker";
import { PaySupplierDialog } from "@/components/app/PaySupplierDialog";
import { SupplierReturnHistory } from "@/components/app/SupplierReturnHistory";
import { fetchSupplierReturnCredits } from "@/lib/supplier-credit";
import { useAuth } from "@/hooks/useAuth";
import { Textarea } from "@/components/ui/textarea";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

export const Route = createFileRoute("/_authenticated/purchases_/edit/$id")({
  component: EditPurchase,
});

type Line = { product_id: string; name: string; unit: string; quantity: number; unit_price: number };

function EditPurchase() {
  const { id } = Route.useParams();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { isAdmin } = useAuth();
  const [supplierId, setSupplierId] = useState("");
  const [date, setDate] = useState("");
  const [notes, setNotes] = useState("");
  const [paymentOpen, setPaymentOpen] = useState(false);
  const [correctionPayment, setCorrectionPayment] = useState<any | null>(null);
  const [reversePayment, setReversePayment] = useState<any | null>(null);
  const [reverseVaultId, setReverseVaultId] = useState("");
  const [reverseReason, setReverseReason] = useState("");
  const [newVaultId, setNewVaultId] = useState("");
  const [correctionReason, setCorrectionReason] = useState("");
  const [initialPaymentWarning, setInitialPaymentWarning] = useState(false);
  const [lines, setLines] = useState<Line[]>([]);
  const baseline = useRef("");

  const { data: suppliers } = useQuery({
    queryKey: ["suppliers"],
    queryFn: async () => (await supabase.from("suppliers").select("id,name").order("name")).data ?? [],
  });
  const { data: products } = useQuery({
    queryKey: ["products-picker", "purchase-cost-aware"],
    queryFn: async () =>
      (await supabase.from("products").select("id,name,unit,sku,current_stock,avg_cost,categories(name)").order("name")).data ?? [],
  });

  const { data: purchase, isLoading } = useQuery({
    queryKey: ["purchase-edit", id],
    queryFn: async () => {
      const { data, error } = await supabase.from("purchases")
        .select("*, purchase_items(id,product_id,quantity,unit_price,products(name,unit))")
        .eq("id", id).single();
      if (error) throw error;
      return data as any;
    },
  });

  const {data: invoiceReturns,isLoading: returnsLoading,error: returnsError}=useQuery({
    queryKey:["supplier-return-credits","purchase",id],
    queryFn:()=>fetchSupplierReturnCredits(undefined,id),
  });
  const returnTotal=(invoiceReturns??[]).reduce((sum,r)=>sum+Number(r.return_value),0);
  const returnedQuantity=(productId:string)=>(invoiceReturns??[]).filter(r=>r.product_id===productId).reduce((sum,r)=>sum+Number(r.quantity),0);

  const { data: paySplits } = useQuery({
    queryKey: ["purchase-payments", id],
    queryFn: async () => {
      const { data, error } = await (supabase.from("supplier_payments" as any) as any)
        .select("id,amount,method,payment_date,note,vault_user_id,vault_users(name),supplier_payment_vault_corrections(old_vault:vault_users!old_vault_user_id(name),new_vault:vault_users!new_vault_user_id(name),reason,corrected_at)")
        .eq("purchase_id", id)
        .order("payment_date", { ascending: false });
      if (error) throw error;
      return (data ?? []) as any[];
    },
  });

  const { data: correctionVaults } = useQuery({
    queryKey: ["vault-users", "business-cash", "active"],
    enabled: isAdmin,
    queryFn: async () => {
      const { data, error } = await (supabase.from("vault_users") as any)
        .select("id,name").eq("is_active", true).eq("vault_type", "business_cash").order("name");
      if (error) throw error;
      return (data ?? []) as Array<{ id: string; name: string }>;
    },
  });

  const correctVault = useMutation({
    mutationFn: async () => {
      if (!correctionPayment || !newVaultId || !correctionReason.trim()) throw new Error("New Vault and reason are required.");
      const { error } = await (supabase.rpc as any)("correct_supplier_payment_vault", {
        p_supplier_payment_id: correctionPayment.id,
        p_new_vault_user_id: newVaultId,
        p_reason: correctionReason.trim(),
      });
      if (error) throw error;
    },
    onSuccess: async () => {
      setCorrectionPayment(null); setNewVaultId(""); setCorrectionReason("");
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["purchase-payments", id] }),
        qc.invalidateQueries({ queryKey: ["purchase-edit", id] }),
        qc.invalidateQueries({ queryKey: ["vault"] }),
        qc.invalidateQueries({ queryKey: ["vault-users"] }),
        qc.invalidateQueries({ queryKey: ["suppliers"] }),
        qc.invalidateQueries({ queryKey: ["supplier"] }),
      ]);
      toast.success("Payment Vault corrected");
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const reverseInvoicePayment = useMutation({
    mutationFn: async () => {
      if (!isAdmin || !reversePayment || !reverseVaultId || reverseReason.trim().length < 8)
        throw new Error("Choose a destination Vault and provide a reason of at least 8 characters.");
      if (isDirty) throw new Error("Save or discard unsaved invoice changes first.");
      const { error } = await (supabase.rpc as any)("reverse_supplier_invoice_payment", {
        p_supplier_payment_id: reversePayment.id,
        p_destination_vault_user_id: reverseVaultId,
        p_reason: reverseReason.trim(),
      });
      if (error) throw error;
    },
    onSuccess: async () => {
      setReversePayment(null); setReverseVaultId(""); setReverseReason("");
      await qc.invalidateQueries();
      toast.success("Payment removed; invoice due and Vault balances recalculated. Audit retained.");
    },
    onError: (error: Error) => toast.error(error.message),
  });

  useEffect(() => {
    if (!purchase) return;
    setSupplierId(purchase.supplier_id ?? "");
    setDate(purchase.purchase_date);
    setNotes(purchase.notes ?? "");
    const loadedLines = (purchase.purchase_items ?? []).map((it: any) => ({
      product_id: it.product_id, name: it.products?.name ?? "", unit: it.products?.unit ?? "",
      quantity: Number(it.quantity), unit_price: Number(it.unit_price),
    }));
    setLines(loadedLines);
    baseline.current = JSON.stringify({ supplierId: purchase.supplier_id ?? "", date: purchase.purchase_date,
      notes: purchase.notes ?? "", lines: loadedLines });
  }, [purchase]);

  useEffect(() => {
    const key = `purchase-initial-payment-warning:${id}`;
    if (sessionStorage.getItem(key)) {
      sessionStorage.removeItem(key);
      setInitialPaymentWarning(true);
    }
  }, [id]);

  const addLine = (p: { id: string; name: string; unit: string }) => {
    if (lines.some((l) => l.product_id === p.id)) return;
    setLines([...lines, { product_id: p.id, name: p.name, unit: p.unit, quantity: 1, unit_price: 0 }]);
  };
  const updateLine = (i: number, patch: Partial<Line>) => setLines(lines.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));
  const removeLine = (i: number) => setLines(lines.filter((_, idx) => idx !== i));
  const currentSnapshot = useMemo(() => JSON.stringify({ supplierId, date, notes, lines }), [supplierId, date, notes, lines]);
  const isDirty = !!baseline.current && currentSnapshot !== baseline.current;
  const { allowNavigation } = useUnsavedChangesGuard(isDirty);
  const grandTotal = lines.reduce((s, l) => s + l.quantity * l.unit_price, 0);
  const storedGrandTotal = Number(purchase?.grand_total ?? 0);
  const alreadyPaid = Number(purchase?.amount_paid ?? 0);
  const creditApplied=Number(purchase?.supplier_credit_applied??0);
  const balanceDue = Math.max(0, storedGrandTotal - alreadyPaid - creditApplied);
  const linkedPaymentTotal = (paySplits ?? []).reduce((sum: number, payment: any) => sum + Number(payment.amount), 0);
  const requiresReconciliation = linkedPaymentTotal > alreadyPaid + 0.01;
  const historicallyOverpaid = alreadyPaid > storedGrandTotal + 0.01;
  const hasRecordedPayments = alreadyPaid > 0 || creditApplied>0 || (paySplits ?? []).length > 0;

  const save = useMutation({
    mutationFn: async () => {
      if (!supplierId) throw new Error("Select a supplier before updating this purchase.");
      if (!date) throw new Error("Select a purchase date before updating.");
      if (lines.length === 0) throw new Error("Add at least one product.");
      if (lines.some((line) => !Number.isFinite(line.quantity) || line.quantity <= 0)) throw new Error("Quantity must be greater than zero for every item.");
      if (lines.some((line) => !Number.isFinite(line.unit_price) || line.unit_price <= 0)) throw new Error("Unit price must be greater than zero for every item.");
      if (hasRecordedPayments && supplierId !== purchase.supplier_id) throw new Error("Supplier cannot be changed after payments have been recorded.");
      if (historicallyOverpaid && grandTotal + 0.001 < storedGrandTotal) {
        throw new Error("Grand Total cannot be lower than its current value while this Purchase requires reconciliation.");
      }
      if (!historicallyOverpaid && grandTotal + 0.001 < alreadyPaid+creditApplied) {
        throw new Error("Grand Total cannot be lower than cash payments plus applied supplier credit.");
      }
      if (!isAdmin || !purchase) throw new Error("Administrator required to edit purchases.");
      const outliers = purchaseCostOutliers(lines, products ?? [], (purchase.purchase_items ?? []).map((i: any) => ({product_id:i.product_id,unit_price:Number(i.unit_price)})));
      if (!confirmPurchaseCostOutliers(outliers)) throw new Error("Purchase not saved — review unit and price.");
      const { purchase_items, ...header } = purchase;
      const expected = (purchase_items ?? []).map((i: any) => ({id:i.id, product_id:i.product_id, quantity:Number(i.quantity), unit_price:Number(i.unit_price)})).sort((a:any,b:any)=>a.id.localeCompare(b.id));
      const { error } = await (supabase.rpc as any)("edit_purchase_atomic", {
        p_id:id, p_supplier:supplierId, p_date:date, p_notes:notes || null,
        p_items:lines.map(l=>({product_id:l.product_id,quantity:l.quantity,unit_price:l.unit_price})),
        p_expected:expected, p_header:header
      });
      if (error) throw error;
    },
    onSuccess: () => { qc.invalidateQueries(); toast.success("Purchase updated. Historical costing corrections may require review in Purchases."); allowNavigation(); navigate({ to: "/purchases" }); },
    onError: (e: Error) => toast.error(e.message),
  });

  if (isLoading) return <Skeleton className="h-64 w-full" />;

  return (
    <div>
      <Button variant="ghost" size="sm" asChild className="mb-2"><Link to="/purchases"><ArrowLeft className="mr-1 h-4 w-4" />Back</Link></Button>
      <PageHeader title={`Edit Purchase ${purchase?.reference_no ?? ""}`} description="Modify items or details. Stock and payment status will be recalculated." />
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader><CardTitle className="text-base">Items</CardTitle></CardHeader>
          <CardContent>
            <ProductSearchPicker
              products={(products ?? []) as any}
              excludeIds={lines.map((l) => l.product_id)}
              onSelect={addLine}
            />
            <Table>
              <TableHeader><TableRow><TableHead>Product</TableHead><TableHead>Original qty</TableHead><TableHead>Unit Price</TableHead><TableHead className="text-right">Total</TableHead><TableHead></TableHead></TableRow></TableHeader>
              <TableBody>
                {lines.map((l, i) => (
                  <TableRow key={`${l.product_id}-${i}`}>
                    <TableCell className="font-medium">{l.name}<span className="ml-1 text-xs text-muted-foreground">({l.unit})</span></TableCell>
                    <TableCell><Input type="number" min="0" step="any" className="w-24" value={l.quantity} onChange={(e) => updateLine(i, { quantity: +e.target.value })} />{returnedQuantity(l.product_id)>0&&<div className="mt-1 text-xs text-success">Returned: {returnedQuantity(l.product_id)}<br/>Net received: {Number(l.quantity)-returnedQuantity(l.product_id)}</div>}</TableCell>
                    <TableCell><Input type="number" min="0" step="0.01" className="w-28" value={l.unit_price} onChange={(e) => updateLine(i, { unit_price: +e.target.value })} /></TableCell>
                    <TableCell className="text-right font-medium">{formatCurrency(l.quantity * l.unit_price)}</TableCell>
                    <TableCell><Button variant="ghost" size="icon" onClick={() => removeLine(i)}><Trash2 className="h-4 w-4 text-destructive" /></Button></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-base">Details</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label>Supplier *</Label>
              <Select value={supplierId} onValueChange={setSupplierId} disabled={hasRecordedPayments}>
                <SelectTrigger><SelectValue placeholder="Select supplier" /></SelectTrigger>
                <SelectContent>{(suppliers ?? []).map((s) => <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>)}</SelectContent>
              </Select>
              {hasRecordedPayments && <p className="text-xs text-muted-foreground">Supplier cannot be changed after payments have been recorded.</p>}
            </div>
            <div className="space-y-2"><Label>Purchase Date *</Label><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
            <div className="space-y-2"><Label>Notes</Label><Input value={notes} onChange={(e) => setNotes(e.target.value)} /></div>
            <div className="flex items-center justify-between border-t border-border pt-4 text-lg font-bold">
              <span>Original Grand Total</span><span>{formatCurrency(grandTotal)}</span>
            </div>
            {returnTotal>0&&<div className="space-y-1 text-sm"><div className="flex justify-between"><span>Recorded returns</span><span className="text-success">−{formatCurrency(returnTotal)}</span></div><div className="flex justify-between font-semibold"><span>Net purchase value</span><span>{formatCurrency(storedGrandTotal-returnTotal)}</span></div><p className="text-xs text-muted-foreground">Returns already reduce stock and supplier dues. Do not reduce the original quantity again.</p></div>}
            <Button className="w-full" onClick={() => save.mutate()} disabled={save.isPending || !isAdmin || !purchase}>
              {save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Update Purchase
            </Button>
          </CardContent>
        </Card>
      </div>
      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        <Card>
          <CardHeader><CardTitle className="text-base">Payment Summary</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            {initialPaymentWarning && (
              <div className="rounded-md border border-warning bg-warning/10 p-3 text-sm">
                <AlertTriangle className="mb-2 h-5 w-5 text-warning" />
                Purchase was saved, but one or more initial payments could not be recorded. Review the payment summary and record the remaining payment separately.
              </div>
            )}
            <div className="flex justify-between"><span>Grand Total</span><strong>{formatCurrency(storedGrandTotal)}</strong></div>
            <div className="flex justify-between"><span>Already Paid</span><strong>{formatCurrency(alreadyPaid)}</strong></div>
            {creditApplied>0&&<div className="flex justify-between"><span>Supplier Credit Applied</span><strong>{formatCurrency(creditApplied)}</strong></div>}
            <div className="flex justify-between border-t pt-3"><span>Balance Due</span><strong>{formatCurrency(balanceDue)}</strong></div>
            {requiresReconciliation && (
              <div className="rounded-md border border-destructive bg-destructive/10 p-3 text-sm text-destructive">
                <AlertTriangle className="mb-2 h-5 w-5" />
                Payment ledger requires reconciliation. Linked payment records exceed the Purchase's recorded paid amount. Do not record another payment until this Purchase is reviewed.
              </div>
            )}
            {historicallyOverpaid && (
              <div className="rounded-md border border-destructive bg-destructive/10 p-3 text-sm text-destructive">
                <AlertTriangle className="mb-2 h-5 w-5" />
                This Purchase is historically overpaid and requires reconciliation. Paid amount and payment history have not been changed.
              </div>
            )}
            {balanceDue <= 0 ? (
              <p className="text-sm text-muted-foreground">Purchase is fully paid.</p>
            ) : (
              <Button className="w-full" onClick={() => setPaymentOpen(true)} disabled={isDirty || requiresReconciliation || !supplierId}>
                Record Additional Payment
              </Button>
            )}
            {isDirty && balanceDue > 0 && <p className="text-xs text-muted-foreground">Save the Purchase changes before recording an additional payment.</p>}
          </CardContent>
        </Card>
        <Card className="lg:col-span-2">
          <CardHeader><CardTitle className="text-base">Payment History</CardTitle></CardHeader>
          <CardContent>
            <Table>
              <TableHeader><TableRow><TableHead>Date</TableHead><TableHead>Amount</TableHead><TableHead>Method</TableHead><TableHead>Paid From Vault</TableHead><TableHead>Note</TableHead>{isAdmin && <TableHead className="text-right">Action</TableHead>}</TableRow></TableHeader>
              <TableBody>
                {(paySplits ?? []).length === 0 ? (
                  <TableRow><TableCell colSpan={isAdmin ? 6 : 5} className="text-center text-muted-foreground">No linked payments.</TableCell></TableRow>
                ) : (paySplits ?? []).map((payment: any) => (
                  <TableRow key={payment.id}>
                    <TableCell>{formatDate(payment.payment_date)}</TableCell>
                    <TableCell>{formatCurrency(Number(payment.amount))}</TableCell>
                    <TableCell>{payment.method}</TableCell>
                    <TableCell>
                      <div>{payment.vault_users?.name ?? "—"}</div>
                      {payment.supplier_payment_vault_corrections?.length > 0 && (() => {
                        const latest = [...payment.supplier_payment_vault_corrections].sort((a: any, b: any) => b.corrected_at.localeCompare(a.corrected_at))[0];
                        return <div className="mt-1 text-xs text-muted-foreground">Corrected from {latest.old_vault?.name ?? "previous Vault"} to {latest.new_vault?.name ?? "current Vault"}</div>;
                      })()}
                    </TableCell>
                    <TableCell>{payment.note || "—"}</TableCell>
                    {isAdmin && <TableCell className="text-right"><div className="flex justify-end gap-2"><Button variant="outline" size="sm" onClick={() => { setCorrectionPayment(payment); setNewVaultId(""); setCorrectionReason(""); }}>Correct Vault</Button><Button variant="destructive" size="sm" disabled={isDirty} onClick={() => { setReversePayment(payment); setReverseVaultId(payment.vault_user_id ?? ""); setReverseReason(""); }}>Reverse / Delete</Button></div></TableCell>}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>
      <Card className="mt-4"><CardHeader><CardTitle className="text-base">Purchase Return History</CardTitle></CardHeader><CardContent>
        <SupplierReturnHistory returns={invoiceReturns} loading={returnsLoading} error={returnsError} purchaseId={id}/>
      </CardContent></Card>
      {purchase?.supplier_id && (
        <PaySupplierDialog
          open={paymentOpen}
          onOpenChange={setPaymentOpen}
          supplierId={purchase.supplier_id}
          supplierName={(suppliers ?? []).find((supplier) => supplier.id === purchase.supplier_id)?.name}
          presetPurchaseId={id}
          lockTarget
        />
      )}
      <Dialog open={!!reversePayment} onOpenChange={(open) => { if (!open && !reverseInvoicePayment.isPending) setReversePayment(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reverse and delete supplier payment</DialogTitle>
            <DialogDescription>Removes this payment from the active invoice ledger, increases the invoice due, and credits your selected Business Cash Vault. Stock is unchanged. A permanent administrator audit record is retained. This corrects an erroneous entry; it does not record an actual cash refund from the supplier.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3 rounded-md border p-3 text-sm">
              <span className="text-muted-foreground">Invoice</span><strong>{purchase?.reference_no ?? "—"}</strong>
              <span className="text-muted-foreground">Payment</span><strong>{formatCurrency(Number(reversePayment?.amount ?? 0))}</strong>
              <span className="text-muted-foreground">Date</span><strong>{reversePayment ? formatDate(reversePayment.payment_date) : "—"}</strong>
              <span className="text-muted-foreground">Original Vault</span><strong>{reversePayment?.vault_users?.name ?? "—"}</strong>
            </div>
            <div className="space-y-2">
              <Label>Credit to Business Cash Vault *</Label>
              <Select value={reverseVaultId} onValueChange={setReverseVaultId}>
                <SelectTrigger><SelectValue placeholder="Choose Cash User or Profit/Rotator" /></SelectTrigger>
                <SelectContent>{(correctionVaults ?? []).map((vault) => <SelectItem key={vault.id} value={vault.id}>{vault.name}</SelectItem>)}</SelectContent>
              </Select>
              {reverseVaultId && reverseVaultId !== reversePayment?.vault_user_id && <p className="text-xs text-muted-foreground">A separate internal transfer will route the reversal credit from the original Vault to the selected Vault.</p>}
            </div>
            <div className="space-y-2">
              <Label>Reason *</Label>
              <Textarea value={reverseReason} onChange={(e) => setReverseReason(e.target.value)} placeholder="Example: Duplicate payment entered against this invoice" />
            </div>
            <p className="text-sm text-destructive">The payment is deleted from active history. Its correction audit remains available to administrators.</p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setReversePayment(null)} disabled={reverseInvoicePayment.isPending}>Cancel</Button>
            <Button variant="destructive" disabled={reverseInvoicePayment.isPending || !reverseVaultId || reverseReason.trim().length < 8} onClick={() => reverseInvoicePayment.mutate()}>
              {reverseInvoicePayment.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Confirm reversal
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={!!correctionPayment} onOpenChange={(open) => { if (!open && !correctVault.isPending) setCorrectionPayment(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Correct Payment Vault</DialogTitle>
            <DialogDescription>This changes attribution only and creates a permanent audit record. Confirm the payment details carefully.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3 rounded-md border p-3 text-sm">
              <span className="text-muted-foreground">Purchase reference</span><strong>{purchase?.reference_no ?? "—"}</strong>
              <span className="text-muted-foreground">Payment amount</span><strong>{formatCurrency(Number(correctionPayment?.amount ?? 0))}</strong>
              <span className="text-muted-foreground">Current Vault</span><strong>{correctionPayment?.vault_users?.name ?? "—"}</strong>
            </div>
            <div className="space-y-2">
              <Label>New Vault *</Label>
              <Select value={newVaultId} onValueChange={setNewVaultId}>
                <SelectTrigger><SelectValue placeholder="Select active Business Cash Vault" /></SelectTrigger>
                <SelectContent>{(correctionVaults ?? []).filter((vault) => vault.id !== correctionPayment?.vault_user_id).map((vault) => <SelectItem key={vault.id} value={vault.id}>{vault.name}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-2"><Label>Reason *</Label><Textarea value={correctionReason} onChange={(event) => setCorrectionReason(event.target.value)} placeholder="Explain why this historical attribution is being corrected" /></div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCorrectionPayment(null)} disabled={correctVault.isPending}>Cancel</Button>
            <Button onClick={() => correctVault.mutate()} disabled={!newVaultId || !correctionReason.trim() || correctVault.isPending}>
              {correctVault.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Confirm Vault Correction
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

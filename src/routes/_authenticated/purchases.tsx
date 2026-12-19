import { createFileRoute, Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Plus, Trash2, Eye, Printer, HandCoins, Pencil, Undo2 } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { PageHeader } from "@/components/app/PageHeader";
import { ConfirmDialog } from "@/components/app/ConfirmDialog";
import { ReturnDialog } from "@/components/app/ReturnDialog";
import { PaymentStatusBadge } from "@/components/app/PaymentStatusBadge";
import { PaySupplierDialog } from "@/components/app/PaySupplierDialog";
import { purchaseBalance, fetchSupplierReturnCredits } from "@/lib/supplier-credit";
import { SupplierReturnHistory } from "@/components/app/SupplierReturnHistory";
import { formatCurrency, formatDate } from "@/lib/format";
import { printPurchase } from "@/lib/print";
import { useAuth } from "@/hooks/useAuth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { getLocalPurchases } from "@/lib/desktop-purchases";
import { isDesktop } from "@/lib/desktop-pos";
import { Badge } from "@/components/ui/badge";

export const Route = createFileRoute("/_authenticated/purchases")({
  component: PurchasesPage,
});

function PurchasesPage() {
  const qc = useQueryClient();
  const { isAdmin } = useAuth();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [toDelete, setToDelete] = useState<any>(null);
  const [view, setView] = useState<any>(null);
  const [returnFor, setReturnFor] = useState<any>(null);
  const [payFor, setPayFor] = useState<any>(null);
  const [vaultFilter, setVaultFilter] = useState<string>("all");

  const { data, isLoading } = useQuery({
    queryKey: ["purchases"],
    queryFn: async () => {
      const desktop = isDesktop();
      const local = desktop ? await getLocalPurchases() : [];
      if (desktop && !navigator.onLine) return local;
      // Read every cloud page: a default PostgREST limit silently drops older invoices.
      const cloudRows: any[] = [];
      const pageSize = 500;
      for (let offset = 0; ; offset += pageSize) {
        const { data, error } = await supabase
          .from("purchases")
          .select("*, suppliers(name), vault_users(name), purchase_items(id, product_id, quantity, unit_price, line_total, products(name, unit))")
          .order("purchase_date", { ascending: false })
          .order("id", { ascending: true })
          .range(offset, offset + pageSize - 1);
        if (error) { if (desktop) return local; throw error; }
        cloudRows.push(...(data ?? []));
        if (!data || data.length < pageSize) break;
      }
      const cloudIds = new Set(cloudRows.map((row: any) => row.id));
      const pendingLocal = local.filter((row: any) => row.sync_status !== "synced" && !cloudIds.has(row.cloud_id));
      return [...pendingLocal, ...cloudRows] as any[];
    },
  });
  const {data:viewReturns,isLoading:viewReturnsLoading,error:viewReturnsError}=useQuery({
    queryKey:["supplier-return-credits","purchase",view?.id],enabled:!!view?.id&&(!isDesktop()||navigator.onLine),
    queryFn:()=>fetchSupplierReturnCredits(undefined,view.id)
  });
  const viewReturnTotal=(viewReturns??[]).reduce((sum,r)=>sum+Number(r.return_value),0);
  const { data: costReviews } = useQuery({
    queryKey: ["pending-purchase-cost-reviews"],
    enabled: isAdmin && (!isDesktop() || navigator.onLine),
    retry: false,
    queryFn: async () => {
      const { data, error } = await (supabase as any).from("purchase_cost_correction_reviews")
        .select("id,purchase_reference,purchase_id,product_name,valuation_replayed,historical_shortfall,reason,created_at")
        .is("reviewed_at", null).order("created_at", { ascending: false }).limit(25);
      // Deploy the frontend independently of the SQL migration.
      if (error?.code === "42P01" || error?.code === "PGRST205") return [];
      if (error) throw error;
      return data ?? [];
    },
  });
  const { data: vaultUsers } = useQuery({
    queryKey: ["vault_users_active"],
    queryFn: async () =>
      ((await (supabase.from("vault_users" as any) as any).select("id,name").eq("is_active", true).eq("vault_type", "business_cash").order("name")).data ?? []) as any[],
  });

  const filtered = useMemo(() => {
    let rows = data ?? [];
    if (from) rows = rows.filter((r) => r.purchase_date >= from);
    if (to) rows = rows.filter((r) => r.purchase_date <= to);
    if (vaultFilter !== "all") {
      rows = rows.filter((r: any) => vaultFilter === "none" ? !r.vault_user_id : r.vault_user_id === vaultFilter);
    }
    return rows;
  }, [data, from, to, vaultFilter]);

  const del = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase.from("purchases").delete().eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => {
      qc.invalidateQueries();
      setToDelete(null);
      toast.success("Purchase deleted and stock reversed. Check the costing review for historical corrections.");
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <div>
      <PageHeader
        title="Purchases"
        description="Stock in — record supplier purchases"
        actions={<Button asChild><Link to="/purchases/new"><Plus className="mr-1 h-4 w-4" />New Purchase</Link></Button>}
      />
      {isAdmin && !!costReviews?.length && (
        <Card className="mb-4 border-warning p-4">
          <details>
            <summary className="cursor-pointer font-medium text-warning">
              Historical purchase costing reviews ({costReviews.length === 25 ? "25+" : costReviews.length})
            </summary>
            <p className="mt-2 text-sm text-muted-foreground">Stock corrections are recorded. Review historical sale costs; where valuation could not be proven, the previous average was retained.</p>
            <div className="mt-2 max-h-64 overflow-auto">
              <Table>
                <TableHeader><TableRow><TableHead>Purchase</TableHead><TableHead>Product</TableHead><TableHead>Review</TableHead></TableRow></TableHeader>
                <TableBody>
                  {costReviews.map((review: any) => (
                    <TableRow key={review.id}>
                      <TableCell>{review.purchase_reference ?? review.purchase_id.slice(0, 8)}</TableCell>
                      <TableCell>{review.product_name}</TableCell>
                      <TableCell className="text-xs">{review.reason}{Number(review.historical_shortfall) > 0 ? ` Historical shortage: ${review.historical_shortfall}.` : ""}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </details>
        </Card>
      )}
      <Card className="p-4">
        <div className="mb-4 flex flex-wrap items-end gap-3">
          <div><label className="text-xs text-muted-foreground">From</label><Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
          <div><label className="text-xs text-muted-foreground">To</label><Input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
          <div className="min-w-[180px]">
            <label className="text-xs text-muted-foreground">By Vault User</label>
            <Select value={vaultFilter} onValueChange={setVaultFilter}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All</SelectItem>
                <SelectItem value="none">No vault user</SelectItem>
                {(vaultUsers ?? []).map((v: any) => <SelectItem key={v.id} value={v.id}>{v.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          {(from || to) && <Button variant="ghost" onClick={() => { setFrom(""); setTo(""); }}>Clear</Button>}
        </div>
        {isLoading ? (
          <div className="space-y-2">{Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-12 w-full" />)}</div>
        ) : filtered.length === 0 ? (
          <div className="py-12 text-center text-muted-foreground">No purchases found.</div>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Reference</TableHead><TableHead>Date</TableHead><TableHead>Supplier</TableHead><TableHead>Vault</TableHead>
                  <TableHead className="text-right">Items</TableHead><TableHead className="text-right">Total</TableHead>
                  <TableHead className="text-right">Paid</TableHead><TableHead className="text-right">Balance</TableHead>
                  <TableHead>Status</TableHead><TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filtered.map((p) => (
                  <TableRow key={p.id}>
                    <TableCell className="font-mono text-xs">{p.reference_no}{(p as any).is_local && <Badge variant={(p as any).sync_status==="failed"?"destructive":"secondary"} className="ml-2">{(p as any).sync_status}</Badge>}</TableCell>
                    <TableCell>{formatDate(p.purchase_date)}</TableCell>
                    <TableCell>{p.suppliers?.name ?? "-"}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">{(p as any).vault_users?.name ?? "-"}</TableCell>
                    <TableCell className="text-right">{p.purchase_items?.length ?? 0}</TableCell>
                    <TableCell className="text-right font-medium">{formatCurrency(p.grand_total)}</TableCell>
                    <TableCell className="text-right text-success">{formatCurrency((p as any).amount_paid ?? 0)}{Number((p as any).supplier_credit_applied??0)>0&&<div className="text-xs text-muted-foreground">+ credit {formatCurrency(Number((p as any).supplier_credit_applied))}</div>}</TableCell>
                    <TableCell className="text-right">{formatCurrency(purchaseBalance(p as any))}</TableCell>
                    <TableCell><PaymentStatusBadge status={(p as any).payment_status ?? "unpaid"} /></TableCell>
                    <TableCell className="text-right">
                      {!(p as any).is_local && p.supplier_id && purchaseBalance(p as any) > 0.001 && (
                        isAdmin &&
                        <Button variant="ghost" size="icon" title="Pay" onClick={() => setPayFor(p)}><HandCoins className="h-4 w-4" /></Button>
                      )}
                      {isAdmin && <Button variant="ghost" size="icon" title="Return to supplier" onClick={() => setReturnFor(p)}><Undo2 className="h-4 w-4" /></Button>}
                        <Button variant="ghost" size="icon" onClick={() => setView(p)}><Eye className="h-4 w-4" /></Button>
                      {isAdmin && !(p as any).is_local && (
                        <Button variant="ghost" size="icon" asChild title="Edit"><Link to="/purchases/edit/$id" params={{ id: p.id }}><Pencil className="h-4 w-4" /></Link></Button>
                      )}
                      <Button variant="ghost" size="icon" onClick={() => printPurchase(p)}><Printer className="h-4 w-4" /></Button>
                      {isAdmin && !(p as any).is_local && (
                        <Button variant="ghost" size="icon" onClick={() => setToDelete(p)}><Trash2 className="h-4 w-4 text-destructive" /></Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </Card>

      <Dialog open={!!view} onOpenChange={(v) => !v && setView(null)}>
        <DialogContent className="max-w-5xl max-h-[90vh] overflow-y-auto">
          <DialogHeader><DialogTitle>{view?.reference_no}</DialogTitle></DialogHeader>
          {view && (
            <div>
              <p className="mb-3 text-sm text-muted-foreground">{formatDate(view.purchase_date)} · {view.suppliers?.name ?? "No supplier"}</p>
              <Table>
                <TableHeader><TableRow><TableHead>Product</TableHead><TableHead className="text-right">Qty</TableHead><TableHead className="text-right">Price</TableHead><TableHead className="text-right">Total</TableHead></TableRow></TableHeader>
                <TableBody>
                  {view.purchase_items?.map((it: any) => (
                    <TableRow key={it.id}>
                      <TableCell>{it.products?.name}</TableCell>
                      <TableCell className="text-right">{it.quantity} {it.products?.unit}{(()=>{const returned=(viewReturns??[]).filter(r=>r.product_id===it.product_id).reduce((sum,r)=>sum+Number(r.quantity),0);return returned>0?<div className="text-xs text-success">Returned {returned} · Net received {Number(it.quantity)-returned}</div>:null;})()}</TableCell>
                      <TableCell className="text-right">{formatCurrency(it.unit_price)}</TableCell>
                      <TableCell className="text-right">{formatCurrency(it.line_total)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <div className="mt-4 space-y-1 text-right"><div className="text-lg font-bold">Original total: {formatCurrency(view.grand_total)}</div>{viewReturnTotal>0&&<><div className="text-success">Return value: −{formatCurrency(viewReturnTotal)}</div><div className="font-semibold">Net purchase value: {formatCurrency(Number(view.grand_total)-viewReturnTotal)}</div></>}</div>
              <div className="mt-5 border-t pt-4"><h3 className="mb-3 font-semibold">Return History</h3><SupplierReturnHistory returns={viewReturns} loading={viewReturnsLoading} error={viewReturnsError || (isDesktop()&&!navigator.onLine ? "Return history needs an internet connection" : null)} purchaseId={view.id}/></div>
              <Button className="mt-4 w-full" variant="outline" onClick={() => printPurchase(view)}><Printer className="mr-1 h-4 w-4" />Print / Download PDF</Button>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {returnFor && <ReturnDialog open={!!returnFor} onOpenChange={(v)=>!v&&setReturnFor(null)} record={returnFor} kind="supplier" />}

      <ConfirmDialog
        open={!!toDelete}
        onOpenChange={(v) => !v && setToDelete(null)}
        title="Delete purchase?"
        description="This reverses the stock added by this purchase. Historical valuation will be recalculated when the history supports it; uncertain costs are flagged for review. Existing sale and payment history is not rewritten."
        onConfirm={() => toDelete && del.mutate(toDelete.id)}
      />

      {payFor && (
        <PaySupplierDialog
          open={!!payFor}
          onOpenChange={(v) => !v && setPayFor(null)}
          supplierId={payFor.supplier_id}
          supplierName={payFor.suppliers?.name}
          presetPurchaseId={payFor.id}
        />
      )}
    </div>
  );
}
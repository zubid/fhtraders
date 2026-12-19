import { createFileRoute, Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Printer, FileSpreadsheet } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { PageHeader } from "@/components/app/PageHeader";
import { formatCurrency, formatDate } from "@/lib/format";
import { printReport } from "@/lib/print";
import { downloadExcel } from "@/lib/xlsx";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent } from "@/components/ui/card";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export const Route = createFileRoute("/_authenticated/vault_/$id")({
  component: VaultDetail,
});

function VaultDetail() {
  const { id } = Route.useParams();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  const { data: user } = useQuery({
    queryKey: ["vault_user", id],
    queryFn: async () =>
      (await (supabase.from("vault_users" as any) as any).select("*").eq("id", id).maybeSingle()).data,
  });
  const { data: topups } = useQuery({
    queryKey: ["vault_topups", id],
    queryFn: async () =>
      ((await (supabase.from("vault_topups" as any) as any).select("*").eq("vault_user_id", id).order("topup_date", { ascending: false })).data ?? []) as any[],
  });
  const { data: purchases } = useQuery({
    queryKey: ["vault_purchases", id],
    queryFn: async () =>
      ((await supabase.from("purchases").select("id,reference_no,purchase_date,grand_total,amount_paid,suppliers(name)").eq("vault_user_id" as any, id).order("purchase_date", { ascending: false }) as any).data ?? []) as any[],
  });
  const { data: expenses } = useQuery({
    queryKey: ["vault_expenses", id],
    queryFn: async () =>
      ((await supabase.from("expenses").select("id,expense_date,type,amount,description,expense_categories(name),employees(name)").eq("vault_user_id" as any, id).order("expense_date", { ascending: false }) as any).data ?? []) as any[],
  });
  const { data: custPay } = useQuery({
    queryKey: ["vault_cust_pay", id],
    queryFn: async () =>
      ((await (supabase.from("payments") as any).select("id,payment_date,amount,note,method,restaurants(name)").eq("vault_user_id", id).order("payment_date", { ascending: false })).data ?? []) as any[],
  });
  const { data: supPay } = useQuery({
    queryKey: ["vault_sup_pay", id],
    queryFn: async () =>
      ((await (supabase.from("supplier_payments" as any) as any).select("id,payment_date,amount,note,method,purchase_id,vault_user_id,suppliers(name)").eq("vault_user_id", id).order("payment_date", { ascending: false })).data ?? []) as any[],
  });
  const { data: allVaultedPayments } = useQuery({
    queryKey: ["vaulted_purchase_payments"],
    queryFn: async () =>
      ((await (supabase.from("supplier_payments" as any) as any).select("purchase_id,vault_user_id").not("vault_user_id", "is", null)).data ?? []) as any[],
  });
  const {data: supplierRefunds}=useQuery({queryKey:["vault-supplier-refunds",id],queryFn:async()=>{
    const {data,error}=await (supabase as any).from("vault_adjustments").select("amount,created_at,reason").eq("vault_user_id",id).eq("adjustment_type","supplier_refund");
    if(error)throw error;return data??[];
  }});
  const { data: movements } = useQuery({
    queryKey: ["vault_cash_movements", id],
    queryFn: async () =>
      ((await (supabase.from("vault_cash_movements" as any) as any)
        .select("*,source:vault_users!vault_cash_movements_source_vault_user_id_fkey(name),destination:vault_users!vault_cash_movements_destination_vault_user_id_fkey(name)")
        .or(`source_vault_user_id.eq.${id},destination_vault_user_id.eq.${id}`)
        .order("movement_date", { ascending: false })).data ?? []) as any[],
  });

  const splitPurchaseIds = useMemo(() => {
    const vaultsByPurchase = new Map<string, Set<string>>();
    for (const sp of allVaultedPayments ?? []) {
      if (!sp.purchase_id || !sp.vault_user_id) continue;
      if (!vaultsByPurchase.has(sp.purchase_id)) vaultsByPurchase.set(sp.purchase_id, new Set());
      vaultsByPurchase.get(sp.purchase_id)!.add(sp.vault_user_id);
    }
    return new Set(
      [...vaultsByPurchase.entries()]
        .filter(([, vaultIds]) => vaultIds.size > 1)
        .map(([purchaseId]) => purchaseId),
    );
  }, [allVaultedPayments]);

  const inRange = (d: string) => (!from || d >= from) && (!to || d <= to);
  const fTop = useMemo(() => (topups ?? []).filter((t) => inRange(t.topup_date)), [topups, from, to]);
  const fPur = useMemo(
    () => (purchases ?? []).filter((p: any) => inRange(p.purchase_date) && !splitPurchaseIds.has(p.id)),
    [purchases, from, to, splitPurchaseIds],
  );
  const fExp = useMemo(() => (expenses ?? []).filter((e: any) => inRange(e.expense_date)), [expenses, from, to]);
  const fCP = useMemo(() => (custPay ?? []).filter((c: any) => inRange(c.payment_date)), [custPay, from, to]);
  const fSP = useMemo(
    () => (supPay ?? []).filter((s: any) => inRange(s.payment_date) && s.purchase_id && splitPurchaseIds.has(s.purchase_id)),
    [supPay, from, to, splitPurchaseIds],
  );
  const fMovements = useMemo(() => (movements ?? []).filter((m: any) => inRange(m.movement_date)), [movements, from, to]);
  const activeMovementIn = fMovements.filter((m: any) => !m.voided_at && m.destination_vault_user_id === id).reduce((s: number,m: any)=>s+Number(m.amount),0);
  const activeMovementOut = fMovements.filter((m: any) => !m.voided_at && m.source_vault_user_id === id).reduce((s: number,m: any)=>s+Number(m.amount),0);

  const sumTop = fTop.reduce((s, t) => s + Number(t.amount), 0);
  const sumPur = fPur.reduce((s: number, p: any) => s + Number(p.amount_paid ?? 0), 0);
  const sumExp = fExp.reduce((s: number, e: any) => s + Number(e.amount), 0);
  const sumCP = fCP.reduce((s: number, c: any) => s + Number(c.amount), 0);
  const sumSplitPay = fSP.reduce((s: number, x: any) => s + Number(x.amount), 0);
  const fSupplierRefunds=(supplierRefunds??[]).filter((r:any)=>inRange(String(r.created_at).slice(0,10)));
  const sumSupplierRefunds=fSupplierRefunds.reduce((sum:number,r:any)=>sum+Number(r.amount),0);
  const opening = Number(user?.opening_balance ?? 0);
  const balance = opening + sumTop + sumCP + activeMovementIn + sumSupplierRefunds - sumPur - sumSplitPay - sumExp - activeMovementOut;

  const ledger = useMemo(() => {
    const rows: any[] = [];
    fSupplierRefunds.forEach((r:any)=>rows.push({date:String(r.created_at).slice(0,10),kind:"Supplier refund",ref:r.reason??"Supplier refund",inflow:Number(r.amount),outflow:0}));
    fTop.forEach((t) => rows.push({ date: t.topup_date, kind: "Top-up", ref: t.note ?? "-", inflow: Number(t.amount), outflow: 0 }));
    fCP.forEach((c: any) => rows.push({ date: c.payment_date, kind: "Restaurant Receipt", ref: c.restaurants?.name ?? c.note ?? "-", inflow: Number(c.amount), outflow: 0 }));
    fPur.forEach((p: any) => rows.push({ date: p.purchase_date, kind: "Purchase", ref: `${p.reference_no} · ${p.suppliers?.name ?? ""}`, inflow: 0, outflow: Number(p.amount_paid ?? 0) }));
    fSP.forEach((s: any) => rows.push({ date: s.payment_date, kind: "Purchase Split", ref: s.suppliers?.name ?? "-", inflow: 0, outflow: Number(s.amount) }));
    fExp.forEach((e: any) => rows.push({ date: e.expense_date, kind: e.type === "salary" ? "Salary" : "Expense", ref: e.type === "salary" ? (e.employees?.name ?? "-") : (e.expense_categories?.name ?? e.description ?? "-"), inflow: 0, outflow: Number(e.amount) }));
    fMovements.filter((m:any)=>!m.voided_at).forEach((m:any) => { const incoming=m.destination_vault_user_id===id; rows.push({date:m.movement_date,kind:m.movement_type==="owner_distribution"?(incoming?"Owner Distribution Received":"Owner Distribution"):(incoming?"Internal Transfer In":"Internal Transfer Out"),ref:incoming?(m.source?.name??"-"):(m.destination?.name??"-"),inflow:incoming?Number(m.amount):0,outflow:incoming?0:Number(m.amount)}); });
    rows.sort((a, b) => (a.date < b.date ? 1 : -1));
    return rows;
  }, [fTop, fPur, fExp, fCP, fSP, fMovements, fSupplierRefunds, id]);

  const ledgerTotalIn = ledger.reduce((sum, row) => sum + Number(row.inflow), 0);
  const ledgerTotalOut = ledger.reduce((sum, row) => sum + Number(row.outflow), 0);
  const rangeLabel = `${from ? formatDate(from) : "start"} → ${to ? formatDate(to) : "today"}`;

  const printPdf = () => {
    printReport({
      title: `Vault Statement — ${user?.name ?? ""}`,
      subtitle: rangeLabel,
      columns: [
        { key: "date", label: "Date" },
        { key: "kind", label: "Type" },
        { key: "ref", label: "Reference" },
        { key: "inflow", label: "In", align: "right" },
        { key: "outflow", label: "Out", align: "right" },
      ],
      rows: ledger.map((r) => ({
        date: formatDate(r.date), kind: r.kind, ref: r.ref,
        inflow: r.inflow ? formatCurrency(r.inflow) : "-",
        outflow: r.outflow ? formatCurrency(r.outflow) : "-",
      })),
      summary: [
        { label: "Opening", value: formatCurrency(opening) },
        { label: "Top-ups", value: formatCurrency(sumTop) },
        { label: "Restaurant Receipts", value: formatCurrency(sumCP) },
        { label: "Cash Movement In", value: formatCurrency(activeMovementIn) },
        { label: "Cash Movement Out", value: formatCurrency(activeMovementOut) },
        { label: "Purchases", value: formatCurrency(sumPur + sumSplitPay) },
        { label: "Expenses", value: formatCurrency(sumExp) },
        { label: "Balance", value: formatCurrency(balance) },
      ],
    });
  };

  const exportExcel = () => {
    downloadExcel(
      `vault-${user?.name?.replace(/\s+/g, "_") ?? "user"}-${new Date().toISOString().slice(0, 10)}`,
      ["Date", "Type", "Reference", "In", "Out"],
      ledger.map((r) => [formatDate(r.date), r.kind, r.ref, r.inflow || "", r.outflow || ""]),
      `${user?.name ?? ""} · ${rangeLabel}`,
    );
  };

  return (
    <div>
      <Button variant="ghost" size="sm" asChild className="mb-2"><Link to="/vault"><ArrowLeft className="mr-1 h-4 w-4" />Back</Link></Button>
      <PageHeader
        title={user?.name ?? "Vault User"}
        description={user?.phone ?? user?.notes ?? "Cash ledger"}
        actions={
          <div className="flex gap-2">
            <Button variant="outline" size="sm" onClick={exportExcel}><FileSpreadsheet className="mr-1 h-4 w-4" />Excel</Button>
            <Button variant="outline" size="sm" onClick={printPdf}><Printer className="mr-1 h-4 w-4" />PDF</Button>
          </div>
        }
      />

      <div className="mb-4 flex flex-wrap items-end gap-3">
        <div><Label className="text-xs text-muted-foreground">From</Label><Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></div>
        <div><Label className="text-xs text-muted-foreground">To</Label><Input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></div>
        {(from || to) && <Button variant="ghost" onClick={() => { setFrom(""); setTo(""); }}>Clear</Button>}
      </div>

      <div className="mb-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-6">
        <Card><CardContent className="pt-6"><p className="text-xs text-muted-foreground">Opening</p><p className="mt-1 text-lg font-bold">{formatCurrency(opening)}</p></CardContent></Card>
        <Card><CardContent className="pt-6"><p className="text-xs text-muted-foreground">Top-ups</p><p className="mt-1 text-lg font-bold text-success">{formatCurrency(sumTop)}</p></CardContent></Card>
        <Card><CardContent className="pt-6"><p className="text-xs text-muted-foreground">Restaurant Receipts</p><p className="mt-1 text-lg font-bold text-success">{formatCurrency(sumCP)}</p></CardContent></Card>
        <Card><CardContent className="pt-6"><p className="text-xs text-muted-foreground">Cash Movement In / Out</p><p className="mt-1 text-lg font-bold">{formatCurrency(activeMovementIn)} / {formatCurrency(activeMovementOut)}</p></CardContent></Card>
        <Card><CardContent className="pt-6"><p className="text-xs text-muted-foreground">Purchases</p><p className="mt-1 text-lg font-bold text-destructive">{formatCurrency(sumPur + sumSplitPay)}</p></CardContent></Card>
        <Card><CardContent className="pt-6"><p className="text-xs text-muted-foreground">Expenses</p><p className="mt-1 text-lg font-bold text-destructive">{formatCurrency(sumExp)}</p></CardContent></Card>
        <Card><CardContent className="pt-6"><p className="text-xs text-muted-foreground">Balance</p><p className={`mt-1 text-lg font-bold ${balance < 0 ? "text-destructive" : "text-success"}`}>{formatCurrency(balance)}</p></CardContent></Card>
      </div>

      <Tabs defaultValue="ledger">
        <TabsList>
          <TabsTrigger value="ledger">Ledger</TabsTrigger>
          <TabsTrigger value="purchases">Purchases</TabsTrigger>
          <TabsTrigger value="receipts">Receipts</TabsTrigger>
          <TabsTrigger value="expenses">Expenses</TabsTrigger>
          <TabsTrigger value="topups">Top-ups</TabsTrigger>
          <TabsTrigger value="movements">Cash Movements</TabsTrigger>
        </TabsList>

        <TabsContent value="ledger">
          <Card className="p-4">
            {ledger.length === 0 ? <div className="py-10 text-center text-muted-foreground">No activity in this range.</div> : (
              <Table>
                <TableHeader><TableRow><TableHead>Date</TableHead><TableHead>Type</TableHead><TableHead>Reference</TableHead><TableHead className="text-right">In</TableHead><TableHead className="text-right">Out</TableHead></TableRow></TableHeader>
                <TableBody>
                  {ledger.map((r, i) => (
                    <TableRow key={i}>
                      <TableCell>{formatDate(r.date)}</TableCell>
                      <TableCell>{r.kind}</TableCell>
                      <TableCell>{r.ref}</TableCell>
                      <TableCell className="text-right text-success">{r.inflow ? formatCurrency(r.inflow) : "-"}</TableCell>
                      <TableCell className="text-right text-destructive">{r.outflow ? formatCurrency(r.outflow) : "-"}</TableCell>
                    </TableRow>
                  ))}
                  <TableRow className="border-t-2 font-bold bg-muted/30">
                    <TableCell colSpan={3} className="text-right">Total</TableCell>
                    <TableCell className="text-right text-success">{ledgerTotalIn > 0 ? formatCurrency(ledgerTotalIn) : "-"}</TableCell>
                    <TableCell className="text-right text-destructive">{formatCurrency(ledgerTotalOut)}</TableCell>
                  </TableRow>
                </TableBody>
              </Table>
            )}
          </Card>
        </TabsContent>

        <TabsContent value="movements"><Card className="p-4"><Table><TableHeader><TableRow><TableHead>Date</TableHead><TableHead>Type</TableHead><TableHead>Counterparty</TableHead><TableHead>Note</TableHead><TableHead className="text-right">In</TableHead><TableHead className="text-right">Out</TableHead><TableHead>Status</TableHead></TableRow></TableHeader><TableBody>{fMovements.map((m:any)=>{const incoming=m.destination_vault_user_id===id;return <TableRow key={m.id}><TableCell>{formatDate(m.movement_date)}</TableCell><TableCell>{m.movement_type==="owner_distribution"?"Owner Distribution":"Internal Transfer"}</TableCell><TableCell>{incoming?m.source?.name:m.destination?.name}</TableCell><TableCell>{m.note??m.void_reason??"-"}</TableCell><TableCell className="text-right text-success">{incoming&&!m.voided_at?formatCurrency(m.amount):"-"}</TableCell><TableCell className="text-right text-destructive">{!incoming&&!m.voided_at?formatCurrency(m.amount):"-"}</TableCell><TableCell>{m.voided_at?"Voided":"Active"}</TableCell></TableRow>})}</TableBody></Table></Card></TabsContent>

        <TabsContent value="purchases">
          <Card className="p-4">
            {fPur.length === 0 && fSP.length === 0 ? <div className="py-10 text-center text-muted-foreground">No purchases.</div> : (
              <Table>
                <TableHeader><TableRow><TableHead>Date</TableHead><TableHead>Reference</TableHead><TableHead className="text-right">Paid from Vault</TableHead></TableRow></TableHeader>
                <TableBody>
                  {fPur.map((p: any) => (
                    <TableRow key={`purchase-${p.id}`}>
                      <TableCell>{formatDate(p.purchase_date)}</TableCell>
                      <TableCell>{p.reference_no} · {p.suppliers?.name ?? "-"}</TableCell>
                      <TableCell className="text-right font-medium">{formatCurrency(p.amount_paid ?? 0)}</TableCell>
                    </TableRow>
                  ))}
                  {fSP.map((s: any) => (
                    <TableRow key={`split-${s.id}`}>
                      <TableCell>{formatDate(s.payment_date)}</TableCell>
                      <TableCell>Split payment · {s.suppliers?.name ?? "-"}</TableCell>
                      <TableCell className="text-right font-medium">{formatCurrency(s.amount)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </Card>
        </TabsContent>

        <TabsContent value="receipts">
          <Card className="p-4">
            {fCP.length === 0 ? <div className="py-10 text-center text-muted-foreground">No restaurant receipts.</div> : (
              <Table>
                <TableHeader><TableRow><TableHead>Date</TableHead><TableHead>Restaurant</TableHead><TableHead>Method</TableHead><TableHead className="text-right">Amount</TableHead></TableRow></TableHeader>
                <TableBody>{fCP.map((c: any) => (
                  <TableRow key={c.id}>
                    <TableCell>{formatDate(c.payment_date)}</TableCell>
                    <TableCell>{c.restaurants?.name ?? c.note ?? "-"}</TableCell>
                    <TableCell className="capitalize">{c.method ?? "-"}</TableCell>
                    <TableCell className="text-right font-medium text-success">{formatCurrency(c.amount)}</TableCell>
                  </TableRow>
                ))}</TableBody>
              </Table>
            )}
          </Card>
        </TabsContent>

        <TabsContent value="expenses">
          <Card className="p-4">
            {fExp.length === 0 ? <div className="py-10 text-center text-muted-foreground">No expenses.</div> : (
              <Table>
                <TableHeader><TableRow><TableHead>Date</TableHead><TableHead>Type</TableHead><TableHead>Reference</TableHead><TableHead className="text-right">Amount</TableHead></TableRow></TableHeader>
                <TableBody>{fExp.map((e: any) => (
                  <TableRow key={e.id}>
                    <TableCell>{formatDate(e.expense_date)}</TableCell>
                    <TableCell>{e.type === "salary" ? "Salary" : "General"}</TableCell>
                    <TableCell>{e.type === "salary" ? (e.employees?.name ?? "-") : (e.expense_categories?.name ?? e.description ?? "-")}</TableCell>
                    <TableCell className="text-right font-medium">{formatCurrency(e.amount)}</TableCell>
                  </TableRow>
                ))}</TableBody>
              </Table>
            )}
          </Card>
        </TabsContent>

        <TabsContent value="topups">
          <Card className="p-4">
            {fTop.length === 0 ? <div className="py-10 text-center text-muted-foreground">No top-ups.</div> : (
              <Table>
                <TableHeader><TableRow><TableHead>Date</TableHead><TableHead>Note</TableHead><TableHead className="text-right">Amount</TableHead></TableRow></TableHeader>
                <TableBody>{fTop.map((t) => (
                  <TableRow key={t.id}>
                    <TableCell>{formatDate(t.topup_date)}</TableCell>
                    <TableCell>{t.note ?? "-"}</TableCell>
                    <TableCell className="text-right font-medium text-success">{formatCurrency(t.amount)}</TableCell>
                  </TableRow>
                ))}</TableBody>
              </Table>
            )}
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}

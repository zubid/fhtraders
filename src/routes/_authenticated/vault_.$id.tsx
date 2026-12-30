import { createFileRoute, Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Printer, FileSpreadsheet } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { fetchAllPages } from "@/lib/pagination";
import { purchaseCashEvents } from "@/lib/vault-accounting";
import { Skeleton } from "@/components/ui/skeleton";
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

  const useVaultRows = (key: string, table: string, select: string, filter?: (q: any) => any) => useQuery<any[]>({
    queryKey: [key, id],
    queryFn: () => fetchAllPages<any>((start, end) => {
      const q = (supabase.from(table as any) as any).select(select);
      return (filter ? filter(q) : q).order("id").range(start, end);
    }),
  });
  const userQuery = useQuery({
    queryKey: ["vault_user", id],
    queryFn: async () => {
      const { data, error } = await (supabase.from("vault_users" as any) as any).select("*").eq("id", id).single();
      if (error) throw error;
      return data;
    },
  });
  const assigned = (q: any) => q.eq("vault_user_id", id);
  const topupsQuery = useVaultRows("vault_topups", "vault_topups", "*", assigned);
  // Read all purchase headers and allocation rows before detecting splits.
  const purchasesQuery = useVaultRows("vault-purchases-complete", "purchases", "id,reference_no,purchase_date,amount_paid,vault_user_id,suppliers(name)");
  const paymentsQuery = useVaultRows("vault-supplier-payments-complete", "supplier_payments", "id,payment_date,amount,purchase_id,vault_user_id");
  const expensesQuery = useVaultRows("vault_expenses", "expenses", "id,expense_date,type,amount,description,expense_categories(name),employees(name)", assigned);
  const receiptsQuery = useVaultRows("vault_cust_pay", "payments", "id,payment_date,amount,note,method,restaurants(name)", assigned);
  const refundsQuery = useVaultRows("vault-refunds-complete", "vault_adjustments", "id,amount,created_at,reason,adjustment_type", assigned);
  const movementsQuery = useVaultRows("vault_cash_movements", "vault_cash_movements",
    "*,source:vault_users!vault_cash_movements_source_vault_user_id_fkey(name),destination:vault_users!vault_cash_movements_destination_vault_user_id_fkey(name)",
    q => q.or(`source_vault_user_id.eq.${id},destination_vault_user_id.eq.${id}`));
  const queries = [userQuery, topupsQuery, purchasesQuery, paymentsQuery, expensesQuery, receiptsQuery, refundsQuery, movementsQuery];
  const user = userQuery.data;
  const topups = topupsQuery.data ?? [];
  const expenses = expensesQuery.data ?? [];
  const custPay = receiptsQuery.data ?? [];
  const movements = movementsQuery.data ?? [];
  const refunds = refundsQuery.data ?? [];
  const events = useMemo(() => purchaseCashEvents(purchasesQuery.data ?? [], paymentsQuery.data ?? []).filter(e => e.vaultId === id),
    [purchasesQuery.data, paymentsQuery.data, id]);

  const inRange = (d: string) => (!from || d >= from) && (!to || d <= to);
  const descending = (a: string, b: string) => b.localeCompare(a);
  const fTop = topups.filter(t => inRange(t.topup_date)).sort((a,b)=>descending(a.topup_date,b.topup_date));
  const fPur = events.filter(p => inRange(p.date)).sort((a,b)=>descending(a.date,b.date));
  const fExp = expenses.filter(e => inRange(e.expense_date)).sort((a,b)=>descending(a.expense_date,b.expense_date));
  const fCP = custPay.filter(c => inRange(c.payment_date)).sort((a,b)=>descending(a.payment_date,b.payment_date));
  const fMovements = movements.filter(m => inRange(m.movement_date)).sort((a,b)=>descending(a.movement_date,b.movement_date));
  const activeMovementIn = fMovements.filter(m => !m.voided_at && m.destination_vault_user_id === id).reduce((s,m)=>s+Number(m.amount),0);
  const activeMovementOut = fMovements.filter(m => !m.voided_at && m.source_vault_user_id === id).reduce((s,m)=>s+Number(m.amount),0);
  const sumTop = fTop.reduce((s,t)=>s+Number(t.amount),0);
  const sumPur = fPur.reduce((s,p)=>s+p.amount,0);
  const sumExp = fExp.reduce((s,e)=>s+Number(e.amount),0);
  const sumCP = fCP.reduce((s,c)=>s+Number(c.amount),0);

  // Build a complete cash ledger before applying the date filter. The opening
  // for a filtered statement is the actual carried-forward book balance.
  const allLedger: {date:string;kind:string;ref:string;inflow:number;outflow:number}[] = [];
  for (const r of refunds) {
    if (r.adjustment_type !== "supplier_refund" && r.adjustment_type !== "customer_refund") continue;
    const incoming = r.adjustment_type === "supplier_refund";
    allLedger.push({date:String(r.created_at).slice(0,10),kind:incoming?"Supplier refund":"Customer refund",ref:r.reason??"-",inflow:incoming?Number(r.amount):0,outflow:incoming?0:Number(r.amount)});
  }
  topups.forEach(t=>allLedger.push({date:t.topup_date,kind:"Top-up",ref:t.note??"-",inflow:Number(t.amount),outflow:0}));
  custPay.forEach(c=>allLedger.push({date:c.payment_date,kind:"Restaurant Receipt",ref:c.restaurants?.name??c.note??"-",inflow:Number(c.amount),outflow:0}));
  events.forEach(p=>allLedger.push({date:p.date,kind:p.kind,ref:p.reference,inflow:0,outflow:p.amount}));
  expenses.forEach(e=>allLedger.push({date:e.expense_date,kind:e.type==="salary"?"Salary":"Expense",ref:e.type==="salary"?(e.employees?.name??"-"):(e.expense_categories?.name??e.description??"-"),inflow:0,outflow:Number(e.amount)}));
  movements.filter(m=>!m.voided_at).forEach(m=>{
    const incoming=m.destination_vault_user_id===id;
    allLedger.push({date:m.movement_date,kind:m.movement_type==="owner_distribution"?(incoming?"Owner Distribution Received":"Owner Distribution"):(incoming?"Internal Transfer In":"Internal Transfer Out"),ref:incoming?(m.source?.name??"-"):(m.destination?.name??"-"),inflow:incoming?Number(m.amount):0,outflow:incoming?0:Number(m.amount)});
  });
  const opening = Number(user?.opening_balance ?? 0) + (from ? allLedger.filter(r=>r.date<from).reduce((n,r)=>n+r.inflow-r.outflow,0) : 0);
  const ledger = allLedger.filter(r=>inRange(r.date)).sort((a,b)=>descending(a.date,b.date));
  const balance = opening + ledger.reduce((n,r)=>n+r.inflow-r.outflow,0);
  const sumSupplierRefunds = ledger.filter(r=>r.kind==="Supplier refund").reduce((n,r)=>n+r.inflow,0);
  const sumCustomerRefunds = ledger.filter(r=>r.kind==="Customer refund").reduce((n,r)=>n+r.outflow,0);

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
        { label: "Supplier Payments", value: formatCurrency(sumPur) },
        { label: "Supplier Refunds", value: formatCurrency(sumSupplierRefunds) },
        { label: "Customer Refunds", value: formatCurrency(sumCustomerRefunds) },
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

  if (queries.some(q => q.isPending)) return <Skeleton className="h-32"/>;
  if (queries.some(q => q.isError)) return <div className="py-12 text-center text-destructive">Could not load the complete vault ledger. Refresh and try again; partial balances are not displayed.</div>;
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
        <Card><CardContent className="pt-6"><p className="text-xs text-muted-foreground">Supplier Payments</p><p className="mt-1 text-lg font-bold text-destructive">{formatCurrency(sumPur)}</p></CardContent></Card>
        <Card><CardContent className="pt-6"><p className="text-xs text-muted-foreground">Expenses</p><p className="mt-1 text-lg font-bold text-destructive">{formatCurrency(sumExp)}</p></CardContent></Card>
        <Card><CardContent className="pt-6"><p className="text-xs text-muted-foreground">Balance</p><p className={`mt-1 text-lg font-bold ${balance < 0 ? "text-destructive" : "text-success"}`}>{formatCurrency(balance)}</p></CardContent></Card>
      </div>

      {(sumSupplierRefunds !== 0 || sumCustomerRefunds !== 0) && <p className="mb-4 text-sm text-muted-foreground">Supplier refunds: {formatCurrency(sumSupplierRefunds)} · Customer refunds: {formatCurrency(sumCustomerRefunds)}</p>}
      {fPur.some(p=>p.kind==="Legacy purchase amount") && <p className="mb-4 text-sm text-muted-foreground">Legacy amounts without reliable matching payment records use the purchase date as an estimate.</p>}
      <Tabs defaultValue="ledger">
        <TabsList>
          <TabsTrigger value="ledger">Ledger</TabsTrigger>
          <TabsTrigger value="purchases">Supplier Payments</TabsTrigger>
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
            {fPur.length === 0 ? <div className="py-10 text-center text-muted-foreground">No supplier payments in this period.</div> : (
              <Table>
                <TableHeader><TableRow><TableHead>Date</TableHead><TableHead>Reference</TableHead><TableHead>Type</TableHead><TableHead className="text-right">Paid from Vault</TableHead></TableRow></TableHeader>
                <TableBody>
                  {fPur.map(p => (
                    <TableRow key={p.id}>
                      <TableCell>{formatDate(p.date)}</TableCell>
                      <TableCell>{p.reference}</TableCell>
                      <TableCell>{p.kind}</TableCell>
                      <TableCell className="text-right font-medium">{formatCurrency(p.amount)}</TableCell>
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

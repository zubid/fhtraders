import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { fetchSupplierReturnAllocations, type SupplierReturnCredit } from "@/lib/supplier-credit";
import { formatCurrency, formatDate } from "@/lib/format";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export function SupplierReturnHistory({ returns, loading, error, purchaseId }: {
  returns?: SupplierReturnCredit[]; loading?: boolean; error?: unknown; purchaseId?: string;
}) {
  const rows = [...(returns ?? [])].sort((a,b)=>b.return_date.localeCompare(a.return_date)||b.created_at.localeCompare(a.created_at));
  const creditIds=rows.map(r=>r.id).sort();
  const allocations=useQuery({
    queryKey:["supplier-return-allocations",creditIds],
    queryFn:()=>fetchSupplierReturnAllocations(creditIds),
    enabled:creditIds.length>0 && !loading && !error,
  });
  if(error) return <p className="text-sm text-destructive">Unable to load return history. Refresh before relying on balances.</p>;
  if(loading) return <p className="text-sm text-muted-foreground">Loading return history…</p>;
  if(!rows.length) return <p className="text-sm text-muted-foreground">No supplier returns recorded.</p>;

  const totals=rows.reduce((s,r)=>({value:s.value+Number(r.return_value),refund:s.refund+Number(r.cash_refund),applied:s.applied+Number(r.applied_amount),available:s.available+Number(r.credit_amount)-Number(r.applied_amount)}),{value:0,refund:0,applied:0,available:0});
  return <div className="space-y-4">
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {[
        ["Returned value",totals.value],["Cash refunded",totals.refund],
        ["Credit applied",totals.applied],["Credit still available",Math.max(0,totals.available)],
      ].map(([label,amount])=><div key={String(label)} className="rounded-md border p-3"><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 font-semibold">{formatCurrency(Number(amount))}</p></div>)}
    </div>
    <p className="text-sm text-muted-foreground">Returns are separate credit notes. Original invoice quantities and actual cash payments are preserved.</p>
    <div className="overflow-x-auto">
      <Table>
        <TableHeader><TableRow>
          <TableHead>Date / purchase</TableHead><TableHead>Returned product</TableHead>
          <TableHead className="text-right">Quantity / unit price</TableHead><TableHead className="text-right">Return value</TableHead>
          <TableHead className="text-right">Cash refund</TableHead><TableHead>Supplier credit / allocation</TableHead><TableHead>Reason</TableHead>
        </TableRow></TableHeader>
        <TableBody>{rows.map(r=>{
          const applied=(allocations.data??[]).filter(a=>a.credit_id===r.id);
          const difference=Number(r.applied_amount)-applied.reduce((s,a)=>s+Number(a.amount),0);
          return <TableRow key={r.id}>
            <TableCell><div className="whitespace-nowrap">{formatDate(r.return_date)}</div>{purchaseId===r.purchase_id?<span className="text-xs text-muted-foreground">{r.purchases?.reference_no??"Original invoice"}</span>:<Link to="/purchases/edit/$id" params={{id:r.purchase_id}} className="text-xs text-primary hover:underline">{r.purchases?.reference_no??"Original invoice"}</Link>}</TableCell>
            <TableCell className="font-medium">{r.products?.name??"Product"}</TableCell>
            <TableCell className="text-right"><div>{Number(r.quantity).toLocaleString("en-PK")} {r.products?.unit??""}</div><div className="text-xs text-muted-foreground">{formatCurrency(Number(r.unit_price))} per unit</div></TableCell>
            <TableCell className="text-right font-medium">{formatCurrency(Number(r.return_value))}</TableCell>
            <TableCell className="text-right">{formatCurrency(Number(r.cash_refund))}</TableCell>
            <TableCell className="min-w-48">
              <div className="font-medium text-success">{formatCurrency(Number(r.credit_amount))} credit</div>
              {allocations.isError?<p className="text-xs text-destructive">Could not load applied invoices.</p>:allocations.isLoading?<p className="text-xs text-muted-foreground">Loading allocations…</p>:<>
                {applied.map(a=><div key={a.id} className="mt-1 flex flex-wrap gap-x-2 text-xs"><Link className="text-primary hover:underline" to="/purchases/edit/$id" params={{id:a.purchase_id}}>{a.purchases?.reference_no??"Invoice"}</Link><span>{formatCurrency(Number(a.amount))}</span><span className="text-muted-foreground">{formatDate(a.created_at.slice(0,10))}</span></div>)}
                {Math.abs(difference)>0.009&&<p className="text-xs text-destructive">Allocation history differs from recorded applied credit. Refresh or review.</p>}
              </>}
              <div className="mt-1 text-xs text-muted-foreground">Available {formatCurrency(Math.max(0,Number(r.credit_amount)-Number(r.applied_amount)))}</div>
            </TableCell>
            <TableCell className="min-w-40 whitespace-normal text-xs text-muted-foreground">{r.reason}</TableCell>
          </TableRow>;
        })}</TableBody>
      </Table>
    </div>
  </div>;
}

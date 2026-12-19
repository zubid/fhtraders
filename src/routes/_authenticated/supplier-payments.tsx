import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { PageHeader } from "@/components/app/PageHeader";
import { PaySupplierDialog } from "@/components/app/PaySupplierDialog";
import { useAuth } from "@/hooks/useAuth";
import { formatCurrency, formatDate } from "@/lib/format";
import { supplierNetBalances, fetchSupplierReturnCredits, METHOD_LABELS } from "@/lib/supplier-credit";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
export const Route = createFileRoute("/_authenticated/supplier-payments")({component: SupplierPayments});
async function allRows(table:string, fields:string) {
  const rows:any[]=[];
  for(let offset=0;;offset+=500){
    const {data,error}=await (supabase.from(table as any) as any).select(fields).order("id").range(offset,offset+499);
    if(error) throw error;
    rows.push(...(data??[])); if((data??[]).length<500) return rows;
  }
}
function SupplierPayments(){
  const {isAdmin}=useAuth();
  const [supplier,setSupplier]=useState("");
  const [vault,setVault]=useState("");
  const [method,setMethod]=useState("");
  const [from,setFrom]=useState("");
  const [to,setTo]=useState("");
  const [payFor,setPayFor]=useState<any>(null);
  const [expanded,setExpanded]=useState("");
  const q=useQuery({queryKey:["supplier-payment-transactions"],enabled:isAdmin,queryFn:async()=> {
    const [payments,suppliers,purchases,vaults,credits]=await Promise.all([
      allRows("supplier_payments","*, purchases(reference_no)"),allRows("suppliers","id,name"),allRows("purchases","*"),allRows("vault_users","id,name"),fetchSupplierReturnCredits()
    ]);return {payments,suppliers,purchases,vaults,credits};
  }});
  if(!isAdmin)return <p>Admin access required.</p>;
  const {payments=[],suppliers=[],purchases=[],vaults=[],credits=[]}=q.data??{};
  const groups=new Map<string,any[]>();
  for(const p of payments){const key=p.payment_transaction_id??p.id;groups.set(key,[...(groups.get(key)??[]),p]);}
  const rows=[...groups.entries()].map(([id,parts])=>({id,parts,p:parts[0],amount:parts.reduce((s,p)=>s+Number(p.amount),0)})).filter(({p})=>(!supplier||p.supplier_id===supplier)&&(!vault||p.vault_user_id===vault)&&(!method||p.method===method)&&(!from||p.payment_date>=from)&&(!to||p.payment_date<=to)).sort((a,b)=>b.p.payment_date.localeCompare(a.p.payment_date)||b.p.created_at.localeCompare(a.p.created_at));
  const name=(list:any[],id:string)=>list.find(x=>x.id===id)?.name??"Unknown";
  const net=supplierNetBalances(purchases,credits); const balances=suppliers.map(s=>({...s,balance:net.get(s.id)??0})).filter(s=>Math.abs(s.balance)>0.001);
  const select=(label:string,value:string,set:(v:string)=>void,options:any[])=> <label className="text-sm">{label}<select className="block rounded-md border bg-background p-2" value={value} onChange={e=>set(e.target.value)}><option value="">All</option>{options.map(o=><option key={o.id} value={o.id}>{o.name}</option>)}</select></label>;
  return <div><PageHeader title="Supplier Payments" description="Track original supplier payments and invoice allocations"/>
  {q.isError&&<p className="text-destructive">Unable to load payments: {String(q.error)}</p>}
  {q.isLoading&&<p>Loading payment history…</p>}
  <div className="mb-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">{[["Total Paid",formatCurrency(rows.reduce((s,r)=>s+r.amount,0))],["Cash Paid",formatCurrency(rows.filter(r=>r.p.method==="cash").reduce((s,r)=>s+r.amount,0))],["Outstanding Payables",formatCurrency(balances.reduce((s,r)=>s+Math.max(0,r.balance),0))],["History Entries",rows.length]].map(([label,value])=><Card key={label}><CardContent className="pt-6"><p className="text-sm text-muted-foreground">{label}</p><p className="text-2xl font-bold">{value}</p></CardContent></Card>)}</div>
  <div className="grid gap-4 lg:grid-cols-3"><Card><CardHeader><CardTitle>Outstanding Balances</CardTitle></CardHeader><CardContent className="space-y-2">{balances.map(s=><div key={s.id} className="flex flex-wrap items-center justify-between gap-2 border-b py-2"><Link to="/suppliers/$id" params={{id:s.id}}>{s.name}</Link><span>{s.balance<0?`Credit ${formatCurrency(-s.balance)}`:formatCurrency(s.balance)}</span>{s.balance>0.001&&<Button size="sm" onClick={()=>setPayFor(s)}>Pay</Button>}</div>)}</CardContent></Card>
  <Card className="lg:col-span-2"><CardHeader><CardTitle>Payment History</CardTitle></CardHeader><CardContent><div className="flex flex-wrap items-end gap-3 mb-4">{select("Supplier",supplier,setSupplier,suppliers)}{select("Vault",vault,setVault,vaults)}{select("Method",method,setMethod,Object.entries(METHOD_LABELS).map(([id,name])=>({id,name})))}<label>From<Input type="date" value={from} onChange={e=>setFrom(e.target.value)}/></label><label>To<Input type="date" value={to} onChange={e=>setTo(e.target.value)}/></label><Button variant="outline" onClick={()=>{setSupplier("");setVault("");setMethod("");setFrom("");setTo("");}}>Clear Filters</Button></div>
  <p className="mb-3 text-sm text-muted-foreground">Historical allocations without a transaction ID are shown separately; original payment totals cannot be inferred reliably.</p>
  <div className="overflow-x-auto"><Table><TableHeader><TableRow>{["Date","Supplier","Method","Paid From Vault","Note","Amount","Details"].map(h=><TableHead key={h}>{h}</TableHead>)}</TableRow></TableHeader><TableBody>{rows.map(r=><TableRow key={r.id}><TableCell>{formatDate(r.p.payment_date)}</TableCell><TableCell>{name(suppliers,r.p.supplier_id)}</TableCell><TableCell>{r.p.method}</TableCell><TableCell>{name(vaults,r.p.vault_user_id)}</TableCell><TableCell>{r.p.note??"—"}</TableCell><TableCell>{formatCurrency(r.amount)}</TableCell><TableCell><Button variant="outline" size="sm" onClick={()=>setExpanded(expanded===r.id?"":r.id)}>{r.p.payment_transaction_id?"Allocations":"Legacy allocation"}</Button>{expanded===r.id&&r.parts.map(p=><p key={p.id} className="text-xs">{p.purchases?.reference_no??"Unlinked"}: {formatCurrency(p.amount)}</p>)}</TableCell></TableRow>)}</TableBody></Table></div></CardContent></Card></div>
  {payFor&&<PaySupplierDialog open onOpenChange={v=>!v&&setPayFor(null)} supplierId={payFor.id} supplierName={payFor.name} onSuccess={()=>void q.refetch()}/>}</div>;
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchAllPages } from "./pagination.ts";
import { purchaseCashEvents, vaultTotals, type CashPurchase, type CashSupplierPayment } from "./vault-accounting.ts";

const p = (id: string, amount_paid: number, vault_user_id: string | null = "main"): CashPurchase =>
  ({id, amount_paid, vault_user_id, purchase_date:"2026-12-26"});
const sp = (id: string, purchase_id: string | null, amount: number, vault_user_id: string | null = "main", payment_date = "2026-12-29"): CashSupplierPayment =>
  ({id, purchase_id, amount, vault_user_id, payment_date});
const total = (events: ReturnType<typeof purchaseCashEvents>, vaultId = "main") =>
  events.filter(e => e.vaultId === vaultId).reduce((sum,e)=>sum+e.amount,0);
const empty = {topups: [], receipts: [], expenses: [], movements: [], refunds: []};

test("fetch all purchases and supplier allocations past 1,000 rows", async () => {
  const amounts = [50380,88220,88110,28000,3700,121999.50,41400];
  const purchases = [...Array.from({length:1000},(_,i)=>p("old-"+i,0)),
    ...amounts.map((n,i)=>p("affected-"+i,n)), ...Array.from({length:17},(_,i)=>p("extra-"+i,0))];
  const payments = [...Array.from({length:1206},(_,i)=>sp("old-pay-"+i,null,0)),
    ...amounts.map((n,i)=>sp("affected-pay-"+i,"affected-"+i,n))];
  const load = <T,>(rows:T[]) => fetchAllPages<T>(async (from,to)=>({data:rows.slice(from,to+1),error:null}));
  const [completePurchases,completePayments] = await Promise.all([load(purchases),load(payments)]);
  assert.equal(completePurchases.length,1024);
  assert.equal(completePayments.length,1213);
  const incomplete = purchaseCashEvents(purchases.slice(0,1000),payments.slice(0,1000));
  const complete = purchaseCashEvents(completePurchases,completePayments);
  assert.equal(total(complete)-total(incomplete),421809.50);
  assert.equal(total(complete.filter(e=>e.date==="2026-12-29")),421809.50);
  assert.equal(Number((366494.40 - total(complete)).toFixed(2)),-55315.10);
});
test("pagination reads exact page boundary and rejects partial data", async () => {
  let calls = 0;
  const rows = await fetchAllPages<number>(async (from,to)=>{calls++;return {data:Array.from({length:1000},(_,i)=>i).slice(from,to+1),error:null}});
  assert.equal(rows.length,1000); assert.equal(calls,3);
  await assert.rejects(fetchAllPages<number>(async from=>from===0?{data:Array(500).fill(1),error:null}:{data:null,error:new Error("request failed")}),/request failed/);
});
test("older invoice paid later uses payment day and never double-deducts",()=>{
  const events = purchaseCashEvents([p("a",100)], [sp("one","a",40,"main","2026-12-28"),sp("two","a",60)]);
  assert.equal(total(events),100);
  assert.equal(total(events.filter(e=>e.date==="2026-12-29")),60);
  assert.equal(total(events.filter(e=>e.date==="2026-12-26")),0);
});
test("split payments are allocated to actual vault; unmatched historic amounts retain existing attribution",()=>{
  const events = purchaseCashEvents([p("split",100),p("old",150),p("over",20)], [
    sp("s1","split",40),sp("s2","split",60,"other"),sp("linked","old",100),
    sp("unlinked",null,150),sp("overpay","over",30)]);
  assert.equal(total(events),210); assert.equal(total(events,"other"),60);
  assert.equal(events.find(e=>e.purchaseId==="old" && e.kind==="Legacy purchase amount")?.amount,50);
  assert.equal(events.find(e=>e.purchaseId==="over")?.kind,"Legacy purchase amount");
  assert.ok(!events.some(e=>e.id==="unlinked"));
});
test("cash summary accounts for both refund directions and excludes voided transfers",()=>{
  const events = purchaseCashEvents([p("a",100)],[sp("pay","a",100)]);
  const totals = vaultTotals("main",{...empty,purchaseEvents:events,
    topups:[{vault_user_id:"main",amount:40}],
    receipts:[{vault_user_id:"main",amount:200}],
    expenses:[{vault_user_id:"main",amount:10}],
    movements:[{destination_vault_user_id:"main",amount:15},{source_vault_user_id:"main",amount:8},{source_vault_user_id:"main",amount:1000,voided_at:"x"}],
    refunds:[{vault_user_id:"main",adjustment_type:"supplier_refund",amount:20},{vault_user_id:"main",adjustment_type:"customer_refund",amount:5}]});
  assert.equal(totals.net,152);
});

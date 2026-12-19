import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSupplierLedger, supplierStatementPeriod } from "./supplier-ledger.ts";
const purchase={id:"bill",reference_no:"PUR-test",purchase_date:"2026-10-03",grand_total:1000,amount_paid:1000};
const payment={id:"pay",purchase_id:"bill",payment_date:"2026-10-03",amount:1000};
const returned={id:"return",purchase_id:"bill",return_date:"2026-12-19",return_value:200,cash_refund:0,credit_amount:200,applied_amount:0};
test("paid invoice and no cash refund produce a supplier credit, not a fake payment",()=>{
 const ledger=buildSupplierLedger([purchase],[payment],[returned]);
 assert.equal(ledger.totalPayments,1000);assert.equal(ledger.totalPurchases,1000);
 assert.equal(ledger.expectedBalance,-200);assert.equal(ledger.balance,-200);assert.equal(ledger.discrepancy,0);
 assert.equal(supplierStatementPeriod(ledger.rows,"2026-12-19","2026-12-19").returns,200);
});
test("credit applied to a future invoice is counted once",()=>{
 const ledger=buildSupplierLedger([purchase,{id:"future",grand_total:300,amount_paid:100,supplier_credit_applied:200,purchase_date:"2026-12-20"}],[payment,{id:"pay2",purchase_id:"future",amount:100,payment_date:"2026-12-20"}],[{...returned,applied_amount:200}]);
 assert.equal(ledger.balance,0);assert.equal(ledger.expectedBalance,0);assert.equal(ledger.discrepancy,0);assert.equal(ledger.totalPayments,1100);
});
test("cash refund reduces credit without rewriting previous payment",()=>{
 const ledger=buildSupplierLedger([purchase],[payment],[{...returned,cash_refund:50,credit_amount:150}]);
 assert.equal(ledger.balance,-150);assert.equal(ledger.totalPayments,1000);assert.equal(ledger.totalRefunds,50);assert.equal(ledger.discrepancy,0);
});
test("unpaid return reduces supplier payable",()=>{
 const ledger=buildSupplierLedger([{...purchase,amount_paid:0}],[],[returned]);
 assert.equal(ledger.balance,800);assert.equal(ledger.discrepancy,0);
});

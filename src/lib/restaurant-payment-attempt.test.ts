import { test } from "node:test";
import assert from "node:assert/strict";
import {beginRestaurantPaymentAttempt,finishRestaurantPaymentAttempt,getPendingRestaurantPayment,isDefinitePaymentRejection} from "./restaurant-payment-attempt.ts";

const input={restaurantId:"restaurant",amount:100,method:"cash",date:"2026-12-19",note:"receipt",vaultUserId:"vault"};
function store(){
 const rows=new Map<string,string>();
 return {getItem:(k:string)=>rows.get(k)??null,setItem:(k:string,v:string)=>{rows.set(k,v);},removeItem:(k:string)=>{rows.delete(k);}};
}
test("uncertain retry retains original transaction ID and restores receipt details",()=>{
 const s=store();assert.equal(beginRestaurantPaymentAttempt(input,s,()=>"attempt-1"),"attempt-1");
 assert.equal(beginRestaurantPaymentAttempt({...input,note:" receipt "},s,()=>"attempt-2"),"attempt-1");
 assert.deepEqual(getPendingRestaurantPayment(input.restaurantId,s),{...input,saleId:undefined});
});
test("cannot replace an unconfirmed receipt with a different amount or vault",()=>{
 const s=store();beginRestaurantPaymentAttempt(input,s,()=>"attempt-1");
 assert.throws(()=>beginRestaurantPaymentAttempt({...input,amount:200},s,()=>"attempt-2"),/previous payment/);
 assert.throws(()=>beginRestaurantPaymentAttempt({...input,vaultUserId:"other"},s,()=>"attempt-2"),/previous payment/);
});
test("confirmed operation clears exactly that attempt; later receipt uses a new ID",()=>{
 const s=store();beginRestaurantPaymentAttempt(input,s,()=>"attempt-1");
 finishRestaurantPaymentAttempt(input,"other",s);
 assert.equal(beginRestaurantPaymentAttempt(input,s,()=>"attempt-2"),"attempt-1");
 finishRestaurantPaymentAttempt(input,"attempt-1",s);
 assert.equal(getPendingRestaurantPayment(input.restaurantId,s),null);
 assert.equal(beginRestaurantPaymentAttempt(input,s,()=>"attempt-2"),"attempt-2");
});
test("a definite database rejection can be cleared but conflicts and transport ambiguity cannot",()=>{
 assert.equal(isDefinitePaymentRejection({code:"P0001"}),true);
 assert.equal(isDefinitePaymentRejection({code:"23503"}),true);
 assert.equal(isDefinitePaymentRejection({code:"23505"}),false);
 assert.equal(isDefinitePaymentRejection({code:"",message:"TypeError: Failed to fetch"}),false);
 assert.equal(isDefinitePaymentRejection(new Error("Server did not return a payment confirmation")),false);
});

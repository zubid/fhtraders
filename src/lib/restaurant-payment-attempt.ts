export type RestaurantPaymentInput = {
  restaurantId: string; amount: number; method: string; date: string;
  note?: string; saleId?: string; vaultUserId: string;
};
type Attempt = { id: string; fingerprint: string };
type AttemptStorage = Pick<Storage,"getItem"|"setItem"|"removeItem">;
const fallback = new Map<string,string>();
// The same tab keeps its pending attempt through refreshes. Fall back to memory
// if the browser disables storage. Successful and rejected attempts are removed.
function browserStorage():AttemptStorage {
  return {
    getItem(key) { try { return typeof sessionStorage!=="undefined"?sessionStorage.getItem(key)??fallback.get(key)??null:fallback.get(key)??null; } catch { return fallback.get(key)??null; } },
    setItem(key,value) { fallback.set(key,value); try { if(typeof sessionStorage!=="undefined") sessionStorage.setItem(key,value); } catch { /* memory fallback */ } },
    removeItem(key) { fallback.delete(key); try { if(typeof sessionStorage!=="undefined") sessionStorage.removeItem(key); } catch { /* memory fallback */ } },
  };
}
const keyFor=(x:RestaurantPaymentInput)=>"fhtraders:web-restaurant-payment:"+x.restaurantId;
const fingerprintFor=(x:RestaurantPaymentInput)=>JSON.stringify([x.restaurantId,Number(x.amount),x.method,x.date,x.note?.trim()||"",x.saleId??null,x.vaultUserId]);
function read(storage:AttemptStorage,key:string):Attempt|null {
  const raw=storage.getItem(key);
  if(!raw) return null;
  const x:unknown=JSON.parse(raw);
  if(!x||typeof x!=="object"||!("id" in x)||!("fingerprint" in x)||typeof x.id!=="string"||typeof x.fingerprint!=="string")
    throw new Error("A pending payment could not be read. Check Payment History before recording another receipt.");
  return {id:x.id,fingerprint:x.fingerprint};
}
export function beginRestaurantPaymentAttempt(x:RestaurantPaymentInput,storage:AttemptStorage=browserStorage(),newId=()=>crypto.randomUUID()):string {
  const key=keyFor(x),fingerprint=fingerprintFor(x),pending=read(storage,key);
  if(pending) {
    if(pending.fingerprint!==fingerprint)
      throw new Error("A previous payment for this restaurant has not been confirmed. Retry the original amount, date, method, note and vault before recording a different payment.");
    return pending.id;
  }
  const id=newId();storage.setItem(key,JSON.stringify({id,fingerprint}));return id;
}
export function getPendingRestaurantPayment(restaurantId:string,storage:AttemptStorage=browserStorage()):RestaurantPaymentInput|null {
  const pending=read(storage,"fhtraders:web-restaurant-payment:"+restaurantId);
  if(!pending) return null;
  const fields:unknown=JSON.parse(pending.fingerprint);
  if(!Array.isArray(fields)||fields.length!==7||fields[0]!==restaurantId) throw new Error("Pending receipt details could not be read. Check Payment History.");
  return {restaurantId,amount:Number(fields[1]),method:String(fields[2]),date:String(fields[3]),note:String(fields[4]),saleId:fields[5]===null?undefined:String(fields[5]),vaultUserId:String(fields[6])};
}
export function finishRestaurantPaymentAttempt(x:RestaurantPaymentInput,id:string,storage:AttemptStorage=browserStorage()) {
  const key=keyFor(x),pending=read(storage,key);
  if(pending?.id===id)storage.removeItem(key);
}
export function isDefinitePaymentRejection(error:unknown):boolean {
  if(!error||typeof error!=="object"||!("code" in error)||typeof error.code!=="string")return false;
  const code=error.code;
  // These rejections happen before execution or roll back the SQL transaction.
  // A uniqueness conflict, timeout, transport or unknown response is uncertain.
  if(["PGRST202","PGRST203","PGRST301","PGRST302"].includes(code))return true;
  return /^(P0001|220[0-9A-Z]{2}|23(?!505)[0-9A-Z]{3}|42501|42883)$/.test(code);
}

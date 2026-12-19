import { useEffect, useMemo, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { getPendingRestaurantPayment } from "@/lib/restaurant-payment-attempt";
import { isDesktop } from "@/lib/desktop-pos";
import { createDesktopRestaurantPayment, getDesktopPaymentData } from "@/lib/desktop-payments";
import { recordPayment, saleBalance, PAYMENT_METHODS, METHOD_LABELS, fetchRestaurantReceiptRows, fetchAllPages, netReceived } from "@/lib/credit";
import { formatCurrency, formatDate } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogDescription,
} from "@/components/ui/dialog";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";

export function ReceivePaymentDialog({
  open,
  onOpenChange,
  restaurantId,
  restaurantName,
  presetSaleId,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  restaurantId: string;
  restaurantName?: string;
  presetSaleId?: string;
}) {
  const qc = useQueryClient();
  const desktop = isDesktop();
  const [amount, setAmount] = useState<number>(0);
  const [method, setMethod] = useState<string>("cash");
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [note, setNote] = useState("");
  const [target, setTarget] = useState<string>("fifo");
  const [vaultUserId, setVaultUserId] = useState<string>("");

  const { data: sales, isLoading: salesLoading, isError: salesError } = useQuery<any[]>({
    queryKey: ["unpaid-sales", restaurantId],
    enabled: open && !!restaurantId,
    queryFn: async () => {
      if (desktop) return ((await getDesktopPaymentData())?.sales ?? []).filter((s:any)=>s.restaurant_id===restaurantId && !s.is_voided).map((s:any)=>({...s,payment_status:Number(s.amount_received)>=Number(s.grand_total)?"paid":Number(s.amount_received)>0?"partial":"unpaid"}));
      return fetchAllPages<any>((from, to) => supabase
        .from("sales")
        .select("id, invoice_no, grand_total, amount_received, sale_date, payment_status")
        .eq("restaurant_id", restaurantId)
        .eq("is_voided", false)
        .order("sale_date", { ascending: true }).order("id").range(from, to));
    },
  });
  const { data: vaultUsers } = useQuery({
    queryKey: ["vault_users_active"],
    enabled: open,
    queryFn: async () => desktop ? (await getDesktopPaymentData())?.vaults ?? [] :
      ((await (supabase.from("vault_users" as any) as any).select("id,name").eq("is_active", true).eq("vault_type", "business_cash").order("name")).data ?? []) as any[],
  });

  const { data: receipts, isLoading: receiptsLoading, isError: receiptsError } = useQuery({
    queryKey: ["restaurant-payments-ledger", restaurantId],
    enabled: open && !!restaurantId && !desktop,
    queryFn: () => fetchRestaurantReceiptRows(restaurantId),
  });
  const balanceUnavailable = salesLoading || salesError || (!desktop && (receiptsLoading || receiptsError));
  const outstanding = useMemo(
    () => Math.max(0, (sales ?? []).reduce((s, x) => s + Number(x.grand_total), 0) -
      (desktop ? (sales ?? []).reduce((s,x) => s + Number(x.amount_received), 0) : netReceived(receipts ?? []))),
    [sales, receipts, desktop],
  );
  const unpaidSales = useMemo(
    () => (sales ?? []).filter((s) => saleBalance(s) > 0),
    [sales],
  );

  useEffect(() => {
    if (open) {
      if(!desktop){
        try {
          const pending=getPendingRestaurantPayment(restaurantId);
          if(pending){
            setTarget(pending.saleId??"fifo"); setAmount(pending.amount);setMethod(pending.method);
            setDate(pending.date);setNote(pending.note??"");setVaultUserId(pending.vaultUserId);
            return;
          }
        } catch(e){ toast.error(e instanceof Error?e.message:"Could not read pending payment"); }
      }
      setTarget(presetSaleId ?? "fifo");
      setAmount(0);
      setMethod("cash");
      setNote("");
      setDate(new Date().toISOString().slice(0, 10));
      const rotator = (vaultUsers ?? []).find((v: any) => v.name.trim().toLowerCase() === "profit or rotator vault");
      setVaultUserId(rotator?.id ?? "");
    }
  }, [open, presetSaleId, restaurantId, desktop]);

  // A vault refresh must not reset the entered payment details.
  useEffect(() => {
    if (!open || vaultUserId) return;
    const rotator=(vaultUsers??[]).find((v:any)=>v.name.trim().toLowerCase()==="profit or rotator vault");
    if(rotator) setVaultUserId(rotator.id);
  },[open,vaultUserId,vaultUsers]);

  const save = useMutation({
    retry: false,
    mutationFn: async () => {
      if (balanceUnavailable) throw new Error("Load the complete account balance before recording a payment.");
      if (!vaultUserId) throw new Error("Received By Vault is required");
      if (desktop) await createDesktopRestaurantPayment({restaurant_id:restaurantId,amount,method,payment_date:date,note,sale_id:target==="fifo"?null:target,vault_user_id:vaultUserId}); else await recordPayment({restaurantId,amount,method,date,note,saleId:target==="fifo"?undefined:target,vaultUserId});
    },
    onSuccess: () => {
      qc.invalidateQueries();
      toast.success(desktop ? "Payment saved locally · sync queued" : "Payment recorded");
      onOpenChange(false);
    },
    onError: (e: Error) => { qc.invalidateQueries(); toast.error(e.message, {duration: 12000}); },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Receive Payment</DialogTitle>
          <DialogDescription>
            {restaurantName ? `${restaurantName} · ` : ""}Outstanding {balanceUnavailable ? "Unavailable" : formatCurrency(outstanding)}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label>Apply to</Label>
            <Select value={target} onValueChange={setTarget}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="fifo">Oldest outstanding (FIFO)</SelectItem>
                {target!=="fifo"&&!unpaidSales.some(s=>s.id===target)&&<SelectItem value={target}>Selected invoice (confirm pending receipt)</SelectItem>}
                {unpaidSales.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.invoice_no} · {formatDate(s.sale_date)} · due {formatCurrency(saleBalance(s))}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-2">
              <Label>Amount</Label>
              <Input type="number" min="0" step="0.01" value={amount}
                onChange={(e) => setAmount(+e.target.value)} />
            </div>
            <div className="space-y-2">
              <Label>Method</Label>
              <Select value={method} onValueChange={setMethod}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {PAYMENT_METHODS.map((m) => (
                    <SelectItem key={m} value={m}>{METHOD_LABELS[m]}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="space-y-2">
            <Label>Date</Label>
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </div>
          <div className="space-y-2">
            <Label>Note</Label>
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional" />
          </div>
          <div className="space-y-2">
            <Label>Received By (Vault User)</Label>
            <Select value={vaultUserId} onValueChange={setVaultUserId}>
              <SelectTrigger><SelectValue placeholder="Select a Business Cash Vault" /></SelectTrigger>
              <SelectContent>
                {(vaultUsers ?? []).map((v: any) => <SelectItem key={v.id} value={v.id}>{v.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          {!balanceUnavailable && outstanding > 0 && (
            <Button type="button" variant="outline" size="sm"
              onClick={() => setAmount(Number(outstanding.toFixed(2)))}>
              Pay full outstanding ({formatCurrency(outstanding)})
            </Button>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={() => save.mutate()} disabled={balanceUnavailable || save.isPending || amount <= 0 || !vaultUserId}>
            {save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Record Payment
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

# Supplier return credits

Apply the 19 December supplier return credit SQL migration in the production database SQL editor. This creates an explicit return credit ledger and applies it to supplier invoices without rewriting cash payments or original purchase totals. Existing legacy supplier returns require reconciliation; installation aborts rather than guessing their historical effects. Existing overpaid invoices are not automatically used as credits.

- Cash actually received = 0: the full return value is credited to the supplier and no vault entry is created.
- Actual cash refund: only the amount received is booked to the selected vault; the remainder is supplier credit.
- Credit is applied to the returned invoice if it has an unpaid balance, then other unpaid invoices FIFO; unused credit remains available and is automatically applied to future completed purchases. Cash payment validation subtracts applied credit.
- Supplier statement shows return and actual refund separately. Original cash payments remain unchanged.
- Supplier credit returns require a live connection. Desktop purchase/payment snapshots include the applied credit after updating the desktop application and refreshing the cloud snapshot. Pending offline purchases/payments are still validated by the server when synced.

The migration makes no automatic changes to existing live purchase, payment, supplier, or stock amounts. Apply before using supplier returns. The ledger regression test is runnable with Node's TypeScript support.

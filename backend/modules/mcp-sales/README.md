# MCP sales and work tracking

`salesMcp` contributes 16 tools to the shared MCP registry. The existing operation service handles confirmation, business and user binding, audit receipts and replay. All local records use the connected business for lookup and mutation. The sales migration adds tables without changing existing payment records.

| Owner workflow                       | Tools                                                                                               |
| ------------------------------------ | --------------------------------------------------------------------------------------------------- |
| Follow an inquiry                    | `list_leads`, `prepare_lead_creation`, `prepare_lead_update`                                        |
| Assign and finish work               | `list_tasks`, `prepare_task_creation`, `prepare_task_update`                                        |
| Check and link a deposit             | `get_payment_status`, `prepare_payment_linkage`, plus the existing payment link and recording tools |
| Record an estimate and its outcome   | `list_quotes`, `prepare_quote`                                                                      |
| Record a sale and allocate a deposit | `prepare_invoice`, `list_invoices`, `get_receivables`                                               |
| Reconcile sales records              | `get_cash_summary`, `list_accounting_sync_issues`, `prepare_accounting_export`                      |

Leads can start from a verified inbound message, a website inquiry or an owner-entered inquiry. Another prepare or commit for the same inbound message or `website_inquiry_id` returns the existing lead. A website lead retains its source and submitted campaign identifier. Active leads also deduplicate by conversation. Leads can be filtered by source, customer, stage, assignee and follow-up time. Tasks can link customers, conversations, bookings, leads or calls. A call has at most one task per business. Owners and managers see business tasks and can assign other users. Members see tasks they created or received. Updates use the record version returned by the list tool.

`prepare_quote` saves drafts and records manually confirmed outcomes. Its line amounts and taxes are provided in minor units and calculated on the server. `prepare_invoice` records either an accepted quote or explicitly entered terms. An accepted quote can create one invoice. An existing invoice accepts new explicit payment IDs through `prepare_invoice` with its version. Payment matches are business-scoped, currency-checked and payer-checked. Each payment belongs to at most one invoice. These tools store records and send no documents to customers.

Use the payment ID returned after creating a payment link or recording a payment to preview `prepare_payment_linkage` with the corresponding `booking_id`, `lead_id` or both. Approval stores that context. The payment remains governed by its original ledger and provider. `get_payment_status` returns the explicit context where the connection has access. Customer activity uses explicit payment and invoice associations.

Receivables are calculated from issued invoices and their linked payment records. Pending requests and refunds do not count toward collections. Totals cover all matching open invoices and use separate currency buckets. Each page contains only balances that are still open. `get_payment_status` reports the ledger status as stored. The current payment service collapses failed, cancelled and expired provider requests into `FAILED`. These tools cannot recover failure reasons the ledger did not retain.

Accounting supports local reports and owner-confirmed CSV exports to the current MCP client. The export tools show the requested date window and number of rows before returning CSV content. This module has no external accounting sync, purchase ledger, bank balance or provider refund capability.

Run `bun test backend/modules/mcp-sales/sales.test.ts` from the repository root. The tests use the production Prisma adapter with an in-memory SQLite database and the relevant migrations.

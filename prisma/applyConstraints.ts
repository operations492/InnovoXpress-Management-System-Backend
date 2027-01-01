import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Pool } from 'pg';
import { env } from '../src/config/env.js';

// Order matters — constraints.sql revokes privileges across the whole public
// schema, so anything that grants or defines policy must run after it.
// positions.sql calls public.is_ops_user(), which map.sql creates, so it must
// follow it.
//
// pod.sql is last and depends on nothing. It is the odd one out: plain columns
// rather than constraints, carried here because `prisma db push` cannot be run
// against this database at all. See the header of that file.
const SQL_FILES = [
  // New enum values. Alone and first: a value cannot be used in the transaction
  // that adds it, and constraints.sql uses two of them.
  'orderStatuses.sql',
  // The ORDER kind of chat, for the same reason: chat.sql names it.
  'orderChatType.sql',
  'constraints.sql',
  'chat.sql',
  'map.sql',
  'positions.sql',
  'routes.sql',
  'pod.sql',
  'push.sql',
  'avatar.sql',
  'invoices.sql',
  'consignmentServices.sql',
  'invoiceSends.sql',

  'financeGuards.sql',
  'fsaBoundaries.sql', 'billableDistance.sql', 'driverAppPassword.sql', 'clientCcEmails.sql', 'invoiceBillTo.sql', 'ratingV2.sql', 'ratingV3.sql', 'quotes.sql',
  // After quotes.sql: invoice_lines."pickedQuoteId" references public.quotes.
  'invoiceLineChoices.sql',
  // Drops consignments."customerName". Opt-in (see OPT_IN below), so no
  // routine run of this applier can drop a column a still-deployed old build reads.
  'removeWalkIn.sql',
  // Drops the GPS trail (driver_locations + its prune job). Opt-in (see OPT_IN
  // below): run only once the backend that no longer writes the trail is live.
  'dropDriverLocations.sql',
  // Shared rate cards: moves rate_cards."clientId" into rate_card_clients, adds
  // the Generic card and the revision triggers. Needs btree_gist from
  // financeGuards.sql and the invoice_lines table from invoices.sql.
  'sharedRateCards.sql',
  // Per-customer e-signature positions + order_document_signatures."signerName".
  // Needs clients and order_document_signatures (db:push) and the
  // OrderDocumentKind enum.
  'clientSignatureTemplates.sql',
  // Operator alerts (Phase 1). Needs is_ops_user() from map.sql; additive only.
  'alerts.sql',
  // Discount % on the total (after tax) for quotes and invoices; additive only.
  'discounts.sql',
  // Route dispatch: when a planned route was sent to the driver; additive, nullable.
  'routeDispatch.sql',
  // Saved route line, last-calculation totals and the sent stop order; additive, nullable.
  'routeLine.sql',
  // Ops Log: append-only internal notes per order; needs map_broadcast_task_items() from map.sql; additive only.
  'consignmentNotes.sql',
  // Route Run: proof scanCode / scanMethod / batchId and routes.sentLine; additive, nullable.
  'routeRun.sql',
  // Proof history: supersededAt on proofs and document signatures, and "one
  // current proof per stop" in place of "one proof per stop".
  'proofHistory.sql',
  // Several numbered routes per driver: drops "one live route per driver", closes
  // finished routes and numbers the rest. Needs sentAt from routeDispatch.sql and
  // COMPLETED from orderStatuses.sql.
  'multiRoute.sql',
  // Orders written in blocks: consignments."importKey", and one change signal per
  // statement on consignments and items. After map.sql, whose old triggers it drops.
  'bulkOrders.sql',
  // Dashboard: indexes over delivered and failed rows, and each person's saved
  // card layout; additive only.
  'dashboard.sql',
  // In-house drivers, and which logins still have the default password. Two flags;
  // additive only.
  'inHouseDrivers.sql',
  // Driver shifts billed by the hour: customer_shifts, its history, invoice_shift_lines,
  // and two columns on clients. Needs btree_gist (financeGuards.sql) and alerts.sql's
  // topic; additive only. The backend that reads it must come after it.
  'customerShifts.sql',
  // One-time: gives orders with an old customer cancellation the CANCELLED
  // status. Opt-in (see OPT_IN below): an older backend cannot read that status.
  'backfillCancelled.sql',
  // One-time: empties the readable copies of driver passwords. Opt-in (see
  // OPT_IN below): an older backend keeps writing new ones.
  'clearDriverPasswords.sql',
];

/**
 * Files that run only when their flag is on the command line. Every db:* script
 * calls this applier, so a destructive file in the default list would run the
 * next time anyone re-applies an unrelated feature file. `npm run db:removeWalkIn`
 * passes the flag — run it only once the backend that no longer uses the column
 * is live. After that deploy, the entry can move back into the default list.
 */
const OPT_IN: Record<string, string> = {
  'removeWalkIn.sql': '--remove-walk-in',
  'dropDriverLocations.sql': '--drop-trail',
  'backfillCancelled.sql': '--backfill-cancelled',
  'clearDriverPasswords.sql': '--clear-driver-passwords',
};

/**
 * Applies the SQL files in prisma/sql, in order.
 *
 * Uses `pg` directly rather than shelling out to psql, which is not installed on
 * a typical Windows dev machine. The SQL is idempotent, so re-running is safe.
 */
async function main() {
  const pool = new Pool({ connectionString: env.DIRECT_URL ?? env.DATABASE_URL });

  try {
    for (const name of SQL_FILES) {
      const flag = OPT_IN[name];
      if (flag && !process.argv.includes(flag)) {
        console.log(`– skipped prisma/sql/${name} (opt-in: pass ${flag})`);
        continue;
      }
      const file = path.join('prisma', 'sql', name);
      const sql = await readFile(file, 'utf8');

      console.log(`… applying ${file}`);
      await pool.query(sql);
      console.log(`✓ applied ${file}`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error('Failed to apply constraints:', e);
  process.exit(1);
});

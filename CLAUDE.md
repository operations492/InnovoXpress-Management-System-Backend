# CLAUDE.md — Innovo Xpress TMS backend

> This file is the orientation. It is written for an AI agent that has to work on the backend without
> having seen it before. Read it top to bottom once; after that, **`backend/README.md`** is the exhaustive
> reference (every endpoint, every request and response shape, every rule, every file).
>
> Both files describe the code as it is on disk today. When code and doc disagree, the code wins — fix the
> doc in the same change.

---

## 1. What this is

An order-management system for **Innovo Xpress**, a courier company. It follows one **consignment** (a
job: collect from a sender, deliver to a receiver) from a dispatcher logging it to a driver proving it was
delivered with a photo and a signature.

- **Clients** are the companies whose parcels are moved. Three are seeded: **Daraz, Apple Express, TCS**.
  Every order belongs to exactly one client, and the client's short code prefixes the order number.
- **Drivers** are the couriers. About eight in the seed. Each has a phone login.
- **Geography is Canadian.** Addresses are Canadian (two-letter province, `A1A 1A1` postcodes), weights are
  in pounds, dimensions in inches, and every seed places orders in the Greater Toronto Area. Some people
  and client names in the seed are Pakistani, which is where the product started; nothing in the code
  depends on that any more.

**Two callers share one API, and that shapes most design decisions:**

- **The dispatcher console** (`frontend/innovo-frontend`) — operators and admins who see and act on every
  order.
- **The driver app** (`frontend/test_react_mob_app`) — a driver on a phone who may see and touch **only
  their own jobs**.

---

## 2. What is built

Everything below is real and shipped. Nothing here is a plan.

| Area | What exists |
|---|---|
| Orders | Create, list, read, edit (while not yet moving), change client, change service level, keyed item editing |
| Assignment | Assign, swap, unassign (`ASSIGNED` only), bulk assign and bulk unassign (`POST /unassign-bulk`) with partial success; off-shift drivers refused; the previous driver gets a `task-removed` push (grouped per driver in bulk) and the order auto-drops from their planned route |
| Lifecycle | Eight states, forward only; the two "goods changed hands" states reachable only by uploading proof |
| Proof of delivery | Photo + signature per leg, magic-byte checked, in private Supabase Storage, idempotent retries, admin replace |
| Release letter | Optional document per order (PDF or image), uploaded by operators, readable by the assigned driver on a signed link |
| POD coordinates | Every proof keeps the driver's live position and its device fix time, snapshotted at capture — the phone sends nothing new |
| Printing | 4x6 labels, one per piece with its own Code 128; a two-up A4 docket, each copy barcoded, with the pickup and delivery proof (signature, name, time) printed at fixed spots once captured; and a POD report gated on `DELIVERED`. Three separate PDFs, rebuilt per request |
| Drivers | Own tab: roster CRUD, live load, clock on/off with shift window, photo + ID card (no nightly auto clock-off) |
| GPS | Batched pings; one live position row per driver, one write per batch; no movement history (the trail was removed) |
| Dispatch map | One `/pins` call feeding map + sidebar + counts; driver roster with colours; Realtime invalidations |
| Routing | Nearest drivers by drive time (Google Routes, straight-line fallback), road line driver → pickup |
| Planned routes | One active plan per driver; sequence and line saved, reads never call Google (`POST /:id/recalculate` redraws); reorder with optimistic locking; optimise preview; ordered one-way (no End → local NN + 2-opt picks the last stop, then one Google call with `fixedEnd`), toll-free and traffic-aware; drop pins within 15 m merge into one stop and > 25 merged stops is a 400 before any Google call; remove one stop; Draft → **Sent** (`POST /:id/send`, again to **Resend** after changes) with driver pushes; driver reads the last-sent order from `GET /api/routes/me`; unassigned or swapped orders auto-drop. Console **Assign & route** bulk-assigns, then routes |
| Chat | Direct messages and spaces, attachments, keyset paging, read markers, per-user Realtime inbox, rate limit |
| Users | Admin-only staff accounts on Supabase Auth. A driver and their app login are created together from the Drivers page (`POST /api/users/drivers`) with a generated email (`{code}@DRIVER_LOGIN_DOMAIN`) and password; the password is kept AES-GCM sealed (`users.appPasswordEnc`, `utils/secretBox.ts`) so admins can read it back or generate a new one |
| Service levels | Admin-managed list ("5 Ton Truck", "Expedite" …) referenced by orders |
| Clients | Admin-only list (reads included) with a stored address, under Finance → Clients in the console (the console no longer prefills an order’s sender from it); operators may only search by phone and quick-create a customer from the quote window or the consignment form (generated code, no reserved name). **No walk-in**: every order and quote belongs to an existing, active customer (`clientId` required, 400 otherwise) |
| Rate cards | Admin-only, like zone lists and invoices (§5). Shared price books: a card links to any number of customers (`rate_card_clients`), **one active card per customer per date**; a card may have no customers or no zone list yet; one seeded **Generic** card prices any job the customer's own card cannot; a `revision` bumped on every price change lets an invoice line say `cardChanged`; per-job rate terms (free km, $/km, free min, $/min) typed on invoice lines |
| Quotes | Estimates from the customer's rate card, else the Generic card (Quick quote, order Quoted price tab, read-only tab in the order view); overrides need a reason; versions, locked from `EN_ROUTE_TO_PICKUP`; an invoice prices a quoted job from the quote; admin-only card/quoted switch per price row; immutable `price_log`; Finance → Quotes reports (admin-only; quoting itself is operator+) |
| Discounts | One discount % (0–100, 2 dp) off the **total, after tax**, never a single row (`utils/discount.ts`). On a quote: operator-set with a reason, in `price_log`, locks with the quote. On an invoice: admin-only `PATCH { discountPct }` until approved; `grandTotal` is the amount payable. A quote's discount is not carried into the invoice |
| Operator alerts (Phase 1) | Needs a driver, Driver hasn't started, Late for pickup / delivery, Driver location not received; 30 s sweep in the API process; claim / snooze / dismiss-with-reason; `ops:alerts` invalidations; alert events in Task History |
| Ops Log | Signed, timestamped, append-only internal notes per order (Note, Customer contact, Exception, Cancellation) at `/api/consignments/:id/notes`, operator+ only (drivers 403); resolve / withdraw ("Reinstate") / retract with a reason, nothing else; a standing customer cancellation refuses assignment (409 `CANCELLATION_ON_FILE`) and is skipped by the alerts sweep, without changing the status; list rows carry an `opsLog` summary and filter by `opsFlag` |
| Route run | A driver works a Sent route from the app: bulk manual steps (`POST /api/consignments/status-bulk`, no role gate, a driver only for their own orders, partial success); load scan of our piece label / docket / the External ID / an item Reference (`utils/scanMatch.ts`, typed codes recorded `KEYED`); **one** signature + photo picks up every scanned order (`POST /api/consignments/pickup-batch`, `Idempotency-Key` required — each order still gets its own proof row and its own files, `batchId` shared); scan-to-deliver sends `scanCode` / `scanMethod` with the ordinary capture (409 `SCAN_MISMATCH`); `GET /api/consignments/labels.pdf?ids=` prints a route's labels in sequence; `/routes/me` gains the frozen `line`, `progress.pickedUp`, and per stop `pickupMode`, `sender`, `pieces`, `clientReference`, `itemCodes`. README §4.18 |
| Excel import | Many orders from one spreadsheet: `POST /api/consignments/import` (operator+, `{ rows }` strict, 1–`MAX_IMPORT_ROWS` = 200), each row an ordinary create body validated one by one with `createConsignmentSchema` (a bad row never 400s the batch) and run sequentially through the ordinary `createConsignment` (order numbers follow row order; a duplicate External ID later in the file is caught); partial success like bulk assign (`created[]` / `failed[]` by 0-based row `index`, nothing rolls back); billable distance measured afterwards one order at a time (`opts.measureDistance: false`, then `refreshBillableDistances`). The console reads the file (SheetJS), auto-matches columns (`importFields.ts`) and geocodes each address with TomTom one at a time — still no server-side geocoding; an unpinned row is still created. README §4.19 |
| Reference | One call that fills every console dropdown |

Not built, on purpose: no `CANCELLED` or `FAILED` status, no order delete, no COD or fee columns on an order (pricing lives in rate cards, quotes and invoices),
no server-side geocoding, no push notifications. The frontend's finance pages are on the real API.

Printing grew out of a spike and is now real: `src/modules/documents/` serves
`GET /api/consignments/:id/label.pdf` and `.../docket.pdf` with `pdfkit` and `bwip-js`. The original
`scripts/pdfSpike.ts` survives only because it writes straight to a file with no server running.

---

## 3. Stack and runtime dependencies

**Backend**: Node 22 · TypeScript (ES modules, `"type": "module"`) · Express 5 · Prisma 7 with the
`@prisma/adapter-pg` driver adapter (there is no `url` in `schema.prisma`; the connection comes from
`prisma.config.ts` and `src/config/env.ts`) · Zod 4 · `jose` for token verification · `multer` for
uploads · `@supabase/supabase-js` for Storage and the Auth admin API · Vitest + Supertest.

**Supabase is used as four things**: Postgres, Storage (four private buckets, `pod`, `driver-docs`,
`order-docs` and
`chat-attachments`), Auth (issues every token; this API only verifies), and Realtime (broadcast from
database triggers). It is **not** used as PostgREST and **not** used for row-level authorization of
application data — that lives in Express.

**Google Routes** is the routing engine, reached with `GOOGLE_ROUTES_API_KEY`. It replaced self-hosted
OSRM, so there is no local server and no map extract to maintain — and, unlike OSRM, it is **traffic
aware**, which is why `meta.trafficAware` is now true. When it is unreachable, throttled, or the day's
`GOOGLE_ROUTES_DAILY_BUDGET` is spent, every routing feature **degrades and says so** rather than
failing, except creating a planned route, which returns 503 because there is no honest order to save.

**It is metered, and that changes two things.** Every call is billed, and billed again per field
requested via `X-Goog-FieldMask` — so `routing.google.ts` asks for the narrowest field set per question,
caches answers behind a TTL (geometry for an hour, the driver matrix for a minute), shares in-flight
duplicate requests, and refuses to spend past a daily call budget. It also moves at most
`GOOGLE_ROUTES_MAX_WAYPOINTS` (**25**) intermediate stops where OSRM managed 100, so a planned route now
caps at 25 drops rather than 95.

**No migrations directory.** Schema changes are `npm run db:push` (Prisma) followed by
`npm run db:constraints`, which applies the hand-written SQL in `prisma/sql/` in a fixed order. See §7.

---

## 4. The lifecycle — read this before touching status code

```
UNASSIGNED ──assign──► ASSIGNED ──manual──► EN_ROUTE_TO_PICKUP ──manual──► AT_PICKUP
                                                                              │ PROOF
                                                                              ▼
DELIVERED ◄──PROOF── AT_DELIVERY ◄──manual── EN_ROUTE_TO_DELIVERY ◄──manual── PICKED_UP
```

Eight states, forward only. `src/constants/statusFlow.ts` is the single definition: every edge declares
**which mechanism** may traverse it — `ASSIGNMENT` (attach or detach a driver), `MANUAL` (the four
travelling/arrived steps), or `POD` (uploading proof).

- `PATCH /api/consignments/:id/status` accepts only the four manual targets. The Zod schema rejects
  `PICKED_UP` and `DELIVERED` outright, and the service checks the gate again.
- **Arrival geofence.** A **driver** may set `AT_PICKUP` / `AT_DELIVERY` only when their
  `driver_positions` fix is newer than `POSITION_LIVE_SECONDS` and within `ARRIVAL_RADIUS_M` (100 m, a constant in `utils/geo.ts` — not configurable,
  + up to 100 m of fix accuracy, never over 500 m) of the sender / receiver pin; otherwise **422**
  `ARRIVAL_TOO_FAR` / `ARRIVAL_NO_FIX` / `ARRIVAL_NO_PIN` (checked after the 409 transition gate).
  Operators and admins are never fenced — dispatch is the backup — and the tracking-event note
  records either `Arrived 120 m from pickup (±15 m GPS)` or `Marked by dispatch — driver was … away`.
  The pure rule is `arrivalVerdict` in `src/utils/geo.ts`.
- `PICKED_UP` and `DELIVERED` happen only inside the proof-upload transaction, so the status and the
  stored proof can never disagree.
- An order is **editable** only while `UNASSIGNED` or `ASSIGNED`. Once it has physically moved it is
  operational history and `PUT` returns 409.
- A database CHECK enforces `driverId IS NULL` **if and only if** `status = 'UNASSIGNED'`. "Assigned with
  no driver" and "unassigned with a driver" are unrepresentable.

---

## 5. Authorization — three distinct layers

Confusing these is the usual source of security bugs here.

1. **`authenticate`** (`src/middleware/auth.ts`) — is the token genuine? Supabase Auth issues every token
   (ES256). This backend verifies the signature locally with `jose` against the project's JWKS
   (`{SUPABASE_URL}/auth/v1/.well-known/jwks.json`), checks issuer and audience, then loads our
   `public.users` profile row and caches it for **30 seconds**. `req.user` is `{ id, email, role, active,
   driverId }`. A JWKS fetch failure is a **503**, not a 401, so an outage is not mistaken for a bad token.
   **Driver app version gate:** with `MIN_DRIVER_APP_VERSION` set, a **driver** whose `X-App-Version` is
   missing or older is refused here with **426 `UPGRADE_REQUIRED`** on every endpoint; operators and admins
   are never checked (`utils/appVersion.ts`, README §8). Raise it only after the new build is live in both stores.
2. **`requireMinRole`** (`src/middleware/rbac.ts`) — what kind of caller? Ranked `driver 0 < operator 1
   < admin 2`. `requireDriver` additionally demands a linked `driverId`.
3. **`allowOperatorOrAssignedDriver`** (`src/middleware/ownership.ts`) — is this record yours? Operators
   pass through; a driver must be the assigned driver. Returns **403 for both "not yours" and "does not
   exist"**, so a driver cannot probe which order ids are real. Chat has the same idea in
   `requireConversationMember`: membership, not role, and 403 for both cases, with no admin bypass.

**Finance is admin-only, enforced by the server.** Every route under `/api/rate-cards`,
`/api/zone-lists`, `/api/invoices` (incl. `/settings`) and `/api/quote-reports` sits behind one
file-wide `router.use(authenticate, requireMinRole('admin'))` per router; an operator gets 403.
`GET /api/clients` and `GET /api/clients/:id` are admin too (client writes always were), with only
`GET /api/clients/search` and `POST /api/clients/quick` left operator for the Quick quote and the
consignment form. `/api/users` was already admin. Operators keep `/api/quotes` and
`/api/consignments/:id/quotes` (overrides with reasons, every change in quote versions and the immutable
`price_log`), all of `/api/consignments/*` incl. `/services/:clientId` and `/distance`, `/api/reference`,
GET reads of `/api/service-levels`, `/api/freight-items` and `/api/additional-services`, and drivers,
chat, map and routes. Server-side quoting calls the rate-card / zone / pricing services in-process, so
locking those HTTP routes does not affect it. The console hides Finance (now incl. Clients, at
`/finance/clients`; `/clients` redirects) and Users from non-admins, and `AdminOnlyRoute` shows a "Not
available" card to anyone who types one of those URLs — presentation only.

### The `role` claim is not our role
Supabase's top-level `role` claim is always `anon` / `authenticated` / `service_role`. It is the
**Postgres role used for RLS**. Our role lives in `app_metadata.role`, mirrored from `users.role` by
the users service, and the middleware reads it from our profile row, never from the token.

### Identity model
`auth.users` (GoTrue) owns credentials; never write to it directly, only through the Supabase admin API
in `users.service`. `public.users` is a **profile** keyed by the same uuid holding `role`, `active` and
`driverId`. A driver row can have at most one login (`users.driverId` is unique).

### The driver lifecycle — three separate states
- `active` — employment, admin-set. Deactivating also clocks the driver off.
- `onShift` — clocked in, driver-set from the phone. `shiftStartedAt` / `shiftEndedAt` are the window of
  the current or last shift; `shiftEndedAt` is null exactly while a shift is open. There is **no** nightly
  auto clock-off (removed on purpose): a shift ends only when the driver clocks off or is deactivated.
- Having a login — admin-set, once.

**Assignment refuses an off-shift driver with a 409** (`assignDriver`, bulk assign, route creation). The
console greying them out is presentation; the service is the enforcement. **Removing a driver means
deactivating**: `DELETE /api/users/drivers/:id` is a 409 once they have any consignment or proof.

---

## 6. Backend architecture

**Modular monolith.** One process, one database, feature modules with real boundaries.

```
routes → controller → service → repository → Prisma
```

- **No service imports `prisma`.** Every database call goes through a repository. Verify with
  `grep -r "config/prisma" backend/src/modules/*/*.service.ts` — it must print nothing.
- Routes wire middleware; controllers only read the request and send the response; services hold every
  rule; repositories hold every query.

**Modules** (`src/modules/`): `alerts · auth · chat · clients · consignmentNotes · consignments · drivers · locations · map
· pod · quotes · reference · documents · routes · routing · serviceLevels · users`.

- **`routing`** owns the Google Routes client (`routing.google.ts`) and nothing else talks to the provider except
  `routes`, which imports that client. Its two endpoints live under `/api/consignments/:id/...` because the
  question is about an order.
- **`routes`** owns planned runs at `/api/routes`.
- **`pod`** is mounted under `/api/consignments/:id/pod` with `mergeParams`.
- **`locations`** has no routes file; its handlers are mounted by `drivers.routes.ts`.
- **`quotes`** has three routers: `/api/quotes`, `/api/quote-reports`, and `/api/consignments/:id/quotes`
  (mounted **before** `/api/consignments`). `quote.engine.ts` is pure and is the one formula for both a
  quote and an invoice line priced from one, so `invoices` / `pricing.service` import it, and
  `quotes.calculate` imports the card path (`zones.service`, `rateCards.service`, `routing.google`,
  `pricing.service`) rather than copying it.
- **`consignmentNotes`** (the Ops Log) is mounted at `/api/consignments/:id/notes` with `mergeParams`,
  **before** `/api/consignments`, operator+ on every route. `consignmentNotes.rules.ts` is pure (standing
  cancellation, open action, `can.*`, DTOs). The consignments module reads `consignment_notes` through
  its own repository (`findStandingCancellation`, `findOpsLogRows`) rather than importing the module.
- **`alerts`** reads consignments, `driver_positions`, `tracking_events` and — only to skip orders with a
  standing cancellation — `consignment_notes` through its own repository (read-only) and writes only
  its three tables. `alerts.rules.ts` and `alerts.evaluate.ts` are pure;
  `alerts.checker.ts` is the 30 s sweep, **started from `server.ts` only** so importing the app in a
  test never starts a timer. No existing service calls into it.

Cross-module imports that exist and are tolerated: `locations.service → drivers.repository`,
`routes.service → routing.google`, `users.service → map.service` (for `nextColorIndex`), `consignments.distance → routing.google` (an
order's billable distance is measured once, when it is logged),
`documents.service → pod.storage` (the POD report embeds proof files; a second Supabase download
helper aimed at the same bucket would be worse), `consignments.repository` has its own
`findDriverById`, `signatureTemplates.service → orderDocs.storage` (template samples live in the order-docs
bucket), `orderDocs.service → signatureTemplates.service` (`fieldsFor` / `templateSummary`: where a
customer's signature boxes go on a signed copy). Do not add more.
helper aimed at the same bucket would be worse), `consignments.service → routes.service`
(`dropStopsForOrders`, so an unassigned or swapped order leaves its old driver's plan),
`consignments.repository` has its own `findDriverById`. Do not add more.

**Request pipeline** (`src/app.ts`): CORS allowlist from `CORS_ORIGINS` (open in test) → JSON body limit
1 MB → `GET /health` (runs `SELECT 1`) → the nine routers → `notFound` → `errorHandler`. Every error leaves
as `{ error: { code, message, details? } }`. Zod failures are 400 with `fieldErrors`; multer size limits
are 413; Prisma unique violations are 409, missing rows 404, FK failures 400; anything unknown is 500 and
logged.

**All Zod request bodies are `.strict()`** — an unknown key is a 400, by design. Server-owned fields
(`orderNo`, `status`) are therefore rejected rather than silently ignored.

---

## 7. Data rules everything depends on

- **One business time zone.** `BUSINESS_TIME_ZONE` (default `America/Toronto`, `Asia/Karachi` for
  Pakistan) is the only zone any rule reads time in: after hours, the date in an order number, printed
  times, invoice day ranges, rate-card validity. `src/utils/businessTime.ts` holds the helpers; never
  call `getHours()`/`getDate()`/`setHours()` on a moment, because the server's own zone is UTC on
  Render. `/api/auth/me` returns `timeZone` and both apps show and accept times in it. Calendar-day
  values (card dates, invoice/due dates) are midnight UTC and are read with `dayOf`, never zoned.
- **Billable distance is stored on the order.** `consignments.billableDistanceM` (metres, Google
  Routes, avoid tolls, pickup pin → delivery pin) is measured once, without blocking, right after an
  order is logged, and nulled + re-measured only when a pin moves. Invoice pricing reads it; only an
  order with none (engine down at logging time) is looked up live, and then stored. Column added by
  `prisma/sql/billableDistance.sql`.
- **A rate card is shared, not owned.** `rate_cards` has no `clientId`; `rate_card_clients` links a
  card to any number of customers (code inserts `{ rateCardId, clientId }`; a trigger copies the card's
  dates and active flag onto the link). The rule is **one active card per customer per date** — an
  EXCLUDE constraint backstops a friendly 409 from the service. `POST`/`DELETE /api/rate-cards/:id/clients`.
  A card may have no customers and no zone list (it then matches nothing).
- **The Generic card** (`isGeneric`, exactly one, seeded by SQL; can't be deleted or given customers,
  can be edited or deactivated). Card resolution is the same in quotes, invoices and the consignment
  form: the customer's active linked card in force (newest `validFrom` first); if there is none, or it
  has no zone list, or the drop postcode is in none of its zones, or it has no rate for the level →
  Generic, matched the same way, priced as an ordinary card. Generic failing too → exactly the old
  outcome. `INVALID_POSTCODE` and missing data never fall back. Rating notes name the job's customer,
  never the card's.
- **Card revision.** Triggers bump `rate_cards.revision` on any change that could move a price (rates,
  services, levy/zone list/dates/active/currency, the zone list's zones and postal rules). Invoice lines
  store `cardRevision` and per-side terms (`card*` / `quoted*` free km, $/km, $/min) on insert and every
  reprice; the DTO adds `rateCard`, `cardChanged` and `rateTerms`, and the line edit takes
  `rateTerms` to recompute the Distance and Waiting rows. README §6 Rating / Invoicing.
- **A route rate is service level + delivery zone only.** `route_rates` is unique on `(rateCardId,
  serviceLevelId, toZoneId)`; the pickup zone does not price. Freight items stay on orders, paperwork
  and the rate-card editor for reference but never change a price or take part in the lookup.
- **Additional services are added per service level inside a card.** `rate_card_services` is unique on
  `(rateCardId, serviceLevelId, additionalServiceId)`; a ticked service not added to the level charges
  its standard `defaultRate`; priced nowhere → 0 with a warning. `PUT /:id/services` replaces a level's
  whole list. There is no card-wide list.
- **After-hours times are the after-hours range, not working hours** (`weekdayFrom/To`,
  `weekendFrom/To`, `weekendAllDay`). A range may cross midnight; its start minute is after hours, its
  end minute is not (22:00–08:00 charges 22:00, not 08:00). Standard times are on the After Hour Charge
  service; a level's After Hour Charge row on a card may carry its own (`ratingV3.sql`), replacing them
  as a whole. **No card-wide times.** With a rate card (or Generic standing in), after hours is charged
  **only** on levels that added the After Hour Charge; with no card, an automatic line at the standard
  times and price.
  Charged once if `pickupAfter` **or** `deliverBefore` falls after hours.
- **Waiting is pickup + delivery combined**, free minutes taken off once per job (60 + 40 = 100, 50
  free → 50 charged). A stop's wait runs from the newest "arrived" event to that stop's proof
  (`pickedUpAt` / `deliveredAt` as fallback) — `waitsOf` in `pricing.service.ts`.
  `invoice_lines.waitMinutes` is the combined figure, `freeWaitMinutes` the allowance. There is no
  wait basis any more.
- **Quotes are estimates and never touch the card.** A quote prices a job from the customer's rate card,
  else the Generic card (card match → `MATCHED`, or `NO_MATCH` with `NO_CARD` / `CARD_NOT_IN_FORCE` / `INVALID_POSTCODE` /
  `POSTCODE_NOT_IN_ZONE` / `NO_RATE_FOR_LEVEL`, then typed values). **Waiting is never in its total** —
  only its terms. Every value that differs from the card needs a reason (≥ 3 chars); the rate card and
  catalogue are never modified. Saves recalculate and 409 on a stale `calcHash`; each save is a new
  version (`ref` `Q-000123`, one `isCurrent`), and an order's quotes lock from `EN_ROUTE_TO_PICKUP`.
  **An invoice prices a quoted job** from the quote's final values with the **actual** km and waits;
  services not quoted → card/standard price; After Hour only if quoted; a quote for another client or
  service level → rate card with a warning. Switching a row between card and quoted price is
  **admin-only**. `price_log` is append-only by trigger (no UPDATE/DELETE/TRUNCATE). Full rules:
  README §4.16.
- **A discount comes off the total, after tax — never off a row** (a business decision). One %
  (0–100, 2 dp), one helper for both: `applyDiscount(totalBefore, pct)` in `src/utils/discount.ts`.
  **Quotes:** optional `discountPct` on calculate / quick-save / order-save; above 0 it needs a reason
  (key `discount`, ≥ 3 chars), lands in the changes and `price_log`, never touches the card side, and
  locks with the quote; `quotes.total` is discounted and `calcHash` includes it only when > 0.
  **Invoices** ignore a quote's discount (a "Quoted with x% discount" note only) and carry their own,
  admin-only, via `PATCH /api/invoices/:id { discountPct }`, refused once `APPROVED`; `refreshTotals`
  re-applies it on every line change and `grandTotal` is the amount payable. README §4.16.
- **Order numbers** are `{CLIENTCODE}-{YYYYMMDD}-{0001}`, allocated by one atomic upsert on
  `order_counters` **before and outside** the insert transaction. Holding that lock for a whole
  transaction made concurrent creates queue and time out. A failed insert burns a number; gaps are fine.
- **Client references** (`clientReference`) are the client's own tracking id, unique **within** a client.
- **Items** carry `barcode` (shown as "Reference"), `description`, `qty`, `weightLb` (the **whole line**
  in pounds, as typed, never multiplied by qty), and `lengthIn` / `widthIn` / `heightIn`. **Cubic is
  derived on every read** (L×W×H cubic inches ÷ 61,023.744, four decimals) and never stored. There is no
  package type. Editing items is a **keyed diff**: an item with an id is updated, without an id is created,
  and any existing id not in the list is deleted. An id from another order is a 400.
- **Service levels** are a table, not an enum, so admins add levels without a deploy. Orders reference a
  row by id and the API returns `serviceLevel: { id, name } | null`. A level in use cannot be deleted
  (FK Restrict and a 409 saying to deactivate it); retired levels leave the dropdown but old orders keep
  their history.
- **Addresses are snapshots** on the consignment, not references, so editing a client's address never
  rewrites dispatched history. Coordinates are captured by the console's TomTom picker and are nullable.
  **No address text is validated** beyond length: the coordinate is what the system routes on.
- **Live position, no history.** `driver_positions` holds one row per driver, overwritten forever, and is
  what "where is the driver now" reads. `POST /api/drivers/me/locations` upserts it once per batch and
  still answers `{ accepted, position }` with `accepted` always 0, so installed apps keep working. The
  GPS trail (`driver_locations`, `GET /:id/trail`, `LOCATION_RETENTION_DAYS`, `HISTORY_MIN_MOVE_M`,
  the prune job) was removed as unused: where a driver went can no longer be replayed. (Answering
  "where now" from that history once made liveness depend on movement — a parked courier vanished.)
  `reset_driver_shifts()` takes its last fix from `driver_positions`, and the POD coordinate snapshot
  is copied from the same live row, so neither lost anything.
- **A planned route is a plan.** It records an intended visiting order and gates nothing. **The line
  is saved and reads never call Google** (`routes.calculatedVersion` / `calculatedAt` / `plannedLine`,
  `routeLine.sql`): only create, `POST /:id/recalculate { version }` (409 stale, 503 engine down) and a
  reorder with `recalculate: true` (the optimise Apply) draw it. Once `version` moves past
  `calculatedVersion` — a reorder, a × remove, an auto-drop — the read shows straight segments,
  `accurate: false` and the last calculated km/time. **The computer suggests, the operator decides**:
  optimise is a preview until the operator saves the order. **Auto-drop**: after any unassign or driver
  swap, `routes.service.dropStopsForOrders` takes the stop off the old driver's ACTIVE route (renumber,
  `version` +1, SUPERSEDED if empty; no push, no Google call, never throws).
  A route is a **Draft** until sent (`routes.sentAt` / `sentById` / `sentVersion`, `routeDispatch.sql`;
  old routes read as Draft). **Resending is manual**: reorders and removals push nothing; `POST /:id/send`
  stores the `sentStops` snapshot and pushes `route-assigned` the first time, `route-updated` on a
  resend. The driver reads only the last sent order via `GET /api/routes/me` (`requireDriver`, mounted
  before the operator gate; no Google call because the phone polls it): the snapshot minus orders no
  longer assigned to them, renumbered, `version = sentVersion`. Sending still enforces no order on the
  server.
- **Realtime is an invalidation, never data.** `dispatch:tasks` carries `{ id, op }` only. Realtime caches
  channel authorization for the life of a socket, so nothing worth stealing may ever ride a shared topic.
  The one exception is `dispatch:drivers`, which carries the full position because a refetch per ping
  would be slower than polling; it never carries anything about a consignment. Chat uses per-user topics
  `chat:<userId>:inbox` for exactly this reason. Broadcast is best-effort (`realtime.send` swallows
  failures), so every client keeps a slow poll underneath.
- **Proof upload is storage first, then one transaction** (compare-and-swap the status, insert the proof
  row, write the tracking event). Never reorder: row-first would allow `DELIVERED` with no proof file.

- **Alerts are conditions, not messages.** One open alert per situation (partial unique index on
  `alerts."dedupKey"` where not resolved); the key includes the deadline and driver, so editing an
  order's times or reassigning it is a new situation. Silence is measured on **server receive time**
  (`driver_positions.updatedAt`), never the phone's `recordedAt`. There is **no age cut-off**: an
  order stuck for days alerts (an abandoned one is silenced by dismissing it with a reason, since
  there is no CANCELLED status, or by a standing cancellation in the Ops Log, which the sweep skips).
  `ops:alerts` carries `{id, op}` only.
  The alert tables have no FKs to consignments/drivers on purpose: seed and test cleanup clear those.
- **The Ops Log is append-only and never changes a status** (`consignment_notes`, README §4.17). A
  BEFORE UPDATE trigger allows only filling a close-out group (resolved / withdrawn / retracted) from
  all-null to all-set; the FK cascades on delete only because seed and test cleanup delete orders. A
  **standing cancellation** (CANCELLATION, not withdrawn, not retracted; one per order by a partial
  unique index) makes `commitAssignment` refuse every assign — single, swap, bulk `failed[]` — with
  409 `CANCELLATION_ON_FILE`; unassign stays allowed, and withdrawing it ("Reinstate") lifts the
  guard. Drivers get 403 on every notes route; `GET /api/consignments/:id` never carries notes.
- **A route run changes no rule, only how many orders one tap reaches** (README §4.18).
  `status-bulk` and `pickup-batch` call the ordinary `changeStatus` / `captureProof` once per order and
  report `failed[]` rather than rolling back — never one transaction across orders. A batch pickup is N
  proof rows, each with its own copy of the files, sharing a `batchId` derived from the
  `Idempotency-Key`; waiting is still billed per order, and the sequence still gates nothing. A scan
  matches the order number, a piece label `{orderNo}-NNN` (`pieceCount` / `pieceCode` now live in
  `utils/scanMatch.ts`), the `clientReference` or an item `barcode` — **a client's own barcode only
  matches if it was saved as the External ID or an item Reference**. A driver naming an order that is
  missing or not theirs gets `FORBIDDEN` with `orderNo: null` for both, so ids cannot be probed.

---

## 8. Things that will bite you

- **`npm test` wipes the database it runs against and deletes Supabase Auth accounts.** The helpers
  create real logins at `@test.innovoxpress.local`. This is a shared team database. Point tests at a
  scratch project (`.env.test`) before running the whole suite; run single files with care.
- **`npm run seed` is destructive.** It truncates every operational table, empties the `pod` bucket,
  deletes every auth user, then rebuilds: 3 clients (each with a default pickup address), 13 service levels, 8 drivers with logins (6 on
  shift, 2 off with a closed shift from yesterday), 1 admin from `SEED_ADMIN_*`, 9 GTA consignments in
  `UNASSIGNED`/`ASSIGNED` only (seeding later states would create delivered orders with no proof).
  The Generic rate card cannot be deleted, so the seed clears every card's prices instead and the
  Generic card and its zone list survive. Anything that **TRUNCATEs** `rate_cards` does remove it (row
  triggers do not fire on TRUNCATE) — re-run `npm run db:constraints` to seed it again.
- **The one-card-per-customer EXCLUDE fails as SQLSTATE `23P01`**, which arrives through
  `@prisma/adapter-pg` as a `DriverAdapterError` (`cause.originalCode`) or a P2010 with
  `meta.driverAdapterError` — not as P2002. The service pre-checks so admins normally see the friendly
  409; the error handler is the backstop.
- **Two additive seeds** for load and demo testing, each removable with `--clean` and safe to re-run:
  `prisma/seedGta.ts` (200 unassigned deliveries around Mississauga, `GTA-` prefix) and
  `prisma/seedBuildings.ts` (72 orders at 58 real GTA buildings geocoded to the building, `BLD-` prefix,
  with pickups, assignments and service levels). `npm run seed` deletes both.
- **SQL files run in a fixed order** via `prisma/applyConstraints.ts`: `constraints.sql → chat.sql →
  map.sql → positions.sql → routes.sql`, then the later feature files, ending `invoiceBillTo.sql →
  ratingV2.sql → ratingV3.sql → quotes.sql → invoiceLineChoices.sql → sharedRateCards.sql → alerts.sql
  → discounts.sql → routeDispatch.sql → routeLine.sql → consignmentNotes.sql → routeRun.sql`
  (`waitBasis.sql`, `rateCardHours.sql` and `walkIn.sql` are gone; `routeRun.sql` is additive — POD
  `scanCode` / `scanMethod` / `batchId`, `routes.sentLine`). `sharedRateCards.sql` moves each
  card's old `clientId` into `rate_card_clients` once, replaces `financeGuards.sql`'s per-card overlap
  constraint with the per-customer EXCLUDE (needs `btree_gist` from `financeGuards.sql`), and seeds the
  Generic card. **Deploy the backend that reads `rate_card_clients` together with it** — the old code
  selects `rate_cards."clientId"`, which no longer exists. `removeWalkIn.sql` drops `consignments."customerName"` and is **opt-in**: only
  `npm run db:removeWalkIn` runs it, after the code that stops using it is deployed (the legacy `WLK`
  customer and its orders were deleted; README §4.12). `dropDriverLocations.sql` drops the removed
  GPS trail table `driver_locations` and is **opt-in** the same way: only `npm run db:dropTrail`
  runs it, after the backend that no longer writes the trail is deployed.
  **Invoice pricing now queries `quotes`, so `quotes.sql` must be applied before deploying this
  backend** — without it every invoice price fails, quoted or not. The same goes for the additive
  `discounts.sql` (quote and invoice `discountPct` / `discountAmount`). `ratingV2.sql` swaps
  stored working hours into after-hours ranges and is guarded to do it once. `constraints.sql` revokes across the whole schema, and
  `positions.sql` calls `is_ops_user()` which `map.sql` creates. The `db:chat`, `db:map`, `db:positions`
  and `db:routes` npm scripts all run the same applier.
- **The POD GPS columns were applied by hand**, not by `db:push`. `proofs_of_delivery` gained
  `podLat`, `podLng`, `podAccuracyM` (all `double precision`) and `podFixAt` (`timestamp`), all
  nullable, via `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` — because the drift below makes
  `db:push` want to drop columns. Re-running `db:push` on a clean schema is still the right way;
  this was the way that touched nothing else.
- **Schema drift you will see:** the live database has a `users.pushToken` column that `schema.prisma`
  does not declare. `prisma db push` warns it would drop it. Do not pass `--accept-data-loss` to make the
  warning go away; either add the column to the schema or leave it.
- **`.env.example` is stale.** It still lists `JWT_SECRET` / `JWT_EXPIRES_IN` and lacks `SUPABASE_URL`,
  `SUPABASE_SERVICE_ROLE_KEY` and the rest. The authoritative list is the Zod schema in
  `src/config/env.ts` (reproduced in README §8).
- **Supabase connection**: use the **session-mode pooler** (`:5432`), never the transaction pooler
  (`:6543`) — Prisma's advisory lock breaks. Never `db.<ref>.supabase.co` (IPv6-only, hangs on Windows).
  URL-encode `@` in passwords as `%40`. `prisma.config.ts` uses `DIRECT_URL` first for CLI work.
- **The pooler rounds floats unless told not to.** Every Supabase pooler session starts with
  `extra_float_digits = 0`, so a `Float` column comes back at 15 significant digits. A map-dragged pin
  has 17, and the billable-distance write is guarded on exact pin equality, so it matched nothing and
  stored nothing, silently. `src/config/prisma.ts` sends `SET extra_float_digits = 3` in the pool's
  `onConnect`; a startup `options` parameter does not work because the pooler drops it. Any other
  `pg` client that compares floats it read back needs the same.
- **RLS is enabled with no policies on every application table, deliberately.** Supabase publishes
  `public` tables through PostgREST with a public key; this locks that door. The backend connects as
  `postgres`, which bypasses RLS. The only policies are three SELECT policies on `realtime.messages`
  (chat inbox, dispatch tasks, dispatch drivers). Linter notices about "RLS enabled, no policy" are the
  intended state.
- **All four storage buckets must stay private.** POD object paths are deterministic and guessable; chat
  and driver-document paths are random. Reads go through short-lived signed URLs minted by the API.
- **Never trust `Content-Type` on uploads** — magic bytes decide (`utils/imageSniff.ts`): PNG, JPEG, WebP.
- **GeoJSON output is `lon,lat`; Leaflet wants `lat,lng`.** The flip happens once, in
  `routing.google.ts`. The client asks Google for `GEO_JSON_LINESTRING` rather than its default encoded
  polyline precisely so this stays the same one-line flip that OSRM needed, with no decoder to trust.
  Swapping coordinates does not error; it routes you into the ocean and returns plausible numbers.
- **`weightLb` and the three dimensions are Prisma `Decimal`.** They serialise as strings from raw
  selects and numbers from the mapped DTOs. Coerce.
- **`curl` from Git Bash on Windows cannot upload `/tmp/...` paths** — use a Windows path.
- **Give people their own account.** A shared login makes the audit trail useless: every tracking event
  records the actor.

---

## 9. Things that no longer exist — do not look for them

- `POST /api/auth/login`, `JWT_SECRET`, bcrypt, any password check in this API. Supabase Auth owns all of
  it. `src/schemas/auth.schema.ts` still defines an unused `loginSchema`.
- `/api/drivers/roster`, `/api/drivers/session`, `ALLOW_DRIVER_SELF_SELECT` (the password-free driver
  sign-in). `super_admin` role.
- `prisma/seedNust.ts` and the `NST-` prefix (replaced by `seedGta.ts`).
- The GPS trail: `GET /api/drivers/:id/trail`, writes to `driver_locations` (the table itself goes with
  the opt-in `npm run db:dropTrail`), `LOCATION_RETENTION_DAYS`, `HISTORY_MIN_MOVE_M`, and the
  `prune-driver-locations` pg_cron job with `prune_driver_locations()`.
- Photon geocoding (the console uses TomTom Search). `senderArea` / `receiverArea` (now `senderProvince`
  / `receiverProvince`).
- `weightKg`, `packageType`, the `PackageType` enum, `packageTypes` in `/api/reference`.
- The rule that an order's client cannot change after creation. `PUT` accepts `clientId` now; the order
  number keeps its original prefix.
- "Chat excludes drivers." Drivers can be **messaged** in a direct thread and reply in threads they are
  in; they cannot start conversations, and spaces are staff-only to create and to join.

---

## 10. Frontend notes (brief — the backend is the focus here)

- The console runs on the real API through `src/lib/api.ts` + `src/domain/mappers.ts`; `TasksProvider`
  is a thin TanStack Query adapter. `src/domain/` is framework-free.
- Sign-in is real: `AuthProvider` renders the login screen instead of its children when there is no
  session. `api.ts` only verifies; a 401 triggers one `refreshSession()` then signs out.
- Address entry is a modal picker on **TomTom Search** with a draggable pin; both ends must be pinned.
- Consignment items are real and match the API exactly. The console no longer shows fields or controls
  with no backend (COD, fee, team, building, bulk edit, order delete, toast-only buttons were removed);
  additional services on an order are real and persist to `consignment_services`.
- Service Levels is the one finance-area page on the real API (`/api/service-levels`).
- The dispatch map derives everything from one `/api/map/pins` payload; view rules live in
  `features/map/state/mapView.ts` with no React import.

---

## 11. Reference material

- **`backend/README.md`** — the complete backend reference. Start there for anything server-side.
- `frontend/innovo-frontend/CLAUDE.md` — the console's own guide, including Leaflet traps.
- `docs/db_schema.md`, `docs/sheets/*.csv` — the original sample data the domain was derived from.
  Superseded; the schema has moved on.
- `extras/master.md` — the "Iris" frontend design system.

---

## 12. STRICT AGENT RULES (non-negotiable — apply every session)

- **ALWAYS use subagents (`haiku-file-explorer` / `Explore`) to read and explore files. The main agent must
  NEVER read files directly.**
- **Every subagent prompt MUST state explicitly that it may read AT MOST 3 files.** This is a hard limit.
- **When several files are needed, launch multiple subagents IN PARALLEL**, splitting the files between
  them — 10 small agents beats 1 large one.
- **Every subagent must return only a concise summary, exact signatures, or verbatim quotes of the specific
  lines requested — never whole files.**
- **The main agent is for designing, planning, reasoning and writing code** — not for reading.
- **Keep the main agent's context uncrowded at all times.**
- **Do not re-explore the schema or architecture if it is already described here or in
  `backend/README.md`.**
- **When building UI:** reuse existing `@/ui` primitives and in-repo patterns first. Invoke the `shadcn`
  skill only to install a missing primitive.
- **Database / Supabase work → load the skills FIRST.** Before any task that touches the database,
  schema, migrations, SQL, indexes, RLS, Supabase Auth/Storage/Edge Functions, or the `mcp__supabase__*`
  tools, invoke the **`supabase`** skill via the Skill tool — and also
  **`supabase-postgres-best-practices`** whenever the work involves schema/DDL, migrations, queries,
  indexes, RLS policies, triggers, pg_cron, or performance diagnosis. Only the skills' one-line
  descriptions are preloaded; their actual guidance is NOT in context until invoked. Load them before
  writing any SQL or calling any Supabase MCP tool, not after.

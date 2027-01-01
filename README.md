# Innovo Xpress TMS — Backend reference

This is the exhaustive reference for the backend: every endpoint, every request and response shape,
every rule and the reason for it, every table, every job. It is written for an AI agent that must change
the backend correctly without re-reading the code first. `backend/CLAUDE.md` is the short orientation;
read it first.

Everything here was taken from the code on disk. If a sentence here disagrees with the code, the code is
right and this file must be fixed in the same change.

---

## 1. The domain in one page

A **consignment** is one courier job: collect goods from a **sender**, deliver them to a **receiver**. It
belongs to exactly one **client** (the company whose parcels move: Daraz, Apple Express, TCS in the seed),
carries one or more **items**, may name a **service level** ("5 Ton Truck", "Expedite" …), and is worked
by at most one **driver**.

Addresses, weights and dimensions are Canadian: two-letter provinces, `A1A 1A1` postcodes, pounds,
inches. Every seed is in the Greater Toronto Area.

### The lifecycle — eight steps forward, and two ways to close an order off

```
UNASSIGNED ──assign──► ASSIGNED ──manual──► EN_ROUTE_TO_PICKUP ──manual──► AT_PICKUP
                                                                              │ PROOF
                                                                              ▼
DELIVERED ◄──PROOF── AT_DELIVERY ◄──manual── EN_ROUTE_TO_DELIVERY ◄──manual── PICKED_UP
```

`src/constants/statusFlow.ts` is the single definition. Each edge names the **gate** that may traverse it:

| Gate | Traverses | Triggered by |
|---|---|---|
| `ASSIGNMENT` | UNASSIGNED ↔ ASSIGNED | `POST/DELETE /api/consignments/:id/assign`, bulk assign |
| `MANUAL` | ASSIGNED → EN_ROUTE_TO_PICKUP → AT_PICKUP, PICKED_UP → EN_ROUTE_TO_DELIVERY → AT_DELIVERY | `PATCH /api/consignments/:id/status` |
| `POD` | AT_PICKUP → PICKED_UP, AT_DELIVERY → DELIVERED | `POST /api/consignments/:id/pod/:leg` |

That path is the **driver's**, and it stays strict. An **operator** may set any of the ten statuses at any
time, forwards or backwards, with a reason: `POST /api/consignments/override-status` (§4.5, "Change
status"). `FAILED` and `CANCELLED` are reached only that way, or by a cancellation in the Ops Log (§4.17).

Consequences an agent must keep true:

- `PATCH /status` accepts only the four `MANUAL` targets. The Zod schema rejects `PICKED_UP` and
  `DELIVERED`; the service re-checks the gate.
- A driver reaches `PICKED_UP` and `DELIVERED` only inside the proof-upload transaction. An operator can
  set either without a proof, so **a Delivered order may have none**: list rows carry `proofLegs`, and
  the POD report says "Marked delivered by dispatch, no proof".
- **Nothing is deleted by a correction.** A proof or a document signature that no longer counts gets
  `supersededAt` and stays as history. "The proof" of a stop always means the one with
  `supersededAt IS NULL`; every reader must say so.
- Ask `statusFlow.ts` rather than comparing with `DELIVERED`: `isOpen` / `OPEN_STATUSES` (the seven steps
  before Delivered), `isClosedOff` (`FAILED`, `CANCELLED`), `isBeforeStart` (`UNASSIGNED`, `ASSIGNED`:
  an edit needs no reason), `isQuoteOpen` (a quote can still change), `stepOf`.
- **A driver never sees a closed-off order**: installed apps do not know those two statuses.
- Database CHECK: `status IN ('FAILED','CANCELLED') OR ("driverId" IS NULL) = (status = 'UNASSIGNED')`.
  A closed-off order keeps the driver it had, or has none. The three dispatch-map tabs partition the
  enum by status alone (`src/constants/mapTabs.ts`).

### Order identity

- `orderNo` — server-assigned, globally unique, `{CLIENTCODE}-{YYYYMMDD}-{0001}` (e.g.
  `DRZ-20260915-0001`). Allocated by one atomic upsert on `order_counters` **before and outside** the
  insert transaction (§7). Never accepted from a client.
- `clientReference` — the client's own tracking id. Optional, unique **within** a client
  (`@@unique([clientId, clientReference])`), re-checked when the client of an order changes.

---

## 2. Architecture

**Modular monolith**: one Express process, one Postgres database, feature modules with real boundaries.

```
routes → controller → service → repository → Prisma
```

| Layer | Owns | Must not |
|---|---|---|
| `*.routes.ts` | middleware chain per endpoint | contain logic |
| `*.controller.ts` | read `req`, call one service function, send status + JSON | touch Prisma or rules |
| `*.service.ts` | every rule, every error, DTO shaping | import `config/prisma` |
| `*.repository.ts` | every query, every transaction | contain business rules |

`grep -r "config/prisma" backend/src/modules/*/*.service.ts` must print nothing.

**Modules** (`src/modules/`): `alerts · auth · chat · clients · consignmentNotes · consignments · customerShifts · dashboard · documents · drivers
· locations · map · pod · quotes · reference · routes · routing · serviceLevels · users`. `locations` has no routes
file; `drivers.routes.ts` mounts its handlers. `pod` is mounted under `/api/consignments/:id/pod` with `mergeParams`. `routing` owns the
Google Routes client (`routing.google.ts`); `routes` imports that client for geometry. `quotes` has three
routers: `/api/quotes`, `/api/quote-reports` and `/api/consignments/:id/quotes` (§4.16).

Tolerated cross-module imports (do not add more): `locations.service → drivers.repository`,
`users.service → map.service` (`nextColorIndex`), `dashboard.service → locations.repository`
(`findLivePositions`, §4.20), `consignments.repository` has its own `findDriverById`.
**Routes and orders change together** (§4.10), so these two lean on each other, and the
direction is per file so that nothing is circular:

- `routes.service → routing.optimization` (planning) and `routing.google` (its error type only).
- `routes.repository → consignments.repository` (`lockDriverTx`, `lockOrdersTx`);
  `routes.dispatch.{service,repository} → consignments.{assign.rules, notify, repository}`.
- `consignments.service`, `consignments.override.service`, `pod.service → routes.service`
  (`dropStopsForOrders`, `moveStopPin`, `hiddenFromDriver`); `driverWork.service → routes.service`
  (`hiddenFromDriver`). None of them may import `routes.dispatch.*`.
- `map.repository → consignments.repository` (`orderRouteSelect`, `orderRouteOf`) and
  `pod.repository → consignments.repository` (`lockOrdersTx`, `changeStatusManyTx`).

The chat of an order (§4.11) follows its order: `consignments.repository` and
`consignments.override.repository → chat.order.repository` (`syncOrderChatDriversTx`, in the transaction that
changes the driver; that file must not import them back), `consignments.service` and
`driverWork.service → chat.order.service` (`chatUnreadOf`), `chat.order.service → routes.service`
(`hiddenFromDriver`). `alerts.rules → routes.plan` (`pickupModeFor`, pure).

Quotes reuse the card path rather than copy it:
`quotes.calculate → zones.service, rateCards.service (servicesFor), routing.google, invoices/pricing.service
(after-hours rules)`, and `invoices.service` / `pricing.service → quotes/quote.engine` (the one formula
for a quoted job).

**Request pipeline** (`src/app.ts`, in order):

1. `cors` — allowlist from `CORS_ORIGINS` (comma-separated), `credentials: true`; wide open when
   `NODE_ENV=test`.
2. `express.json({ limit: '1mb' })`.
3. `GET /health` → runs `SELECT 1`, returns `{ status: "ok" }`.
4. Routers: `/api/auth`, `/api/reference`, `/api/clients`, `/api/service-levels`, `/api/quotes`,
   `/api/quote-reports`, `/api/consignments/:id/quotes` and `/api/consignments/:id/chat` (**before** `/api/consignments`), `/api/consignments`,
   `/api/drivers`, `/api/customer-shifts`, `/api/users`, `/api/chat`, `/api/map`, `/api/dashboard`, `/api/routes`.
5. `notFound` → 404 `Route not found: METHOD /path`.
6. `errorHandler` → every error leaves as `{ error: { code, message, details? } }`.

**Error mapping** (`src/middleware/errorHandler.ts`):

| Source | Status | code |
|---|---|---|
| `AppError` (`badRequest` / `unauthorized` / `forbidden` / `notFound` / `conflict`) | 400 / 401 / 403 / 404 / 409 | `BAD_REQUEST` … `CONFLICT` |
| Zod failure (via `validate`) | 400 | `BAD_REQUEST`, `details = fieldErrors` |
| Multer `LIMIT_FILE_SIZE` | 413 | `PAYLOAD_TOO_LARGE` |
| Other multer errors | 400 | details `{ field, code }` |
| Prisma P2002 unique violation | 409 | `CONFLICT`, details name the target |
| Prisma P2025 not found | 404 | `NOT_FOUND` |
| Prisma P2003 foreign key | 400 | `BAD_REQUEST` |
| Prisma P2034 write conflict | 409 | `CONFLICT` |
| Prisma P2028 transaction timeout | 503 | `TRANSACTION_TIMEOUT` |
| anything else | 500 | `INTERNAL`, logged with `console.error` |

**Validation** (`src/middleware/validate.ts`): `validate(schema, 'body' | 'query' | 'params')`. Body and
params are replaced by the parsed value. Query is stored on `req.validatedQuery` (Express 5 makes
`req.query` read-only) and read with `getValidatedQuery(req)`. **Every body schema is `.strict()`**: an
unknown key is a 400, so server-owned fields like `orderNo` and `status` are rejected, never ignored.

---

## 3. Authentication and authorization

### Layer 1 — who are you? (`src/middleware/auth.ts`)

Supabase Auth issues every token; this API only verifies. There is no login endpoint, no password check,
no signing secret.

1. `Authorization: Bearer <jwt>` is required → else 401 `Missing or malformed Authorization header`.
2. The token is verified locally with `jose` against `{SUPABASE_URL}/auth/v1/.well-known/jwks.json`
   (ES256; issuer and audience `authenticated` checked; the JWKS is re-fetched on an unknown `kid`).
   Bad signature / expired → 401 `Invalid or expired token`. JWKS unreachable → **503**
   `Could not reach the authentication service`, so an outage is not reported as a bad token.
3. The `sub` claim is our `users.id`. The profile row `{ id, email, role, active, driverId }` is loaded
   through `auth.repository.findUserById` and cached **30 seconds** (`forgetProfile(id)` and
   `forgetAllProfiles()` clear it; the users service calls them after edits). No profile → 403
   `This account has no profile in the system`; `active = false` → 403 `This account has been
   deactivated`.
4. `req.user` is that profile row (type `AuthUser` in `src/types/auth.ts`).

**The `role` claim is not our role.** Supabase's top-level `role` claim is always `anon` /
`authenticated` / `service_role` — the Postgres role for RLS. Our role is `app_metadata.role`, mirrored
from `users.role` by `users.service.syncClaims`, and the middleware reads it from the profile row.

### Layer 2 — what kind of caller? (`src/middleware/rbac.ts`)

`requireMinRole('driver' | 'operator' | 'admin')`, ranked `driver 0 < operator 1 < admin 2`. Below rank
→ 403 `Requires <role> role or higher`. `requireDriver` additionally requires a linked `driverId` → else
403 `This endpoint is for the driver app`.

**Finance is admin-only, enforced here.** Every route under `/api/rate-cards`, `/api/zone-lists`,
`/api/invoices` (including `/settings`) and `/api/quote-reports` sits behind one file-wide
`router.use(authenticate, requireMinRole('admin'))`, so an operator gets 403. `GET /api/clients` and
`GET /api/clients/:id` are admin too (client writes always were); `GET /api/clients/search` and
`POST /api/clients/quick` stay operator+ because the Quick quote window and the consignment form use
them. `/api/users` is admin-only too, except adding or importing drivers and setting a driver's password (§4.13).
Operators keep `/api/quotes` and
`/api/consignments/:id/quotes` (Quick quote, the Quoted price tab, overrides with reasons — each change
lands in quote versions and the immutable `price_log`), all of `/api/consignments` including
`/services/:clientId` and `/distance`, `/api/reference`, the GET reads of `/api/service-levels`,
`/api/freight-items` and `/api/additional-services`, and drivers, chat, map, routes and
the dashboard. Server-side quoting calls the rate-card, zone and pricing services in-process, so locking
their HTTP routes does not touch it. The console hides Finance (Clients included) and Users from non-admins, and its
`AdminOnlyRoute` shows a "Not available" card to anyone else who types one of those URLs — presentation
only; this gate is the enforcement.

### Layer 3 — is this record yours? (`src/middleware/ownership.ts`)

`allowOperatorOrAssignedDriver`: operators and admins pass; a driver passes only when
`consignment.driverId === req.user.driverId`. **"Not yours" and "does not exist" both return 403** with
the same body, so ids cannot be probed. An order that is `FAILED` or `CANCELLED` gets that same 403, even
for its own driver. Chat applies the same idea with `requireConversationMember` (membership, not role;
403 for both cases; admins get no bypass). The chat of an order is the one exception: any operator may use
it, and its driver only while the order is theirs and on their phone (§4.11).

`allowOperatorOrDriverWhoHadIt` is wider and only for **sending**: `POST /:id/pod/:leg` and
`POST /:id/documents/:kind/sign/:leg`. A driver also passes when a tracking event of that order carries
their `driverId`, because a phone that was offline sends its proof after dispatch has moved the order,
and deletes its only copy when refused. The services then decide whether it counts (§4.6, "Late
proofs"). Never put it on a read.

### Identity model

- `auth.users` (GoTrue) holds credentials. Written only through `supabase.auth.admin.*` in
  `users.service`. **No password is kept on our side**, readable or sealed, so nobody can look one up: a
  lost password is replaced.
- `public.users` is the profile: same uuid as `id`, `email`, `name`, `role`, `active`, `driverId`
  (unique — one login per driver at most).
- `GET /api/auth/me` returns `{ id, email, name, role, active, driver: { id, name, code, active,
  onShift, inspectionUrl } | null }` so the driver app learns its roster row and shift state in one call.
  `inspectionUrl` is `INSPECTION_FORM_URL` for an in-house driver (`drivers.inHouse`) and null for everybody
  else; the app shows its Vehicle inspection button only when there is one.

### The driver lifecycle — three separate states

| State | Column | Set by | Meaning |
|---|---|---|---|
| Employed | `drivers.active` | operator+ (`PATCH /api/drivers/:id`), or an admin through the login (`PATCH /api/users/:id`) | deactivating also clocks off and stamps `shiftEndedAt` if a shift was open |
| On shift | `drivers.onShift` + `shiftStartedAt` / `shiftEndedAt` | driver (`POST /api/drivers/me/shift`) | assignable only while on shift |
| Has login | `users.driverId` | operator+ (`POST /api/users/drivers`, created with the driver) | one login per driver; the operator types the email and password |

Shift rules (raw SQL in `users.service.setShift`, because the update depends on the current row): clock
on sets `shiftStartedAt = now(), shiftEndedAt = null`; clock off sets `shiftEndedAt = now()` only if
currently on shift and leaves `shiftStartedAt` alone; re-tapping the same button changes nothing. Only
the latest shift is kept. There is no nightly auto clock-off: the 04:00 job was removed on purpose, and
`SELECT reset_driver_shifts();` (kept as a manual tool) closes every open shift at each driver's last GPS ping.

---

## 4. API reference

All paths below are prefixed `/api` unless stated. All require `authenticate` unless stated. Dates are ISO
8601 strings in JSON. `Decimal` columns arrive as numbers in mapped DTOs.

### 4.1 Health and auth

| Method | Path | Who | Returns |
|---|---|---|---|
| GET | `/health` (no prefix, no auth) | anyone | `{ status: "ok" }` after `SELECT 1` |
| GET | `/auth/me` | any signed-in user | `{ user, timeZone, arrivalRadiusM, orderChat, labelsUseExternalId }` — profile + driver row (see §3), the business's IANA zone, which both apps adopt at sign-in, the arrival geofence radius in metres, and whether the chat inside an order is switched on (`ORDER_CHAT_ENABLED`), and whether printed barcodes hold the External ID (`LABELS_USE_EXTERNAL_ID`) |

### 4.2 Reference — `GET /reference` (operator+)

Everything the console needs to fill its dropdowns in one call:

```json
{
  "clients":       [{ "id", "name", "code" }],                       // active, by name
  "drivers":       [{ "id", "name", "code", "mobile" }],             // active, by name
  "serviceLevels": [{ "id", "name" }],                               // active, by sortOrder then name
  "statuses":      [{ "value", "label" }],                           // 10 statuses
  "priorities":    [{ "value", "label" }],                           // NORMAL, HIGH, LOW
  "taskTypes":     [{ "value", "label" }]                            // DELIVERY, PICKUP, PICKUP_AND_DELIVERY
}
```

### 4.3 Service levels — `/service-levels`

An admin-managed lookup (a table, not an enum) that orders reference by id.

| Method | Path | Who | Body / query | Notes |
|---|---|---|---|---|
| GET | `/` | operator+ | `?includeInactive=true` to include retired | ordered by `sortOrder`, then name |
| GET | `/:id` | operator+ | | 404 if unknown |
| POST | `/` | admin | `{ name (1–80), sortOrder? }` | 201; name unique case-insensitively → 409; omitted `sortOrder` goes last |
| PATCH | `/:id` | admin | `{ name?, sortOrder?, active? }` (at least one) | rename reaches every order that uses it |
| DELETE | `/:id` | admin | | 204; **409 if any order references it** ("deactivate it instead") |

DTO: `{ id, name, active, sortOrder, usageCount, createdAt, updatedAt }`. `usageCount` is the number of
consignments referencing the level; the console offers Delete only at zero.

### 4.4 Users — `/users` (admin only)

Three routes under `/users` are open to operators, `POST /drivers`, `POST /drivers/import` and
`POST /drivers/:id/password`: §4.13.
They are declared before the admin gate, so a route added after it is closed by default.

| Method | Path | Body / query | Behaviour |
|---|---|---|---|
| GET | `/` | `?role=&q=&includeInactive=` | `q` matches name or email, case-insensitive |
| GET | `/unlinked-drivers` | | active roster rows with no login yet |
| GET | `/:id` | | 404 if unknown |
| POST | `/` | `{ email, password (8–72), name, role }` | 201 `{ user }`. Staff only: `role: driver` is a 400, a driver and their login are made together by `POST /drivers`. Creates the Supabase user with `email_confirm: true` and `app_metadata = { role, driver_id }`, then the profile; on profile failure the auth user is deleted again. Email taken → 409 |
| POST | `/drivers` | `{ name, code?, mobile, email, password, inHouse? }` | **operator+** — a driver and their login in one step, §4.13. 409 "That email already has an account", or "That External ID is already in use" |
| POST | `/drivers/import` | `{ rows }` | **operator+** — add and change up to 100 drivers, §4.13 |
| PATCH | `/:id` | `{ email?, password?, name?, role?, active? }` | Cannot demote or deactivate yourself, or the last active admin (400). **Changing a driver to operator or admin needs a new `password` in the same request** (400 with `details.password` otherwise): any operator may know a driver's password, so it must not become a staff one. For the same reason a staff account is refused `DEFAULT_DRIVER_PASSWORD` here (400). Role change re-syncs `app_metadata`. Deactivating a driver user clocks them off. Clears the profile cache |
| DELETE | `/:id` | | `{ deleted: true, driverKept }` — deletes login and profile, keeps the roster row. Same self / last-admin guards |

User DTO: `{ id, email, name, role, active, createdAt, driver: { id, name, code, active, onShift } | null }`.

A profile-creation failure that also fails its rollback leaves a "ghost" auth account: it can sign in and
gets 403 on every request because it has no profile.

### 4.5 Consignments — `/consignments`

| Method | Path | Who | Purpose |
|---|---|---|---|
| POST | `/` | operator+ | create |
| POST | `/distance` | operator+ | billable-distance preview for two pins (below) |
| GET | `/` | operator+ | paginated list of slim rows |
| GET | `/:id` | operator, or the assigned driver | full record |
| PUT | `/:id` | operator+ | edit, at any status; once the run has started it needs `editReason` |
| PATCH | `/:id/status` | operator, or the assigned driver | one manual step |
| POST | `/:id/assign` | operator+ | assign or swap driver |
| DELETE | `/:id/assign` | operator+ | unassign |
| POST | `/assign-bulk` | operator+ | assign many in one step, partial success |
| POST | `/unassign-bulk` | operator+ | unassign many in one step, partial success |
| POST | `/override-status` | operator+ | set any status by hand, one order or many, partial success — "Change status" below |
| POST | `/status-bulk` | operator, or the assigned driver (per id) | many manual steps, partial success — §4.18 |
| POST | `/pickup-batch` | operator, or the assigned driver (per order) | one signature + photo picks up many orders — §4.18 |
| GET | `/labels.pdf?routeId=` or `?ids=` | operator+ | labels for a whole route, or for many orders, in one PDF — §4.18 |
| POST | `/import` | operator+ | create many orders from a spreadsheet's rows, partial success — §4.19 |
| POST | `/pins-bulk` | operator+ | delivery pins found after an import; never replaces one — §4.19 |
| POST | `/:id/chat` | operator, or the driver whose order it is | open the order's chat — §4.11 |
| GET | `/:id/nearest-drivers` | operator+ | §4.9 |
| GET | `/:id/driver-route` | operator+ | §4.9 |
| GET | `/:id/release-letter` | operator, or the assigned driver | §4.14 |
| POST | `/:id/release-letter` | operator+ | §4.14 |
| DELETE | `/:id/release-letter` | operator+ | §4.14 |
| GET | `/:id/label.pdf` | operator+ | §4.15 |
| GET | `/:id/docket.pdf` | operator+ | §4.15 |
| GET | `/:id/pod-report.pdf` | operator+ | §4.15 — 409 unless `DELIVERED` |
| * | `/:id/pod/...` | see §4.6 | proof of delivery |

**Create body** (`createConsignmentSchema`):

```json
{
  "clientId": "…",                          // required; client must exist and be active (400)
  "clientReference": "PO-1001",             // optional, ≤64, unique within the client (409)
  "serviceLevelId": "…",                    // optional; must exist and be active (400)
  "taskType": "DELIVERY",                   // DELIVERY | PICKUP | PICKUP_AND_DELIVERY (default DELIVERY)
  "priority": "NORMAL",                     // NORMAL | HIGH | LOW (default NORMAL)
  "sender":   { "name", "phone?", "email?", "line1", "city", "province?", "postcode?", "instructions?", "lat?", "lng?" },
  "receiver": { "name", "phone?", "email?", "line1", "city", "province?", "postcode?", "notes?",        "lat?", "lng?" },
  "pickupAfter": "…", "pickupBefore": "…",  // all four required; pickupBefore ≥ pickupAfter
  "deliverAfter": "…", "deliverBefore": "…",// deliverBefore ≥ deliverAfter and ≥ pickupAfter
  "generalNote": "…",                       // optional, ≤2000
  "items": [                                // at least one
    { "barcode?": "LKA001450097", "description": "…", "qty": 1,
      "weightLb?": 14, "lengthIn?": 15, "widthIn?": 13, "heightIn?": 15 }
  ]
}
```

Address text is not validated beyond length. Coordinates are optional (Postman and seeds may omit them)
but the console always sends them. `status` and `orderNo` in the body are a 400.

What create does, in order: validate client and service level → pre-check `clientReference` → allocate
`orderNo` (outside the transaction) → one Prisma create with nested items and the opening tracking event
(`null → UNASSIGNED`, note "Consignment logged") → return the detail DTO with 201.

**List query** (`listConsignmentsQuerySchema`):

| Param | Meaning |
|---|---|
| `status` | one lifecycle value |
| `clientId`, `driverId` | exact match |
| `unassigned=true` | `driverId IS NULL` **and** status `UNASSIGNED` (a cancelled order may have no driver either); narrows `status` / `tab` |
| `tab` | `unassigned` \| `assigned` \| `completed` → the tab's status set from `mapTabs.ts`. Combined with an explicit `status` by intersection: a status outside the tab yields an empty page rather than one filter overriding the other |
| `board` | the orders behind a number on the dashboard: `active` \| `overdue` \| `due-today` \| `not-due` \| `delivered-today` \| `unassigned` \| `unassigned-due` \| `failed`, as defined in `utils/orderBoard.ts` (§4.20). Always ANDed: it narrows every other filter and never replaces one. An unknown word is a 400 |
| `from`, `to` | `createdAt` range; a `to` at exactly midnight is widened to the end of that day |
| `q` | 1–120 chars, case-insensitive substring over `orderNo`, `clientReference`, `senderName`, `receiverName`, `senderCity`, `receiverCity`, `receiverProvince` |
| `page` (default 1), `pageSize` (1–500, default 20) | 500, so the console shows a big import at once; the number of queries does not depend on it |
| `sort` (`createdAt` \| `orderNo` \| `status` \| `pickupAfter` \| `deliverBefore`, default `createdAt`), `order` (`asc` \| `desc`, default `desc`) | equal values are ordered by `orderNo`, the same way: the orders of one import share a `createdAt` |

Response: `{ data: SummaryRow[], meta: { total, page, pageSize, totalPages } }`.

**Summary row** (no items, no timeline, and of the proofs only which stops have one):

```
id, orderNo, clientReference, client { id, name, code }, driver { id, name } | null,
serviceLevel { id, name } | null, status, statusLabel, priority, taskType,
senderName, senderLine1, senderCity, senderProvince, senderLat, senderLng,
receiverName, receiverLine1, receiverCity, receiverProvince, receiverLat, receiverLng,
pickupAfter, pickupBefore, deliverAfter, deliverBefore, generalNote, createdAt,
pickedUpAt,                             // when it was collected, or null
proofLegs: ('PICKUP' | 'DELIVERY')[],   // stops with a current proof
invoiceNumber: string | null,           // the invoice the order is on
route: { id, routeNo, routeDate } | null, // the unfinished route it is on (§4.10)
isNew: boolean,                         // UNASSIGNED and never edited or assigned since it was logged
chatUnread: number,                     // unread driver messages; absent while order chat is off (§4.11)
itemCount, totalQty, totalWeightLb, totalCubic
```

`isNew` compares `updatedAt` with `createdAt`, so **a write the system makes by itself must not move
`updatedAt`**: the measured distance and `pins-bulk` are raw SQL that leaves it alone.

**Detail DTO** (create, get, update, status, assign all return it):

```
…everything in the summary row, plus
sender   { name, phone, email, line1, province, city, postcode, instructions, lat, lng }
receiver { name, phone, email, line1, province, city, postcode, notes, lat, lng }
billableDistanceKm   // billableDistanceM ÷ 1000, 2 dp; null until measured
assignedAt, pickedUpAt, deliveredAt, updatedAt,
items: [{ id, barcode, description, qty, weightLb, lengthIn, widthIn, heightIn, cubic }],
totals: { itemCount, totalQty, totalWeightLb, totalCubic },
invoiceNumber,
proofs: [{ leg, capturedAt, photoBytes, signatureBytes }],   // current ones only
timeline: [{ id, fromStatus, toStatus, fromStatusLabel, toStatusLabel, driver { id, name } | null, actorEmail, note, isOverride, recordedAt }]  // newest first
```

`GET /:id` also carries `chatUnread`, counted for whoever asks, while order chat is switched on (§4.11).

**What a driver's copy leaves out** (`forViewer` in the controller): `generalNote`, `invoiceNumber`, and
every timeline event that is `isOverride` or goes into or out of `FAILED` / `CANCELLED`.

`cubic` per item = `lengthIn × widthIn × heightIn ÷ 61,023.744` (cubic inches → cubic metres), four
decimals, `null` when any dimension is missing. `weightLb` is the **whole line as typed**; totals are
plain sums and are never multiplied by `qty`.

**Distance preview** — `POST /distance` `{ from: { lat, lng }, to: { lat, lng } }` (strict, real numbers,
never coerced; a pin at exactly 0,0 is refused) → `{ distanceKm, distanceM, available, message }`. The order
form's read-only "Billable distance" box. It measures with the same `billableDistanceM` the order is
measured with after saving, behind the same one-hour cache key, so previewing and then saving costs one
Google call. **It stores nothing.** No road route → `available: true` with a message; engine down or
over budget → `available: false`; any other error is a 500.

**Update body** (`updateConsignmentSchema`) — every field optional; only sent fields change:

- `clientId` — move the order to another active client (400 if unknown/inactive). The order's own id is
  accepted unchanged even after that customer was deactivated, so its other fields stay editable; only a
  *change* of customer runs the create checks. `null` is a 400 (no walk-in). The `orderNo` keeps its
  original prefix. The order's `clientReference` is re-checked for uniqueness under the new client.
- `clientReference` (nullable), `serviceLevelId` (nullable: `null` clears it), `taskType`, `priority`,
  `sender`, `receiver`, the four windows (optional, **not** nullable — the columns are NOT NULL),
  `generalNote` (nullable).
- `items` — omit to leave items alone; send a non-empty array to reconcile by id: an item **with** an
  `id` is updated, **without** one is created, and every existing item **not** in the list is deleted. An
  id belonging to another order → 400. `[]` → 400.

- `editReason` (3–500) — why. **Required once the order is past `ASSIGNED`** (400 `EDIT_REASON_REQUIRED`),
  ignored before that. The status is checked again under a row lock, so a run that starts while the
  operator types is caught.

Editing works at any status. On a started order the edit, its items, its services and one Ops Log note
(`Edited while {status}: {reason}`, then `Label: old → new` per changed field) are one transaction. A save
that changed nothing writes no note. Barcodes an edit takes away (External ID, item Reference, a piece
number above the new quantity) are kept in `formerScanCodes` as soon as the order has a driver, so from
`ASSIGNED` on: they are still on the parcel (§4.18), and a driver without signal may have begun already.
If the started order is still open, its driver gets one "Job updated by
dispatch" push. 409 `ON_INVOICE` when the customer would change on an order that is on an invoice. A
retired service level or additional service the order already has may stay; changing **to** one is a 400.

**Status change** — `PATCH /:id/status` `{ status, note? (≤500) }`, `status` ∈ `EN_ROUTE_TO_PICKUP`,
`AT_PICKUP`, `EN_ROUTE_TO_DELIVERY`, `AT_DELIVERY`. Compare-and-swap on the expected current status
**and driver** (assign and unassign too); if another caller moved it or gave it away first → 409. Writes a tracking event.
**Arrival geofence**: when a **driver** sets `AT_PICKUP` / `AT_DELIVERY`, their `driver_positions` fix
must be newer than `POSITION_LIVE_SECONDS` and within `ARRIVAL_RADIUS_M` (**100 m, a constant in `src/utils/geo.ts`, not an env setting**; + up to 100 m of fix accuracy,
never over 500 m) of the sender / receiver pin, else **422** `ARRIVAL_TOO_FAR` (details `{ distanceM,
allowedM }`), `ARRIVAL_NO_FIX` or `ARRIVAL_NO_PIN`, checked after the 409 transition gate. Operators
and admins are never fenced. The event note gains `Arrived 120 m from pickup (±15 m GPS)` (driver) or
`Marked by dispatch — driver was 2.3 km away (fix 4 min old)` (dispatch), joined to any typed note with ` · `.
This call always means **now**. A driver's app from 1.2.0 sends every step through `/status-bulk`, with the
time and place of the tap (§4.18).

**Assign** — `POST /:id/assign` `{ driverId, note? }`. Driver must exist and be active (400) and **on
shift (409: "must clock on before taking new work")**. Allowed from `UNASSIGNED` (fresh; stamps
`assignedAt`) or `ASSIGNED` (swap; keeps `assignedAt`). Same driver again → 409. Past `ASSIGNED` → 409.
`CANCELLED` → 409 `CANCELLATION_ON_FILE` and `FAILED` → 409, both before the driver is looked at. A
cancellation still standing on an order that is **not** `CANCELLED` (recorded before that was a status) is
checked last, so that answer means it is the only thing in the way of "Reinstate & assign".

**Unassign** — `DELETE /:id/assign`. Only from `ASSIGNED` → back to `UNASSIGNED`, clears `driverId` and
`assignedAt`. Anything else → 409, a failed or cancelled order included: it keeps its driver for the
record. Pushes `{ kind: 'task-removed', taskIds: [id] }` to the previous driver.

**Bulk assign** — `POST /assign-bulk` `{ consignmentIds (1–500, MAX_BULK_ASSIGN), driverId, note? }`. Every order is judged
by the single assign rule (`assignRefusal`), with its row locked, and those that pass are written in
**one transaction** with a fixed number of statements, so 500 orders take about as long as one. **Always 200**, never 207:

```json
{ "driverId": "…", "assigned": ["id", …], "failed": [{ "id", "orderNo", "code", "message" }],
  "counts": { "requested": 50, "assigned": 48, "failed": 2 } }
```

Partial success is the contract: fifty orders lassoed on a map are fifty independent decisions. Swapped
orders notify their previous drivers (`task-removed`, as below). The console's Assign & route is not this
call but `POST /routes/plan` (§4.10), which is all or nothing.

**Bulk unassign** — `POST /unassign-bulk` `{ consignmentIds (1–MAX_BULK_ASSIGN) }`. The single unassign
rule per order (so `ASSIGNED` only), same partial-success contract: `{ "unassigned": ["id", …], "failed":
[{ "id", "orderNo", "code", "message" }], "counts": {…} }`. **One push per previous driver**, grouped:
`{ kind: 'task-removed', taskIds }`, with `taskIds` omitted when it would exceed ~2.5 KB. One transaction,
like bulk assign.

Every unassign and every driver swap, single or bulk, then drops the order from its old driver's planned
route (`routes.service.dropStopsForOrders`, §4.10). **A driver is told only about jobs his phone listed**:
an order still on a route that was not Sent (or added since) leaves without a push.

**Lock order, everywhere:** the driver's row, then orders by id, then routes by id (`lockDriverTx`,
`lockOrdersTx`, `lockRoutesTx`), then an order's chat. Anything that takes two of them must take them in that
order, or two operators working on the same driver can deadlock. `lockOrdersTx` takes `FOR NO KEY UPDATE`:
`FOR UPDATE` deadlocks with an invoice that is being given the same orders.

**Any code that writes `consignments.driverId` calls `syncOrderChatDriversTx` in the same transaction**, right
after the write: it is what puts the old driver out of the order's chat and the new one in (§4.11).

**Change status** — `POST /override-status` (`overrideStatusSchema`, strict; `consignments.override.service`
and `.repository`). An operator sets **any** status on 1–200 orders, whatever they are at now:

```json
{ "consignmentIds": ["…"], "status": "PICKED_UP", "reason": "…",        // reason 3–500, always required
  "driverId": "…",            // given only to orders that have no driver …
  "driverForAll": true,       // … unless this is set: then every order goes to that driver
  "useEarlierProofs": true }  // bring an archived proof back where the new status needs one
```

Always 200: `{ status, updated: [id], skipped: [id], failed: [{ id, orderNo, code, message }], counts:
{ requested, updated, skipped, failed } }`. `skipped` already had that status and driver. An unexpected
error on one order is `INTERNAL`, logged, and the rest go on. Each order is **one transaction with its row
locked** (`overrideStatusTx`), so status, driver, times, proofs and cancellation can never disagree:

| New status | Driver | Proofs and document signatures | Times |
|---|---|---|---|
| `UNASSIGNED` | removed | both stops archived | all cleared |
| `ASSIGNED` … `AT_PICKUP` | required | both stops archived | pickup and delivery cleared |
| `PICKED_UP` … `AT_DELIVERY` | required | delivery archived | pickup kept or filled, delivery cleared |
| `DELIVERED` | required | kept; a proof is not needed | both kept or filled |
| `FAILED`, `CANCELLED` | kept, may be none | kept | kept |

- Nobody to give it to → `DRIVER_REQUIRED`. A **new** driver must be active and on shift, with the answers
  of an ordinary assign. Keeping the current driver is always allowed.
- One tracking event, `isOverride: true`, `note` = the reason. Moving to anything but `FAILED` /
  `CANCELLED` also withdraws a standing customer cancellation, with the same reason.
- `useEarlierProofs` restores the archived proof with the latest `capturedAt` for each finished stop that
  has no current one, and the document signatures that share its `supersededAt`. One that never counted
  (§4.6 `neverCounted`) is restored only if the order ends up with the driver who sent it: from anyone
  else it may be a failed attempt. An empty time is then filled from that proof.
- After the commits (`applyOverrideEffects`): orders that were unassigned, closed off or changed driver
  leave their planned route, then **one push per driver** per request, with the kinds installed apps
  know: "Job removed", "New job", "Job updated by dispatch", "12 jobs updated by dispatch". An order on a
  route he was not Sent that goes straight to Delivered is not mentioned: it never was on his phone.

Everything that times a driver ignores `isOverride` steps where it means "the driver tapped" (alerts,
§"Operator alerts").

### 4.6 Proof of delivery — `/consignments/:id/pod`

| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | `/` | operator, or assigned driver | `{ proof }`: the current proof of each leg, with signed URLs. Operators also get `earlier` (below) |
| POST | `/:leg` (`pickup` \| `delivery`) | operator, or a driver who has or had the order | capture; **advances the status** |
| PUT | `/:leg/files` | admin | replace the two files of an existing proof; no status change |

**Capture request**: `multipart/form-data` with file fields `photo` and `signature` (both required),
body fields `capturedByDriverId?`, `signedByName?` (1–120), `note?` (≤500), `scanCode?` (1–200) and
`scanMethod?` (`SCANNED | KEYED`, requires `scanCode`; a code that is not this order's is 409
`SCAN_MISMATCH` before any upload — §4.18), `occurredAt?` and `fix?` ("When and where", below), optional header `Idempotency-Key`. Middleware order is
deliberate: params → ownership → multer → body schema, so an unauthorised request never reads the
upload off the wire.

Rules, in the order they are checked:

1. Files buffered in memory (`multer.memoryStorage`), max 2 files. Over `POD_MAX_PHOTO_BYTES` (10 MB) or
   `POD_MAX_SIGNATURE_BYTES` (2 MB) → 413. Missing either file → 400.
2. **Magic bytes** decide the type (`utils/imageSniff.ts`): PNG, JPEG or WebP; `Content-Type` is
   ignored. Mismatch → 400 "…its actual contents were checked, not its declared type".
3. Leg vs status: `pickup` requires `AT_PICKUP`, `delivery` requires `AT_DELIVERY` → else 409. No driver
   assigned → 409. Leg already captured → 409, unless the `Idempotency-Key` matches the stored one, in
   which case the original proof is returned with **200** (a genuine capture is **201**).
4. Files are uploaded to the private `pod` bucket under **new names every time**,
   `{consignmentId}/{LEG}/{photo|signature}-{uuid}.{ext}`, so a later proof never overwrites an earlier
   one. A storage failure is **503 `STORAGE_UNAVAILABLE`**, never a 400: on a 400 the phone deletes its
   only copy.
5. One transaction (15 s timeout): compare-and-swap the status (`AT_PICKUP → PICKED_UP` stamping
   `pickedUpAt`, or `AT_DELIVERY → DELIVERED` stamping `deliveredAt`), insert the proof row, write the
   tracking event. If the order moved meanwhile, it is read and decided again with the files already
   uploaded, up to 3 times, then 503 `ORDER_BUSY`. Objects no proof row points at are deleted best-effort.

**Never reorder steps 4 and 5**: row-first would allow `DELIVERED` with no proof file.

**Read DTO** per leg:

```json
{ "leg": "PICKUP", "capturedAt": "…", "signedByName": "…" | null, "itemCount": 3 | null,
  "capturedByDriver": { "id", "name" } | null,
  "gps": { "lat", "lng", "accuracyM": 12 | null, "fixAt": "…" | null } | null,  // pod* columns; fixAt = time of the position, not of the capture
  "scanCode": "…" | null, "scanMethod": "SCANNED" | "KEYED" | null,
  "batch": { "id", "size": 25 } | null,          // a batch pickup (§4.18); size = proofs sharing batchId
  "photo":     { "mime", "bytes", "url" },      // url is a signed link
  "signature": { "mime", "bytes", "url" },
  "replacedAt": null, "expiresInSeconds": 300 }  // POD_SIGNED_URL_TTL
```

**`earlier`** (operators only) lists the proofs that no longer count, newest first: `{ id, leg, capturedAt,
signedByName, itemCount, capturedByDriver, photo, signature, gps, scanCode, scanMethod, supersededAt,
supersededReason, neverCounted, expiresInSeconds }`. `neverCounted` = it came too late to be the proof of
the stop. A driver's answer has no such key, because an installed app that
sees any proof for a stop deletes the copy it is still holding.

**When and where** (`utils/lateTap.ts`, pure). A phone that had no signal sends a proof later, and from app 1.2.0
it says when and where it was taken: `occurredAt` (ISO) and `fix` `{ lat, lng, accuracyM?, recordedAt }` (JSON text,
because this is multipart). They are read from a **driver** only. The proof, the status and `pickedUpAt` /
`deliveredAt` then carry that time, moved to the nearest one that can be right and never to "now": not in the
future, not before the arrival it belongs to, not after dispatch says the stop was over (`handoverTime`). The
position is the phone's `fix`; without one, the live position, but only if that is no more than
`POSITION_LIVE_SECONDS` younger than the signature. **Without `occurredAt` everything is as before**: the
proof is from now and takes the live position.

**Late proofs.** A phone without signal sends a proof after dispatch has changed the order. It deletes its
copy on 2xx, 400, 403, 404, 413 and 422, and stops its whole queue on a 409. So `decide()` in
`pod.service.ts`, used by the single capture and the route batch alike, answers a **driver** like this:

| Situation | What happens |
|---|---|
| This `Idempotency-Key` is stored already, archived rows included | replay, 200 (operators too) |
| A previous driver, or the order is `FAILED` / `CANCELLED` | saved to history, 201 |
| Their order is already past that stop, and it has no current proof | **attached** as the proof, 201; status and times stay, no tracking event |
| Their order was moved back to before that stop, after they had arrived | saved to history, 201 |
| With `occurredAt`: dispatch moved the order back or closed it off after that time, or filled the stop itself since (`overruledSince`) | saved to history, 201, also when the order is at that stop again |
| The stop has a proof, and dispatch moved the order by hand after they last arrived there | saved to history, 201 |
| Anything else | the ordinary rules above, 409s included |

Attach and history skip the paperwork gate and the scan check. A history answer adds `replayed: false,
savedToHistory: true`, and carries no proofs for a driver who may no longer open the order; the same send
repeated gets the same answer (200, `replayed: true`). The proof keeps
the **sender's** name and position. `capturedAt` is never the late upload time when a better one is known:
the moment dispatch ended the visit, or for an attached proof the order's own pickup / delivery time if that
is earlier. When the driver was really done nobody knows, so `lateAs` marks the proof (`COUNTED` attached or
brought back, `HISTORY` never the stop's proof) and **no waiting is billed for that stop** (§6 Rating). With
`occurredAt` it **is** known: an attached proof then has no `lateAs`, and its waiting is billed. One saved to
history has `lateTimeKnown`, so if dispatch brings it back it loses its `lateAs` and its waiting is billed too.
Paperwork the driver signed on that visit is archived under the proof's own `supersededAt`, so "Use the
earlier proof" brings both back; if the stop has a current proof, its signatures stay with that one.

**Paperwork of an undone mistake.** Setting Failed, Cancelled or Assigned by hand and then At Pickup again
archives the signature the driver took, while their proof may still be on the phone. That signature opens
the paperwork gate for its own driver and becomes current again with the proof (`orderDocs.service
paperworkFor`). Not if it was archived with a proof, and not if the driver has arrived at the
stop by themselves since: then the document must be signed again.

**Document signatures** (`POST /:id/documents/:kind/sign/:leg`, `orderDocs.service.sign`) follow the same
idea, `occurredAt` included (that is the time printed on the document). From a previous driver, on a closed-off order, or after dispatch ended the driver's visit (the order is
back before the stop, or an earlier signature fills it), a signature is stored already archived and answered
200, never 409. This is judged again under the order's row lock when the file has been stored. Only current signatures are listed, open the paperwork gate or count as "already signed".
A storage failure is a 503. Once the signature is saved, a signed copy that cannot be made is only
logged (`signedUrl: null`), because an error would make the phone send a signature that is already there.

### 4.7 Drivers — `/drivers`

| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | `/me/consignments?includeDelivered=` | driver | my jobs |
| POST | `/me/locations` | driver | batch of GPS pings |
| POST | `/me/shift` | driver | clock on / off |
| GET | `/?q=&includeInactive=&onShift=` | operator+ | roster with live load |
| GET | `/locations/latest?withinMinutes=&onShiftOnly=` | operator+ | live positions |
| GET | `/:id/last-position` | operator+ | one driver's last known position, **any age**, straight from `driver_positions` (no routing call); `{ data: null }` if they never reported, 404 for an unknown driver. The console's live-location window falls back to it when the driver has dropped off the live list |

**My consignments**: `driverId` comes from the token (`req.user.driverId`), never from the URL. Excludes
`DELIVERED` unless `includeDelivered=true` ("what is left to do, not a growing history"), and `FAILED` /
`CANCELLED` always. `scope=delivered` is ordered by `deliveredAt`, newest first. Each row:
`id, orderNo, status, priority, taskType, generalNote, client { name }, sender* (name, phone, line1,
province, city, instructions, lat, lng), pickupAfter, receiver* (…, notes, lat, lng), deliverBefore, items [{ id, barcode,
description, qty, weightLb, lengthIn, widthIn, heightIn }], proofs [{ leg, capturedAt }]` and
`clientReference`, plus a computed **`nextAction`** so the app never re-encodes the state machine. The pins
(`senderLat` … `receiverLng`, a number or null, always there) are for the 100 m rule, which app 1.2.0 checks
itself before it queues an Arrived. While order chat is on, each row has `chatUnread` (§4.11).

**Orders waiting for a route are left out**: an order still at `ASSIGNED` that is on one of the driver's
unfinished routes but was never Sent with it (`routes.service.hiddenFromDriver`). It appears when the route
is Sent, comes off it, or is cancelled. Work already started is never hidden. An app older than 1.2.0
(`X-App-Version`, or none) shows one route only, so there the orders of the other Sent routes wait too.

```
ASSIGNED → START_PICKUP · EN_ROUTE_TO_PICKUP → ARRIVE_AT_PICKUP · AT_PICKUP → CAPTURE_PICKUP_PROOF
PICKED_UP → START_DELIVERY · EN_ROUTE_TO_DELIVERY → ARRIVE_AT_DELIVERY · AT_DELIVERY → CAPTURE_DELIVERY_PROOF
DELIVERED → NONE
```

**Shift**: `{ onShift: boolean }` → `{ id, name, onShift, shiftStartedAt, shiftEndedAt }`. Rules in §3.

**Locations**: `{ pings: [{ lat, lng, accuracyM?, speedMps?, headingDeg?, consignmentId?, recordedAt? }] }`,
1–200 per request (the phone buffers offline and flushes). Returns
`{ accepted, position: { lat, lng, recordedAt } }` — `accepted` is always `0` now that no history is
kept, and stays in the shape so installed driver apps keep working. Rules (`locations.service`):

- A ping in the future is rejected; missing timestamps are spaced 1 ms apart so "latest" is never
  ambiguous.
- The **live row** (`driver_positions`) is upserted with the newest ping — one database write per
  batch — but only if its `recordedAt` is not older than what is stored, so a late buffered batch
  cannot rewind the pin.
- **No history is kept.** The GPS trail (`driver_locations`, `GET /:id/trail`) was removed as unused;
  where a driver went cannot be replayed. The POD coordinate (`podLat`/`podLng`/`podAccuracyM`/
  `podFixAt`: the phone's own, or copied from the live row at capture, §4.6) is unaffected.
- An unknown `consignmentId` is stored as sent, not rejected — `driver_positions` has no FK on it,
  so a reseed must not break position reporting.

**Latest**: reads `driver_positions`. A driver is **live** when `onShift` **and**
`recordedAt` is within the window — default `POSITION_LIVE_SECONDS` (120), overridable with
`withinMinutes` (1–1440; no default on purpose so it cannot silently widen the window). `onShiftOnly`
defaults to `true`. Returns `{ data: [{ driverId, name, lat, lng, accuracyM?, speedMps?, headingDeg?,
recordedAt, mapColorIndex? }], meta: { withinSeconds, onShiftOnly } }`.

### 4.8 Dispatch map — `/map` (operator+)

**`GET /pins`** — every task as a waypoint, in one request, with facet counts. Query:

| Param | Meaning |
|---|---|
| `tab` | `unassigned` \| `assigned` \| `completed`; filters rows **but not counts** |
| `driverIds` | CSV or repeated; orthogonal to `tab` (unassigned by driver is honestly empty) |
| `clientId` | exact |
| `q` | 1–100 chars over `orderNo`, `clientReference`, `receiverName`, `receiverCity` |
| `from`, `to` | on the **`deliverBefore`** axis (the dispatch map bounds by deadline); send instants |
| `completedSince` | default now − 24 h; delivered, failed and cancelled tasks closed before this are dropped (by `deliveredAt`, or by the event that closed them), open tasks always show |
| `limit` | ≤ 5000, default 5000 — a circuit breaker, not a page size |

Rows are ordered `deliverBefore asc, createdAt asc` so the sidebar never reshuffles between refetches.

Pin DTO:

```
id, orderNo, clientReference, status, taskType, priority,
route { id, routeNo, routeDate } | null, // the unfinished route it is on, so the console can say "already on Route 1"
lat, lng,                      // = receiver coordinates when plottable, else null
senderLat, senderLng, receiverLat, receiverLng,
clientName,
senderName, senderLine1, senderProvince, senderCity,
receiverName, receiverLine1, receiverProvince, receiverCity,
totalQty, pickupAfter, pickupBefore, deliverAfter, deliverBefore,
driver { id, name, colorIndex } | null
```

**Plottable** means non-null, finite, within range and not `(0, 0)` (a half-filled form or failed
geocode). Both ends' coordinates and addresses ship so the console can plot either end; the server's
`lat/lng` is always the receiver.

`meta`: `{ counts: { unassigned, assigned, completed }, byStatus, byDriver, unmappable, total, returned,
truncated }`. `counts` and `total` come from a single `groupBy(status)` folded through
`MAP_TAB_STATUSES`, so badges always sum to the total. They respect every filter **except `tab`**, so
switching tabs never moves the numbers. `byDriver` merges the roster (including inactive drivers still
holding open work) onto the counts. `unmappable` counts returned pins with null coordinates.

Deliberately absent from a pin: items, `generalNote`, sender contact details, proofs, tracking events.
Those belong to `GET /api/consignments/:id`.

**`GET /drivers?includeInactive=`** (default `true`) — the DRIVERS-tab roster:
`[{ id, name, code, active, onShift, colorIndex, assignedCount }]`. With `includeInactive=false`,
deactivated drivers are dropped unless they still hold open work.

**Colours**: `drivers.mapColorIndex` is an index into an 8-colour palette (`MAP_COLOR_COUNT`), assigned
least-used-first at driver creation (`map.service.nextColorIndex`), never unique; drivers created before
the column fall back to a hash of the id. Colour is never the only encoding.

### 4.9 Routing — under `/consignments/:id` (operator+, needs the routing engine)

**`GET /:id/nearest-drivers?withinMinutes=&includeUnlocated=&limit=`** — ranks assignable drivers by
drive time to the order's **pickup** (sender) coordinate.

- Candidates: active **and** on-shift drivers (`LEFT JOIN driver_positions`, so a clocked-on driver whose
  phone has not reported is still a candidate; they come back with `ranked: false` and sort last when
  `includeUnlocated=true`, the default). `withinMinutes` 1–1440, default 3. `limit` 1–100, default 50.
- One Google Routes matrix call ranks all located drivers. If the engine is unreachable the service falls back to
  straight-line haversine distance, leaves `durationS` null (a faked speed would lie), and says so:
  `meta.source` is `engine` | `straight-line` | `none`, with a `warning` string when degraded.
- Sort: ranked first, then `durationS` (or `distanceM` when degraded), then lower `activeLoad`, then
  name (so the list never reshuffles arbitrarily between polls).
- Per driver: `{ driverId, name, code, mobile, colorIndex, activeLoad, lat, lng, recordedAt, accuracyM,
  staleSeconds, durationS, distanceM, ranked }`. Meta: `{ source, warning, rankedCount, unlocatedCount,
  totalCandidates, trafficAware }` (`trafficAware` is true unless `GOOGLE_ROUTES_TRAFFIC=TRAFFIC_UNAWARE`).

**`GET /:id/driver-route?driverId=`** — the road line from the driver's last position to the pickup.
**Always 200.** Success: `{ available: true, points: [[lat, lng], …], distanceM, durationS, staleSeconds }`.
Otherwise `{ available: false, reason: 'no-position' | 'no-road-route' | 'engine-unavailable', warning }`.
The position is deliberately not windowed by recency; `staleSeconds` reports its age instead.

**The Google Routes client** (`routing.google.ts`): `computeRoutes` and `computeRouteMatrix`, travel
mode `DRIVE`, `AbortSignal.timeout(GOOGLE_ROUTES_TIMEOUT_MS)` (5 s); same four functions as the OSRM
client it replaced — `routeTo`, `matrixTo`, `routeThrough`, `optimiseTrip` — and the same contract, so
the two services calling it did not change. "No road" answers return `null`; everything else throws
`RoutingUnavailableError`. **GeoJSON is `lon,lat`; the flip to `[lat, lng]` happens here, once** — the
client requests `GEO_JSON_LINESTRING` so there is no encoded polyline to decode. It **is** traffic aware
(`GOOGLE_ROUTES_TRAFFIC`, default `TRAFFIC_AWARE`), so the clock is as trustworthy as the ordering.
**Planned routes no longer use this client** (below): `optimiseTrip`, `routeThrough` and
`routes.plan.chooseOpenEnd` are left from when they did, and nothing calls them.

Three things exist only because the engine is now metered:

- **Field masks.** `X-Goog-FieldMask` decides the price as well as the payload, so each call names the
  narrowest set that answers it — the matrix asks for no geometry, since it does not need it and it
  costs more.
- **A TTL cache and in-flight coalescing.** Identical requests answer from memory for
  `GOOGLE_ROUTES_CACHE_TTL_MS` (1 h) and the driver matrix for `GOOGLE_MATRIX_CACHE_TTL_MS` (1 min), and
  concurrent duplicates share one request. A planned route's line is no longer regenerated on read at
  all: it is saved (§4.10).
- **A daily budget.** `GOOGLE_ROUTES_DAILY_BUDGET` (2500) is a circuit breaker, not a billing
  guarantee: past it the engine reads as unavailable and everything degrades the way it already does for
  an outage. A runaway loop against a metered API produces a bill rather than an error, and a bill is
  the one failure nobody notices until the month ends.

**The planner** (`routing.optimization.ts`) is a different Google product, **Route Optimization**
(`optimizeTours`), signed in to with a service account (`GOOGLE_APPLICATION_CREDENTIALS`, §7), not the
Routes key. `optimiseTour` finds the visiting order, `fixedTour` keeps the order given and returns its
line, km and times; both are one call with traffic and without toll roads, minimising driving time. The
end stays open unless the route names one.

- **No stop limit of ours.** The solver gets 30 s up to 100 stops, 45 s up to 1,000, 120 s beyond
  (`solveSeconds`). Google cuts a request off after 60 s, so above 1,000 stops `X-Server-Timeout` asks for
  longer.
- **Delivery times** (`deadlines`) are **soft**: an hour late costs 1,000 against 1 for an hour of
  driving, so a deadline is met whenever it can be, and a stop is never left out for one. Google refuses
  a deadline outside its planning period (48 h, or 10 min per stop when that is longer): one already
  passed is sent as the departure time, one beyond the end is left out.
- **The departure is pinned** (`departAt`, else now). Left free, Google may move it later at no cost, and
  every arrival read back would be wrong.
- **A daily limit in stops**, `ROUTE_OPTIMIZATION_DAILY_STOPS` (10,000), because Google charges per stop.
  Counted per business day, in memory, per process, once Google's sign-in has worked. It is separate from `GOOGLE_ROUTES_DAILY_BUDGET`, so
  a day of planning cannot switch the driver ranking off, or the other way round.
- Answers `arrivals` (per stop, driving time only) and `unplaced`: stops Google found no way to are put
  last, never dropped. Every failure is a `RoutingUnavailableError`.

### 4.10 Planned routes — `/routes` (operator+; `/mine` and `/me` are driver-only)

A route is a **plan**: an intended visiting order with a start and an optional end. It gates nothing —
the server never enforces the order and the lifecycle is unchanged. `routes.service` plans, reads and
edits a route; `routes.dispatch.{service,repository}` hold the two actions that change orders and a route
together, **Assign & route** and **Cancel route**.

**A driver has any number of routes a day.** Each is Route 1, 2, 3… for that driver on that business day
(`routeNo` + `routeDate`, unique together, `multiRoute.sql`). A number never changes and is never given
out again: cancel Route 2 and Route 3 stays Route 3. A route not finished today stays, with its date, and
tomorrow starts at Route 1 again. **An order is on at most one unfinished route**, checked with the orders
locked while saving.

| Status | Meaning |
|---|---|
| `ACTIVE` | unfinished. A **Draft** until it is Sent (`sentAt`) |
| `COMPLETED` | nothing left to deliver and at least one stop was delivered. Closes by itself, with the last delivery or when the last open stop goes. Shown until the end of that business day |
| `SUPERSEDED` | cancelled, or left without any stop. Never shown |

| Method | Path | Body | Behaviour |
|---|---|---|---|
| POST | `/plan` | `{ driverId, consignmentIds, clientKey, start?, end?, meetDeadlines?, moveIds?, routeId?, version? }` | **Assign & route in one step.** Without `routeId`: a new route (201), needs `start` and at least two orders; `meetDeadlines` defaults to true. With `routeId` + `version`: adds to that route (200), which keeps its own start, end and, unless told otherwise, its own choice. Rules below. Answers the route DTO plus `late` and `unplaced` |
| DELETE | `/:id` | `{ version, orders: 'unassign' \| 'cancel', reason? }` | **Cancels one route**; the driver's others are not touched. `unassign`: what is not collected goes back to `UNASSIGNED`, whatever step it was at, and parcels already in the van stay with the driver as ordinary jobs. `cancel` (`reason` ≥ 3 required): everything not delivered becomes `CANCELLED`, `isOverride`, with that reason. Answers `{ routeId, routeNo, unassigned, cancelled, kept }`. 409 `ROUTE_CHANGED` on a stale `version`: stops a colleague added are not cancelled unseen |
| GET | `/driver/:driverId` | | `{ routes: RouteDto[], nextRouteNo }`: the unfinished ones of any day, then those finished today. 200 with an empty list when there are none. **No Google call** |
| POST | `/` | `{ driverId, consignmentIds, start, end?, clientKey? }` | The older create, for a console tab that was open during the deploy: orders the driver already has, planned for least driving. It makes the next number and moves nothing. 409 for an order that is on another route |
| PATCH | `/:id/sequence` | `{ consignmentIds, version, recalculate?, meetDeadlines? }` | `consignmentIds` must be an **exact permutation** of the current stops (400 otherwise). Stale `version` → 409. Sets `sequenceSource: MANUAL`, `version` +1. **No Google call** unless `recalculate: true`. `meetDeadlines` is sent only with an applied proposal (the optimise **Apply**): it is saved as the route's choice, and the source is `OPTIMISED`. The same order with another choice does not raise the version, since the phone has nothing new to learn |
| DELETE | `/:id/stops/:consignmentId?version=N` | | takes one stop off and renumbers; the order keeps its driver. No Google call. The phone keeps it until a Resend; an order it did not list yet becomes an ordinary job there at once, and he is told. 409 on a stale `version`, or if it is the only stop ("Cancel the route instead"); 404 if the order is not on the route |
| POST | `/:id/recalculate` | `{ version }` | draws the saved order through Google and saves the line, the totals, `calculatedVersion` and `calculatedAt`; answers `late` and `unplaced` too. 409 on a stale `version`, 503 if the engine is down |
| POST | `/:id/optimise` | `{ meetDeadlines? }` or nothing | **preview only, saves nothing**, not even the choice: `{ consignmentIds, version, meetDeadlines, unchanged, current, proposed, saves, late, unplaced }`. `unchanged` looks at the work ahead only. `current` and `saves` are null unless the saved totals are those of the route as it is: drawn for this `version`, with nothing delivered since. 503 if the engine is down, 409 if nothing is left to deliver |
| POST | `/:id/send` | | `{ route }`. Stamps `sentAt` / `sentById` / `sentVersion` (`firstSentAt` once), stores the `sentStops` copy and `sentLine`, the saved line when it was drawn for this version. Pressing it twice sends one message. 409 if the route is not ACTIVE |
| GET | `/mine` | | **Driver only.** `{ data: DriverRoute[] }`: every route he was Sent, unfinished first, then those finished today |
| GET | `/me` | | **Driver only**, for apps older than 1.2.0: one route, or `{ data: null }`. The one with work under way, else one already begun, else the one Sent first, so it stays the **same** route until its work is done |

**What `POST /plan` checks** (`sortPlanOrders`, pure, and again under the locks in `savePlan`):

- Unassigned orders are assigned. Orders the driver already has keep their status. One already on the
  route being added to is left alone.
- Orders of another driver, or on another of this driver's routes, move **only if named in `moveIds`** —
  what the operator saw and agreed to — and only while not collected. An order moved from a driver starts
  again at `ASSIGNED`, so the new one is not billed the old one's waiting; so does one that was started and
  moves between two routes of the same driver.
- Collected by another driver or on another route, delivered, failed, cancelled, cancelled in the Ops
  Log, or without a delivery pin: refused. **One refused order saves nothing**: 409 `ORDERS_CHANGED`, with
  `details.orders: [{ id, orderNo, clientReference, reason }]` and up to five of them in the message.
- The driver must be active and on shift, before and after Google has answered.
- **Nothing is ever half saved.** Google is asked first, outside any transaction; then the driver, the
  orders and the routes are locked and everything is checked again, because planning takes seconds.
  Whatever changed meanwhile is a 409 (`ORDERS_CHANGED`, `ROUTE_CHANGED`), an engine failure a 503, and
  in both cases orders and routes are as they were.
- **`clientKey` makes a repeat harmless.** A double click, or the same request sent again after its answer
  got lost, answers 200 with the route the first one made. While the first is still running, the same request
  waits for its answer, so Google is not asked, or paid, twice (per process). An Add whose orders are all on the route
  already does the same.

**Planning.** Orders whose pins lie within **15 m** become one waypoint with consecutive seqs
(`groupByPin`), due at the earliest of their `deliverBefore` times. The van leaves now, or when the last
order still to be collected may be picked up if that is later (`departureFor`). Finished stops stay in
front and are not sent to Google. A route on the road is planned on from the door it delivered to last, or
from its start again while any order on it still has to be collected (`workAhead`). `late` is
`[{ consignmentId, orderNo, clientReference, arrivesAt, dueAt }]` and `unplaced`
`[{ consignmentId, orderNo, clientReference }]`. They are in the answer only and not stored: every stop is
on the route whatever they say.

**Route DTO:** `{ id, driver, routeNo, routeDate, status, version, start, end, sequenceSource, optimisedAt,
meetDeadlines, createdAt, stops: [{ seq, consignmentId, orderNo, clientReference, status, priority, receiver*,
pickupAfter, deliverBefore, lat, lng, issues[] }], points, distanceM, durationS, accurate, calculatedAt,
geometryError: null, needsReview, progress: { delivered, total, pickedUp }, nextSeq, sent: { at, version } |
null, changedSinceSent, trafficAware }`. The saved `plannedLine` is drawn with `accurate: true` when
`calculatedVersion === version`; otherwise straight segments, `accurate: false` and the last calculated km
and time. When `changedSinceSent`, the console offers a Resend.

**Stop issues** are derived on every read, never stored: `delivered`, `reassigned` (order now on another
driver), `unassigned`, `address-moved` (the order's pin is more than 50 m from the stop's), `out-of-order`
(delivered while an earlier stop is not). Any issue except `delivered` and `out-of-order` sets `needsReview`.

**What the phone gets** (`DriverRoute`, both `/mine` and `/me`): the order as **last Sent** (`sentStops`),
less orders no longer his or closed off, renumbered, `version` = `sentVersion`: `id, routeNo, routeDate,
status, version, sentAt, start, end, progress, nextSeq, line, stops`. Each stop has `lat`/`lng` as planned
and `pin`, where the order is delivered **now**, so navigation follows a corrected address at once. The
route-run fields are in §4.18. No Google call: phones poll it. **Orders of a route that was not Sent are
hidden** from `/drivers/me/consignments` (§4.7), so nobody starts on them loose.

**Orders that change leave their route by themselves** (`dropStopsForOrders(ids)`, after any unassign,
driver swap, failure or cancellation, and after a delivery): the stop goes, the rest renumber, `version` +1
and, when the phone was up to date, `sentVersion` with it, so no Resend is needed. It leaves `sentStops`
too, or an order restarted with the same driver would be back on the phone without a Send. Every stop of
the route is checked, so one that an earlier call missed goes with the next. A route with
nothing left to do closes. A delivered stop stays. No push of its own, no Google call, and it **never throws**: a plan can
never fail a status change. A corrected delivery address moves the stop's pin instead (`moveStopPin`,
`version` +1, so it does need a Resend for the line).

**Pushes** (`routes.notify.ts`, fire-and-forget, the `jobs` channel). **One operator action sends each
driver at most one message**, always with the route's number, and never about work his phone did not list:

| When | `kind` | Text |
|---|---|---|
| first Send | `route-assigned` | "Route 2: 21 stops" · "Pickup at {start label}" |
| Resend after a change | `route-updated` | "Route 2 updated" · "22 stops. Open the app for the new order." |
| stops moved to another of his routes | `route-updated` | "Route 1 updated" · "2 stops removed", or "2 stops and 1 more job removed" with jobs he had begun that no Sent route listed |
| Cancel route | `route-cancelled` | "Route 2 cancelled" · "21 jobs removed, 4 parcels still with you", or with the orders cancelled "21 jobs removed. Return 4 parcels to dispatch." |
| Assign & route takes orders from another driver, or only such begun jobs from him | `task-removed` | "4 jobs removed from your run" |
| × on an order his phone did not list yet | `task-assigned` | "New job assigned" |

Planning, adding, reordering, × and automatic drops push nothing about the route. `data` is `{ kind,
routeId }`. A route that was not Sent is cancelled silently, but for jobs on it he had already begun.

Two rules carry the design: **reads never call Google** (the line is drawn on plan, recalculate and the
optimise Apply, and saved with the `version` it was drawn for), and **the computer suggests, the operator
decides** (optimise is a preview; the read draws whatever is saved, even when it is worse).

### 4.11 Chat — `/chat`

Router-level gate is `requireMinRole('driver')`, so drivers reach chat. What keeps it safe is that
**every `/:id` route runs `requireConversationMember`**: membership, not role, and 403 for both "not a
member" and "no such conversation", with no admin bypass. Two things stay staff-only: creating a space
and adding members.

**The driver rule in one line: dispatch opens conversations, drivers reply to them.** A driver's
directory is empty and `POST /conversations/direct` from a driver is 403. An operator may open a direct
thread with a driver. Spaces may not contain drivers (`assertEligible(…, allowDrivers=false)`). The chat of an
order he holds is the exception: he may write there first (below).

| Method | Path | Who | Body / query → result |
|---|---|---|---|
| GET | `/directory?q=` | any (drivers get `[]`) | active users except yourself, matched on name or email; drivers included so dispatch can address them |
| GET | `/conversations` | any | inbox: each conversation with last message, unread count, members. The chats of orders are not in it |
| POST | `/conversations/direct` | operator+ | `{ userId }` → **201 created / 200 existing** (idempotent via `directKey`); self → 400; unknown, inactive or otherwise ineligible target → uniform 404 |
| POST | `/conversations/spaces` | operator+ | `{ name (1–120), description? (≤500), userIds? (≤50) }` → 201; creator is `OWNER` |
| GET | `/conversations/:id` | member | conversation DTO |
| PATCH | `/conversations/:id` | member | `{ name?, description? }` — spaces only; DIRECT → 409 |
| GET | `/conversations/:id/messages?limit=&before=\|after=` | member | keyset paging, `limit` 1–100 (default 50), newest first; `before` and `after` are opaque cursors and mutually exclusive → `{ data, meta: { hasMore, nextCursor } }` |
| POST | `/conversations/:id/messages` | member, rate-limited | `{ body (1–4000), clientMessageId (uuid) }` → **201 / 200 replay** of the same `clientMessageId` |
| POST | `/conversations/:id/attachments` | member, rate-limited | multipart field `file` (≤ `CHAT_MAX_FILE_BYTES`, **any type**) + `clientMessageId` + optional `body` → 201 / 200 |
| GET | `/conversations/:id/messages/:messageId/attachment` | member | `{ messageId, name, mime, bytes, isImage, downloadUrl, viewUrl? }` — signed links, `viewUrl` only when magic bytes say PNG/JPEG/WebP |
| POST | `/conversations/:id/members` | operator+, member | `{ userIds (1–50) }` — spaces only (409 on DIRECT); re-adding is a no-op; drivers refused |
| DELETE | `/conversations/:id/members/:userId` | member | spaces only |
| POST | `/conversations/:id/leave` | member | spaces only |
| POST | `/conversations/:id/read` | member | `{ lastMessageId }` → `{ lastReadAt }`; the marker only ever moves forward |

DTOs: **Conversation** `{ id, type: 'DIRECT' | 'SPACE' | 'ORDER', name (computed for DIRECT from the
counterpart, for ORDER the order's main number), description, counterpart (DIRECT only), memberCount, members: [{ userId, role, joinedAt,
user }], createdById, lastMessageAt, createdAt, updatedAt }`. **Message** `{ id, conversationId,
senderId, type, body, clientMessageId, createdAt, attachment: { name, mime, bytes, isImage } | null }`
— never a storage path. **Participant** `{ id, name, email, role }` only.

Attachments: uploaded **before** the message row is written (so a row can never point at a file that was
not stored), to the private `chat-attachments` bucket at `{conversationId}/{randomUUID}`; the original
filename is stored on the row, sanitised, and never used in the path. Download links set
`Content-Disposition: attachment`; only sniffed images get an inline `viewUrl`.

Rate limit (`chat.rateLimit.ts`): in-memory token bucket per user, burst 20, refill 2 per second, 429
`TOO_MANY_REQUESTS`. It exists to stop one buggy tab flooding Realtime; replace it with a shared store
before running more than one process.

Realtime: the service does nothing; a Postgres trigger fans each new message out to every member's
personal topic `chat:<userId>:inbox` as `chat.message.created`, and membership changes as
`chat.membership.changed`. The broadcast payload is built in `prisma/sql/chat.sql` and **must stay
structurally identical to the Message DTO**. Delivery is best-effort; the client reconciles with
`GET /messages?after=` on subscribe, reconnect and tab focus.

**The chat inside an order** (`chat.order.{routes,service,repository}.ts`; `ORDER_CHAT_ENABLED`, default `false`).
One thread per consignment, between dispatch and whichever driver has the order. It is an ordinary
conversation of type `ORDER` with `chat_conversations.consignmentId`, so messages, attachments, paging, "read"
and the rate limit are the routes above; only opening it is new:

| Method | Path | Who | Result |
|---|---|---|---|
| POST | `/consignments/:id/chat` | operator+, or the driver whose order it is (on his phone, not closed off) | the conversation, made on first use → **201 created / 200 existing**. 403 for a driver whose order it is not, or an unknown id; 404 for an operator |

- **Who may use it.** Any operator, without being a member. The driver only while the order is his, open, and on
  his phone (`isOpenTo`); a member row alone is not enough. Its one `chat_members` row is the driver's.
  `requireConversationMember` checks this on every request.
- **It follows the order.** Every write of `consignments.driverId` calls `syncOrderChatDriversTx` in the same
  transaction: the old driver is out, the new one in, and a `SYSTEM` line says so ("Driver changed: Ali → Bilal").
  The caller passes who had each order **before**: a driver without an app login is never in the chat, but is named.
  The new driver sees only what was written since he got the order (`joinedAt`), attachments included.
- **The `order` block**, on the conversation and as `meta.order` on every page of messages: `{ consignmentId,
  number, driver: { id, name } | null, closed: { code, message } | null, people: [{ id, name, role }] }`.
  `people` names the writers, because operators and earlier drivers are not members. `closed` is why nobody can
  write now: `FAILED`, `CANCELLED`, `NO_DRIVER`, `NO_LOGIN`, or `NOT_SENT` (its route was not Sent, so the driver
  cannot see the order). Dispatch may still read.
- **Writing to a closed chat** is 409 `CHAT_CLOSED` (`details.reason` = the code), before any upload. If the
  driver changed while an operator was writing, the answer is 409 `CONFLICT` and nothing is stored. Renaming it
  or editing its members is a 409.
- **Unread.** What the operators have read is one mark for all of them (`opsLastReadAt`): one of them opening it
  clears the badge for everybody. `chatUnread` is on every row of `GET /consignments` (driver messages no operator
  has read), on `GET /consignments/:id` and on `GET /drivers/me/consignments` (for the driver: what dispatch wrote
  since he last looked), one query per list. `GET /alerts/updates` lists the same chats, so if
  `unreadForOperators` changes, `unreadChatsSince` in the alerts repository must change with it.
- **Realtime.** The driver hears it on his inbox like any chat. Operators get `order.chat.changed` `{ id:
  consignmentId, op: 'driver' | 'staff' | 'read' }` on `dispatch:tasks`: ids only, under its own event name, so a
  message never makes the map refetch. The push has the ordinary kind `chat-message` plus `consignmentId`, with the
  order's number as its title. It goes to the driver the message was written to (`findDriverPhone`), not to the
  member of the moment: the order may have gone to the next driver in between.
- **The switch** is one for both sides. Off: every route above answers 409 `ORDER_CHAT_OFF` for an order's chat,
  also one opened before; no `chatUnread` anywhere; `orderChat: false` on `/auth/me`. The driver is still kept in
  step, so switching it on again is safe. **Switch it on only when every driver has app 1.2.0**: an older one
  shows the push and nothing else.

---

### 4.12 Clients — `/clients`

The companies whose parcels move. Admin-managed, and **listing or reading them is admin-only too** —
the console shows them under Finance → Clients (`/finance/clients`; the old `/clients` redirects).
Operators reach customers only through `/search` and `/quick`. The code prefixes every order number
the client is ever given. The stored address is no longer copied into a consignment's sender.

| Method | Path | Who | Body / query | Notes |
|---|---|---|---|---|
| GET | `/` | admin | `?includeInactive=true` to include retired | ordered by name |
| GET | `/search` | operator+ | `?q=` (2–80) | the quote window's and consignment form's customer picker: active customers; phone hits first (any formatting, ≥ 4 digits), then name / contact / code prefix / email; at most 20 |
| POST | `/quick` | operator+ | `{ name, phone (≥ 7 digits), email?, company? }` | 201; operator quick-create, see below |
| GET | `/:id` | admin | | 404 if unknown |
| POST | `/` | admin | `{ name (1–120), code (2–6 alphanumeric), address? }` | 201; name and code unique case-insensitively → 409; the code is upper-cased |
| PATCH | `/:id` | admin | `{ name?, code?, active?, address? }` (at least one) | **409 on a code change once the client has orders** |
| DELETE | `/:id` | admin | | 204; **409 if any order or customer shift references it** ("deactivate it instead") |

DTO: `{ id, name, code, active, address, usageCount, createdAt, updatedAt }`. `usageCount` is the
number of consignments referencing the client; the console offers Delete only at zero.

**The code is frozen once the client has orders.** It is stamped into every order number already
issued and into `order_counters`, so changing it would leave `DRZ-20260813-0001` belonging to a client
now called something else. Renaming stays free at any time.

**The address is a value object, replaced wholesale.** Sending `address` sets all ten columns,
`address: null` clears them, and omitting the key leaves them alone — there is no field-by-field
merge, which is what stops a sequence of individually valid PATCHes from adding up to an address with
no coordinates. Inside the object `line1`, `city`, `lat` and `lng` are **required**, so a half-filled
address is unrepresentable rather than merely discouraged. `contactName`, `phone`, `email`, `province`
(a two-letter code), `postcode` (normalised to `A1A 1A1`) and `instructions` are optional. The DTO
returns `address: null` until the row is complete enough to prefill an order and route it.

`GET /api/reference` carries the same `address` on each client, so the consignment form prefills the
sender without a second request.

**There is no walk-in.** Every consignment and every quote belongs to a real, existing, active
customer — no built-in `WLK` account, no free-text customer name on an order. A customer who is not on
file yet is quick-created on the same page and picked straight away.

**Retiring the old walk-in data.** The legacy `WLK` "Walk-in" customer and every order under it
(test data) were deleted outright, so no customer row is special any more. After the backend that no
longer uses it is live, `npm run db:removeWalkIn` drops `consignments."customerName"`. That file is
opt-in — every other `db:*` script skips it — because a still-deployed old build selects the column and
would 500.

**Operator quick-create** (`POST /quick`, from the Quick quote window and the consignment form's and
edit window's customer picker) is the one client write an
operator may make. The console searches by phone first; only when nothing matches does it offer
"+ New customer". The body is a name, a phone and optionally an email and company (`company` becomes
the client name when given) — no address, billing left at defaults. **The code is generated, never
sent** (`clientCode.ts`): initials of a two-plus-word name (at most 4), else the first three
characters, then `base`, `base2`, `base3` … — skipping taken codes and `RESERVED_CODES` (the seeds'
prefixes; `WLK` is an ordinary code now), retried on a lost race. Duplicates are refused, not merged:
the same phone (last ten digits, active or not) or the same name is a 409 telling the operator to pick
that customer. No name is reserved — a customer called "Walk-in" is created like any other.

### 4.13 Drivers — roster writes and documents

The Drivers tab owns the roster, and all of it is operator+. **Nobody can delete a driver**, admins included:
one who has left is deactivated, because a delete would erase who delivered what. (The two delete routes,
`/api/drivers/:id` and `/api/users/drivers/:id`, are gone.) `code` is what the screens call the **External ID**:
optional, and unique when there is one, whatever its capitals.

A driver is **in-house** (`inHouse`, our own) or normal. That changes one thing: the phone app of an in-house
driver shows the vehicle inspection form (`GET /api/auth/me`, §3).

| Method | Path | Who | Body | Notes |
|---|---|---|---|---|
| GET | `/api/drivers` | operator+ | | the roster (§4.7). Rows carry `email`, `inHouse` and `defaultPassword`: true while the login still has `DEFAULT_DRIVER_PASSWORD` |
| GET | `/api/drivers/:id` | operator+ | | one driver with live load, linked login, `inHouse`, `defaultPassword` and signed document links |
| ~~POST~~ | ~~`/api/drivers`~~ | — | — | **Removed** — use `POST /api/users/drivers`, which creates the login too. Was: 201; claims a `mapColorIndex` least-used-first; duplicate `code` is a 409 |
| PATCH | `/api/drivers/:id` | operator+ | `{ name?, code?, mobile?, email?, inHouse?, active? }` | a blank `code` is stored as null; deactivating closes an open shift and stamps `shiftEndedAt` |
| POST | `/api/users/drivers` | operator+ | `{ name, code?, mobile, email, password, inHouse? }` | 201 `{ driverId, email }`. Creates the roster row **and** its app login in one step, with the email and password the operator typed. The email is trimmed and lowercased; the password is 8–72 characters and never trimmed. An email any account holds (staff, driver, or a leftover Supabase account with no profile) is a 409 "That email already has an account". Rolls the driver back if the login fails. `POST /api/drivers` no longer exists, so a driver who cannot sign in cannot be made |
| POST | `/api/users/drivers/:id/password` | operator+ | `{ password, email? }` | 200 `{ driverId, email }`. Sets the password, and Supabase ends the driver's sessions: the app asks them to sign in again when its access token runs out, within about an hour. **403 when the linked account is no longer a driver's** (a driver promoted to staff keeps the link), for admins too. A driver with no login needs `email` (else 400 with `details.email`) and gets one. For a driver who has a login, `email` must match it (ignoring capitals), else 409: this never changes an address. 404 no such driver |
| POST | `/api/users/drivers/import` | operator+ | `{ rows }`, 1–100 | many at once, below |
| GET | `/api/drivers/:id/documents` | operator+ | | `{ driverId, photoUrl, idCardUrl }`, both signed, null when absent |
| POST | `/api/drivers/:id/documents/:kind` | operator+ | multipart, field `file` | `kind` is `photo` or `id-card`; PNG/JPEG/WebP by magic bytes |
| DELETE | `/api/drivers/:id/documents/:kind` | operator+ | — | Removes a wrong upload: clears the column first, then the Storage object; absent is a no-op. Answers with the fresh links |

Documents live in a third private bucket, `driver-docs`. **Object paths carry a random segment**, as POD
paths do. Unlike a proof, a replaced document's previous object is deleted explicitly once the new path
is committed — so a failed swap leaves the old document intact. Storage is written before the column,
never the reverse.

Both rosters — `GET /api/drivers` and `GET /api/map/drivers` — now carry a signed `photoUrl`, which
is what puts the driver’s own face on a map waypoint popup instead of a generic avatar. All of them are
signed in one Storage call (`signedUrls` in `utils/driverDocs.ts`).

`GET /api/users/unlinked-drivers` stays in `users` — it is about linking logins, not the roster.

**Many drivers from a spreadsheet** (`POST /api/users/drivers/import`; the console reads the file). Each row is
checked on its own and a refused one never stops the others:

- a **new** driver: `{ name, email, mobile?, code?, password?, inHouse? }`. Without a password they get
  `DEFAULT_DRIVER_PASSWORD` (`constants/drivers.ts`), and `users.defaultPassword` stays true until another one
  is set, whichever way;
- one who **is there already**: `{ updateId, name?, mobile?, code?, inHouse? }`. Only what is sent and not blank
  changes; an email or a password here is a `BAD_REQUEST`, so a file can never change how somebody signs in.

Always 200 with `{ created[{ index, id }], updated[{ index, id }], failed[{ index, code, message }], counts }`, by
0-based row `index`; `id` is the driver's. `code` is `BAD_REQUEST`, `CONFLICT` (email or External ID in use, also by
an earlier row), `NOT_FOUND` or `INTERNAL`. The rows are read and written in a fixed number of statements, and one
by one only if such a statement is refused; the logins are made 10 at a time. A driver whose login or profile
cannot be made is taken back whole. Sending the same rows again makes nobody twice: their emails are in use by then.

**Passwords are not stored.** No answer above carries the password, and `GET
/api/users/drivers/:id/credentials` is gone. `users."appPasswordEnc"` used to hold a sealed copy; nothing
reads or writes it now, and `npm run db:clearDriverPasswords` empties it. Logins made before this, with a
generated address (`drv-009@drivers.innovoxpress.com`) and password, keep working.

### 4.14 Release letter — `/consignments/:id/release-letter`

Paperwork a driver shows to have a shipment handed over: an airline release letter at a cargo desk, a
warehouse authority note. **Optional, at most one per order**, and nothing in the lifecycle depends on
it — an order without one behaves exactly as it always did.

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/:id/release-letter` | operator, or the assigned driver | `{ consignmentId, hasReleaseLetter, releaseLetterUrl }` |
| POST | `/:id/release-letter` | operator+ | multipart, field `file`; replaces whatever was there |
| DELETE | `/:id/release-letter` | operator+ | clears it; a no-op 200 when there is none |

The GET is the only one of the three a driver may call, through `allowOperatorOrAssignedDriver` —
showing the letter on the phone is the whole point of the feature, so the guard is ownership, not role.
Uploading and clearing are operator+, the same bar as editing the order the letter belongs to.
`releaseLetterUrl` is a short-lived signed link minted on read and **never stored**; it is `null` when
no letter has been uploaded, which is the normal case.

**PDFs are accepted here and nowhere else.** A release letter is usually a scanned or emailed PDF, so
`sniffPdf` was added *alongside* `sniffImage` rather than folded into it: `sniffImage`'s image-only
answer is what enforces POD's evidence rule, and widening it would let a PDF be stored as a signature.
Accepted: PDF, PNG, JPEG, WebP — by magic bytes, up to `ORDER_DOCS_MAX_BYTES`.

Files live in a **fourth private bucket, `order-docs`**, at
`{consignmentId}/release-letter-{uuid}.{ext}` (`consignments.storage.ts`, a near-copy of
`utils/driverDocs.ts` kept inside the module because only consignments need it). As with driver
documents the path carries a random segment and the write order is **storage → column → delete the old
object**, so a failed swap leaves the previous letter intact. Only `releaseLetterPath` is stored: the
extension is where the mime type comes from, so there is no name and no mime column.

`hasReleaseLetter` — a boolean, never the path — rides along on the detail DTO, the grid rows and a
driver's own job list, so the console can badge a row and the phone can show a button without a second
request.

### 4.14a Signature templates — `/clients/:clientId/signature-templates` (operator+)

Where on a client's own release letter / bill of lading the signature, printed name and date go, so a
signed copy can be stamped in place. One template per **(client, kind)** (`client_signature_templates`).
Module `src/modules/signatureTemplates/`, mounted before `/api/clients` with `mergeParams`; schemas in
`src/schemas/signatureTemplate.schema.ts`. `:kind` is the same slug as order documents
(`release-letter` / `bill-of-lading`, `KIND_SLUGS`). Every route is `authenticate` + `requireMinRole('operator')`,
the same bar as uploading an order document; an unknown client is 404.

| Method | Path | Body | Response |
|---|---|---|---|
| GET | `/:clientId/signature-templates` | — | `{ templates: TemplateDto[] }` |
| PUT | `/:clientId/signature-templates/:kind` | JSON `{ fields: SignatureField[], sampleFromDocumentId? }` | `TemplateDto`; upserts. `sampleFromDocumentId` copies that order document's file as the sample — it must belong to an order of this client and be of this kind, else **422** `SAMPLE_DOCUMENT_MISMATCH` |
| PUT | `/:clientId/signature-templates/:kind/sample` | multipart, field `file` | `TemplateDto`; upserts (fields untouched, `[]` if new). PDF/PNG/JPEG by magic bytes, up to `ORDER_DOCS_MAX_BYTES` |
| DELETE | `/:clientId/signature-templates/:kind` | — | 204; the sample object is removed best-effort |

`TemplateDto` is `{ kind, fields, sampleUrl, sampleMime, updatedAt }`; `sampleUrl` is a signed link like
an order document's, `null` with no sample. A `SignatureField` is `{ leg: 'PICKUP'|'DELIVERY', field:
'SIGNATURE'|'NAME'|'DATE'|'TIME', page, x, y, w, h }` — `DATE` prints the signing date ("Dec 12,
2026") and `TIME` the time ("2:05 PM"), both on the business clock, in **separate boxes** because
customer paperwork (Purolator's) has separate date and time spaces; our own docket prints them together
— page 0-based (0..199), coordinates fractions of the page
from the **top-left**; x, y in [0,1], w, h in [0.005,1], and the box must stay on the page (x+w, y+h ≤
1.001). At most 24 per template; the body is `.strict()`. Samples live in the `order-docs` bucket at
`templates/{clientId}/{kindSlug}-sample.{ext}`; a replacement with a different extension deletes the old
object after the row is updated. `signatureTemplates.service` also exports `fieldsFor(clientId, kind)`
and `templateSummary(clientId, kind)`, which re-validate the stored JSON and answer `null` when there is
no template or it is unreadable.

---

### 4.15 Printed documents — `label.pdf`, `docket.pdf`, `pod-report.pdf`

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/:id/label.pdf` | operator+ | one 4x6 label per piece, `inline` PDF |
| GET | `/:id/docket.pdf` | operator+ | one A4 sheet, receiver's copy over sender's, each barcoded. Proof prints at fixed spots on both copies once it exists: the DELIVERY proof fills (Received Date/Time), (Receiver Name) and (Receiver Signature); the PICKUP proof's signature sits on the (Shipper Signature) line under Office Use with its name and time beneath. No proof yet → blank lines (a paper form). A signature that is not PNG/JPEG or cannot be fetched prints nothing, never fails the PDF |
| GET | `/:id/pod-report.pdf` | operator+ | the proof report; **409 unless the order is `DELIVERED`** |
| GET | `/labels.pdf?routeId=r` or `?ids=a,b,c` | operator+ | the same labels for a whole route in visiting order, without a limit, or for up to 95 orders (`MAX_LABEL_ORDERS`) in the given order — §4.18 |

**Three documents, never one combined PDF.** Labels go on a thermal roll and the docket on office
paper — usually different printers — so a combined file would be split by hand every single time.
The POD report is separate for a different reason: it does not exist until the job is finished.

The module is `src/modules/documents/`: `documents.render.ts` holds the drawing and touches no
database (a row, a barcode buffer and any images in, a PDF out, which is what makes the layout
testable), `documents.brand.ts` holds the palette, the logo (`backend/assets/logo.png`, drawn on every PDF; git-ignore has an exception for it) and the shared formatters, and
`documents.service.ts` loads the row, fetches the proof images and streams the result. All three
URLs live under `/api/consignments/:id` because the document is about an order, the same reasoning
as `routing`.

**The POD report** is one A4 sheet with a ~255pt block per stop — consignment identity, driver,
arrival and completion times, who signed, how many pieces they signed for, the coordinate and its
fix time, the wait in minutes, and the signature image — then the photographs, three blocks to a
page. Like the docket it prints **current proofs only**, and there is at most one per leg, which is why one
sheet always fits. With no current delivery proof, that block is replaced by "Marked delivered by
dispatch, no proof": the operator's name, the time and **their reason**, from the event that moved the
order into Delivered. The report goes to customers, so the reason is read by them.

Three deliberate differences from the reference sheet it reproduces:

- **each stop block names its leg** (`Stop: Collection` / `Delivery`); the reference prints two
  blocks that are identical down to the word "Delivered", so a reader cannot tell them apart;
- **the coordinate prints as numbers, not a map thumbnail.** The reference embeds a static-map
  raster per stop *and* per photo — eleven billed images for a picture of six decimals we already
  have. The accuracy rides along, because a 480m fix and a 12m fix are different claims;
- **`DGS` prints blank**, not the reference's "No". There is no dangerous-goods column, and on a
  safety field an invented answer is worse than an obvious gap.

**pdfkit embeds PNG and JPEG only, while the POD sniffer also accepts WebP**, so a perfectly valid
proof photo can be undrawable. `documents.service.ts` checks the stored mime before downloading and
the renderer draws a framed, captioned gap — `photoPath` and `signaturePath` are not nullable, so
the file always exists and is always viewable in the console; it simply cannot be embedded. The
block is still printed. Dropping it would quietly shorten the evidence and nobody reading the
report would know a photograph had been taken.

**Labels: one per unit of quantity**, summed across item lines — an order with items of qty 1 and
qty 2 prints three labels, numbered `1 / 3` … `3 / 3`. Each carries its own Code 128 of
`{orderNo}-{NNN}`, so a scan identifies the carton and not just the consignment. An order with no
items still gets one label, because something has to go on the box. Capped at 100 pages.

**Which number is printed** (`LABELS_USE_EXTERNAL_ID`, default `false`). Off: our order number on
everything, drawn exactly as before the switch existed. On, decided order by order by `printNumbers`
in `documents.service.ts`: the bars hold the **External ID** (`{External ID}-NNN` on a label, the bare
External ID on the docket), which is also the large number, with `CN: {orderNo}` small under it. The
bars fall back to our number when the External ID is over 28 characters (`BARCODE_MAX`), holds
anything but plain keyboard characters (`fitsBarcode`), or another **open** order of any customer
carries the same one, compared without capitals and spaces (one query per print,
`findOpenByExternalId`); it is still printed as text. An order without an External ID prints ours.
File names and PDF titles always use our number, and the POD report has no barcode. Every label
printed either way keeps scanning in app 1.2.0. **Switch it on last**: apps before 1.2.0 refuse
`{External ID}-NNN`, so raise `MIN_DRIVER_APP_VERSION` to 1.2.0 first, and scan a real 24 and a real
28 character print with a phone (print at 100 %, never "fit to page").

**Both are rebuilt on every request and sent `Cache-Control: no-store`** — a reprint after an edit
has to show the edit. `Content-Disposition` is `inline`, so the console opens the PDF in a tab and
the operator gets the browser's own print dialog rather than a download.

Fields with no column behind them — Dangerous Goods, the receiver reference — **print as labelled
blanks**, which is what the reference paperwork does too: an empty labelled slot tells the reader the
field exists, where omitting it silently claims the question was never asked. `Cubic` is the API's
own derivation (L×W×H in ÷ 61,023.744, **not** multiplied by quantity), so the sheet can never
disagree with the screen.

The barcode is 150pt wide rather than the reference's 78pt so it still scans at 4in (258pt on the label and
230pt on the docket once `LABELS_USE_EXTERNAL_ID` is on, with the blank margin a scanner needs inside the
image), and the receiver line wraps instead of running off the label edge. Those are the two places the reference sheet is
wrong and this is deliberately not bug-compatible with it.

`scripts/pdfSpike.ts` is the spike this grew out of and is now redundant; it is kept only because it
renders straight to a file without a server.

### 4.16 Quotes — `/quotes`, `/consignments/:id/quotes` (operator+), `/quote-reports` (admin)

A **quote** is an **estimate** of what a job will cost, worked out from the customer's rate card. It
fixes the carriage values, the levy and each additional service's price. **Waiting is never in a
quote's total** — a quote carries only its waiting *terms* (free minutes, price per minute), shown as
information and used later by the invoice. Quoting is operator+; the reports and every `/invoices`
route below are admin-only (§3, Finance). **Drivers never see a price**:
nothing here is added to the consignment DTO, the driver app or a realtime payload.

Where it is used: the **Quick quote** window beside *New consignment* (a phone enquiry, no order
needed); the order window's **Quoted price** tab, on create and on edit; a **read-only Quoted price
tab** in the order view, whose price-log entries merge into Task History; the invoice, which prices a
quoted job from it; and Finance → Quotes.

| Method | Path | Who | Body / query | Notes |
|---|---|---|---|---|
| POST | `/quotes/calculate` | operator+ | `{ clientId (required: an existing, active customer — 400 otherwise), serviceLevelId, additionalServiceIds, pickup, drop (postcode required), pickupAfter?, deliverBefore?, afterHours (null = take the suggestion), typedKm?, overrides?, serviceOverrides?, discountPct? }` | prices it, stores nothing: card and final values side by side, the match, blockers, the reasons needed and a `calcHash` |
| POST | `/quotes` | operator+ | the calculate body + `{ reasons, calcHash, ref? }` | 201, a quick quote (no order); `ref` (`Q-000123`) saves the next version of that quick quote |
| GET | `/quotes/:quoteId` | operator+ | | `{ quote, versions, priceLog }` |
| GET | `/consignments/:id/quotes` | operator+ | | `{ current, versions, locked, orderMissing, changedSinceQuote, sourceQuickQuote, priceLog, … }` |
| POST | `/consignments/:id/quotes` | operator+ | `{ afterHours, typedKm?, overrides?, serviceOverrides?, discountPct?, reasons, calcHash, fromQuickQuote?, sourceQuoteId? }` | priced from the **saved** order; the next version; **409 once locked** |
| GET | `/quote-reports/saved` | admin | `?from&to&q&kind=ALL\|QUICK\|ORDER&match&allVersions&page` | 50 a page, newest first |
| GET | `/quote-reports/changes` | admin | `?from&to&groupBy=operator\|client\|level\|field` | price changes against the card, MATCHED quotes only |
| GET | `/quote-reports/gaps` | admin | `?from&to` | rate card gaps: NO_MATCH quotes grouped by what would fix them |
| GET | `/quote-reports/vs-invoice` | admin | `?from&to&clientId` | what each quoted job was quoted against what its invoice line charged |
| POST | `/invoices/:id/lines/:lineId/price-source` | **admin** | `{ key: 'base'\|'distance'\|'waiting'\|'service:<id>'\|'levy', source: 'CARD'\|'QUOTE' }` | charge one row of a quoted job from the card or the quote; 409 `JOB_NOT_DELIVERED` once the job is no longer Delivered |
| GET | `/invoices/:id/lines/:lineId/price-log` | admin | | the job's price history |
| POST | `/invoices/:id/lines/:lineId/quote` | **admin** | `{ quoteId: string \| null }` | which saved version of the job's quote prices this line; `null` = rate card only. Returns the invoice detail |
| POST | `/invoices/:id/use-card-price` | **admin** | (none) | reprices every job on the invoice from the rate card only; `{ invoice, priced, skipped: [{ lineId, orderNo, reason }] }` |

**Card match** (`quotes.calculate.ts`). The customer's rate card in force on the business day of
`deliverBefore` (else today) — the active card linked to them through `rate_card_clients`, newest
`validFrom` first → the zone of the drop postcode (`resolveZoneLoose`) → the active route rate for
service level + zone. When that card cannot price the job, the **Generic card** is tried with exactly
the same matching (§6 Rating has the order); a Generic match is `MATCHED` from Generic — its id, name,
services, after-hours rule and levy. `MATCHED` prefills `base`, `freeKm`, `ratePerKm`, `freeWaitMinutes` and
`waitRatePerMinute` from the route rate, `levyPct` from the card, and each ticked service at the
level's card price, else its standard `defaultRate`, else 0. Otherwise `NO_MATCH` with the customer's
own reason (Generic failing too changes nothing):

| `reasonCode` | When |
|---|---|
| `NO_CARD` | the customer has no rate card |
| `CARD_NOT_IN_FORCE` | a card exists but does not cover that day, or is switched off |
| `INVALID_POSTCODE` | the drop postcode is not a Canadian postcode — no Generic fallback |
| `POSTCODE_NOT_IN_ZONE` | the postcode is in no zone of the card's zone list, or the card has no zone list yet |
| `NO_RATE_FOR_LEVEL` | the card has no active price for this service level and zone |

On `NO_MATCH` the operator **types** the carriage values (levy defaults to 0); each is stored with the
automatic reason `No matching rate card — <sentence>`. Distance is Google's billable distance; when the
engine is down, throttled or over budget the operator types the km (`typedKm`) and a save is blocked
until they do. The After Hour Charge is *suggested* by the invoice's own rule; the operator decides.

**Every value that differs from the card needs a reason.** A final value that differs from its card
value at the field's precision, a service price that differs from its card price, and an After Hour
choice against the suggestion each need a typed reason of at least 3 characters — a 400 names the
missing ones (no reason is needed when the order itself ticks the charge). **The rate card and the
catalogue are never modified**: an override lives on the quote alone. A save never trusts the numbers
it is sent: it recalculates (for an order, from the saved order) and a `calcHash` other than the one
the operator saw is a 409 "The price changed since you worked it out".

**Versions and the lock.** A lineage has one `ref` and versions 1..n, exactly one `isCurrent`
(partial unique indexes; at most one current quote per order). Re-saving adds a version; old ones stay
readable. A quick quote is its own lineage; an order made from one records `fromQuickQuote` and
`sourceQuoteId`. **An order's quotes lock from `EN_ROUTE_TO_PICKUP`** (`isQuoteOpen`): a save on
any later status, Failed and Cancelled included, is a 409. `changedSinceQuote` lists what the live order no longer shares with its
current quote — Customer, Service level, Additional services, After Hour Charge, Pickup/Drop address,
Drop postcode, Pickup time, Deliver-by time.

**How an invoice prices a quoted job** (`pricing.service.applyQuotes` → `quote.engine.priceQuotedJob`).
A job whose order has a current quote is priced from the quote's **final values** with the **actual**
km (the quoted km, with a warning, only if the job was never measured) and the **actual** pickup +
delivery waits at the quote's waiting terms. A service ticked on the order but **not quoted** is
charged at the card price, else the standard price. The After Hour Charge is charged **only if the
quote included it**, whatever the order ticks. A quote saved for **another client or service level**
than the order now has is not used: the rate card prices the job, with a warning (`quoteNote`) — as it
does when a quote cannot be applied. A job with no quote is priced exactly as before. Each price row
keeps both sides (`cardAmount` / `quotedAmount` and their working) and which one is charged
(`source`); the line has `priceSource = 'QUOTE'`.

- **"Use card price" / "Use quoted price" is admin-only** — as is every invoice route now (operators
  cannot open invoices at all). The invoice screen shows the Rate card | Quoted | Charged columns and
  the reasons beside the switch. Levy and tax follow the switch; the free waiting minutes
  follow the waiting row's side. 409 when the job is not priced from a quote or the chosen side has no
  amount. Reprice keeps the admin's switches (any that no longer apply are logged) and still discards
  hand edits. Writes are optimistic on the line's `updatedAt`: a line changed since it was read is a 409.
- **Line choices** (`prisma/sql/invoiceLineChoices.sql`, apply after `quotes.sql`) add three additive
  columns to `invoice_lines`: `pickedQuoteId` (FK → `quotes`, `ON DELETE SET NULL`; null = the current
  version), `cardOnly` (boolean, default false) and `taxPct` (`numeric(5,2)`, 0–100; null = the
  invoice's rate). Line DTOs carry `pickedQuoteId`, `cardOnly` and the **effective** `taxPct`.
  - **Quote version picker — admin.** `POST /invoices/:id/lines/:lineId/quote` `{ quoteId }` prices the
    line from that saved version of the job's quote; `null` sets `cardOnly` and prices it exactly as
    if it had no quote. Stored on the line, so Reprice, totals and the PDF keep using it. A picked
    quote that is gone or belongs to another order falls back to the current one, with a warning.
  - **"Use rate card price" — admin, whole invoice.** `POST /invoices/:id/use-card-price` reprices
    every job from the rate card only and sets `cardOnly` on each line it priced. A job the card
    cannot price is skipped, left unchanged and listed in `skipped` with its reason.
  - **Editable rates — admin, through the existing line edit (`PATCH`).** The edit now also takes
    `levyPct` and `taxPct` (0–100, at most 2 decimals) and the After Hour Charge row — including the
    one the system adds automatically (it is now `editable`; older stored lines report it editable
    too). **Only rates are typed, never a total**: levy, tax, sub total and grand total amounts stay
    computed. Like any hand edit these mark the line edited, and a Reprice, a version pick or "Use
    rate card price" puts the system rates back (the tax % back to the invoice's). All three **keep
    added (`MANUAL`) price lines** as they are, totalled as an edit does (not levied, but taxed).
    `edited` is stored only while a hand change remains (`carriesHandChange`); a no-op save keeps it.
- **"N price changes"** (`priceChangeCount` on the list, a quote banner on the detail) counts quoted
  rows charged from the quote that carry a change reason; hand-edited rows (`source` null) are not
  counted.
- **The customer PDF and email show the charged prices only** — the card side and the reasons stay
  internal. Each job's breakdown prints its own tax %; the totals block prints a % beside Tax only
  when every job was taxed at one rate, else just "Tax".

**The price log** (`price_log`) records every quote save (`QUOTE_SAVED`), every changed value
(`VALUE_CHANGED`) and every invoice-line switch (`LINE_SOURCE_SWITCHED`) with actor, values and
reason, in the same transaction as the change. **It is immutable**: a trigger refuses `UPDATE`,
`DELETE` and `TRUNCATE`, it has no foreign keys so it outlives what it mentions, and `npm run seed`
leaves it alone.

**Discount % on the total** (`src/utils/discount.ts` → `applyDiscount(totalBefore, pct)`, the one
helper for quotes and invoices; `prisma/sql/discounts.sql`). A discount is a percentage, 0–100 with at
most 2 decimals, and is **always taken off the total, after tax**: the tax line stays on the full price
and the discount comes off the grand total. It is never applied to a single price row — a business
decision.

- **On a quote.** `discountPct` is optional in the calculate, quick-save and order-save bodies (all
  still `.strict()`). Operators may set it; above 0 it is in `needsReason` and needs a reason of at
  least 3 characters under the key `discount`, and it appears in the quote's changes ("Discount %") and
  so in the immutable `price_log`. The card side is never discounted. Stored as `quotes.discountPct`
  and `quotes.discountAmount`; `quotes.total` is the discounted total, and the DTO totals add
  `totalBeforeDiscount`, `discountPct` and `discountAmount`. `calcHash` includes the discount only
  when it is above 0, so hashes without one did not change. It locks with the quote from
  `EN_ROUTE_TO_PICKUP`. The console has a Discount % box plus a reason in the Quick quote and the
  order's Quoted price tab; the saved, read-only views show the discount row and its reason.
- **A quote's discount is not carried into the invoice.** `priceQuotedJob` and the card/quote switch
  are unchanged; the invoice only shows a note, "Quoted with x% discount".
- **On an invoice** — its own single `discountPct`, **admin-only**, via `PATCH /api/invoices/:id
  { discountPct }`; refused once the invoice is `APPROVED` (`mustBeEditable`). `refreshTotals` totals
  the lines, applies the discount and stores `invoices.discountAmount`; **`invoices.grandTotal` is the
  amount payable after the discount**. Every line change (add/remove jobs, edit, reprice, the
  card/quote switch, use card prices) re-applies it. The DTO adds `discountPct`, `discountAmount` and
  `totalBeforeDiscount`; the PDF prints a "Discount (x%)" row between Tax and Grand total, and the
  email's amount is the discounted grand total.
- **Deploy.** `discounts.sql` is additive only (`ADD COLUMN IF NOT EXISTS … DEFAULT 0` plus 0–100
  CHECKs), so existing quotes and invoices are unchanged, and runs after `alerts.sql`. **Run
  `npm run db:constraints` before deploying the backend that reads these columns** — the same rule as
  `quotes.sql`.

**Reports** (`/quote-reports`, Finance → Quotes, admin-only) are read-only, every figure includes tax, and only
current versions count (the saved list can show old ones). The default range is the last 30 business
days.

### 4.17 Ops Log (consignment notes) — `/consignments/:id/notes` (operator+)

Signed, timestamped, **append-only** internal notes per order, for operators and admins only. The
router (`Router({ mergeParams: true })`, `router.use(authenticate, requireMinRole('operator'))`) is
mounted **before** `/api/consignments`, like the quotes router. **Drivers get 403 on every notes
route**, and `GET /consignments/:id` (driver-readable) is unchanged and never carries notes. One kind
changes the order: a **CANCELLATION sets it `CANCELLED`**, and lifting it reopens it (below).

**Table `consignment_notes`** (`prisma/sql/consignmentNotes.sql`, model `ConsignmentNote`, relation
`Consignment.opsNotes`). `kind` is `NOTE | CUSTOMER | EXCEPTION | CANCELLATION`; `body` 1–2000 chars
trimmed; optional `contactName` (≤ 120) and `contactChannel` (`PHONE | EMAIL | PORTAL | IN_PERSON |
OTHER`), both required for a CANCELLATION; `needsAction`, forced for an EXCEPTION. The server stamps
the author (`users.name`, else the email; role `operator | admin`), `statusAtWrite` and the driver id +
name at write. Three close-out groups — `resolved*`, `withdrawn*` (CANCELLATION only), `retracted*` —
are each all-null or all-set (CHECKs). A **BEFORE UPDATE trigger** refuses (`insufficient_privilege`,
"consignment_notes is append-only") any change except filling a close-out group from all-null to
all-set. There is **no DELETE guard**: the FK to `consignments` is `ON DELETE CASCADE` because seed and
test cleanup `deleteMany` consignments, and the app has no order delete. Indexes: `(consignmentId,
createdAt)`; a partial **unique** `consignment_notes_one_standing_cancellation`; a partial open-actions
index. RLS on, no policies, no grants. An AFTER INSERT OR UPDATE trigger reuses
`map_broadcast_task_items()` (`map.sql`), so a note is a `{id, op}` invalidation on `dispatch:tasks` —
no note text on the wire.

**Definitions** (`consignmentNotes.rules.ts`, pure). *Standing cancellation* = CANCELLATION, not
withdrawn, not retracted. *Open action* = `needsAction`, not resolved, not retracted. A retracted note
stays listed (struck through in the console) but never counts in totals, open actions or the
cancellation state.

| Method | Path | Body | Result / errors |
|---|---|---|---|
| GET | `/consignments/:id/notes?filter=all\|open\|cancellation\|exception` | — | `{ data: NoteDto[], summary: { total, openActions, cancellation: CancellationDto \| null }, bookingNote }` — `data` newest first, max 300, filtered; `summary` over **all** notes; `bookingNote` is the order's `generalNote`. 404 unknown order |
| POST | `/consignments/:id/notes` | `{ kind?='NOTE', body, contactName?, contactChannel?, needsAction? }` | 201 `{ data: NoteDto }`. Allowed at **every** status. `needsAction` forced for EXCEPTION, and for CANCELLATION when a driver is attached. 400 CANCELLATION without contact; 409 `CANCELLATION_ON_FILE` if one already stands (pre-check + the unique index); 409 `ORDER_DELIVERED` for a CANCELLATION on a delivered order; 404 |
| POST | `…/notes/:noteId/resolve` | `{ resolution: 3..500 }` | 200 `{ data }`; 409 unless an open action (an already-done one names who and when, "Already done by Sara K at 15:02") |
| POST | `…/notes/:noteId/withdraw` | `{ reason: 3..500 }` | 200 `{ data }`; 409 unless a standing cancellation. The console calls it **Reinstate** |
| POST | `…/notes/:noteId/retract` | `{ reason: 3..500 }` | 200 `{ data }`; 403 unless admin, or the author within 15 min; 409 if already retracted |

A `noteId` from another order is 404. Every close-out is a conditional `updateMany` guarded on its
nulls, so two people acting at once get one 200 and one clean 409. There is no PUT, PATCH or DELETE.
`NoteDto` = `{ id, kind, body, contact: { name, channel } | null, statusAtWrite, driverAtWrite: { id,
name } | null, needsAction, author: { id, name, role }, createdAt, resolved | withdrawn | retracted: {
at, byName, resolution | reason } | null, can: { resolve, withdraw, retract } }`; `CancellationDto` =
`{ id, at, byName, statusAtWrite, contactName, contactChannel, body }`.

**A customer cancellation gates two things, and only while it stands.** Assignment — single, swap and
bulk alike, in `assignRefusal` (`consignments.assign.rules.ts`) — is refused with **409 `CANCELLATION_ON_FILE`** ("Cancelled by
customer {time} ({author}). Reinstate it in the Ops Log before assigning."), and bulk assign lists the
order in `failed[]` with that code. `POST /routes/plan` refuses such an order as `ORDERS_CHANGED`
(§4.10). The alerts sweep skips the order, so its open alerts close on the
next run.

**The note and the status move together.** Writing a CANCELLATION sets the order `CANCELLED` in the same
transaction, through `overrideStatusTx` (§4.5) with the note written inside it: the driver stays on the
order for the record, the stop leaves the route and the driver gets "Job removed". So a cancelled order
cannot be unassigned (409). **Withdraw (Reinstate)**, or **retract** of a cancellation that still stands,
moves a `CANCELLED` order to `PICKED_UP` if it was collected and still has a driver, else to
`UNASSIGNED`. On an order that is not `CANCELLED` (failed since, or cancelled before that was a status)
they only close the note. If the order changed at the same moment, everything rolls back with a 409.
The other way round, **Change status** to `CANCELLED` writes no note, and moving a cancelled order to an
open status withdraws the standing one. `npm run db:backfillCancelled`, run once after deploying, gives
orders with an old standing cancellation the `CANCELLED` status and takes them off their planned route.

**On the list.** Every `GET /consignments` row gains `opsLog: { count, openActions, cancellation: { at,
byName } | null, lastAt, lastByName }` — retracted notes excluded, one batched query over the page's
ids folded in the service, zeros/nulls when none. The list query takes `opsFlag=open|cancelled` (some
open action / a standing cancellation).

### 4.18 Route run — `/consignments/status-bulk`, `/consignments/pickup-batch`, `/consignments/labels.pdf`

How a driver works a **Sent** planned route (§4.10): orders sharing one pickup at `route.start` and many
drops. With several routes the app (1.2.0 and later) lists them, and each is loaded, signed and delivered
on its own; an older app shows one at a time. The run of one route:

1. **Start route** — `POST /consignments/status-bulk` → `EN_ROUTE_TO_PICKUP` for the pickup list.
2. **Arrived at pickup** — bulk → `AT_PICKUP`. **Waiting is still billed per order, exactly as
   today**: each order's own "arrived" event to its own proof (`waitsOf`, "Rating"). Nothing about
   rating knows a batch exists.
3. **Load scan** — each parcel is scanned on the phone: our 4x6 piece label `{orderNo}-{NNN}`, our
   docket `{orderNo}`, the client's reference (External ID) or an item reference. Typing the code is
   allowed and recorded as `KEYED`. The scan list lives on the phone until the batch is sent.
4. **Finish & sign** — shipper name + **one** signature + **one** photo → **one**
   `POST /consignments/pickup-batch`. Every scanned order becomes `PICKED_UP`, each with its own proof
   row. The two files are stored **once** and shared by those rows.
5. **Start deliveries** — bulk → `EN_ROUTE_TO_DELIVERY`.
6. **Each stop**, in sequence: Navigate (Google Maps app) → Arrived (`PATCH /:id/status` `AT_DELIVERY`,
   unchanged) → **Scan to deliver** (must match that order; a parcel of another loaded route order asks
   "deliver it here instead?") → the existing delivery capture (§4.6), now also sending `scanCode` /
   `scanMethod`. A parcel of another route is refused here (409 `SCAN_MISMATCH`); `/routes/mine` carries the
   codes of every route, so the app can say which one it is on.

**Still a plan.** The sequence never blocks anything; statuses, the lifecycle, the proof transaction and
invoicing are unchanged. Everything here is additive, and old app builds keep working — they simply
never send the new fields.

| Method | Path | Who | Body | Result / errors |
|---|---|---|---|---|
| POST | `/consignments/status-bulk` | any signed-in caller — **no role gate**; drivers use it like `PATCH /:id/status` | `{ consignmentIds: 1..1,000 (MAX_ROUTE_BATCH), status: EN_ROUTE_TO_PICKUP \| AT_PICKUP \| EN_ROUTE_TO_DELIVERY \| AT_DELIVERY, note?, occurredAt?, fix? }` (`statusBulkSchema`, strict; `note` as in `PATCH /status`; the last two under "Steps taken without signal") | 200 `{ status, updated: [{ id, orderNo, clientReference }], failed: [{ id, orderNo, clientReference, code, message }], counts: { requested, updated, failed } }`, plus `alreadyDone` when `occurredAt` was sent. Ids are deduped, then all are judged with their rows locked, by the rules of `PATCH /:id/status` (`stepNote`), and those that pass move in **one transaction** (`changeStatusMany`): a phone gives up long before a loop over 300 orders would be done. A refusal is a `failed[]` entry with its code; anything else is a 500 and moves nothing. **A driver:** an id that is missing **or** not assigned to them fails `FORBIDDEN` "This consignment is not assigned to you" with `orderNo: null` — the same answer for both, so ids cannot be probed; a driver login with no linked driver fails every id. Operators and admins skip the ownership check |
| POST | `/consignments/pickup-batch` | operator, or a driver for their own orders | multipart: files `photo` + `signature` (the §4.6 multer and limits), text fields `signedByName`, `note?`, `orders` (a JSON string), `occurredAt?`, `fix?` (JSON text, §4.6 "When and where"); header **`Idempotency-Key` required** (400 "Idempotency-Key header is required") | 200 `{ batchId, pickedUp: [{ id, orderNo, clientReference, replayed }], savedToHistory: [{ id, orderNo, clientReference }], failed: [{ id, orderNo, clientReference, code, message }], counts: { requested, pickedUp, failed } }` |
| GET | `/consignments/labels.pdf?routeId=r` or `?ids=a,b,c` | operator+ | — | one `inline` PDF: the §4.15 4x6 labels for every piece of every order. `routeId`: the whole route in visiting order, no limit. `ids`: in the **given** order, 1–95 unique non-empty ids (`MAX_LABEL_ORDERS`: it keeps the web address short enough for browsers and proxies). Exactly one of the two (`labelsQuerySchema`, strict). 404 for an unknown route or if any id is missing. Registered before `/:id` |

**Steps taken without signal** (`utils/lateTap.ts`, pure). App 1.2.0 saves every step first and sends it when it
can, a single job as a list of one, with `occurredAt` (ISO, when the driver tapped) and `fix` `{ lat, lng,
accuracyM?, recordedAt }` (where the phone was). Read from a **driver** only: an operator's step is about now.

- **`alreadyDone: [{ id, orderNo, clientReference }]`** is in the answer only when `occurredAt` was sent. It holds
  the orders that are at that step or past it, that dispatch moved back or closed off after the tap, or that
  the driver had once and has no more. Nothing moves and it is not a refusal, so the phone goes on with what
  waits behind the step: a repeated send after a lost answer is safe. An order that was never his is
  still `FORBIDDEN` in `failed[]`.
- The tracking event gets the time of the tap, moved to the nearest one that can be right (`tapTime`): not in
  the future, and one millisecond after what the order had already been through. The server does not correct a
  phone's clock; the app does, from the `Date` header of our own answers.
- **The 100 m rule** judges the `fix` at the time of the tap. A `fix` more than `POSITION_LIVE_SECONDS` away from
  the tap, earlier **or** later, is no fix; without a `fix` it is the live position, judged the same way.
- An Arrived that dispatch had overtaken is still added to the history (`missedArrival`), so the waiting there
  is billed. Not when the 100 m rule refuses it.
- **Without `occurredAt`**, as every app before 1.2.0 sends it, the answer is exactly what it was: a repeat is
  refused with `CONFLICT` in `failed[]`, and there is no `alreadyDone`.

**`orders`** (`pickupBatchSchema`, parsed from the text field) is `[{ consignmentId, itemCount, scanCode
(1–200), scanMethod: 'SCANNED' | 'KEYED', note? }]`, 1..1,000 (`MAX_ROUTE_BATCH`), each object strict, ids
unique. `signedByName`, `itemCount` and `note` follow the single-capture rules (§4.6).

**Pickup batch rules** (`pod.service.captureBatchPickup`):

- `batchId` is a UUID formatted from sha256 of the `Idempotency-Key`, so a retry keeps the same batch.
- Missing photo or signature → 400, like a single capture; magic bytes decide the type as usual.
- The photo and the signature are stored **once**, at `batch-{batchId}/PICKUP/…`, whatever the number of
  orders. Then **one transaction** (`captureBatchTx`) locks the orders, judges each one again and writes
  the rows: per order its own proof (idempotency key `{Idempotency-Key}:{consignmentId}`, the shared
  `batchId`, the POD coordinate), status, tracking event and waiting.
- Each order is judged by the ordinary single-capture rules: a driver's order that is missing or not
  theirs → `FORBIDDEN` (`orderNo: null`); the scan does not match the order (below) → `SCAN_MISMATCH`; a
  PICKUP proof already stored under another key → `ALREADY_PICKED_UP`; not `AT_PICKUP` and not a replay →
  `WRONG_STATUS`; paperwork without a signature → `DOCUMENTS_UNSIGNED`. That is a `failed[]` entry, and
  the others go on.
- **An outage saves nothing and is a 5xx**, never a `failed[]` entry, because the phone deletes an order it
  finds there: storage down is 503 `STORAGE_UNAVAILABLE`, a lock conflict 503 `ORDER_BUSY`. The phone sends
  the batch again.
- **A late order is judged as in §4.6 "Late proofs"**, before the checks above. Attached, it is in
  `pickedUp`; kept only as history, it is in `savedToHistory`, which is not a refusal and is not in
  `counts`.
- A retry with the same key replays what was stored (`replayed: true`) and carries on with the rest. What
  was kept only as history is in `savedToHistory` again, or the driver would drive off with the parcel. A
  request that is all repeats and refusals uploads nothing.

**Scan matching** (`src/utils/scanMatch.ts`, pure; mirrored in the driver app's
`features/route/scanMatch.ts`). `normaliseScan` trims, removes all whitespace and upper-cases; an empty
code matches nothing. `matchScan(code, { orderNo, pieces, clientReference, itemCodes })` →
`{ via, piece } | null`, compared normalised:

| `via` | Matches | Printed by |
|---|---|---|
| `ORDER` | the order number | our docket |
| `PIECE` | `{orderNo}-NNN` or `{External ID}-NNN`, exactly three digits, 1 ≤ NNN ≤ pieces | our 4x6 label |
| `CLIENT_REF` | `clientReference`, when non-empty and not equal to the order number | the client |
| `ITEM_REF` | any non-empty item `barcode` (shown as "Reference"), or a code an edit took off the order once it had a driver (`consignments.formerScanCodes`, server only) | the client |

`pieceCount` and `pieceCode` moved here from `documents.render.ts` (which re-exports them), so a label
and a scan can never disagree about what NNN means. **A client's own barcode matches only when it was
saved on the order** — as the External ID or an item Reference. A carton carrying a client code we
never recorded is a `SCAN_MISMATCH`; the driver types the number printed on our label instead (recorded `KEYED`).

**Single capture** (`POST /:id/pod/:leg`, §4.6) gains optional `scanCode` (trimmed, 1–200) and
`scanMethod` (`SCANNED | KEYED`, requires `scanCode`). When `scanCode` is sent it is matched **before
any upload**; no match → **409 `SCAN_MISMATCH`** "That barcode does not belong to {orderNo}". Absent →
exactly as before. The per-leg read DTO gains `scanCode`, `scanMethod` and `batch: { id, size } | null`
(`size` = proofs sharing the `batchId`); the console's POD panel prints "Scanned {code}" / "Typed in:
{code}" / "Not scanned", and "Batch pickup · one signature for N orders" when `size > 1`.

**The route on the phone** (`GET /routes/mine` and `/me`, §4.10, still no Google call): `line: [[lat, lng], …] | null` — the
`plannedLine` when `calculatedVersion === sentVersion` (after an automatic drop, a Recalculate gives the
phone the road without that stop), else the `sentLine` frozen by `POST /:id/send` when the saved line was
drawn for the version being sent, else null; `progress.pickedUp` (orders at
`PICKED_UP` or later, `routeProgress`); and per stop `receiverPhone`, `pickupMode`, `sender { name,
line1, city, lat, lng }`, `pieces`, `clientReference`, `itemCodes` (non-empty item barcodes) — what the
phone needs to scan offline. `pickupMode` (`routes.plan.pickupModeFor`) is `START` when the sender pin
lies within `SAME_PICKUP_M` (200 m) of `route.start`, `ELSEWHERE` beyond it, `UNKNOWN` when the pin is
not plottable. The app's shared pickup list is the `START` and `UNKNOWN` stops; `ELSEWHERE` orders are
not part of it and are collected on their own, with the ordinary single capture.

**Columns** (`prisma/sql/routeRun.sql`, additive and nullable):
`proofs_of_delivery."scanCode"` text (CHECK length ≤ 200), `"scanMethod"` text (CHECK `SCANNED` |
`KEYED`), `"batchId"` uuid with a partial index where not null; `routes."sentLine"` jsonb. Prisma:
`ProofOfDelivery.scanCode / scanMethod / batchId (@db.Uuid)`, `Route.sentLine Json?`. Apply it with
`npm run db:constraints` before deploying the backend that writes them.

**Console.** The route panel gains **Print labels** (`labels.pdf?routeId=`) and
"Picked up X of N · Delivered Y of N"; `dispatch:tasks` invalidations also refresh `['routes']`.

**Driver app.** Scanning uses `expo-camera` (`CameraView`; Code 128, QR, EAN-13, Code 39), so it needs
the package and **a new native build** — an over-the-air JS update is not enough. A batch pickup sits in
the offline proof outbox as its own entry kind (`batch-pickup`) and is never dropped by the outbox cap;
the `route-assigned` / `route-updated` / `route-cancelled` pushes now open the route.

### 4.19 Excel import — `/consignments/import`, `/consignments/pins-bulk`

Many orders from one spreadsheet — a client's manifest — in one go. The console reads the file, matches
its columns and looks up every address; the server receives ordinary create-order bodies and saves a
request's rows together. Still **no server-side geocoding**.

| Method | Path | Who | Body | Result / errors |
|---|---|---|---|---|
| POST | `/consignments/import` | operator+ | `{ rows: unknown[], keys?: string[] }` (`importConsignmentsSchema` in `src/schemas/consignment.schema.ts`, strict, 1–`MAX_IMPORT_ROWS` = 200 rows; one key of 8–100 characters per row, all different, else 400) | `{ created: [{ index, id, orderNo }], failed: [{ index, code, message }], counts: { requested, created, failed } }`; `index` is the row's 0-based position in the request |
| POST | `/consignments/pins-bulk` | operator+ | `{ pins: [{ id, pin: { lat, lng }, province?, postcode? }] }` (`pinsBulkSchema`, strict, 1–200) | `{ updated: string[], skipped: string[] }`. Fills a **missing** delivery pin, and province and postcode where they are empty. Never replaces a pin: such an order is `skipped`, and so is an id that does not exist. Then measures the billable distances in the background. Anything that keeps a pin from being saved is an error for the whole request, because the console forgets a pin once it is answered |

**Import rules** (`consignments.service.importConsignments`):

- Each row is an ordinary create-order body (§4.5), validated **one by one** with
  `createConsignmentSchema` — so one bad row never 400s the batch. A row's Zod failure is a `failed[]`
  entry with code `BAD_REQUEST`. That includes text with a NUL character, the only one Postgres refuses: every
  row's External ID is looked up in one query, which it would fail for all of them.
- **The rows that pass are saved together** (`saveBlock`): what they name is read once (`readOrderFacts`), every
  row answers to the rules of a single create (`checkNewOrder`), and the orders go in with a fixed
  number of statements (9 for a request of 100 rows of one customer). Order numbers follow row order, one run per customer, taken before the
  transaction as always. A duplicate External ID later in the same request is caught.
- **Partial success, like bulk assign.** If the database refuses the block, its rows go through the ordinary
  `createConsignment` one by one (`saveOneByOne`), so one bad row costs only itself. An unexpected error is a
  `failed[]` entry with code `INTERNAL` and is logged. That way is slow, about 23 statements a row: 100 rows took
  28 s in a test with 23 ms added to each statement (0.6 s as a block).
- **Sending rows again is safe.** The key of a row is stored on its order (`consignments."importKey"`, unique). A
  key that already made an order is answered with that order, as `created`, whatever the row says by now.
  A console opened before this sends no keys: then only the External ID guards against a second order.
- **Billable distance is measured afterwards, one order at a time**, in the background
  (`refreshBillableDistances` in `consignments.distance.ts`), so 200 rows never fire 200 Google calls at once.
  An order without its delivery pin is measured once `pins-bulk` brings it.
- **The other consoles hear about a block once**, not once per row and item (`bulkOrders.sql`, §5 Realtime).

**Console** (`frontend/innovo-frontend/src/features/tasks/import/`) — New consignment ▾ → **Import from
Excel**, three steps and then the create:

1. **Upload** — `.xlsx` / `.xls` / `.csv` / `.txt`, read by SheetJS CE (from the cdn.sheetjs.com tarball, lazy-loaded), plus **Download template**. Customer, pickup address, the date, an optional service level and an optional "assign all to driver" are entered once per file. **Times come from the file**, per row, from four optional columns: Pickup after, Pickup before, Deliver after, Deliver before, read in the business time zone (`importTimes.ts`). A time alone uses the file's date; a date alone (or a date at midnight) uses the standard hour; a row with none gets pickup 09:00–12:00 and delivery 12:00–21:00. Missing times are fitted around the ones given and never make a window of no minutes: only "Deliver before 11:00" gives pickup from 09:00 and delivery 09:00–11:00. An unreadable time, a date with two readings (`12/11/26` typed as text), or a deadline at or before 9:00 AM with no Pickup after stops the row. A **Service level** column overrides the level picked for the file, ignoring capitals and spaces; an unknown name stops the row.
2. **Match** — the header row is found automatically in the top 15 rows: the row with the most known column names, where a row naming the receiver or the address beats any that names neither (so a details line above the table, a two-line header or an item summary below it does no harm). Rows with no name and no address (TOTAL lines) are dropped. Columns are auto-matched by synonyms in `importFields.ts` — **the one place to add a column**. Names that are as often a place or a person as a time ("Pickup from", "Pickup by", "Delivery by") are not matched automatically, only by hand. Each field reads one column: when a date sits in one column and its time in another, Match and Review say which column is not used. The mapping and pickup are remembered per customer in localStorage (`innovo.import.v1.*`); a column skipped before the import knew its name is matched again once (`columns` in the saved record). The BHAS manifest's "Gifts" column is a count and is deliberately not matched to Description (which defaults to "Package").
   **What a cell really holds** (`readSheetFile` returns `exact` beside the displayed grid): real Excel dates and times are read exactly, while in a CSV every date is text; a formula error (`#N/A`, `#VALUE!`) in a time or Service level column stops the row instead of counting as empty; numbers of 12 to 15 digits keep all their digits. Excel itself keeps only 15, so an External ID that still shows as `7.02321E+15` stops the row and the operator is told to format the column as Text.
3. **Review** — each address is looked up with TomTom's address-only `geocode` endpoint (`geocodeAddress` in `src/lib/geocode.ts`; the fuzzy `search` endpoint pinned several stops to the middle of the street). One lookup starts every 220 ms and they may overlap, so 500 addresses take about 110 s; a burst of 4 at once draws a 429. A 429 pauses every lookup for 1, 2, then 4 s; any other failure is tried once more. Rows with the same address are one lookup. After five different addresses in a row without an answer the rest are marked at once. **No match** (TomTom answered, nothing found) and **Lookup failed** (no answer) are shown separately, and **Retry lookups** asks again for the failed ones. **Fix pin** opens the address picker. A missing pin never blocks an order. Create waits only for rows whose file gives no city, looks those up first and says so. Each row reads Ready, No match, Lookup failed or Error, with its Deliver before and its service level, and
"Standard time" where the file gave no time for the deadline.
4. **Create** — up to 1,000 rows per file, 100 per request, with the real count. Each row carries a key, `{importId}:{sheet row}`, where `importId` is made when the file is read. **Retry failed** therefore never creates an order twice, also after a lost answer (**Unconfirmed**). The same file read again is a new import and makes new orders, so while rows are unconfirmed, or not sent next to created ones, Escape, a click outside and the X do not close the window; Done does. Then, if chosen, `assign-bulk`, 500 orders per request.

**Pins found after Create** (`pinBacklog.ts`, started once per signed-in page by `PinBacklogRunner` in `providers.tsx`) — an order created before its address was found gets its pin in the background, also after the window is closed. Orders wait in blocks of 50 in localStorage (`innovo.import.v1.pins.*`, at most 7 days; in memory if the browser will not store them) and are saved with one `pins-bulk` request per block, so a closed browser goes on the next time the console opens on that computer. One tab works at a time (Web Locks, one block per turn), and a hidden tab keeps its pace because it waits on a worker's timer. A save gets one minute; without an answer it is sent again after 2 s and 10 s. Whatever is still left is tried again after 10 minutes, doubling to at most 160 while nothing succeeds, and a block that was tried goes behind the others. The Review window says to wait before planning a route until the server has the pins it shows.

### 4.20 Dashboard — `/dashboard` (operator+)

The numbers behind the console's first page, and each person's arrangement of its cards. Module
`src/modules/dashboard/`, SQL `prisma/sql/dashboard.sql`. The whole router is behind
`authenticate, requireMinRole('operator')`: the answer holds every customer's orders and every driver's
position, so a driver token gets 403.

| Method | Path | Body | Result / errors |
|---|---|---|---|
| GET | `/dashboard` | — | Everything the cards show, in one answer (below). It carries an `ETag`; a browser that already holds that answer gets a 304 without a body |
| GET | `/dashboard/layout` | — | `{ widgets: [{ id, x, y, w, h }] \| null }`, the caller's own. `null`: never changed, so the console's default applies |
| PUT | `/dashboard/layout` | `{ widgets }`, the same shape (`saveLayoutSchema`, strict) | The same shape back. `null` deletes the saved layout. 400 for more than 30 cards, a card twice, or a card outside the 12-column grid (whole numbers; `w` 1–12, `h` 1–20, `x + w` ≤ 12). Which cards exist is the console's business: any `id` of 1–40 characters `a-z 0-9 -` is accepted |

**The answer.** Times are ISO with a zone, and an empty list is `[]`, never null.

```
day,                          // the business day "today" stands for, YYYY-MM-DD
byStatus { STATUS: n },       // open orders; a status nobody is in is left out
fresh,                        // UNASSIGNED and untouched since it was logged: the list's `isNew`
customers [{ id, name, overdue, today, later, delivered }],   // the first three are open orders by deadline
                              // and `delivered` is today's; most overdue + today first
drivers [{ id, open, onShift }],   // active drivers on shift, or off shift and still holding open orders
history [{ day, created, completed }],                        // the last 4 business days, oldest first
failed [{ id, orderNo, clientReference, receiverName, line1, city, at }],
                              // the 10 latest of the orders that are FAILED now; `at` is the last FAILED event
lastDeliveries [{ driverId, driver, id, orderNo, clientReference, receiverName, city, at }],
                              // each active driver's latest, of any day, newest first
unassigned {                  // UNASSIGNED and due today or overdue
  customers [{ id, name, orders, qty, weightLb, cubic }],     // these totals cover every such order
  rows [{ id, orderNo, clientReference, clientId, deliverBefore, senderName, senderCity, receiverName, city,
          qty, weightLb, cubic, instructions, services }]     // the 25 most urgent per customer, 400 in all
},
positions [{ driverId, name, lat, lng, accuracyM, speedMps, headingDeg, recordedAt, mapColorIndex }]
                              // each active driver's last position, when it is from today; on shift or not
```

`weightLb` is the sum of the lines as typed, never times `qty`; `cubic` is rounded per line, as on the order.
`instructions` is `receiverNotes` cut at 200 characters, and `services` the names, comma separated.

**What "overdue" and "due today" mean is decided in one place, `src/utils/orderBoard.ts`.** The dashboard counts
with its day limits (`boardDay`), and `GET /api/consignments?board=…` (§4.5) lists with its `boardWhere`, so a
number equals the list it opens:

| `board` | Orders |
|---|---|
| `active` | every open one (`OPEN_STATUSES`) |
| `overdue` · `due-today` · `not-due` | open, with `deliverBefore` before today, today, after today |
| `delivered-today` | `DELIVERED` **and** `deliveredAt` today. Both, because an order moved from Delivered to Failed can keep its delivered time |
| `unassigned` · `unassigned-due` | `UNASSIGNED`; the same, due today or overdue |
| `failed` | `FAILED` |

`dashboard.repository` has to say those conditions again in SQL, so a change of meaning goes into both.
`tests/orderBoard.test.ts` compares every number with its list and fails when they part. The one number without a
board of its own is `fresh`: the console opens `unassigned` on its New tab.

**One read, shared by everyone who asks** (`src/utils/shareRun.ts`). The numbers are one SQL statement, so they are
all of the same moment; `findLivePositions` runs beside it. At most one such run is in progress and one is waiting.
A caller who finds a run in progress shares the **next** one with everybody else who asks meanwhile, because the
one in progress may have read the data before the change he is asking about. So many open dashboards cost the
database no more than one, and no answer is older than its question. **It is not a cache with a lifetime; do not add
one.** The answer is kept as text with its hash, so it is also serialised once per run. A failed run is an error only for
those who shared it, and one that hangs stops holding the next one back after 15 s. The sharing is per process: a
second instance does its own runs.

**SQL** (`dashboard.sql`, additive and idempotent, after `bulkOrders.sql`):

- `dashboard_layouts`: one row per person who changed the default layout, removed with its user. RLS on, no
  policies, no grants, like every table. Its own table and not a column on `users`, so that a database without this
  file never breaks sign-in.
- Three partial indexes: `consignments_delivered_at` (orders with a delivered time, by that time; not `WHERE
  status = 'DELIVERED'`, which Postgres cannot match to the parameter Prisma sends, so the list behind the number
  would read the whole table), `consignments_driver_delivered_at` (delivered orders per driver), `tracking_events_failed_at` (FAILED events by time). Delivered and failed orders only grow,
  and the dashboard wants today's or the newest few. They live only in the SQL; `schema.prisma` mirrors the table.

**Deploy.** Run `npm run db:constraints` before deploying this backend. Without the table both `/dashboard/layout`
calls are a 500: the console then draws its default layout and nobody can save one. Without the indexes the numbers
are right, but every read has to go through the old orders. Backend before console, as always: an older backend has no
`/dashboard`, and it is the page people land on.

**Console** (`frontend/innovo-frontend/src/features/dashboard/`) — eleven cards, ten of them from this one answer; the
Alerts card shows the alerts the console has loaded already ("Operator alerts"). It asks again on
`map.task.changed` and every 60 s. The cards, editing and how to add one: `frontend/innovo-frontend/CLAUDE.md` §3.

---

### 4.21 Customer shifts — `/customer-shifts`

A driver works a whole shift at a customer who pays **by the hour** (Dynacare), and the customer is invoiced for the
hours, not for orders. Any customer can be one: an admin ticks **Bill by driver hours** (`clients.billByHours`) and
types the hourly rate (`clients.shiftHourlyRate`, at most 2 decimals) under Finance → Clients. No name is in the code.

**This is not `drivers.onShift`.** That only says "signed in on the phone", closes and opens by itself, and is neither
read for a rule nor written here. Module `src/modules/customerShifts/`, SQL `prisma/sql/customerShifts.sql`.

```
Way A, dispatch asks:   ASKED   ──driver accepts────► READY ──start──► RUNNING ──end──► ENDED ──► on an invoice
Way B, driver asks:     WAITING ──operator approves──^
Closed, never billed:   DECLINED · REFUSED · CANCELLED · EXPIRED
```

**Operators and admins** (`requireMinRole('operator')`). Every move answers `{ data: shift, outcome }`.

| Method | Path | Body / query | Notes |
|---|---|---|---|
| GET | `/live` | — | Everything open, in one answer: `{ now, shifts[], updates[], toBill }`. Also closes what ran out of time |
| GET | `/` | `state=ended\|closed`, `billed=yes\|no`, `clientId`, `driverId`, `from`, `to` (business days), `q`, `cursor`, `limit` (≤ 100) | `{ data, nextCursor }`, newest first |
| GET | `/customers` | — | `[{ id, name }]` billed by the hour, without a rate (`/clients` is admin-only) |
| GET | `/:id` | — | The shift with its history. `invoice`, and the rate and amount in the history, for an admin only |
| POST | `/ask` | `{ clientId, driverId, plannedStartAt?, note? }` | Way A. At most 14 days ahead |
| POST | `/manual` | `{ clientId, driverId, startedAt, endedAt?, breakSeconds?, reason }` | A whole shift by hand, or one that runs now |
| POST | `/:id/approve` · `/:id/refuse` | — · `{ reason }` | Way B |
| POST | `/:id/remind` | — | Another push to a driver who was asked or may start; once a minute at most |
| POST | `/:id/start` · `/:id/end` | `{ at?, reason }` · `{ at?, breakSeconds?, reason, version? }` | By hand; no `at` means now |
| POST | `/:id/correct` | `{ startedAt?, endedAt?, breakSeconds?, reason, version? }` | The phone's own times stay (`startTappedAt`, `endTappedAt`) |
| POST | `/:id/reopen` | `{ reason }` | Ended too early: it runs on from its own start |
| POST | `/:id/cancel` | `{ reason? }` | The reason is required once it was started |
| POST | `/:id/resolve-issue` | `{ resolution?, version? }` | The driver reads the answer |

**The driver's own** (`requireDriver`; a missing shift and somebody else's are both 403).

| Method | Path | Body | Notes |
|---|---|---|---|
| GET | `/mine` | — | `{ now, customers[], current \| null, recent[] }` (two weeks after a shift is over). Never a rate |
| POST | `/mine` | `{ clientId, note? }` | Way B. Pressed twice: the same request, `alreadyDone` |
| POST | `/mine/:id/accept` · `/decline` · `/withdraw` | — · `{ reason? }` · `{ reason? }` | |
| POST | `/mine/:id/start` · `/end` | `{ occurredAt?, fix? }` | `occurredAt`: when it was pressed. `fix`: where |
| POST | `/mine/:id/report` | `{ text }` | "I forgot to end, I left at 5". Dispatch has to settle it |

**Rules** (`customerShifts.rules.ts`, pure: no database, no clock of its own).

- **Exact to the second, never rounded.** Times are stored as whole seconds; only money is rounded, once, to the cent
  (`utils/shiftMoney.ts`: seconds × rate ÷ 3600 in whole numbers, no floating point).
- **No start before permission.** The driver must have accepted, or been approved. The permission runs out 12 hours after
  the later of that moment and the agreed start. `EXPIRED` is written when somebody looks (`/live`) or the driver gets a
  new shift; no timer.
- **One open shift per driver** (partial unique index, 409 `OPEN_SHIFT`), and **worked times of one driver never overlap**
  (EXCLUDE, 409 `SHIFT_OVERLAP`). Touching ones are fine.
- **Two people at once:** each write names the `version` it was decided on, so the first counts and the other gets a 409
  `SHIFT_CHANGED` that says who did what and when. An end, a correction and an answer to a problem also send the `version`
  the operator was looking at, so a window left open never overwrites what a colleague changed meanwhile.
- **A tap from a phone without signal** counts from when it was pressed, as elsewhere (`utils/lateTap.ts`). Sent again it
  is `alreadyDone`. One that no longer fits, because dispatch typed the time or the time is taken, is
  `keptAsHistory`: the times stay, and a problem is raised when the two differ by a minute or more. Never an error the
  phone's queue could stick on.
- **Where it started and ended:** the tap's `fix`, else the live row in `driver_positions` when it is from about that
  moment (`POSITION_LIVE_SECONDS`), else nothing ("Location not recorded"). Never a guess.
- **A deactivated driver** cannot be asked, ask, accept, be approved or start, but can end what runs. A Start pressed a
  minute or more earlier, without signal, is kept as history with a problem, so dispatch can add those hours.
- **Never ended by itself:** a guess would be billed. The console warns after 12 hours.
- **On an invoice** a shift cannot be corrected, reopened or cancelled (409 `SHIFT_ON_INVOICE`): the admin changes the
  billed hours there.
- Ordinary orders are untouched by a shift: the driver can be given work during one.
- Every step is a row in `customer_shift_events`, append-only by trigger: who, when, why, and the times before and after.

**Pushes** (`customerShifts.notify.ts`): one per operator action, after it is saved and never waited for, channel `jobs`,
data `{ kind: 'customer-shift', shiftId, news }`. None for what the driver did himself. An app older than 1.3.0 opens Tasks.

**Invoicing** (admin, `invoices.shifts.*`). `GET /invoices/shift-candidates?clientId&from&to` lists the ended shifts that
are on no invoice; `POST /invoices/:id/shift-lines { shiftIds }` adds them and `DELETE …/:lineId` takes one off (both only
while `OPEN`); `PATCH …/:lineId { billedSeconds?, hourlyRate?, reason? }` until `APPROVED`. The reason may be left out only
when filling in a missing rate. All answer the whole invoice.

- (end − start − break) × rate + the invoice's tax. No fuel levy. Driver, times, places and rate are **copied** to
  `invoice_shift_lines`, so a later change of rate never moves an invoice.
- A table of its own, because an `invoice_lines` row must have an order. `shiftId` is unique: a shift is billed once.
  A deleted invoice or line frees it (`customer_shifts."onInvoice"` is kept by a trigger, never by hand).
- `invoices."shiftTotal"` is part of the total before the discount; `refreshTotals` is still the only writer of totals. An
  invoice may hold shifts, orders or both. Without a rate it cannot be approved.
- The PDF prints a "Driver shifts" table: driver, day, start and end with seconds and latitude / longitude, hours, rate,
  amount, tax. Not who approved it, and no problems or corrections.

**Why it stays fast** (measured on a laptop with 100,000 shifts and 400,000 history lines: every read and write has a
median of 1 to 14 ms; 200 consoles asking at the same moment took 6 ms in all).

- **One change is one statement**: update, history line and the answer together, no transaction held open and no lock
  while deciding (`saveMove`). When somebody was faster, it reads again and decides again.
- **Reads meet a partial index** that holds only open shifts, or only what can still be billed, so the history can grow.
- **`/live` is one shared read** for everyone who asks at the same moment (`utils/shareRun.ts`, §4.20), and no cache.
- **Realtime says only which shifts to read again**: `shifts.changed` `{ id, op, ids }` on `ops:alerts`, one per
  statement. The console polls every 60 s underneath, the phone every 45 s.
- The alerts sweep knows nothing of shifts: its own tables and rules are as before.

**Deploy.** `npm run db:constraints` before this backend (it reads the new columns of `clients` and `invoices`), then the
console, then app 1.3.0. An older backend works on the new database. **Once a shift is on an invoice do not go back to one**:
its `refreshTotals` would drop the shifts from the total at the next edit.

---

## 5. Data model

`prisma/schema.prisma` (Prisma 7, driver adapter). Table names are the `@@map` values.

| Table | Purpose | Notable columns and rules |
|---|---|---|
| `clients` | who owns the parcels | `name` and `code` unique; `code` prefixes order numbers; `active`; a nullable default pickup address (contact, `line1`, `city`, `province`, `postcode`, `lat`/`lng`, `instructions`) copied into an order's sender snapshot |
| `service_levels` | admin-managed carriage types | `name` unique; `active`; `sortOrder`; index `(active, sortOrder)` |
| `drivers` | the roster | `active`, `onShift`, `shiftStartedAt`, `shiftEndedAt`, `mapColorIndex` (0–7, not unique); `code` (the External ID) unique, nullable; `inHouse` (`inHouseDrivers.sql`, §4.13); at most one `users` row |
| `users` | profile for a Supabase login | `id` **is** `auth.users.id`; `email` unique; `role`; `active`; `driverId` unique; `defaultPassword` (`inHouseDrivers.sql`, §4.13) |
| `consignments` | the job | snapshots of sender and receiver (never references); `orderNo` unique; `(clientId, clientReference)` unique; `serviceLevelId` FK **Restrict**; `clientId`/`driverId` FK **Restrict**; four NOT NULL windows; `assignedAt`/`pickedUpAt`/`deliveredAt`; `formerScanCodes` text[] (§4.18, `proofHistory.sql`); `importKey` unique, null for an order that was not imported (§4.19, `bulkOrders.sql`); indexes on `(clientId,status)`, `(driverId,status)`, `serviceLevelId`, `status`, `createdAt`, `deliverBefore`, and two partial ones over delivered orders (§4.20, `dashboard.sql`) |
| `items` | lines on a job | `barcode` (the "Reference"), `description`, `qty`, `weightLb` Decimal(10,3), `lengthIn`/`widthIn`/`heightIn` Decimal(8,2); **no cubic column** |
| `proofs_of_delivery` | photo + signature per leg, kept when replaced | one **current** row per `(consignmentId, leg)` (partial unique where `supersededAt IS NULL`); `(consignmentId, leg, idempotencyKey)` unique; `supersededAt` / `supersededReason`, nullable `lateAs` `COUNTED` \| `HISTORY` and `lateTimeKnown` (`proofHistory.sql`, §4.6); file paths, mimes, byte counts; `signedByName`; `capturedByDriverId` (SetNull), `capturedByUserId`, `idempotencyKey`, `replacedAt`; nullable `scanCode` / `scanMethod` / `batchId` (§4.18) |
| `tracking_events` | audit trail | `fromStatus?` → `toStatus`, `driverId` (SetNull), `actorUserId`, `actorEmail` (plain columns so history survives account deletion), `note`, `isOverride` (set by hand by an operator, never the driver's own tap), `recordedAt`; a partial index over the FAILED events (§4.20, `dashboard.sql`) |
| `order_counters` | order-number sequence | PK `(clientId, dateKey)`, `lastSeq`; one atomic upsert per create |
| `driver_positions` | live position, one row per driver | PK `driverId`, overwritten forever; `consignmentId` has **no FK** on purpose (a stale job id is better than losing the position); `recordedAt` is device time |
| `chat_conversations` | DM, space, or the chat of an order | `type` DIRECT \| SPACE \| ORDER; `directKey` unique for DIRECT (sorted member ids), else NULL; `consignmentId` unique, only for ORDER (FK **Cascade**); `opsLastReadAt`, how far the operators have read an ORDER chat; `lastMessageAt`. A CHECK keeps the three shapes apart (`chat.sql`) |
| `chat_members` | membership + read state | PK `(conversationId, userId)`; `role` OWNER \| MEMBER; `lastReadAt` |
| `chat_messages` | messages | `senderId` is a plain column (history survives deletion); `type` TEXT \| SYSTEM; attachment columns; `attachmentIsImage` set only by magic bytes; `(conversationId, clientMessageId)` unique; `deletedAt` exists for future use, no delete endpoint yet |
| `routes` | a plan; a driver can have several (§4.10) | `routeNo` + `routeDate` (`(driverId, routeDate, routeNo)` unique; both null only on a superseded route from before `multiRoute.sql`); `status` ACTIVE \| COMPLETED \| SUPERSEDED; `version` for optimistic locking; `meetDeadlines`; start/end coordinates and labels; `sequenceSource`; `plannedDistanceM`/`plannedDurationS` and `plannedLine` with the `calculatedVersion` they belong to; `sentAt`, `firstSentAt` (never moves), `sentVersion`, `sentStops`, `sentLine`: what the phone was given; `(driverId, clientKey)` unique |
| `route_stops` | one stop | `seq` ≥ 1, unique per route **DEFERRABLE**; `plannedLat`/`plannedLng` snapshot for detecting moved addresses; `(routeId, consignmentId)` unique |
| `rate_cards` · `rate_card_clients` | price books; which customers use each (`sharedRateCards.sql`, §6 Rating) | no `clientId` on a card: the link table (PK `(rateCardId, clientId)`, card Cascade, client Restrict) joins it to any number of customers and holds a trigger-kept copy of the card's `validFrom`/`validTo`/`active`, under an EXCLUDE constraint — one active card per customer per date; `zoneListId` nullable; `isGeneric` (one card, never flipped, never deleted); `revision` bumped by triggers |
| `quotes` | one saved quote version (`quotes.sql`, §4.16) | `ref` `Q-000123` + `version` unique; one `isCurrent` per ref and per order (partial unique indexes); `consignmentId` null for a quick quote; snapshots of client, level, addresses, card values and final values, totals (`total` after `discountPct` / `discountAmount`, `discounts.sql`), `match`/`matchReason`, `inputsKey`, `calcHash`, creator name + email |
| `quote_services` · `quote_changes` | a quote's services; its changed values | changes: `(quoteId, field)` unique, `reason` ≥ 3 characters, `automatic` for NO_MATCH values |
| `price_log` | immutable price history | no FKs; events `QUOTE_SAVED` \| `VALUE_CHANGED` \| `LINE_SOURCE_SWITCHED`; a trigger refuses UPDATE, DELETE and TRUNCATE |
| `customer_shifts` | a whole shift of a driver at a customer billed by the hour (`customerShifts.sql`, §4.21) | `status` + `origin` text under CHECKs; `startedAt`/`endedAt` are billed, `startTappedAt`/`endTappedAt` what the phone said; start and end coordinates; `breakSeconds`; `version`; `onInvoice` kept by a trigger; one open per driver (partial unique), no overlap per driver (EXCLUDE); `clientId`/`driverId` FK **Restrict** |
| `customer_shift_events` | its history | append-only by trigger; `actorName` and `actorRole` copied; `before`/`after` jsonb; FK Cascade |
| `invoice_shift_lines` | a shift on an invoice | `shiftId` unique (FK **Restrict**), `invoiceId` FK Cascade; driver, times and places copied; `workedSeconds`, `billedSeconds`, `hourlyRate` nullable, `amount`, tax; sums into `invoices."shiftTotal"` |
| `dashboard_layouts` | one person's arrangement of the dashboard (`dashboard.sql`, §4.20) | PK `userId` (FK → `users`, **Cascade**); `widgets` jsonb `[{ id, x, y, w, h }]`; no row = the console's default |

Enums: `ConsignmentStatus` (10), `PodLeg` PICKUP \| DELIVERY, `Priority` NORMAL \| HIGH \| LOW,
`TaskType` DELIVERY \| PICKUP \| PICKUP_AND_DELIVERY (the last is what a job actually is; the first two
survive because enum values cannot be removed), `UserRole` driver \| operator \| admin,
`ChatConversationType`, `ChatMemberRole`, `ChatMessageType`, `RouteStatus`, `SequenceSource`.

### Invariants the database enforces (`prisma/sql/constraints.sql`)

| Constraint | Rule |
|---|---|
| `consignments_driver_status_agree` | `status IN ('FAILED','CANCELLED') OR ("driverId" IS NULL) = (status = 'UNASSIGNED')` |
| `proofs_one_current_per_leg`, `document_signatures_one_current_per_leg` (`proofHistory.sql`) | partial unique indexes: one current proof, one current signature per document, for each leg |
| `consignments_pickup_window_ordered` | `pickupBefore ≥ pickupAfter` |
| `consignments_deliver_window_ordered` | `deliverBefore ≥ deliverAfter` |
| `consignments_windows_sequential` | `deliverBefore ≥ pickupAfter` |
| `items_qty_positive` | `qty ≥ 1` |
| `items_weight_non_negative` | `weightLb IS NULL OR weightLb ≥ 0` |
| `items_dimensions_positive` | each of length, width, height is NULL or > 0 |
| `route_stops_seq_positive`, `route_stops_coords_sane`, `routes_start_sane` | seq ≥ 1; coordinates in range and not (0,0) |
| `route_stops_seq_uniq` | `(routeId, seq)` unique, DEFERRABLE INITIALLY DEFERRED |
| `routes_driverId_routeDate_routeNo_key` (`multiRoute.sql`) | one Route 2 per driver per day. The old `routes_one_active_per_driver` is dropped. "On one unfinished route at most" is not an index: the services check it with the orders locked |

Address text has **no** constraint on purpose: the coordinate is what the system routes on.

### Row-level security

Every application table has RLS **enabled with zero policies**, and `anon` / `authenticated` have every
privilege revoked (plus default privileges for future tables). Supabase exposes `public` through
PostgREST with a public key; this is what closes that door. The backend connects as `postgres`, which
bypasses RLS, so it is a no-op for the app. Linter notices about "RLS enabled, no policy" are the intended
state.

The one exception is `realtime.messages`, which has four SELECT policies deciding who may **join** a
topic:

| Topic | Policy | Who |
|---|---|---|
| `chat:<userId>:inbox` | "chat inbox read own" | only that user (`auth.uid()`) |
| `dispatch:tasks` | "dispatch tasks read" | `is_ops_user()` — `public.users` row active and role ≠ driver |
| `dispatch:drivers` | "dispatch drivers read" | `is_ops_user()` |
| `ops:alerts` | "ops alerts read" | `is_ops_user()` |

`is_ops_user()` is `SECURITY DEFINER`, reads `public.users` by `auth.uid()` (not the JWT claim, which is
stale until refresh), and is revoked from PUBLIC. There are no INSERT policies: only triggers publish.

### Realtime triggers (`chat.sql`, `bulkOrders.sql`, `consignmentNotes.sql`, `positions.sql`, `alerts.sql`, `customerShifts.sql`)

| Trigger | On | Publishes |
|---|---|---|
| `chat_messages_broadcast` | INSERT `chat_messages` | `chat.message.created` with the full Message DTO, to each member's inbox topic. For the chat of an order also `order.chat.changed` `{ id: consignmentId, op: 'driver' \| 'staff' }` on `dispatch:tasks` (who wrote) |
| `chat_order_read_broadcast` | UPDATE OF `opsLastReadAt` on `chat_conversations` | `order.chat.changed` `{ id: consignmentId, op: 'read' }` on `dispatch:tasks` |
| `chat_members_broadcast` | INSERT/DELETE `chat_members` | `chat.membership.changed` `{ conversationId, userId, action }` to that user's inbox |
| `map_consignments_ins_stmt`, `…_upd_stmt`, `…_del_stmt` | `consignments`, **once per statement** | `map.task.changed` **`{ id, op: 'upsert' \| 'delete' }`** on `dispatch:tasks`, plus `ids` (all of them, `id` is the first) when the statement changed several orders; at most 500 per message. Silent for rows where only `updatedAt` or `billableDistanceM` changed |
| `map_items_ins_stmt`, `…_upd_stmt`, `…_del_stmt` | `items`, once per statement | the same, `op: 'upsert'`, with the ids of the orders the items are on |
| `consignment_notes_changed` | `consignment_notes` (§4.17) | `map.task.changed` `{ id: consignmentId, op: 'upsert' }` on `dispatch:tasks` |
| `driver_position_changed` | INSERT/UPDATE `driver_positions` | `driver.position` `{ driverId, name, colorIndex, lat, lng, accuracyM, speedMps, headingDeg, recordedAt }` on `dispatch:drivers`; silent for inactive or off-shift drivers |
| `customer_shifts_broadcast_ins`, `…_upd` | `customer_shifts`, once per statement | `shifts.changed` `{ id, op, ids }` on `ops:alerts`; an update only when `version` moved |

Why the shapes differ: Realtime computes channel authorization **when a socket joins and caches it for
the socket's life**, so nobody can be promptly revoked from a shared topic. `dispatch:tasks` therefore
carries an invalidation, order ids only, and nothing a demoted operator could read. `dispatch:drivers` carries the whole
position because a refetch per ping (several per second per driver) would be slower than polling; it
must never carry anything about a consignment. Chat uses per-user topics so removal from a conversation
takes effect on the next send. `realtime.send` swallows its own failures with `RAISE WARNING`, so every
client keeps a slow poll underneath.

### Scheduled jobs (pg_cron, `constraints.sql`)

| Job | Schedule | Does |
|---|---|---|
| ~~`prune_driver_locations`~~ | **removed** with the GPS trail | the job and its function are gone; `constraints.sql` no longer references `driver_locations` |
| ~~`reset_driver_shifts`~~ | **not scheduled** (removed on purpose) | the function remains for manual use: every on-shift driver gets `onShift = false`, `shiftEndedAt` = the live row's `recordedAt` in `driver_positions` if it falls inside this shift, else `now()` |

---

## 6. Two mechanisms that need care

**Order numbers.** `utils/orderNo.ts` does one `INSERT … ON CONFLICT DO UPDATE … RETURNING` on
`order_counters` keyed by `(clientId, YYYYMMDD)`. It is called **before** the insert transaction and never
inside it: the counter row serialises every create for one client on one day, so holding its lock for a
multi-statement transaction over a cross-region connection made concurrent creates queue and blow the
timeout. A failed insert burns a number; gaps are fine because these are identifiers, not a gapless
financial series.

**Proof upload.** Storage first, then one compare-and-swap transaction (§4.6). Every attempt writes new
object names, so a replaced proof keeps its own photo; the price is that a failed attempt must remove what
it wrote, and it does so only after checking that no proof row points at it. The bucket is private and
reads are signed URLs only. Both files are validated by magic bytes before any network call, and a
pre-flight read rejects a wrong status before the upload starts.

---

### Rating — what a job costs (`pricing.service.ts`, `/api/rate-cards`)

- **A card is shared, not owned** (`prisma/sql/sharedRateCards.sql`). `rate_cards` has no `clientId`
  any more: `rate_card_clients` links a card to any number of customers, and a card may have none.
  The rule is **one active card per customer per date** (it used to be one customer per card). An
  EXCLUDE constraint on the link table (`"clientId" =`, `daterange(validFrom, validTo, '[]') &&`,
  `WHERE active`) is the backstop — a violation is SQLSTATE `23P01`; the service checks first so the
  admin gets a 409 "<Customer> already has an active rate card for these dates: <Card> (<from> –
  <to>)." with `details { conflictCardId, conflictCardName }`. A link's dates and active flag are
  copied from its card by a trigger (code inserts `{ rateCardId, clientId }` only), and moving a
  card's dates or (re)activating it re-checks every linked customer the same way.
  - `POST /api/rate-cards` takes `clientIds` (optional, ≤ 200) instead of `clientId`, and `zoneListId`
    is optional and nullable. `PUT` may set `zoneListId: null` (still refused once the card has rates);
    `isGeneric` is never accepted.
  - `POST /api/rate-cards/:id/clients` `{ clientId }` → 201 and
    `DELETE /api/rate-cards/:id/clients/:clientId` → 200, admin, each returning the card.
  - The card DTO carries `clients: [...]` (was `client`), `zoneList: { id, name } | null`,
    `isGeneric` and `revision`.
  - A card with **no zone list** matches nothing (`POSTCODE_NOT_IN_ZONE`, never a crash); writing a
    route rate or services on one is a 400 "Choose a zone list for this card first."
  - `DELETE /api/rate-cards/:id` counts unbilled jobs across **every** linked customer.
  - `POST /api/rate-cards/:id/quote` works on a card with no customers, and a match now returns
    `terms: { freeKm, ratePerKm, freeWaitMinutes, waitRatePerMinute }` for the matched level and zone.
- **The Generic card** prices any job the customer's own card cannot. Exactly one exists
  (`isGeneric`), seeded by `sharedRateCards.sql`: "Generic", its own zone list "Generic", valid
  2000-01-01 → 2099-12-31, active, CAD, levy 0. It is renamed, edited and deactivated like any card,
  but it **cannot be deleted** (trigger + 409 "The Generic rate card can't be deleted. Deactivate it
  instead."), **cannot be given customers** (trigger + 400) and the flag never flips. The rule is the
  same in quotes, invoices and the consignment form's charge list (`GET /api/consignments/services/:clientId`):
  1. the customer's card — active, linked, `validFrom ≤ day ≤ validTo`, newest `validFrom` first;
  2. none in force, or it has no zone list, or the drop postcode is in none of its zones, or it has
     no rate for the job's service level → the Generic card (active, in force), matched the same way;
  3. Generic matches → priced from it as an ordinary card: its id, name, services, after-hours rule
     and levy;
  4. Generic fails too, is switched off or is missing → exactly the old behaviour, with the
     customer's own outcome.
  An invalid postcode and missing data (no postcode, no service level) never fall back.
- **The consignment form's charge list.** `GET /api/consignments/services/:clientId` takes an optional
  `?serviceLevelId=` (an empty value is a 400, any other query key too) and returns only that level's
  card prices, one row per service, and none until a level is given; `rateCard` and `serviceLevels`
  are unchanged.
- **Card revision.** `rate_cards.revision` is bumped by triggers whenever a price could change: any
  write to `route_rates` or `rate_card_services`; a change to the card's `levyPct`, `zoneListId`,
  `validFrom`, `validTo`, `active` or `currency`; any write to `zones` or `zone_postal_rules` (every
  card on that zone list). An invoice line keeps the revision it was priced at — `cardChanged` below.
- **A route rate is service level + delivery zone, nothing else.** `route_rates` is unique on
  `(rateCardId, serviceLevelId, toZoneId)` and has no `freightItemId`; the pickup zone plays no part.
  Freight items stay in the catalogue, on orders, on the paperwork and in the rate-card editor's Step 2
  for reference, but never change a price or take part in the lookup. `PUT /api/rate-cards/:id/rates`
  and the quote no longer take `freightItemId`; a successful quote returns `freeWaitMinutes`.
- **Additional services are added per service level inside a card.** A `rate_card_services` row means
  "this service is added to this level on this card, at this price"; unique on
  `(rateCardId, serviceLevelId, additionalServiceId)`. A service ticked on an order but not added to its
  level charges its standard `defaultRate`; priced nowhere → 0 with a warning. There is no card-wide list.
  A level is on a card while it has a zone price **or** an added service.
  - `GET /api/rate-cards/:id` returns `services`: every added row, with the service's standard price and
    times and the level's own `hours` (null = standard).
  - `GET /api/rate-cards/:id/services?serviceLevelId=` — every active service with this level's price.
  - `PUT /api/rate-cards/:id/services` `{ serviceLevelId, services: [{ additionalServiceId, rate, hours? }] }`
    **replaces** that level's whole list in one transaction (empty = remove all) and returns it. `hours`
    is accepted only on the After Hour Charge (400 otherwise). Works for a level with no zone price.
  - `DELETE /api/rate-cards/:id/rates/:rateId` deletes only that price; the level keeps its services.
  - `DELETE /api/rate-cards/:id/service-levels/:serviceLevelId` — removes that level's zone prices and
    added services together.
- **After-hours times are the after-hours range itself**, not working hours: `weekdayFrom`/`weekdayTo`,
  `weekendFrom`/`weekendTo` (`"HH:MM"`) and `weekendAllDay`. A range may cross midnight
  (`22:00–08:00`); its start minute is after hours and its end minute is not (22:00 is charged, 08:00 is
  not). Each pair is both-or-neither, and `weekendAllDay` makes all of Saturday and Sunday after hours
  with the weekend pair empty (a CHECK). The **standard** times live on the After Hour Charge service;
  a service level on a card may set **its own** on its After Hour Charge row (`prisma/sql/ratingV3.sql`),
  which replace the standard ones as a whole (`levelAfterHours`). There are **no card-wide times** any
  more. Who is charged:
  - **Client with a rate card** (or Generic standing in for it): only if the job's service level has
    **added** the After Hour Charge — then at that level's times (or the standard times) and that
    level's price. Not added → not charged.
  - **Client with no rate card, and no Generic match:** standard times; when inside, an automatic After Hour Charge line at
    the standard price (its rate can be edited on the invoice line, §4.16 "Line choices"). Approval
    then checks the job's **base** is still $0, not its total.
  The charge is added **once** if the requested `pickupAfter` **or** `deliverBefore` falls after hours.
- **Waiting is pickup + delivery combined**, with the rate's free minutes taken off once per job:
  60 + 40 = 100 min, 50 free → 50 charged. A stop's wait runs from the last "arrived" event at or before
  its **current proof** to that proof (`utils/stopWait.ts` `arrivalBefore`, shared with the POD report;
  moving the order back before the stop forgets the arrival) — `waitsOf`. **No current proof, or one that
  came late without its time (`lateAs`, §4.6) → 0 minutes** with a note on the line, and "Not recorded" on the POD report;
  steps and proofs an app from 1.2.0 sends later carry the time of the tap, so their wait is billed as it was, also when dispatch brings such a proof back from history; `pickedUpAt` / `deliveredAt` never stand in for it, because dispatch can set
  them by hand. `invoice_lines.waitMinutes` is the combined figure and `invoice_lines.freeWaitMinutes` the allowance used; lines and priced jobs carry
  `waitMinutes`, `pickupWaitMinutes`, `deliveryWaitMinutes`, `freeWaitMinutes` and `chargedWaitMinutes`.
  An invoice line's `consignment` also carries `serviceLevel: { id, name } | null` (the jobs table's Level column).
  There is no wait basis any more: `consignments.waitBasis` and `PUT /api/invoices/jobs/:id/wait-basis`
  were removed.

### Invoicing — list first, price only what is ticked

Pricing a job costs a paid Google Routes lookup, so the console never prices a whole window:

- `POST /api/invoices/candidates` `{ clientId, from, to }` — the delivered, uninvoiced jobs, **listed
  and not priced** (one query, instant). Capped at 500 with `truncated` set when more matched; a
  reversed range is a 400.
- `POST /api/invoices/price-jobs` `{ clientId, consignmentIds (≤50), invoiceId? }` — prices just those
  jobs, at the invoice's stored tax rate when `invoiceId` is given. Ids no longer invoiceable come
  back in `unavailable`. Nothing is stored. (`/preview` still exists and still prices everything.)
- `PATCH /api/invoices/:id` also takes `billTo: { name, line1?, line2?, city?, province?, postcode?, email? } | null`
  — a Bill To for **this invoice only** (cash sale, head office). Stored on `invoices.billTo*`
  (`prisma/sql/invoiceBillTo.sql`); `billTo` in every invoice payload, the PDF and the email
  greeting use it, `billToOverride` echoes what was typed. Its email replaces only the default To;
  Cc stays the customer's. `null` goes back to the customer. Refused once approved.
- `PATCH /api/invoices/:id` also takes `discountPct` (0–100, at most 2 decimals) — one discount off
  the invoice's total, after tax, so `grandTotal` is the amount payable. Refused once approved; every
  line change re-applies it. §4.16, "Discount % on the total".
- **Waiting** is billed on pickup + delivery combined (see Rating above). Priced jobs and invoice
  lines carry both stops' waits, the free minutes and the charged minutes, and the invoice screen
  shows all three.
- **A job moved off Delivered after it was invoiced** keeps its price. Reprice, a quote pick and the card / quoted
  switch are 409 `JOB_NOT_DELIVERED`, "Use rate card price" lists it in `skipped[]`, and its `pickupWaitMinutes` /
  `deliveryWaitMinutes` are null. Approving is still allowed; the console warns.
- **Create and add are all-or-nothing.** Any ticked job that is no longer invoiceable is a 409 naming
  it; any that will not price is a 400 naming it. Nothing is dropped silently.
- **One transaction each.** `createInvoiceWithLines` writes header, lines and totals together (a clash
  no longer leaves an empty invoice). `addLinesLocked` locks the invoice row and re-checks it is still
  OPEN after pricing. `refreshTotals` locks the row too, so concurrent edits cannot write stale sums.
- **A job claimed by two admins at once** is a 409 that says so, not "Duplicate value".
- **The distance is stored on the order** (`consignments.billableDistanceM`): measured once when the
  order is logged and again only when a pin moves, so pricing a job normally costs no Google call at
  all. An order without one (engine down at logging) is looked up at pricing and stored then.
- `priceMany` prices four at a time, and one job that throws comes back unpriceable instead of
  failing the batch. Pricing warnings (e.g. "routing engine unreachable, distance not charged") are
  kept in the line's `ratingNotes`.
- **A job with a current saved quote is priced from the quote** (§4.16), so pricing now reads the
  `quotes` table — `quotes.sql` must be applied before this backend is deployed. `invoice_lines`
  gained `priceSource`, `quoteId`, `quoteNote` and each side's levy, grand total and free waiting
  minutes; `invoice_price_lines` gained `cardAmount`, `quotedAmount`, `source`, `reason`, `reasonBy`
  and each side's detail. All are null (or `CARD`) on a job that was never quoted.
- **Release note — shared rate cards.** `sharedRateCards.sql` drops `rate_cards."clientId"` and creates
  `rate_card_clients`, so apply it (`npm run db:constraints`) in the same window as deploying this
  backend: older builds break once it has run (they still read `rate_cards."clientId"`), and this
  build breaks until it has (it reads `rate_card_clients`). `npm run seed` keeps the
  Generic card, which cannot be deleted, and clears `route_rates` and `rate_card_services` first so
  the service levels they name can be wiped; the card and its zones survive a reseed.
- **Line choices** (`invoiceLineChoices.sql`, after `quotes.sql`) add `invoice_lines.pickedQuoteId`,
  `cardOnly` and `taxPct`, which pricing reads too — apply it before deploying the backend that
  selects them. The admin quote-version picker, the invoice-wide "Use rate card price" and the
  editable levy % / tax % / After Hour rates are in §4.16.
- **Which card priced it.** A priced job carries `rateCardId`, `rateCardName`, `rateCardIsGeneric` and
  `rateCardRevision` for the card that priced the card side (the customer's or Generic), plus
  `cardTerms` (that card's `freeKm`, `ratePerKm`, `freeWaitMinutes`, `waitRatePerMinute`; null when no
  card priced it) and `quotedTerms` (the quote's four, on a quoted job only). The candidates /
  `price-jobs` job carries `rateCard: { id, name, isGeneric } | null`.
- **Per-job rate terms on the line** (`sharedRateCards.sql`): `invoice_lines` gained `cardRevision`,
  `cardFreeKm`, `cardRatePerKm`, `cardWaitRatePerMinute`, `quotedFreeKm`, `quotedRatePerKm` and
  `quotedWaitRatePerMinute`, written on insert and on **every reprice** (so a reprice resets typed
  terms, as it resets any hand edit). The line DTO carries `rateCard: { id, name, isGeneric } | null`,
  `cardChanged` (the card's `revision` has moved since `cardRevision` — its prices may differ now;
  Reprice picks them up) and `rateTerms: { card, quote }`, each `{ freeKm, ratePerKm,
  freeWaitMinutes, waitRatePerMinute }` or null (`card` null when all four are; `quote` on quoted
  jobs only).
- **Typing the terms.** The line edit (`PATCH /api/invoices/:id/lines/:lineId`) takes
  `rateTerms: { card?, quote? }`, each side with **all four** values (`freeKm` 0–10000, `ratePerKm`
  0–1000, `freeWaitMinutes` integer 0–1440, `waitRatePerMinute` 0–100). It stores that side and
  recomputes the Distance row (`max(0, km − freeKm) × ratePerKm`) and the Waiting row
  (`max(0, minutes − free) × rate`) to the cent — on a quoted job that row's `cardAmount` or
  `quotedAmount`, and its amount when the row is charged from that side; on an unquoted job the card
  side is the row's own amount. The row keeps its `source`, the detail keeps the PDF's format, the
  free minutes follow so `chargedWaitMinutes` agrees, and a row with unknown km or minutes keeps its
  amount. Terms are the only way to change Distance and Waiting: a `distanceAmount` /
  `waitingAmount` equal to the stored amount is accepted and ignored, any other is a 400. A quote
  side on an unquoted job is a 400. Totals, levy and tax recompute as for any edit; the line is marked edited.
- `GET /api/invoices/:id/lines/:lineId/service-options` (admin) →
  `{ rateCard: { id, name, isGeneric } | null, services: [{ id, name, rate, source: 'CARD' | 'GENERIC' | 'STANDARD', onJob }] }`:
  the active manual additional services (never After Hour) for the job's service level on its
  delivery business day, each at the customer's card price, else Generic's, else its `defaultRate`;
  services priced nowhere are left out, and `onJob` means the job already has a price row for it. No
  service level → standard prices only.
- **Rating notes read as steps** — "Distance: 12.40 km driven. First 4.00 km free -> 8.40 km x
  $6.00/km = $50.40", "Waiting: 25 min at pickup + 18 min at delivery = 43 min. First 7 min free ->
  36 min x $10.00/min = $360.00" — and name the job's customer, never the card's (Generic has none).
  Price-row detail strings are unchanged: the PDF parses them.

**Driver shifts** of a customer billed by the hour are on the same invoices, in `invoice_shift_lines`: §4.21.

### Time zone — one variable, read everywhere

The database stores **moments** (UTC). Every rule that cares about a *time of day* or a *calendar
date* reads it in `BUSINESS_TIME_ZONE` through `src/utils/businessTime.ts`, never the server's own
zone (Render runs in UTC, which made a 5 PM Toronto pickup read as 10 PM):

- **After hours** (`pricing.service.ts`) — weekday/weekend and the stored after-hours `HH:MM` ranges
  (see Rating) are read on the business clock.
- **Order numbers** (`utils/orderNo.ts`) — the `YYYYMMDD` is the business day.
- **Printed paperwork** (`documents.brand.ts`) — `fmtDate`/`fmtTime` are business time; `fmtDay`
  prints a calendar-day value (invoice and due dates) unshifted.
- **Ranges** — a bare day sent as a bound (`2026-08-13`) means the whole *business* day
  (`rangeStart`/`rangeEnd`): the consignment list's `from`/`to`/`deliverBy`, the invoice preview's
  delivered window. An explicit moment is honoured exactly.
- **Calendar days** — rate-card `validFrom`/`validTo` and invoice `invoiceDate`/`dueDate` are days,
  stored as midnight UTC and compared as days: a job delivered at 8 PM on a card's last day is still
  that card's. A new invoice is dated the business's today.
- **The dashboard** (`utils/orderBoard.ts`) — today, overdue and the last four days are business days, each end
  worked out on its own, so a day of 23 or 25 hours is right too (§4.20).

`/api/auth/me` returns the zone and both apps format and accept every time in it, so a laptop or
phone set to another zone still shows Toronto time. Switching the business to Pakistan is
`BUSINESS_TIME_ZONE=Asia/Karachi` and a restart. pg_cron runs in UTC, but it no
longer schedules anything (location pruning went with the GPS trail).

## 7. Configuration

### Environment (`src/config/env.ts`, Zod-validated at import; the process refuses to start on error)

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | required | runtime connection — the **session-mode pooler, port 5432** |
| `DIRECT_URL` | falls back to `DATABASE_URL` | used by the Prisma CLI (`prisma.config.ts`); must not be a transaction pooler |
| `SUPABASE_URL` | required | derives the JWKS URL; Storage endpoint |
| `SUPABASE_SERVICE_ROLE_KEY` | required | server-side only; bypasses every Supabase rule |
| `SUPABASE_STORAGE_BUCKET` | `pod` | proof-of-delivery bucket (private) |
| `CHAT_STORAGE_BUCKET` | `chat-attachments` | separate private bucket for chat files |
| `CHAT_MAX_FILE_BYTES` | `5242880` (5 MB) | keep in sync with the bucket's own limit |
| `CHAT_SIGNED_URL_TTL` | `300` s | chat attachment links |
| `POD_MAX_PHOTO_BYTES` | `10485760` (10 MB) | |
| `POD_MAX_SIGNATURE_BYTES` | `2097152` (2 MB) | |
| `POD_SIGNED_URL_TTL` | `300` s | proof links |
| `POSITION_LIVE_SECONDS` | `120` | how recent a ping must be to count as live |
| `ALERTS_ENABLED` | `true` | `false` stops the alerts checker ("Operator alerts") |
| `LABELS_USE_EXTERNAL_ID` | `false` | `true` prints the External ID in the bars and as the large number on labels and dockets (§4.15). Only once every driver has app 1.2.0 |
| `ORDER_CHAT_ENABLED` | `false` | `true` switches on the chat inside each order, for operators and drivers at once (§4.11). Only once every driver has app 1.2.0 |
| `INSPECTION_FORM_URL` | the form's `script.google.com` address | the vehicle inspection form in-house drivers open from the phone app (§4.13). Empty hides it for everyone |
| `GOOGLE_ROUTES_API_KEY` | `''` (empty) | Google Routes key. Empty means every routing feature degrades instead of the app refusing to boot |
| `GOOGLE_ROUTES_TIMEOUT_MS` | `5000` | short on purpose: a stale ranking is worth less than one that appears |
| `GOOGLE_ROUTES_TRAFFIC` | `TRAFFIC_AWARE` | `TRAFFIC_UNAWARE` is cheapest, `TRAFFIC_AWARE_OPTIMAL` costs materially more for a marginal gain |
| `GOOGLE_ROUTES_CACHE_TTL_MS` | `3600000` | how long a drawn line may be reused. The engine is metered; planned-route reads no longer call it (§4.10) |
| `GOOGLE_MATRIX_CACHE_TTL_MS` | `60000` | much shorter: drivers move |
| `GOOGLE_ROUTES_DAILY_BUDGET` | `2500` | hard stop on calls per day (driver ranking, distances); past it the engine reads as unavailable. Planned routes do not count here |
| `GOOGLE_ROUTES_MAX_WAYPOINTS` | `25` | intermediate stops in one Google Routes call. Not a limit on planned routes, which use Route Optimization |
| `GOOGLE_APPLICATION_CREDENTIALS` / `GOOGLE_CLOUD_PROJECT` | `''` / the key's own project | path to the service-account JSON key for Route Optimization (§4.9). Empty: planning a route is a 503 |
| `ROUTE_OPTIMIZATION_DAILY_STOPS` | `10000` | planned-route stops sent to Google per business day, counted per process; past it planning is a 503 until tomorrow. Google charges per stop |
| `DRIVER_DOCS_BUCKET` / `DRIVER_DOCS_MAX_BYTES` / `DRIVER_DOCS_SIGNED_URL_TTL` | `driver-docs` / `10485760` / `3600` | driver photo + ID card. The TTL must outlast the console roster poll, or faces blank out between refetches |
| `ORDER_DOCS_BUCKET` / `ORDER_DOCS_MAX_BYTES` / `ORDER_DOCS_SIGNED_URL_TTL` | `order-docs` / `10485760` / `3600` | release letters. The TTL is long on purpose: a driver opens one at a cargo desk on one bar of signal, and a link that expires mid-handover is worse than useless |
| `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` / `SEED_ADMIN_NAME` | `operations@innovoxpress.com` / `ChangeMe!123` / `Operations` | the admin the seed creates |
| `PORT` | `4000` | |
| `NODE_ENV` | `development` | `test` opens CORS |
| `CORS_ORIGINS` | `http://localhost:5173` | comma-separated allowlist |
| `BUSINESS_TIME_ZONE` | `America/Toronto` | the one zone every time of day and calendar date is read in (see §6). `Asia/Karachi` for Pakistan. Validated as an IANA name at boot |
| `MIN_DRIVER_APP_VERSION` | empty (gate off) | oldest driver-app store version allowed, e.g. `1.1.0`. In `authenticate`, a **driver** request whose `X-App-Version` header is missing or lower gets **426 `UPGRADE_REQUIRED`** (`details: { minVersion, currentVersion }`) on every endpoint; operators/admins are never checked (`utils/appVersion.ts`). A missing header counts as too old — builds from before the gate send none. Set it only once the new build is **live in both stores**. The app shows a full-screen update screen on a 426 and keeps its proof outbox |

There is **no JWT secret** and no `ALLOW_DRIVER_SELF_SELECT`. `.env.example` is stale (it still lists
`JWT_SECRET` / `JWT_EXPIRES_IN` and lacks the Supabase keys); trust this table.

**Before this backend goes live, Send or cancel every unsent route.** Orders on a route that was not Sent
are hidden from the driver's phone from then on (§4.7), so jobs he could see before would vanish.

**Order of a deploy: SQL, backend, console, phone app.** The backend reads columns the SQL adds
(`importKey`, `chat_conversations.consignmentId`), the console sends `keys` and `pins-bulk` that an older
backend refuses, and app 1.2.0 sends `occurredAt` and `fix`, which an older backend refuses with a 400. **So do
not go back to an older backend once app 1.2.0 is out**: a phone takes a 400 as final and stops sending that proof. Both
switches stay off until the phones are updated.

### npm scripts (`package.json`)

| Script | Does |
|---|---|
| `dev` | `tsx watch src/server.ts` |
| `build` / `start` | `tsc` → `node dist/server.js` |
| `postinstall`, `prisma:generate` | `prisma generate` |
| `db:push` | `prisma db push` — the only schema-apply mechanism; **there is no `prisma/migrations` directory** |
| `db:constraints` (and the identical `db:chat`, `db:map`, `db:positions`, `db:routes`) | `tsx prisma/applyConstraints.ts` — applies `orderStatuses.sql` and `orderChatType.sql` (new enum values, alone and first: Postgres cannot use one in the transaction that adds it) `→ constraints.sql → chat.sql → map.sql → positions.sql → routes.sql`, then the later feature files ending `… → invoiceBillTo.sql → ratingV2.sql → ratingV3.sql → quotes.sql → invoiceLineChoices.sql → sharedRateCards.sql → alerts.sql → discounts.sql → routeDispatch.sql → routeLine.sql → consignmentNotes.sql → routeRun.sql → proofHistory.sql → multiRoute.sql → bulkOrders.sql → dashboard.sql → inHouseDrivers.sql → customerShifts.sql`, in that order, idempotently, over `pg` (`walkIn.sql` is gone). **Run it before deploying this backend**, which reads the columns of `proofHistory.sql`, `multiRoute.sql`, `bulkOrders.sql`, `chat.sql`, `inHouseDrivers.sql` and `customerShifts.sql` and the table of `dashboard.sql`. `multiRoute.sql` also numbers the routes there are, closes the finished ones and drops the one-route-per-driver index, so **run it once more after the deploy**: a route the old backend made in between has no number yet. **For this release do not run `db:push` first**: `inHouseDrivers.sql` marks who has the default password today only in the run that adds `users."defaultPassword"`. **Skips** the opt-in `backfillCancelled.sql`, `clearDriverPasswords.sql`, `removeWalkIn.sql` and `dropDriverLocations.sql`. `sharedRateCards.sql` needs `btree_gist` (from `financeGuards.sql`) and the `invoice_lines` table; it also seeds the Generic card, so re-run it after anything that TRUNCATEs `rate_cards` (row triggers do not fire on TRUNCATE) |
| `db:removeWalkIn` | the same applier with `--remove-walk-in`: everything above, then `removeWalkIn.sql` (drops `consignments."customerName"`). Run only once the backend that no longer uses the column is live — §4.12 |
| `db:dropTrail` | the same applier with `--drop-trail`: everything above, then `dropDriverLocations.sql` (drops the GPS trail table `driver_locations`). Run only once the backend that no longer writes the trail is live — §4.7 |
| `db:backfillCancelled` | the same applier with `--backfill-cancelled`: everything above, then `backfillCancelled.sql` (gives orders with an old standing customer cancellation the `CANCELLED` status, and takes every cancelled order off its driver's ACTIVE route and `sentStops`). Run it once, **after** this backend is live: an older one fails on every list holding such a row — §4.17 |
| `db:clearDriverPasswords` | the same applier with `--clear-driver-passwords`: everything above, then `clearDriverPasswords.sql` (empties the sealed copies in `users."appPasswordEnc"`; the column stays). Run it once, **after** this backend is live and the old one has stopped: an older one writes a new copy on every password change — §4.13 |
| `seed` | `tsx prisma/seed.ts` (destructive) |
| `test` / `test:watch` | Vitest, serial (`fileParallelism: false`), 30 s timeouts |
| `prisma:migrate`, `prisma:deploy` | present but unused — the project does not keep migrations |

Runtime dependencies: `@prisma/adapter-pg`, `@prisma/client`, `@supabase/supabase-js`, `bwip-js`,
`cors`, `dotenv`, `express`, `jose`, `multer`, `pdfkit`, `pg`, `zod`. `pdfkit` and `bwip-js` render the
printed documents in `src/modules/documents/` (§4.15), and also back the older
`scripts/pdfSpike.ts`.

**Known schema drift**: the live database has a `users.pushToken` column that `schema.prisma` does not
declare. `prisma db push` warns it would drop it. Do not accept data loss to silence the warning.

---

## 8. File map

```
src/
  server.ts                 listen on PORT; SIGTERM/SIGINT close
  app.ts                    cors → json → /health → routers → notFound → errorHandler
  config/env.ts             Zod env schema (the authoritative variable list)
  config/prisma.ts          PrismaClient over PrismaPg adapter, singleton
  config/supabase.ts        service-role client for Storage; POD_BUCKET, CHAT_BUCKET
  constants/statusFlow.ts   TRANSITIONS, canTransition, MANUAL_STATUS_TARGETS; STATUS_ORDER, OPEN_STATUSES,
                            isOpen, isClosedOff, isBeforeStart, isQuoteOpen, stepOf
  constants/mapTabs.ts      MAP_TAB_STATUSES partition, tabOfStatus, MAP_COLOR_COUNT
  constants/enums.ts        label maps + asOptions for /api/reference
  middleware/auth.ts        JWKS verify → profile cache → req.user
  middleware/rbac.ts        requireMinRole, requireDriver
  middleware/ownership.ts   allowOperatorOrAssignedDriver (403 for missing, not-yours and closed-off);
                            allowOperatorOrDriverWhoHadIt (sending a late proof or signature only)
  middleware/validate.ts    Zod for body/query/params; getValidatedQuery
  middleware/upload.ts      multer memoryStorage for photo + signature
  middleware/errorHandler.ts, notFound.ts
  types/auth.ts             AuthUser (req.user), SupabaseClaims
  utils/orderNo.ts          atomic order-number allocation
  utils/imageSniff.ts       PNG/JPEG/WebP by magic bytes
  utils/discount.ts         applyDiscount(totalBefore, pct) — discount % off a total, quotes and invoices
  utils/scanMatch.ts        pure: normaliseScan, matchScan (ORDER / PIECE / CLIENT_REF / ITEM_REF),
                            pieceCount, pieceCode (moved from documents.render, re-exported there),
                            scanKeysOf, retiredScanCodes — §4.18
  utils/stopWait.ts         pure: arrivalBefore(events, leg, provedAt), when a stop's wait began;
                            visitEndedByDispatchAt(events, leg, driverId)
  utils/lateTap.ts          pure: when a step or proof the phone sent later happened, and whether it still
                            counts (tapOf, tapTime, handoverTime, isTapDone, missedArrival) — §4.6, §4.18
  utils/orderNumber.ts      pure: mainNumber (External ID, else ours), hasExternalId, fitsBarcode
  utils/geo.ts              haversineMetres, plottable (fallback only; the engine for anything an operator acts on);
                            arrivalVerdict, the 100 m rule
  utils/orderBoard.ts       ORDER_BOARDS, boardDay, boardWhere: what overdue, due today, delivered today … mean,
                            for the dashboard and for the list its numbers open (§4.20)
  utils/shareRun.ts         shareRun(load): any number of callers share one read, never an old one (§4.20)
  utils/shiftMoney.ts       pure: wholeSecond, secondsBetween, shiftAmount (seconds × rate to the cent) — §4.21
  utils/sqlState.ts         hasSqlState(err, '23505'): which database rule refused a write
  utils/pagination.ts       paginate, buildPageMeta { total, page, pageSize, totalPages }
  utils/httpError.ts        AppError factories; utils/asyncHandler.ts
  schemas/*.schema.ts       every request shape (all .strict())
  modules/<name>/           routes · controller · service · repository (+ chat.guard, chat.rateLimit,
                            chat.storage, chat.upload, pod.storage, routing.google, driverWork.service)
  modules/quotes/           quote.engine (pure: the one formula, quote and quoted invoice job) ·
                            quotes.rules (pure: precision, reasons, hashes, changed-since) ·
                            quotes.calculate (card match, distance, after hours) · quotes.service ·
                            quotes.repository · quotes.dto · quotes.routes + consignmentQuotes.routes ·
                            quoteReports.{routes,controller,service,repository,rules}
  modules/consignments/     also consignments.override.{service,repository} (Change status, §4.5),
                            consignments.assign.rules (pure: who may be given what) and
                            consignments.notify (every push about a driver's jobs; none throws)
  modules/chat/             also chat.order.{routes,service,repository}: the chat inside an order (§4.11)
  modules/alerts/           alerts.rules, alerts.evaluate, alerts.updates (pure) · alerts.checker (the sweep)
  modules/dashboard/        the numbers in one shared read, and saved card layouts (§4.20)
  modules/customerShifts/   customerShifts.rules (pure: every move, and what a late tap means) · service ·
                            repository (one statement per change) · dto · notify (pushes) — §4.21;
                            the invoice side is modules/invoices/invoices.shifts.{service,repository,dto}
  modules/clients/clientCode.ts   pure: generated codes for operator quick-create, reserved codes
  modules/routes/           routes.plan (pure: groupByPin, routeProgress, sortPlanOrders, workAhead,
                            departureFor, lateStops, hiddenOrderIds, routeForOldApp, pickupModeFor) ·
                            routes.service + .repository (read, order, Send; dropStopsForOrders, moveStopPin
                            and hiddenFromDriver for other modules) · routes.dispatch.service + .repository
                            (Assign & route, Cancel route: orders and route in one transaction) ·
                            routes.notify (fire-and-forget driver pushes, `jobs` channel)
  modules/routing/          routing.google (ranking, distances) · routing.optimization (planned routes)
  modules/consignmentNotes/ the Ops Log (§4.17): consignmentNotes.rules (pure: standing / open / can,
                            DTOs, summary, filter) · routes · controller · service · repository
  schemas/quote.schema.ts, quoteReports.schema.ts, consignmentNote.schema.ts,
          documents.schema.ts (labelsQuerySchema)
prisma/
  schema.prisma             46 models, 16 enums, documented inline
  sql/constraints.sql       CHECKs, RLS lockdown, REVOKEs, manual reset_driver_shifts(); no pg_cron jobs
  sql/chat.sql              chat RLS policy, broadcast triggers, chat table lockdown; the columns, shape
                            CHECK and read trigger of order chats
  sql/map.sql               is_ops_user(), dispatch:tasks policy, the function of the Ops Log's trigger
  sql/positions.sql         dispatch:drivers policy, position broadcast trigger
  sql/routes.sql            route constraints, lockdown
  sql/ratingV2.sql          rating v2 (see Rating): rates and additional services keyed by service
                            level, the after-hours CHECKs, the one-time working-hours → range swap
  sql/ratingV3.sql          after-hours times per service level (on rate_card_services); card-wide
                            times dropped
  sql/quotes.sql            quotes, quote_services, quote_changes, the append-only price_log trigger,
                            invoice-line price-source columns, RLS lockdown
  sql/invoiceLineChoices.sql  invoice_lines.pickedQuoteId (FK → quotes, SET NULL), cardOnly, taxPct
                            (0–100 CHECK); additive, after quotes.sql
  sql/sharedRateCards.sql   rate_card_clients + one-active-card-per-customer EXCLUDE, optional
                            zoneListId, the Generic card (seeded, guarded), revision-bump triggers,
                            invoice_lines card revision + per-side terms
  sql/discounts.sql         quotes/invoices discountPct + discountAmount (DEFAULT 0, 0–100 CHECKs);
                            additive, after alerts.sql
  sql/routeDispatch.sql     routes.sentAt, sentById (text, no FK), sentVersion — Draft → Sent;
                            additive (old routes read as Draft), after discounts.sql
  sql/routeLine.sql         routes.calculatedVersion, calculatedAt, plannedLine (jsonb), sentStops
                            (jsonb) — the saved line and the last-sent order; additive, nullable,
                            after routeDispatch.sql
  sql/consignmentNotes.sql  consignment_notes (the Ops Log): CHECKs, append-only UPDATE trigger,
                            partial indexes, RLS lockdown, dispatch:tasks trigger; additive, after
                            routeLine.sql
  sql/routeRun.sql          route run (§4.18): proofs_of_delivery.scanCode / scanMethod (CHECKs),
                            batchId (uuid, partial index), routes.sentLine (jsonb); additive,
                            nullable, after consignmentNotes.sql
  sql/orderStatuses.sql     FAILED, CANCELLED and RouteStatus COMPLETED; runs FIRST
  sql/orderChatType.sql     ChatConversationType ORDER; second, for the same reason
  sql/proofHistory.sql      supersededAt / supersededReason / lateAs / lateTimeKnown, one current proof and signature per
                            stop, tracking_events.isOverride, consignments.formerScanCodes
  sql/multiRoute.sql        several numbered routes per driver: routes.routeNo, routeDate, meetDeadlines,
                            firstSentAt; numbers the open routes, closes the finished ones, drops the
                            one-active index
  sql/bulkOrders.sql        consignments.importKey; one change signal per statement on consignments and
                            items, in place of map.sql's one per row
  sql/dashboard.sql         dashboard_layouts, and three partial indexes over delivered orders and FAILED
                            events (§4.20); additive
  sql/inHouseDrivers.sql    drivers.inHouse and users.defaultPassword (§4.13); the run that adds the second
                            marks the logins that have the default password today
  sql/customerShifts.sql    customer_shifts, customer_shift_events, invoice_shift_lines, clients.billByHours and
                            shiftHourlyRate, invoices.shiftTotal, the shifts.changed signal (§4.21); additive;
                            last of the ordinary files
  sql/backfillCancelled.sql one-time CANCELLED for old customer cancellations, off their routes; opt-in
                            (`npm run db:backfillCancelled`), after this backend is live
  sql/clearDriverPasswords.sql  empties the unused users."appPasswordEnc"; opt-in
                            (`npm run db:clearDriverPasswords`), after this backend is live
  sql/removeWalkIn.sql      drops consignments."customerName" (no walk-in); schema only, opt-in
                            (`npm run db:removeWalkIn`), after the code that stops using it is deployed
  sql/dropDriverLocations.sql  drops driver_locations (the removed GPS trail); opt-in
                            (`npm run db:dropTrail`), after the code that stops writing it is deployed
  applyConstraints.ts       applies the SQL files in order; opt-in files need their flag
  seed.ts                   destructive rebuild
  seedGta.ts                +200 unassigned Mississauga deliveries (GTA-), --clean
  seedBuildings.ts          +72 orders at 58 real GTA buildings (BLD-), --clean
scripts/pdfSpike.ts         label + POD sheet PDF for one order (spike; superseded by §4.15)
tests/                      90 Vitest files (incl. consignmentNotes.rules, pure, and consignmentNotes,
                            which uses the database); helpers/api.ts, factory.ts, files.ts
```

---

## 9. Running it from a fresh clone

Prerequisites: Node 22+, a Supabase project (or the team's), and optionally a `GOOGLE_ROUTES_API_KEY` —
without one every routing feature degrades and says so — and a Route Optimization service account
(`GOOGLE_APPLICATION_CREDENTIALS`), without which no route can be planned.

1. `cd backend && npm install` (runs `prisma generate`).
2. Create `.env` from the table in §7. Copy both connection strings from Supabase → Connect → ORMs →
   Prisma; use the **session pooler (:5432)** for both. URL-encode `@` as `%40` and `#` as `%23`. Never
   use `db.<ref>.supabase.co` (IPv6-only; hangs on Windows).
3. In Supabase, switch JWT signing to **ES256** (Settings → JWT Keys). Verify with
   `curl $SUPABASE_URL/auth/v1/.well-known/jwks.json` — an empty `keys` array means still HS256, and
   every request will be a 401.
4. Create four **private** Storage buckets: `pod` (10 MB, image/jpeg, image/png, image/webp),
   `chat-attachments` (5 MB, any type), `driver-docs` (10 MB, image/jpeg, image/png, image/webp) and
   `order-docs` (10 MB, application/pdf, image/jpeg, image/png, image/webp).
5. On your **own** project only: `npm run db:push`, then `npm run db:constraints` (**do not skip it** —
   it enables RLS; without it PostgREST publishes every table), then `npm run seed`. On the team
   project all three are already done; skip them.
6. `npm run dev` → `GET http://localhost:4000/health` → `{ "status": "ok" }`.
7. Sign in against **Supabase**, not this API: `POST {SUPABASE_URL}/auth/v1/token?grant_type=password`
   with the `apikey` header set to the publishable key and `{ email, password }`. Use the returned
   `access_token` as the Bearer token. Seeded logins: the admin from `SEED_ADMIN_*`; drivers are
   `<first>.<last>@innovoxpress.com` / `Driver!123`.

Working as a team: the database is shared. `npm run seed` rebuilds the world and deletes everyone's auth
users. `npm test` truncates operational tables before every test and creates and deletes real auth
accounts. Use a scratch project (`.env.test`) for either.

---

## 10. Seeds

| Script | Destructive? | Creates |
|---|---|---|
| `npm run seed` | **yes** — wipes storage, every operational table, `service_levels`, and every auth user; keeps the Generic rate card (it cannot be deleted) after clearing `route_rates` and `rate_card_services` | 3 clients (DRZ, APX, TCS), each with a default pickup address in the GTA; 13 service levels in dropdown order; 8 drivers with logins, 6 on shift and 2 off with a closed shift from yesterday, each with a `mapColorIndex`; 1 admin; 9 GTA consignments (3 per client) in `UNASSIGNED` / `ASSIGNED` only, with items and tracking events |
| `npx tsx prisma/seedGta.ts [--clean]` | no — additive, `GTA-` prefix, re-run replaces the batch | 200 unassigned deliveries within 2.5 km of Airport Corporate Centre, Mississauga, across 8 real FSAs, deterministic scatter, one day's windows |
| `npx tsx prisma/seedBuildings.ts [--clean]` | no — additive, `BLD-` prefix, re-run replaces the batch | 72 orders at 58 real buildings geocoded to the building (14 used twice for stacked pins); all three clients with their own hub; a quarter pickups; a third assigned across 4 drivers, some en route; every order has a service level, items with dimensions, and history |

Both additive seeds need `npm run seed` to have run (clients, drivers, admin, service levels).
`npm run seed` deletes both batches. It also deletes every saved quote, but **never `price_log`** —
the trigger forbids it, and the log has no foreign keys to break. Higher lifecycle states are never seeded because they would produce
delivered orders with no proof.

---

## 11. Tests

90 Vitest files under `tests/` (the table lists the main ones), run serially against one database (`vitest.config.ts`,
`fileParallelism: false`). Cases as Vitest counts them:

| File | Cases | Covers |
|---|---|---|
| `statusFlow` · `stopWait` | 10 · 5 | pure: every edge and gate; POD states unreachable manually; open and closed-off; when a wait began |
| `orderNo` | 3 | concurrent creates get distinct numbers |
| `overrideStatus` | 56 | Change status: every from/to pair, drivers, archive and restore, times, cancellations, pushes, routes, partial failure, two corrections at once |
| `podLate` · `orderAccess` | 54 · 19 | proofs that arrive after dispatch changed the order; who may open or send to one |
| `orderDocs` | 42 | paperwork per stop, the signature gate, late signatures, storage being down |
| `consignmentNotes` | 55 | the Ops Log; a cancellation and its reinstate move the order |
| `invoiceNoProof` | 22 | waiting without a proof, jobs no longer Delivered |
| `consignments` | 55 | create/list/update rules, editing a started order (a real active customer required; a deactivated customer's order still editable), items diff, cubic and totals, references, strict bodies |
| `assignment` | 34 | assign/swap/unassign, on-shift 409, driver–status invariant, closed-off orders, bulk partial success |
| `serviceLevels` | 10 | list/permissions, uniqueness, delete vs deactivate, link to orders |
| `clients` | 8 | permissions, code and postcode normalisation, address as a value object, code frozen by orders, delete vs deactivate, prefill on `/reference` |
| `pod` | 19 | real Storage, signed URLs, magic bytes, idempotent replay, admin replace |
| `drivers` | 28 | roster, my consignments + nextAction, shift rules, ownership 403s |
| `driverLogins` | 36 | an operator adds a driver and sets a password; emails in use, staff accounts refused, every other `/api/users` route closed, no password answered or saved |
| `driverImport` | 21 | new and existing drivers from a spreadsheet, every refusal, nobody left half made, a fixed number of statements |
| `inHouseDrivers` | 14 | the inspection form on `/auth/me`, in-house and External ID edits by an operator, no way to delete a driver, documents, the default-password flag |
| `locations` | 12 | ping batching, the live row, windows |
| `map` · `mapRealtime` | 20 · 19 | pins, counts, filters; who may join `dispatch:*` topics |
| `nearestDrivers` · `driverRoute` | 15 · 14 | written to pass **with or without a routing key**; degraded behaviour asserted |
| `routes` | 118 | the older create, several numbered routes, Send and the copy the phone gets, reorder, optimise as preview, delivery times, stops that go by themselves |
| `routePlanRequest` · `routeCancel` · `routeCases` | 51 · 17 · 20 | Assign & route, Cancel route, and a driver's day with several routes, by the plan's case numbers: what is saved and how many messages each driver gets; 300 orders from plan to pickup signature |
| `routesPlan` · `routesNotify` · `routingOptimization` | 129 · 21 · 27 | pure or stubbed: which orders may go on a route, late stops, what a phone hides, push texts, what Google is asked |
| `routeRun` · `podBatch` · `driverVisibility` | 39 · 15 · 16 | the driver's bulk steps, one signature for many orders, jobs that wait for their route |
| `lateTap` · `lateTapApi` | 38 · 29 | steps, proofs and paperwork a phone sends later: pure rules, then the real requests; the same requests without a time are answered as before |
| `consignmentImport` · `consignmentImport.schema` | 30 · 6 | a block of rows in a fixed number of statements, keys and retries, rows that fail, pins found later |
| `orderChat` | 46 | the chat inside an order: who may read and write, change of driver, unread, the switch |
| `alertsRules` · `alertsSweep` · `alertsAccess` · `alertsUpdates` | 43 · 22 · 9 · 10 | the seven rules (pure), the sweep, who may act, today's completions and unread chats |
| `chat` · `chatAttachments` · `chatRealtime` · `chatRls` | 36 · 18 · 10 · 11 | rules, uploads, broadcasts, topic policies |
| `dashboard` · `orderBoard` · `shareRun` | 19 · 32 · 8 | the numbers and lists, 304, layouts, who may read; every `board`, and every number against the list it opens; the shared read (pure) |
| `releaseLetter` | 11 | upload/replace/clear, PDF accepted and POD still image-only, driver reads only its own |
| `customerShifts.rules` · `customerShifts` · `customerShiftInvoices` | 58 · 60 · 26 | shifts at a customer: the rules (pure); who may do what, two people at once, taps sent later, overlaps, pushes; on an invoice: exact seconds to the cent, billed once, totals, approving |
| `documents` | 22 | label page count = pieces, docket is one sheet, `%PDF-` magic, no-store, operator-only |
| `auth` | 8 | token and profile handling |
| `quoteEngine` · `quoteRules` | 37 · 21 | pure: quote and quoted-job formulas, card parity, source switching; precision, required reasons, hashes, changed-since-quote |
| `quoteCalculate` | 33 | mocked repos: every NO_MATCH reason, MATCHED prefill, a required existing active customer (no walk-in), distance fallbacks, after hours, blockers |
| `quoteReports` | 24 | pure: gap grouping, the date range, query schemas |
| `pricingQuoted` · `invoiceLineEdits` | 29 · 10 | mocked repos: an invoice priced from a quote, mismatched quotes, hand edits and stale writes on a quoted line |
| `clientCode` | 28 | pure: generated codes and reserved codes (`WLK` is not one); quick-create on a stubbed repository, with no reserved name |

The files from `quoteEngine` down are pure or mock every repository: they touch no database and no auth user.

Run them rather than trusting the numbers. `tests/helpers/api.ts` creates real Supabase logins at
`@test.innovoxpress.local` (`seedReference` upserts clients `TCA`/`TCB`, drivers `test-driver-1`/`b`
clocked on, service level `Test Expedite`, and an admin), `cleanConsignments` truncates child-first
including `driver_positions` and `order_counters`, and `cleanChat` also clears `realtime.messages`.
Sign-in must use a fresh client per call: signing in on the shared service-role client would swap its
credentials for the user's and break every later Storage upload.

---

## 12. Expected failures — the rules as status codes

| Do this | Get |
|---|---|
| `PATCH /status` with `DELIVERED` or `PICKED_UP` | 400 |
| `POST /consignments` with a `status` or `orderNo` field | 400 (strict body) |
| `POST /consignments` with `items: []`, or `PUT` with `items: []` | 400 |
| `PUT /consignments/:id` once past `ASSIGNED`, without `editReason` | 400 `EDIT_REASON_REQUIRED` |
| Change the customer of an order that is on an invoice | 409 `ON_INVOICE` |
| `PATCH /users/:id` from driver to operator or admin without a new `password` | 400 |
| `POST /users/drivers` or `PATCH /drivers/:id` with an External ID another driver has | 409 "That External ID is already in use" |
| `POST /override-status` without a reason, or `driverForAll` without `driverId` | 400 |
| `POST /override-status` on an order with no driver, to a status that needs one, with no `driverId` | 200, that id in `failed[]` as `DRIVER_REQUIRED` |
| Assign a cancelled order | 409 `CANCELLATION_ON_FILE` |
| Assign a failed order, or unassign a failed or cancelled one | 409 |
| Driver token on their own failed or cancelled order | 403, as for one that is not theirs |
| Driver sends a proof for an order they had before, or one closed off since | 201 with `savedToHistory: true` |
| Storage down while a proof or a document signature is uploaded | 503 `STORAGE_UNAVAILABLE` |
| Reprice an invoiced job that is no longer Delivered, or switch one of its rows | 409 `JOB_NOT_DELIVERED` |
| Same `clientReference` twice for one client | 409 |
| Assign an off-shift driver | 409 |
| Assign the same driver again, or assign past `ASSIGNED` | 409 |
| Upload proof while `ASSIGNED` (not yet at the address) | 409 |
| Upload a PDF renamed `.png` | 400 (magic bytes) |
| Upload the same leg twice without the same `Idempotency-Key` | 409 |
| Driver token on `GET /consignments` | 403 |
| Driver token on any `/dashboard` route | 403 |
| Driver token on another driver's order, or on a nonexistent id | 403 (never 404) |
| Operator token on `POST /users` | 403 |
| Delete a driver, as anybody | 404: there is no such route, deactivate them |
| Delete a service level in use | 409 |
| Demote or deactivate yourself, or the last active admin | 400 |
| Plan a route while Google is down, or past the daily stop limit | 503, and nothing was saved |
| `POST /routes/plan` with an order that cannot go (collected by another driver, delivered, no pin, moved since the window opened …) | 409 `ORDERS_CHANGED` with the reason per order; nothing was saved |
| `POST /routes/plan` or `DELETE /routes/:id` with a stale `version` | 409 `ROUTE_CHANGED` |
| `DELETE /routes/:id` with `orders: 'cancel'` and no reason | 400 |
| `DELETE /routes/driver/:driverId` | 404 — a route is cancelled by its own id |
| Send a route that is not ACTIVE | 409 |
| Remove a route's only stop, or with a stale `version` | 409 |
| Two operators approve a shift at once, or the driver accepts one that was just cancelled | the second: 409 `SHIFT_CHANGED`, saying who was first |
| Driver starts a shift nobody approved | 409 `NOT_APPROVED` |
| Driver sends a Start or End again | 200 `alreadyDone` |
| Driver sends one that no longer fits | 200 `keptAsHistory`, and dispatch is told |
| A second open shift for a driver, or one over another's hours | 409 `OPEN_SHIFT` · `SHIFT_OVERLAP` |
| Correct, reopen or cancel a shift that is on an invoice | 409 `SHIFT_ON_INVOICE` |
| Approve an invoice with a shift that has no hourly rate | 400 |
| Operator token on `GET /routes/mine` or `/routes/me` | 403 |
| Operator token on `GET /routes/me` | 403 |
| Capture proof with a `scanCode` that is not that order's | 409 `SCAN_MISMATCH` (before any upload) |
| `scanMethod` without `scanCode` | 400 |
| `POST /pickup-batch` with no `Idempotency-Key` | 400 |
| Driver `status-bulk` / `pickup-batch` naming an order that is not theirs, or does not exist | 200, that id in `failed[]` as `FORBIDDEN` with `orderNo: null` |
| `GET /labels.pdf` with an unknown id or route | 404 |
| `GET /labels.pdf` with both `ids` and `routeId`, or neither | 400 |
| `GET /consignments?pageSize=501`, or 501 orders in one bulk assign | 400 |
| `GET /consignments?board=` with a word that is not a board | 400 |
| `PUT /dashboard/layout` with a card twice, a card outside the 12 columns, or more than 30 cards | 400 |
| `POST /import` with `keys` that are too few, too many or not all different | 400 |
| `POST /import` with a key that already made an order | 200, that row in `created` with the order it made |
| `POST /pins-bulk` for an order that has a delivery pin | 200, that id in `skipped` |
| Driver `status-bulk` with `occurredAt`, for a step the order is at or past, or that dispatch took back since | 200, that order in `alreadyDone` |
| One text field more than the app has on a proof, a batch pickup or a document signature | 400 |
| Reorder a route with a stale `version` | 409 |
| Reorder with a stop added or missing | 400 |
| Driver opens a chat conversation | 403 |
| Add a driver to a space | 404 (uniform, no role leak) |
| 21st chat message within a second | 429 |
| Anything on an order's chat while `ORDER_CHAT_ENABLED` is off | 409 `ORDER_CHAT_OFF` |
| Write in the chat of an order that is closed off, has no driver, or is on a route not Sent | 409 `CHAT_CLOSED` |
| Driver opens or reads the chat of an order he no longer has | 403 |
| Rename an order's chat, or add or remove a member | 409 |
| Save a quote whose price changed since it was calculated (`calcHash`) | 409 |
| Save a quote with a changed value and no reason (< 3 characters) | 400 |
| Save an order quote once the order is `EN_ROUTE_TO_PICKUP` or later | 409 |
| Operator token on `POST /invoices/:id/lines/:lineId/price-source` | 403 |
| Operator token on any `/rate-cards`, `/zone-lists`, `/invoices` or `/quote-reports` route, or on `GET /clients` / `GET /clients/:id` | 403 |
| Add a customer to a card while they have another active card overlapping its dates (or move/reactivate a card into that clash) | 409 |
| Add a customer to the Generic card | 400 |
| Delete the Generic card | 409 |
| Write a route rate or services on a card with no zone list | 400 |
| Line edit with `rateTerms.quote` on a job not priced from a quote | 400 |
| Quick-create a customer with a phone or name already on file | 409 |
| Create an order, calculate or quick-save a quote with no `clientId`, or an unknown or inactive customer | 400 |
| Unknown key in any JSON body | 400 |

---

## 13. Deliberate omissions

No order delete. No COD or fee columns on an order — pricing lives in rate cards, quotes and invoices. No server-side
geocoding (the console captures coordinates from TomTom or a dragged pin). No
chat message edit or delete endpoints (the `deletedAt` column is ready for it). No storage reaper for
orphaned objects beyond the best-effort cleanup on failed uploads; files an admin replaces on a proof also stay, unreferenced. One process only for the chat rate
limiter.

---

## Operator alerts

Module `src/modules/alerts/`, SQL `prisma/sql/alerts.sql` (applied by `npm run db:constraints`, just before `discounts.sql`;
additive and idempotent). Operators and admins only: every route is behind
`authenticate, requireMinRole('operator')`.

### Rules (`alerts.rules.ts`, pure; thresholds in `THRESHOLDS`)

| Rule | Opens when | Severity | Closes by itself when |
|---|---|---|---|
| `NEEDS_DRIVER` | `UNASSIGNED` and `pickupAfter` ≤ now + 60 min | Warning; Critical once now ≥ `pickupAfter` | A driver is assigned |
| `NOT_STARTED` | `ASSIGNED`, now ≥ `pickupAfter` + 10 min and ≤ `pickupBefore` | Warning | Started, reassigned, or superseded by `LATE_PICKUP` |
| `LATE_PICKUP` | Driver attached, status ASSIGNED / EN_ROUTE_TO_PICKUP / AT_PICKUP, now > `pickupBefore` | Critical | Picked up (records `lateMinutes`) |
| `LATE_DELIVERY` | Driver attached, not delivered, now > `deliverBefore` | Critical | Delivered (records `lateMinutes`) |
| `DRIVER_SILENT` | Driver on shift, holds a started job and silence ≥ 10 min | Warning; Critical at 20 | A position or tap arrives, or the driver goes off shift |
| `DRIVER_SIGNED_OUT` | Driver off shift, holding a job that is started, or not started with `pickupAfter` ≤ now + 60 min | Critical while one of them is started or its pickup window is open; else Warning | Back on shift, or no such job left |
| `LONG_WAIT` | An order is still `AT_PICKUP` / `AT_DELIVERY` 30 min after Arrived, with no proof | Warning | Proof taken, or the status or driver changed |

Silence = now − latest of `driver_positions.updatedAt` (server receive time), the driver's latest
`tracking_events.recordedAt` on their started orders (the time of the tap, for one the phone sent later), leaving out steps dispatch set by hand
(`isOverride`), and the start of the shift, so signing back in is not an alarm. Off shift the phone is not
meant to report: `DRIVER_SIGNED_OUT` speaks for that driver, and `DRIVER_SILENT` stays quiet even when it was
dismissed. The app also ends the shift when location is switched off on the phone, so 'signed out' covers both.
If the phone had no signal when the driver signed out, the server cannot know, and `DRIVER_SILENT` follows after 10 min.

`DRIVER_SILENT`, `DRIVER_SIGNED_OUT` and `LONG_WAIT` are one alert per driver (and stop), with every order in
`orders`, always in the same order. Read `orders`, not `order`: `order` is the first one at the moment the alert opened.

A **long wait** is one per driver and stop, however many orders are signed there. The stop is the pin to about
10 m. An order that an active route collects around its start (within 200 m, or with no sender pin:
`pickupModeFor`) stands at the route's start, because the driver taps Arrived once for all of them. Outside a route,
two hand-placed pins on one building are two stops. It goes by the order, not by where the driver is: an order
left behind at a dock still has no proof, so it counts until it is dismissed or moved.

There is no age cut-off: an order stuck for days alerts like any other, and an abandoned order is silenced by
dismissing it with a reason, or by setting it Failed or Cancelled (§4.5): only open orders are looked at.
The snapshot reads consignments, `drivers`, `driver_positions`, `tracking_events`, active `routes` with their stops
and, only to skip orders with a standing cancellation, `consignment_notes` (`loadOrderCandidates`); such an order's
open alerts close on the next sweep.

`dedupKey` names the situation, e.g. `LATE_PICKUP:{consignmentId}:{driverId}:{pickupBefore}`,
`DRIVER_SIGNED_OUT:{driverId}:{shiftEndedAt}` or `LONG_WAIT:{driverId}:{PICKUP|DELIVERY}:{lat,lng}`, so a
reassignment, a time edit or the next sign-out is a new alert and the same problem seen every sweep is the same one.

### Checker (`alerts.checker.ts`)

Every 30 s (first run 5 s after start), in one transaction holding
`pg_try_advisory_xact_lock(hashtext('alerts:checker'))`: a second server skips. It snapshots, asks the rules, diffs
against open alerts (`alerts.evaluate.ts`, pure) and writes only the difference, in groups, so 500 orders due in the
same minute take as many statements as one: create, escalate (re-announces; wakes a snooze), wake, refresh
facts, resolve (`AUTO` or `SUPERSEDED`). A severity that falls (the started job of a signed-out driver went to
someone else) is lowered quietly.

A situation **dismissed** with a reason stays quiet unless its severity rises. For a long wait the dismissal covers the
orders that had arrived by then: they are left out of later alerts at that stop, and the next load alerts again. If such
an alert is still open or claimed when a later load has waited 30 min too, it is announced again (`REOPENED`, back to
`OPEN`, claim released); a running snooze is respected.

The heartbeat row `alert_engine_state` records `lastRunAt` / `lastError`; failures are logged at most every 10 min and
never crash the server (including before `alerts.sql` is applied). Started from `server.ts` only;
`ALERTS_ENABLED=false` turns it off.

### Endpoints

| Method | Path | Body | Notes |
|---|---|---|---|
| GET | `/api/alerts` | — | `{ data: { open[], resolvedToday[] }, meta: { serverNow, lastRunAt, checkerStale, intervalSeconds } }`. 'Today' in the business time zone. `open` is Critical first, each kind newest first: at most 500 Criticals, then Warnings up to 500 in all and never fewer than the newest 200. Each alert carries the live order and `orders` (`orderNo`, status, client, windows), `driver` (`name`, `mobile` for Call, login `userId` for Chat), `claimedBy` and `facts` |
| GET | `/api/alerts/updates` | — | Pickups and deliveries completed today, and order chats with unread driver messages; see below |
| POST | `/api/alerts/:id/claim` | — | 'I'm on it'. First claimant wins; others get 409 'Sara is already on it.' |
| POST | `/api/alerts/:id/snooze` | `{ minutes: 15 \| 30 \| 60 }` | Releases any claim; pops again when it ends if still true |
| POST | `/api/alerts/:id/dismiss` | `{ reason: 3..500 chars }` | Resolves as `DISMISSED` with the reason |
| POST | `/api/alerts/check` | — | Runs a sweep now (joins one in flight). The console calls it after an assign made from an alert |
| GET | `/api/alerts/consignment/:id/events` | — | Alert history for an order's Task History |

`facts` (all ISO times or null): `silenceSince`, `lastPositionAt` (`DRIVER_SILENT`); `signedOutAt`
(`DRIVER_SIGNED_OUT`); `waitingSince`, `stop` = `PICKUP` or `DELIVERY` (`LONG_WAIT`; the earliest arrival of its orders).

`GET /api/alerts/updates` returns
`{ data: { completed: [{ id, kind: 'PICKUP_COMPLETED' | 'DELIVERY_COMPLETED', at, driver: { id, name } | null, orders: [{ id, orderNo, clientName, proofId }] }], messages: [{ consignmentId, orderNo, clientReference, driverName, unread, lastMessageAt }] } }`.
Nothing is stored: `completed` is read from the current proofs of the business day (an archived proof is no longer a
completion), newest group first. One signature for many orders (`batchId`) is one group; otherwise the same driver and
leg within 3 minutes of the group's first proof. A late proof can move a group, so 'is it new?' goes by `proofId`,
never by the group's `id`. `messages` lists the order chats (§4.11) whose newest unread driver
message is from today, newest first; `unread` is the same number as the order list's `chatUnread` (older unread
messages count too), and `driverName` is who wrote the newest one. It is empty while `ORDER_CHAT_ENABLED` is off.

### Tables

`alerts` (status `OPEN | CLAIMED | SNOOZED | RESOLVED`, `notifiedAt` bumped whenever it should pop
again), `alert_events` (`OPENED | ESCALATED | CLAIMED | SNOOZED | REOPENED | DISMISSED | RESOLVED`, actor
and note; `REOPENED` is an ended snooze, or a later load at the same stop), `alert_engine_state` (one row). RLS on, no policies, no grants — like every table. **No
foreign keys to consignments or drivers**, on purpose: seed and test cleanup clear those tables, and an
orphaned alert simply stops being wanted and resolves. Mirrored in `schema.prisma`; the CHECKs and the
partial unique index (`dedupKey` where not resolved) live only in the SQL. Index
`proofs_of_delivery_capturedAt_idx` (in `alerts.sql` and `schema.prisma`) serves `/updates`.

### Realtime

Trigger `alerts_broadcast` sends `{ id, op }` on private topic **`ops:alerts`**, event
`alerts.changed`, read policy `is_ops_user()`. An invalidation only; the console keeps a 60 s poll.

### Deploy

Run `npm run db:constraints` before (or with) deploying this backend. If it has not been applied, the
checker records an error and idles, `GET /api/alerts` fails, and the console simply shows no alerts.

**Only one version of the backend may check alerts on a database.** An older one closes every alert whose rule
it does not know, and the newer one opens it again on the next sweep: a new pop-up and a lost claim about every
30 s. Before this version goes live, stop every other backend on the same database (a development machine too),
or start it with `ALERTS_ENABLED=false`. During a rolling deploy this can happen for a sweep or two. The first
sweep also opens an alert for every old order still standing at a stop and for every off-shift driver with open
jobs, so tell the operators.

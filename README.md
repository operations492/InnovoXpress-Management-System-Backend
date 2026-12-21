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

### The lifecycle — eight states, forward only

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

Consequences an agent must keep true:

- `PATCH /status` accepts only the four `MANUAL` targets. The Zod schema rejects `PICKED_UP` and
  `DELIVERED`; the service re-checks the gate.
- `PICKED_UP` and `DELIVERED` are set only inside the proof-upload transaction, so status and stored
  proof never disagree.
- **Editable** means `UNASSIGNED` or `ASSIGNED` (`isEditable`). Past that, `PUT` is a 409.
- Database CHECK: `("driverId" IS NULL) = (status = 'UNASSIGNED')`. The three dispatch-map tabs are a
  clean partition of the enum because of it (`src/constants/mapTabs.ts`).
- There is no `CANCELLED` and no `FAILED`. Adding one later is an append-only enum change; do not add
  them unprompted.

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

**Modules** (`src/modules/`): `auth · chat · clients · consignments · drivers · locations · map · pod · quotes
· reference · routes · routing · serviceLevels · users`. `locations` has no routes file; `drivers.routes.ts` mounts
its handlers. `pod` is mounted under `/api/consignments/:id/pod` with `mergeParams`. `routing` owns the
Google Routes client (`routing.google.ts`); `routes` imports that client for geometry. `quotes` has three
routers: `/api/quotes`, `/api/quote-reports` and `/api/consignments/:id/quotes` (§4.16).

Tolerated cross-module imports (do not add more): `locations.service → drivers.repository`,
`routes.service → routing.google`, `users.service → map.service` (`nextColorIndex`),
`consignments.service → routes.service` (`dropStopsForOrders`, §4.10),
`consignments.repository` has its own `findDriverById`. Quotes reuse the card path rather than copy it:
`quotes.calculate → zones.service, rateCards.service (servicesFor), routing.google, invoices/pricing.service
(after-hours rules)`, and `invoices.service` / `pricing.service → quotes/quote.engine` (the one formula
for a quoted job).

**Request pipeline** (`src/app.ts`, in order):

1. `cors` — allowlist from `CORS_ORIGINS` (comma-separated), `credentials: true`; wide open when
   `NODE_ENV=test`.
2. `express.json({ limit: '1mb' })`.
3. `GET /health` → runs `SELECT 1`, returns `{ status: "ok" }`.
4. Routers: `/api/auth`, `/api/reference`, `/api/clients`, `/api/service-levels`, `/api/quotes`,
   `/api/quote-reports`, `/api/consignments/:id/quotes` (**before** `/api/consignments`), `/api/consignments`,
   `/api/drivers`, `/api/users`, `/api/chat`, `/api/map`, `/api/routes`.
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
them. `/api/users` was already admin-only. Operators keep `/api/quotes` and
`/api/consignments/:id/quotes` (Quick quote, the Quoted price tab, overrides with reasons — each change
lands in quote versions and the immutable `price_log`), all of `/api/consignments` including
`/services/:clientId` and `/distance`, `/api/reference`, the GET reads of `/api/service-levels`,
`/api/freight-items` and `/api/additional-services`, and drivers, chat, map and routes. Server-side
quoting calls the rate-card, zone and pricing services in-process, so locking their HTTP routes does not
touch it. The console hides Finance (Clients included) and Users from non-admins, and its
`AdminOnlyRoute` shows a "Not available" card to anyone else who types one of those URLs — presentation
only; this gate is the enforcement.

### Layer 3 — is this record yours? (`src/middleware/ownership.ts`)

`allowOperatorOrAssignedDriver`: operators and admins pass; a driver passes only when
`consignment.driverId === req.user.driverId`. **"Not yours" and "does not exist" both return 403** with
the same body, so ids cannot be probed. Chat applies the same idea with `requireConversationMember`
(membership, not role; 403 for both cases; admins get no bypass).

### Identity model

- `auth.users` (GoTrue) holds credentials. Written only through `supabase.auth.admin.*` in
  `users.service`.
- `public.users` is the profile: same uuid as `id`, `email`, `name`, `role`, `active`, `driverId`
  (unique — one login per driver at most).
- `GET /api/auth/me` returns `{ id, email, name, role, active, driver: { id, name, code, active,
  onShift } | null }` so the driver app learns its roster row and shift state in one call.

### The driver lifecycle — three separate states

| State | Column | Set by | Meaning |
|---|---|---|---|
| Employed | `drivers.active` | admin (`PATCH /api/users/:id`) | deactivating also clocks off and stamps `shiftEndedAt` if a shift was open |
| On shift | `drivers.onShift` + `shiftStartedAt` / `shiftEndedAt` | driver (`POST /api/drivers/me/shift`) | assignable only while on shift |
| Has login | `users.driverId` | admin (`POST /api/users/drivers`, created with the driver) | one login per driver; generated email + password |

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
| GET | `/auth/me` | any signed-in user | `{ user, timeZone, arrivalRadiusM }` — profile + driver row (see §3), the business's IANA zone, which both apps adopt at sign-in, and the arrival geofence radius in metres |

### 4.2 Reference — `GET /reference` (operator+)

Everything the console needs to fill its dropdowns in one call:

```json
{
  "clients":       [{ "id", "name", "code" }],                       // active, by name
  "drivers":       [{ "id", "name", "code", "mobile" }],             // active, by name
  "serviceLevels": [{ "id", "name" }],                               // active, by sortOrder then name
  "statuses":      [{ "value", "label" }],                           // 8 lifecycle states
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

### 4.4 Users — `/users` (admin only, every route)

| Method | Path | Body / query | Behaviour |
|---|---|---|---|
| GET | `/` | `?role=&q=&includeInactive=` | `q` matches name or email, case-insensitive |
| GET | `/unlinked-drivers` | | active roster rows with no login yet |
| GET | `/:id` | | 404 if unknown |
| POST | `/` | `{ email, password (≥8), name, role, driverId? \| newDriver?: { name, code?, mobile? } }` | 201 `{ user }`. For `role: driver` exactly one of `driverId` (link an existing, unlinked, active driver) or `newDriver` (create the roster row, allocating `mapColorIndex`). Creates the Supabase user with `email_confirm: true` and `app_metadata = { role, driver_id }`, then the profile; on profile failure the auth user and any new driver row are deleted again. Email taken / driver already linked → 409 |
| PATCH | `/:id` | `{ email?, password?, name?, role?, active? }` | Cannot demote or deactivate yourself, or the last active admin (400). Role change re-syncs `app_metadata`. Deactivating a driver user clocks them off. Clears the profile cache |
| DELETE | `/:id` | | `{ deleted: true, driverKept }` — deletes login and profile, keeps the roster row. Same self / last-admin guards |
| DELETE | `/drivers/:id` | | Removes a driver from the roster **only if they have no consignments and no proofs**, else 409. Deletes their login and profile too |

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
| PUT | `/:id` | operator+ | edit while editable |
| PATCH | `/:id/status` | operator, or the assigned driver | one manual step |
| POST | `/:id/assign` | operator+ | assign or swap driver |
| DELETE | `/:id/assign` | operator+ | unassign |
| POST | `/assign-bulk` | operator+ | assign many, partial success |
| POST | `/unassign-bulk` | operator+ | unassign many, partial success |
| POST | `/status-bulk` | operator, or the assigned driver (per id) | many manual steps, partial success — §4.18 |
| POST | `/pickup-batch` | operator, or the assigned driver (per order) | one signature + photo picks up many orders — §4.18 |
| GET | `/labels.pdf?ids=` | operator+ | labels for many orders in one PDF — §4.18 |
| POST | `/import` | operator+ | create many orders from a spreadsheet's rows, partial success — §4.19 |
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
| `unassigned=true` | `driverId IS NULL` |
| `tab` | `unassigned` \| `assigned` \| `completed` → the tab's status set from `mapTabs.ts`. Combined with an explicit `status` by intersection: a status outside the tab yields an empty page rather than one filter overriding the other |
| `from`, `to` | `createdAt` range; a `to` at exactly midnight is widened to the end of that day |
| `q` | 1–120 chars, case-insensitive substring over `orderNo`, `clientReference`, `senderName`, `receiverName`, `senderCity`, `receiverCity`, `receiverProvince` |
| `page` (default 1), `pageSize` (1–100, default 20) | |
| `sort` (`createdAt` \| `orderNo` \| `status` \| `pickupAfter` \| `deliverBefore`, default `createdAt`), `order` (`asc` \| `desc`, default `desc`) | |

Response: `{ data: SummaryRow[], meta: { total, page, pageSize, totalPages } }`.

**Summary row** (no items, no proofs, no timeline):

```
id, orderNo, clientReference, client { id, name, code }, driver { id, name } | null,
serviceLevel { id, name } | null, status, statusLabel, priority, taskType,
senderName, senderLine1, senderCity, senderProvince, senderLat, senderLng,
receiverName, receiverLine1, receiverCity, receiverProvince, receiverLat, receiverLng,
pickupAfter, pickupBefore, deliverAfter, deliverBefore, generalNote, createdAt,
itemCount, totalQty, totalWeightLb, totalCubic
```

**Detail DTO** (create, get, update, status, assign all return it):

```
…everything in the summary row, plus
sender   { name, phone, email, line1, province, city, postcode, instructions, lat, lng }
receiver { name, phone, email, line1, province, city, postcode, notes, lat, lng }
billableDistanceKm   // billableDistanceM ÷ 1000, 2 dp; null until measured
assignedAt, pickedUpAt, deliveredAt, updatedAt,
items: [{ id, barcode, description, qty, weightLb, lengthIn, widthIn, heightIn, cubic }],
totals: { itemCount, totalQty, totalWeightLb, totalCubic },
proofs: [{ leg, capturedAt, photoBytes, signatureBytes }],
timeline: [{ id, fromStatus, toStatus, fromStatusLabel, toStatusLabel, driver { id, name } | null, actorEmail, note, recordedAt }]  // newest first
```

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

409 when the order is not editable (`EN_ROUTE_TO_PICKUP` or later).

**Status change** — `PATCH /:id/status` `{ status, note? (≤500) }`, `status` ∈ `EN_ROUTE_TO_PICKUP`,
`AT_PICKUP`, `EN_ROUTE_TO_DELIVERY`, `AT_DELIVERY`. Compare-and-swap on the expected current status;
if another caller moved it first → 409. Writes a tracking event.
**Arrival geofence**: when a **driver** sets `AT_PICKUP` / `AT_DELIVERY`, their `driver_positions` fix
must be newer than `POSITION_LIVE_SECONDS` and within `ARRIVAL_RADIUS_M` (**100 m, a constant in `src/utils/geo.ts`, not an env setting**; + up to 100 m of fix accuracy,
never over 500 m) of the sender / receiver pin, else **422** `ARRIVAL_TOO_FAR` (details `{ distanceM,
allowedM }`), `ARRIVAL_NO_FIX` or `ARRIVAL_NO_PIN`, checked after the 409 transition gate. Operators
and admins are never fenced. The event note gains `Arrived 120 m from pickup (±15 m GPS)` (driver) or
`Marked by dispatch — driver was 2.3 km away (fix 4 min old)` (dispatch), joined to any typed note with ` · `.

**Assign** — `POST /:id/assign` `{ driverId, note? }`. Driver must exist and be active (400) and **on
shift (409: "must clock on before taking new work")**. Allowed from `UNASSIGNED` (fresh; stamps
`assignedAt`) or `ASSIGNED` (swap; keeps `assignedAt`). Same driver again → 409. Past `ASSIGNED` → 409.

**Unassign** — `DELETE /:id/assign`. Only from `ASSIGNED` → back to `UNASSIGNED`, clears `driverId` and
`assignedAt`. Anything else → 409. Pushes `{ kind: 'task-removed', taskIds: [id] }` to the previous driver.

**Bulk assign** — `POST /assign-bulk` `{ consignmentIds (1–200), driverId, note? }`. Runs the single
assign rule per order, catching each failure. **Always 200**, never 207:

```json
{ "driverId": "…", "assigned": ["id", …], "failed": [{ "id", "orderNo", "code", "message" }],
  "counts": { "requested": 50, "assigned": 48, "failed": 2 } }
```

Partial success is the contract: fifty orders lassoed on a map are fifty independent decisions. Swapped
orders notify their previous drivers (`task-removed`, as below).

**Bulk unassign** — `POST /unassign-bulk` `{ consignmentIds (1–MAX_BULK_ASSIGN) }`. The single unassign
rule per order (so `ASSIGNED` only), same partial-success contract: `{ "unassigned": ["id", …], "failed":
[{ "id", "orderNo", "code", "message" }], "counts": {…} }`. **One push per previous driver**, grouped:
`{ kind: 'task-removed', taskIds }`, with `taskIds` omitted when it would exceed ~2.5 KB.

Every unassign and every driver swap, single or bulk, then drops the order from its old driver's planned
route (`routes.service.dropStopsForOrders`, §4.10).

### 4.6 Proof of delivery — `/consignments/:id/pod`

| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | `/` | operator, or assigned driver | both legs with signed URLs |
| POST | `/:leg` (`pickup` \| `delivery`) | operator, or assigned driver | capture; **advances the status** |
| PUT | `/:leg/files` | admin | replace the two files of an existing proof; no status change |

**Capture request**: `multipart/form-data` with file fields `photo` and `signature` (both required),
body fields `capturedByDriverId?`, `signedByName?` (1–120), `note?` (≤500), `scanCode?` (1–200) and
`scanMethod?` (`SCANNED | KEYED`, requires `scanCode`; a code that is not this order's is 409
`SCAN_MISMATCH` before any upload — §4.18), optional header `Idempotency-Key`. Middleware order is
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
4. Files are uploaded to the private `pod` bucket at deterministic paths
   `{consignmentId}/{LEG}/photo.{ext}` and `{consignmentId}/{LEG}/signature.{ext}` with upsert, so a
   retry overwrites rather than accumulates.
5. One transaction (15 s timeout): compare-and-swap the status (`AT_PICKUP → PICKED_UP` stamping
   `pickedUpAt`, or `AT_DELIVERY → DELIVERED` stamping `deliveredAt`), insert the proof row, write the
   tracking event. A lost race → 409 "order changed while uploading"; the just-written objects are
   deleted best-effort.

**Never reorder steps 4 and 5**: row-first would allow `DELIVERED` with no proof file.

**Read DTO** per leg:

```json
{ "leg": "PICKUP", "capturedAt": "…", "signedByName": "…" | null, "itemCount": 3 | null,
  "capturedByDriver": { "id", "name" } | null,
  "gps": { "lat", "lng", "accuracyM": 12 | null, "fixAt": "…" | null } | null,  // pod* columns; fixAt = device fix time, not capture
  "scanCode": "…" | null, "scanMethod": "SCANNED" | "KEYED" | null,
  "batch": { "id", "size": 25 } | null,          // a batch pickup (§4.18); size = proofs sharing batchId
  "photo":     { "mime", "bytes", "url" },      // url is a signed link
  "signature": { "mime", "bytes", "url" },
  "replacedAt": null, "expiresInSeconds": 300 }  // POD_SIGNED_URL_TTL
```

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
`DELIVERED` unless `includeDelivered=true` ("what is left to do, not a growing history"). Each row:
`id, orderNo, status, priority, taskType, generalNote, client { name }, sender* (name, phone, line1,
province, city, instructions), pickupAfter, receiver* (…, notes), deliverBefore, items [{ id, barcode,
description, qty, weightLb, lengthIn, widthIn, heightIn }], proofs [{ leg, capturedAt }]` plus a computed
**`nextAction`** so the app never re-encodes the state machine:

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
  where a driver went cannot be replayed. The POD coordinate snapshot (`podLat`/`podLng`/
  `podAccuracyM`/`podFixAt`, copied from the live row at capture) is unaffected.
- An unknown `consignmentId` is stored as sent, not rejected — `driver_positions` has no FK on it,
  so a reseed must not break position reporting.

**Latest**: reads `driver_positions`. A driver is **live** when `onShift` **and**
`recordedAt` is within the window — default `POSITION_LIVE_SECONDS` (120), overridable with
`withinMinutes` (1–1440; no default on purpose so it cannot silently widen the window). `onShiftOnly`
defaults to `true`. Returns `{ data: [{ driverId, name, lat, lng, accuracyM?, speedMps?, headingDeg?,
recordedAt }], meta: { withinSeconds, onShiftOnly } }`.

### 4.8 Dispatch map — `/map` (operator+)

**`GET /pins`** — every task as a waypoint, in one request, with facet counts. Query:

| Param | Meaning |
|---|---|
| `tab` | `unassigned` \| `assigned` \| `completed`; filters rows **but not counts** |
| `driverIds` | CSV or repeated; orthogonal to `tab` (unassigned by driver is honestly empty) |
| `clientId` | exact |
| `q` | 1–100 chars over `orderNo`, `clientReference`, `receiverName`, `receiverCity` |
| `from`, `to` | on the **`deliverBefore`** axis (the dispatch map bounds by deadline); send instants |
| `completedSince` | default now − 24 h; delivered tasks older than this are dropped, open tasks always show |
| `limit` | ≤ 5000, default 5000 — a circuit breaker, not a page size |

Rows are ordered `deliverBefore asc, createdAt asc` so the sidebar never reshuffles between refetches.

Pin DTO:

```
id, orderNo, status, taskType, priority,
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
  totalCandidates, trafficAware: false }`.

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
`optimiseTrip` is `TRAFFIC_AWARE` with `avoidTolls`, and `routeThrough` avoids tolls too, so a planned
run is ordered and drawn on the roads it will be driven on; `routeTo` is unchanged.

Three things exist only because the engine is now metered:

- **Field masks.** `X-Goog-FieldMask` decides the price as well as the payload, so each call names the
  narrowest set that answers it — the matrix and `optimiseTrip` ask for no geometry, since neither
  needs it and it costs more.
- **A TTL cache and in-flight coalescing.** Identical requests answer from memory for
  `GOOGLE_ROUTES_CACHE_TTL_MS` (1 h) and the driver matrix for `GOOGLE_MATRIX_CACHE_TTL_MS` (1 min), and
  concurrent duplicates share one request. A planned route's line is no longer regenerated on read at
  all: it is saved (§4.10).
- **A daily budget.** `GOOGLE_ROUTES_DAILY_BUDGET` (2500) is a circuit breaker, not a billing
  guarantee: past it the engine reads as unavailable and everything degrades the way it already does for
  an outage. A runaway loop against a metered API produces a bill rather than an error, and a bill is
  the one failure nobody notices until the month ends.

`optimiseTrip` is the one place Google is not a drop-in: `optimizeWaypointOrder` only moves
intermediates and always needs a destination. **Stops are ordered one-way, never as a round trip**: with
no stated end, a local nearest-neighbour + 2-opt over straight-line distance (`chooseOpenEnd`,
`routes.plan.ts`) picks the best last stop, and one Google call orders the rest with it as `fixedEnd`.
(The old closed tour from the start counted the drive home — 17.2 km against the real 10.4 km on a
four-stop Toronto run.) The cap is `GOOGLE_ROUTES_MAX_WAYPOINTS` (**25**), against OSRM's 100, counted
in **merged** stops (§4.10). Create, recalculate and a reorder with `recalculate: true` write
`plannedDistanceM`/`plannedDurationS` from the line actually drawn through the saved order; the stored
total is never the optimiser's quote.

### 4.10 Planned routes — `/routes` (operator+; `/me` is driver-only)

A route is a **plan**: one active per driver, recording an intended visiting order and start/end points.
It gates nothing — the server never enforces the order and the lifecycle is unchanged; deleting it
changes no consignment. A route is a **Draft** until an operator **sends** it to the driver
(`sentAt`, `sentById` — plain text, no FK — and `sentVersion`, from `prisma/sql/routeDispatch.sql`;
routes from before that file read as Draft). `prisma/sql/routeLine.sql` adds the saved line —
`calculatedVersion`, `calculatedAt`, `plannedLine` (jsonb `[[lat, lng], …]`) — and `sentStops` (jsonb
`[{ consignmentId, lat, lng }]`, the order last sent to the driver), all nullable. The console's Map lasso
**Assign & route** bulk-assigns the unassigned orders first (`POST /consignments/assign-bulk`) and creates
no route if any assignment fails.

| Method | Path | Body | Behaviour |
|---|---|---|---|
| POST | `/` | `{ driverId, consignmentIds, start: { lat, lng, label? }, end?: { lat, lng, label? }, clientKey? }` | Validates driver active and on shift (409), every order exists (400), is assigned to that driver (409), not delivered (409), has receiver coordinates (400), start/end plottable (400). Orders whose drop pins lie within **15 m** become one waypoint with consecutive seqs (`groupByPin`); more than **25 merged stops → 400 "split into two routes", before any Google call** (it used to surface as a misleading 503). Asks Google Routes for the order (**503 if the engine is down — there is no honest order to save**). Supersedes the driver's previous ACTIVE route in the same transaction. `clientKey` makes a double-tap return the first route |
| GET | `/me` | | **Driver only** (`requireDriver`, registered before the file-wide operator gate; an operator gets 403). `{ data: null }`, or the driver's ACTIVE **Sent** route as it was **last sent** — the `sentStops` snapshot minus orders no longer assigned to that driver, renumbered, with `version` = `sentVersion`: `id`, `version`, `sentAt`, `start`, `end`, `progress { delivered, total, pickedUp }`, `nextSeq`, `line`, and stops (seq, consignmentId, orderNo, status, receiver name / line1 / city / province / phone, lat/lng, pickup and deliver windows, plus the route-run fields `pickupMode`, `sender`, `pieces`, `clientReference`, `itemCodes` — §4.18). Unsent edits never reach the phone. **No Google call**: the phone polls it |
| GET | `/driver/:driverId` | | **200 with `{ route: null }`** when there is none; otherwise the route below, from the saved line. **No Google call** |
| DELETE | `/driver/:driverId` | | supersedes the active route (404 if none); assignments survive |
| PATCH | `/:id/sequence` | `{ consignmentIds, version, recalculate? }` | `consignmentIds` must be an **exact permutation** of the current stops (400 otherwise). `version` mismatch → 409 (another dispatcher edited it). Sets `sequenceSource: MANUAL`, bumps `version`. **No Google call** — the route reads not accurate until recalculated — unless `recalculate: true` (the optimise **Apply**), which redraws and saves the line and totals. Uses a DEFERRABLE unique on `(routeId, seq)` so the shuffle can pass through duplicates |
| DELETE | `/:id/stops/:consignmentId?version=N` | | removes one stop and renumbers; **no Google call**, so the route reads not accurate. 409 on a stale `version` or if it is the only stop; 404 if the order is not on the route |
| POST | `/:id/recalculate` | `{ version }` | draws the saved order through Google and saves `plannedLine`, the totals, `calculatedVersion` and `calculatedAt`. 409 on a stale `version`, 503 if the engine is down |
| POST | `/:id/optimise` | | **preview only, saves nothing**: `{ consignmentIds, version, unchanged, current: { distanceM, durationS }, proposed: {…}, saves: {…} }`. 503 if the engine is down, 409 if no tour is possible |
| POST | `/:id/send` | | stamps `sentAt` / `sentById` / `sentVersion` and stores the `sentStops` snapshot, plus `sentLine` — the saved `plannedLine` when it was drawn for the version being sent, else null (`routeRun.sql`, §4.18). The first send pushes `route-assigned`; a **resend** after changes pushes `route-updated`. 409 if the route is not ACTIVE |

Route DTO: `{ id, driver, status: 'ACTIVE' | 'SUPERSEDED', version, start, end, sequenceSource:
'OPTIMISED' | 'MANUAL', stops: [{ seq, consignmentId, orderNo, status, plannedLat, plannedLng, issues[] }],
points: [[lat, lng], …], distanceM, durationS, accurate, geometryError, needsReview, trafficAware: false,
progress: { delivered, total }, nextSeq, sent: { at, version } | null, changedSinceSent }`.
`present()` returns the saved `plannedLine` with `accurate: true` when `calculatedVersion === version`;
otherwise straight segments between the stops, `accurate: false`, and the last calculated
`distanceM`/`durationS`. When `changedSinceSent`, the console shows "Changed since sent — the driver
still has the {time} version [Resend to driver]". `progress` and
`nextSeq` come from `routeProgress` (`routes.plan.ts`, pure, with `groupByPin`, `chooseOpenEnd` and
`collapseConsecutive`; `tests/routesPlan.test.ts`).

**Stop issues** are derived on every read, never stored: `delivered` (status DELIVERED), `reassigned`
(order now on another driver), `unassigned` (no driver), `address-moved` (receiver coordinate differs
from the planned snapshot by more than 50 m), `out-of-order` (delivered while an earlier stop of this
driver is not). Any issue except `delivered` and `out-of-order` sets `needsReview`.

**Pushes** (`routes.notify.ts`, fire-and-forget, the `jobs` channel of the shared `utils/push.ts`):
`{ kind: 'route-assigned', routeId }` on the first send; `route-updated` on a resend; `route-cancelled`
when a Sent route is cleared or replaced by a new one. Reorders, stop removals and auto-drops push
nothing — the driver keeps the sent order until an operator resends. The driver app answers all three
by refreshing its route from `/routes/me` (the Route section of Tasks, §4.18).

**Auto-drop.** After any unassign or driver swap (single or bulk, §4.5), `consignments.service` calls
`routes.service.dropStopsForOrders(ids)`: each order's stop leaves its old driver's ACTIVE route, the rest
renumber, `version` +1 (so the route reads not accurate), and a route left empty is SUPERSEDED. No push,
no Google call, and it **never throws** — a plan can never fail an assignment change.

Two rules carry the design: **reads never call Google** (the line is drawn only on create, recalculate
and the optimise Apply, saved with the `version` it was drawn for, and honestly marked `accurate: false`
once the stops change), and **the computer suggests, the operator decides** (`/trip` picks an order only
when asked; the read draws whatever is saved and reports its honest cost even when worse).

### 4.11 Chat — `/chat`

Router-level gate is `requireMinRole('driver')`, so drivers reach chat. What keeps it safe is that
**every `/:id` route runs `requireConversationMember`**: membership, not role, and 403 for both "not a
member" and "no such conversation", with no admin bypass. Two things stay staff-only: creating a space
and adding members.

**The driver rule in one line: dispatch opens conversations, drivers reply to them.** A driver's
directory is empty and `POST /conversations/direct` from a driver is 403. An operator may open a direct
thread with a driver. Spaces may not contain drivers (`assertEligible(…, allowDrivers=false)`).

| Method | Path | Who | Body / query → result |
|---|---|---|---|
| GET | `/directory?q=` | any (drivers get `[]`) | active users except yourself, matched on name or email; drivers included so dispatch can address them |
| GET | `/conversations` | any | inbox: each conversation with last message, unread count, members |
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

DTOs: **Conversation** `{ id, type: 'DIRECT' | 'SPACE', name (computed for DIRECT from the
counterpart), description, counterpart (DIRECT only), memberCount, members: [{ userId, role, joinedAt,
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
| DELETE | `/:id` | admin | | 204; **409 if any order references it** ("deactivate it instead") |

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

The Drivers tab owns the roster. Reads are operator+, writes are admin.

| Method | Path | Who | Body | Notes |
|---|---|---|---|---|
| GET | `/api/drivers/:id` | operator+ | | one driver with live load, linked login and signed document links |
| ~~POST~~ | ~~`/api/drivers`~~ | — | — | **Removed** — use `POST /api/users/drivers`, which creates the login too. Was: 201; claims a `mapColorIndex` least-used-first; duplicate `code` is a 409 |
| PATCH | `/api/drivers/:id` | admin | `{ name?, code?, mobile?, email?, active? }` | deactivating closes an open shift and stamps `shiftEndedAt` |
| POST | `/api/users/drivers` | admin | `{ name, code, mobile }` | Creates the roster row **and** its app login in one step. Email is generated from the code (`drv-009@drivers.innovoxpress.com`, suffixed if taken), password is generated (`k7mp-r4xq-h9tw`). Returns `{ driverId, email, password }`, `no-store`. Rolls the driver back if the login fails. `POST /api/drivers` no longer exists, so a driver who cannot sign in cannot be made |
| GET | `/api/users/drivers/:id/credentials` | admin | | `{ email, password }`; `password` is null when none is on record (set before this existed, or sealed under another key). `no-store` |
| POST | `/api/users/drivers/:id/password` | admin | | Generates a new password (creating the login if missing) and returns `{ email, password }` |
| DELETE | `/api/drivers/:id` | admin | | **409 once they have any consignment or proof.** Moved from `/api/users/drivers/:id`, which still works and calls the same function |
| GET | `/api/drivers/:id/documents` | operator+ | | `{ driverId, photoUrl, idCardUrl }`, both signed, null when absent |
| POST | `/api/drivers/:id/documents/:kind` | admin | multipart, field `file` | `kind` is `photo` or `id-card`; PNG/JPEG/WebP by magic bytes |
| DELETE | `/api/drivers/:id/documents/:kind` | admin | — | Removes a wrong upload: clears the column first, then the Storage object; absent is a no-op. Answers with the fresh links |

Documents live in a third private bucket, `driver-docs`. Unlike POD, **object paths carry a random
segment**: POD paths are deterministic so a retry overwrites its own stale object, whereas a driver
document is replaced rarely and the previous object is deleted explicitly once the new path is
committed — so a failed swap leaves the old document intact. Storage is written before the column,
never the reverse.

Both rosters — `GET /api/drivers` and `GET /api/map/drivers` — now carry a signed `photoUrl`, which
is what puts the driver’s own face on a map waypoint popup instead of a generic avatar. One signed
link per driver is cheap at this scale; if the roster ever grows, move the photo to its own lookup.

`GET /api/users/unlinked-drivers` stays in `users` — it is about linking logins, not the roster.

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
| GET | `/labels.pdf?ids=a,b,c` | operator+ | the same labels for up to 95 orders (`MAX_ROUTE_STOPS`), in the given order (route Print labels — §4.18) |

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
page. Both legs must be proved to reach `DELIVERED`, and `@@unique([consignmentId, leg])` caps a
consignment at two proofs, which is why one sheet always fits.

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

**Both are rebuilt on every request and sent `Cache-Control: no-store`** — a reprint after an edit
has to show the edit. `Content-Disposition` is `inline`, so the console opens the PDF in a tab and
the operator gets the browser's own print dialog rather than a download.

Fields with no column behind them — Dangerous Goods, the receiver reference — **print as labelled
blanks**, which is what the reference paperwork does too: an empty labelled slot tells the reader the
field exists, where omitting it silently claims the question was never asked. `Cubic` is the API's
own derivation (L×W×H in ÷ 61,023.744, **not** multiplied by quantity), so the sheet can never
disagree with the screen.

The barcode is 150pt wide rather than the reference's 78pt so it still scans at 4in, and the receiver
line wraps instead of running off the label edge. Those are the two places the reference sheet is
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
| POST | `/invoices/:id/lines/:lineId/price-source` | **admin** | `{ key: 'base'\|'distance'\|'waiting'\|'service:<id>'\|'levy', source: 'CARD'\|'QUOTE' }` | charge one row of a quoted job from the card or the quote |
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
`sourceQuoteId`. **An order's quotes lock from `EN_ROUTE_TO_PICKUP`** (`isEditable`): once the driver
is on the way a save is a 409. `changedSinceQuote` lists what the live order no longer shares with its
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
route**, and `GET /consignments/:id` (driver-readable) is unchanged and never carries notes. A note
**never changes an order's status** — there is still no `CANCELLED` / `FAILED`.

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
bulk alike, in `commitAssignment` — is refused with **409 `CANCELLATION_ON_FILE`** ("Cancelled by
customer {time} ({author}). Reinstate it in the Ops Log before assigning."), and bulk assign lists the
order in `failed[]` with that code. The alerts sweep skips the order, so its open alerts close on the
next run. **Unassign stays allowed**, and nothing else changes. Withdrawing (Reinstate) or retracting
it lifts both.

**On the list.** Every `GET /consignments` row gains `opsLog: { count, openActions, cancellation: { at,
byName } | null, lastAt, lastByName }` — retracted notes excluded, one batched query over the page's
ids folded in the service, zeros/nulls when none. The list query takes `opsFlag=open|cancelled` (some
open action / a standing cancellation).

### 4.18 Route run — `/consignments/status-bulk`, `/consignments/pickup-batch`, `/consignments/labels.pdf`

How a driver works a **Sent** planned route (§4.10) — typically ~25 orders sharing one pickup at
`route.start` and many drops. The driver app's Tasks screen is split: ordinary jobs on top, a **Route**
section below in route sequence. The run:

1. **Start route** — `POST /consignments/status-bulk` → `EN_ROUTE_TO_PICKUP` for the pickup list.
2. **Arrived at pickup** — bulk → `AT_PICKUP`. **Waiting is still billed per order, exactly as
   today**: each order's own "arrived" event to its own proof (`waitsOf`, "Rating"). Nothing about
   rating knows a batch exists.
3. **Load scan** — each parcel is scanned on the phone: our 4x6 piece label `{orderNo}-{NNN}`, our
   docket `{orderNo}`, the client's reference (External ID) or an item reference. Typing the code is
   allowed and recorded as `KEYED`. The scan list lives on the phone until the batch is sent.
4. **Finish & sign** — shipper name + **one** signature + **one** photo → **one**
   `POST /consignments/pickup-batch`. Every scanned order becomes `PICKED_UP`, each with its own proof
   row and its own copy of the two files.
5. **Start deliveries** — bulk → `EN_ROUTE_TO_DELIVERY`.
6. **Each stop**, in sequence: Navigate (Google Maps app) → Arrived (`PATCH /:id/status` `AT_DELIVERY`,
   unchanged) → **Scan to deliver** (must match that order; a parcel of another loaded route order asks
   "deliver it here instead?") → the existing delivery capture (§4.6), now also sending `scanCode` /
   `scanMethod`.

**Still a plan.** The sequence never blocks anything; statuses, the lifecycle, the proof transaction and
invoicing are unchanged. Everything here is additive, and old app builds keep working — they simply
never send the new fields.

| Method | Path | Who | Body | Result / errors |
|---|---|---|---|---|
| POST | `/consignments/status-bulk` | any signed-in caller — **no role gate**; drivers use it like `PATCH /:id/status` | `{ consignmentIds: 1..MAX_BULK_ASSIGN, status: EN_ROUTE_TO_PICKUP \| AT_PICKUP \| EN_ROUTE_TO_DELIVERY \| AT_DELIVERY, note? }` (`statusBulkSchema`, strict; `note` as in `PATCH /status`) | 200 `{ status, updated: [{ id, orderNo }], failed: [{ id, orderNo, code, message }], counts: { requested, updated, failed } }`. Ids are deduped, then each runs the ordinary `changeStatus` one by one, so every rule of `PATCH /:id/status` holds per order; an `AppError` becomes a `failed[]` entry with its code, anything else is a 500. **A driver:** an id that is missing **or** not assigned to them fails `FORBIDDEN` "This consignment is not assigned to you" with `orderNo: null` — the same answer for both, so ids cannot be probed; a driver login with no linked driver fails every id. Operators and admins skip the ownership check |
| POST | `/consignments/pickup-batch` | operator, or a driver for their own orders | multipart: files `photo` + `signature` (the §4.6 multer and limits), text fields `signedByName`, `note?`, `orders` (a JSON string); header **`Idempotency-Key` required** (400 "Idempotency-Key header is required") | 200 `{ batchId, pickedUp: [{ id, orderNo, replayed }], failed: [{ id, orderNo, code, message }], counts: { requested, pickedUp, failed } }` |
| GET | `/consignments/labels.pdf?ids=a,b,c` | operator+ | — | one `inline` PDF: the §4.15 4x6 labels for every piece of every order, in the **given** order (`labelsQuerySchema`: 1–95 unique non-empty ids (`MAX_LABEL_ORDERS` = `MAX_ROUTE_STOPS`), strict). 404 if any id is missing. Registered before `/:id` |

**`orders`** (`pickupBatchSchema`, parsed from the text field) is `[{ consignmentId, itemCount, scanCode
(1–200), scanMethod: 'SCANNED' | 'KEYED', note? }]`, 1..MAX_BULK_ASSIGN, each object strict, ids
unique. `signedByName`, `itemCount` and `note` follow the single-capture rules (§4.6).

**Pickup batch rules** (`pod.service.captureBatchPickup`):

- `batchId` is a UUID formatted from sha256 of the `Idempotency-Key`, so a retry keeps the same batch.
- Missing photo or signature → 400, like a single capture; magic bytes decide the type as usual.
- Each order in turn: a driver's order that is missing or not theirs → `FORBIDDEN` (`orderNo: null`);
  the scan does not match the order (below) → `SCAN_MISMATCH`; a PICKUP proof already stored under
  another key → `ALREADY_PICKED_UP`; not `AT_PICKUP` and not a replay → `WRONG_STATUS`. Otherwise it is
  the **ordinary** `captureProof(id, 'PICKUP', …)` with idempotency key `{Idempotency-Key}:{consignmentId}`
  and the `batchId` — so each order gets its own proof row, its own files at its own deterministic path,
  its own status compare-and-swap, tracking event and POD coordinate. The paperwork gate still applies
  per order; its refusal is reported as `DOCUMENTS_UNSIGNED` where it can be told apart. An `AppError` is
  a `failed[]` entry; anything else is a 500.
- **Not one transaction across orders, on purpose**: one bad order must not hold back 24 good ones. A
  retry with the same key replays what was done (`replayed: true`) and finishes the rest.

**Scan matching** (`src/utils/scanMatch.ts`, pure; mirrored in the driver app's
`features/route/scanMatch.ts`). `normaliseScan` trims, removes all whitespace and upper-cases; an empty
code matches nothing. `matchScan(code, { orderNo, pieces, clientReference, itemCodes })` →
`{ via, piece } | null`, compared normalised:

| `via` | Matches | Printed by |
|---|---|---|
| `ORDER` | the order number | our docket |
| `PIECE` | `{orderNo}-NNN`, exactly three digits, 1 ≤ NNN ≤ pieces | our 4x6 label |
| `CLIENT_REF` | `clientReference`, when non-empty and not equal to the order number | the client |
| `ITEM_REF` | any non-empty item `barcode` (shown as "Reference") | the client |

`pieceCount` and `pieceCode` moved here from `documents.render.ts` (which re-exports them), so a label
and a scan can never disagree about what NNN means. **A client's own barcode matches only when it was
saved on the order** — as the External ID or an item Reference. A carton carrying a client code we
never recorded is a `SCAN_MISMATCH`; the driver types our order number instead (recorded `KEYED`).

**Single capture** (`POST /:id/pod/:leg`, §4.6) gains optional `scanCode` (trimmed, 1–200) and
`scanMethod` (`SCANNED | KEYED`, requires `scanCode`). When `scanCode` is sent it is matched **before
any upload**; no match → **409 `SCAN_MISMATCH`** "That barcode does not belong to {orderNo}". Absent →
exactly as before. The per-leg read DTO gains `scanCode`, `scanMethod` and `batch: { id, size } | null`
(`size` = proofs sharing the `batchId`); the console's POD panel prints "Scanned {code}" / "Typed in:
{code}" / "Not scanned", and "Batch pickup · one signature for N orders" when `size > 1`.

**`GET /routes/me` additions** (§4.10, still no Google call): `line: [[lat, lng], …] | null` — the
`sentLine` frozen by `POST /:id/send` when the saved line was drawn for the version being sent, else
`plannedLine` when `calculatedVersion === sentVersion`, else null; `progress.pickedUp` (orders at
`PICKED_UP` or later, `routeProgress`); and per stop `receiverPhone`, `pickupMode`, `sender { name,
line1, city, lat, lng }`, `pieces`, `clientReference`, `itemCodes` (non-empty item barcodes) — what the
phone needs to scan offline. `pickupMode` (`routes.plan.pickupModeFor`) is `START` when the sender pin
lies within `SAME_PICKUP_M` (200 m) of `route.start`, `ELSEWHERE` beyond it, `UNKNOWN` when the pin is
not plottable. The app's shared pickup list is the `START` and `UNKNOWN` stops; `ELSEWHERE` orders are
not part of it and are collected on their own, with the ordinary single capture.

**Columns** (`prisma/sql/routeRun.sql`, additive and nullable, last in the applier's order):
`proofs_of_delivery."scanCode"` text (CHECK length ≤ 200), `"scanMethod"` text (CHECK `SCANNED` |
`KEYED`), `"batchId"` uuid with a partial index where not null; `routes."sentLine"` jsonb. Prisma:
`ProofOfDelivery.scanCode / scanMethod / batchId (@db.Uuid)`, `Route.sentLine Json?`. Apply it with
`npm run db:constraints` before deploying the backend that writes them.

**Console.** The route panel gains **Print labels** (`labels.pdf` with the stop ids in sequence) and
"Picked up X of N · Delivered Y of N"; `dispatch:tasks` invalidations also refresh `['routes']`.

**Driver app.** Scanning uses `expo-camera` (`CameraView`; Code 128, QR, EAN-13, Code 39), so it needs
the package and **a new native build** — an over-the-air JS update is not enough. A batch pickup sits in
the offline proof outbox as its own entry kind (`batch-pickup`) and is never dropped by the outbox cap;
the `route-assigned` / `route-updated` / `route-cancelled` pushes now open the route.

### 4.19 Excel import — `/consignments/import`

Many orders from one spreadsheet — a client's manifest — in one go. The console reads the file, matches
its columns and looks up every address; the server receives ordinary create-order bodies and runs each
one through the ordinary create. Still **no server-side geocoding**, and no SQL or schema change.

| Method | Path | Who | Body | Result / errors |
|---|---|---|---|---|
| POST | `/consignments/import` | operator+ | `{ rows: unknown[] }` (`importConsignmentsSchema` in `src/schemas/consignment.schema.ts`, strict, 1–`MAX_IMPORT_ROWS` = 200 rows) | `{ created: [{ index, id, orderNo }], failed: [{ index, code, message }], counts: { requested, created, failed } }`; `index` is the row's 0-based position in the request |

**Import rules** (`consignments.service.importConsignments`):

- Each row is an ordinary create-order body (§4.5), validated **one by one** with
  `createConsignmentSchema` — so one bad row never 400s the batch. A row's Zod failure is a `failed[]`
  entry with code `BAD_REQUEST`.
- Rows run **sequentially** through the ordinary `createConsignment`, so every create rule holds per
  row, order numbers follow row order, and a duplicate External ID later in the same file is caught by
  the existing check.
- **Partial success, like bulk assign** — nothing rolls back. An unexpected error is a `failed[]` entry
  with code `INTERNAL` and is logged; the import never throws midway.
- **Billable distance is measured afterwards, one order at a time.** `createConsignment(input, actor,
  opts?)` gained `opts.measureDistance` (default `true`). The import passes `false`, then measures the
  created orders one after another in the background (`refreshBillableDistances` in
  `consignments.distance.ts`), so 200 rows never fire 200 Google calls at once.

**Console** (`frontend/innovo-frontend/src/features/tasks/import/`) — New consignment ▾ → **Import from
Excel**, three steps and then the create:

1. **Upload** — `.xlsx` / `.xls` / `.csv` / `.txt`, read by SheetJS CE (from the cdn.sheetjs.com
   tarball, lazy-loaded), plus **Download template**. Customer, pickup address, the date with pickup
   and delivery windows (business time zone), an optional service level and an optional "assign all to
   driver" are entered once per file.
2. **Match** — the header row is found automatically in the top 15 rows, so title rows above it are
   fine; rows with no name and no address (TOTAL lines) are dropped. Columns are auto-matched by
   synonyms in `importFields.ts` — **the one place to add a column**. The mapping and pickup are
   remembered per customer in localStorage (`innovo.import.v1.*`). The BHAS manifest's "Gifts" column
   is a count and is deliberately not matched to Description (which defaults to "Package").
3. **Review** — each row's address is looked up with TomTom's address-only `geocode` endpoint
   (`geocodeAddress` in `src/lib/geocode.ts`) **one at a time**, 250 ms apart, backing off on 429. The
   free tier refuses 4 in parallel, and the fuzzy `search` endpoint pinned several stops to the middle
   of the street; `geocode` found 35 of 36 on the real BHAS manifest. Each row reads Ready / No pin /
   Error, and **Fix pin** opens the existing address picker. **No pin is a warning, not a block**: the
   order is still created and can be pinned later by editing it.
4. **Create** — 25 rows per request with progress, and **Retry failed**; then, if chosen, `assign-bulk`.

---

## 5. Data model

`prisma/schema.prisma` (Prisma 7, driver adapter). Table names are the `@@map` values.

| Table | Purpose | Notable columns and rules |
|---|---|---|
| `clients` | who owns the parcels | `name` and `code` unique; `code` prefixes order numbers; `active`; a nullable default pickup address (contact, `line1`, `city`, `province`, `postcode`, `lat`/`lng`, `instructions`) copied into an order's sender snapshot |
| `service_levels` | admin-managed carriage types | `name` unique; `active`; `sortOrder`; index `(active, sortOrder)` |
| `drivers` | the roster | `active`, `onShift`, `shiftStartedAt`, `shiftEndedAt`, `mapColorIndex` (0–7, not unique); at most one `users` row |
| `users` | profile for a Supabase login | `id` **is** `auth.users.id`; `email` unique; `role`; `active`; `driverId` unique |
| `consignments` | the job | snapshots of sender and receiver (never references); `orderNo` unique; `(clientId, clientReference)` unique; `serviceLevelId` FK **Restrict**; `clientId`/`driverId` FK **Restrict**; four NOT NULL windows; `assignedAt`/`pickedUpAt`/`deliveredAt`; indexes on `(clientId,status)`, `(driverId,status)`, `serviceLevelId`, `status`, `createdAt`, `deliverBefore` |
| `items` | lines on a job | `barcode` (the "Reference"), `description`, `qty`, `weightLb` Decimal(10,3), `lengthIn`/`widthIn`/`heightIn` Decimal(8,2); **no cubic column** |
| `proofs_of_delivery` | photo + signature per leg | `(consignmentId, leg)` unique; file paths, mimes, byte counts; `signedByName`; `capturedByDriverId` (SetNull), `capturedByUserId`, `idempotencyKey`, `replacedAt`; nullable `scanCode` / `scanMethod` / `batchId` (§4.18) |
| `tracking_events` | audit trail | `fromStatus?` → `toStatus`, `driverId` (SetNull), `actorUserId`, `actorEmail` (plain columns so history survives account deletion), `note`, `recordedAt` |
| `order_counters` | order-number sequence | PK `(clientId, dateKey)`, `lastSeq`; one atomic upsert per create |
| `driver_positions` | live position, one row per driver | PK `driverId`, overwritten forever; `consignmentId` has **no FK** on purpose (a stale job id is better than losing the position); `recordedAt` is device time |
| `chat_conversations` | DM or space | `type`; `directKey` unique for DIRECT (sorted member ids), NULL for spaces; `lastMessageAt` |
| `chat_members` | membership + read state | PK `(conversationId, userId)`; `role` OWNER \| MEMBER; `lastReadAt` |
| `chat_messages` | messages | `senderId` is a plain column (history survives deletion); `type` TEXT \| SYSTEM; attachment columns; `attachmentIsImage` set only by magic bytes; `(conversationId, clientMessageId)` unique; `deletedAt` exists for future use, no delete endpoint yet |
| `routes` | a plan per driver | `status` ACTIVE \| SUPERSEDED (partial unique index: one ACTIVE per driver); `version` for optimistic locking; start/end coordinates and labels; `sequenceSource`; `plannedDistanceM`/`plannedDurationS` (cosmetic, recomputed); `(driverId, clientKey)` unique; nullable `sentLine` jsonb, the line frozen at send (§4.18) |
| `route_stops` | one stop | `seq` ≥ 1, unique per route **DEFERRABLE**; `plannedLat`/`plannedLng` snapshot for detecting moved addresses; `(routeId, consignmentId)` unique |
| `rate_cards` · `rate_card_clients` | price books; which customers use each (`sharedRateCards.sql`, §6 Rating) | no `clientId` on a card: the link table (PK `(rateCardId, clientId)`, card Cascade, client Restrict) joins it to any number of customers and holds a trigger-kept copy of the card's `validFrom`/`validTo`/`active`, under an EXCLUDE constraint — one active card per customer per date; `zoneListId` nullable; `isGeneric` (one card, never flipped, never deleted); `revision` bumped by triggers |
| `quotes` | one saved quote version (`quotes.sql`, §4.16) | `ref` `Q-000123` + `version` unique; one `isCurrent` per ref and per order (partial unique indexes); `consignmentId` null for a quick quote; snapshots of client, level, addresses, card values and final values, totals (`total` after `discountPct` / `discountAmount`, `discounts.sql`), `match`/`matchReason`, `inputsKey`, `calcHash`, creator name + email |
| `quote_services` · `quote_changes` | a quote's services; its changed values | changes: `(quoteId, field)` unique, `reason` ≥ 3 characters, `automatic` for NO_MATCH values |
| `price_log` | immutable price history | no FKs; events `QUOTE_SAVED` \| `VALUE_CHANGED` \| `LINE_SOURCE_SWITCHED`; a trigger refuses UPDATE, DELETE and TRUNCATE |

Enums: `ConsignmentStatus` (8), `PodLeg` PICKUP \| DELIVERY, `Priority` NORMAL \| HIGH \| LOW,
`TaskType` DELIVERY \| PICKUP \| PICKUP_AND_DELIVERY (the last is what a job actually is; the first two
survive because enum values cannot be removed), `UserRole` driver \| operator \| admin,
`ChatConversationType`, `ChatMemberRole`, `ChatMessageType`, `RouteStatus`, `SequenceSource`.

### Invariants the database enforces (`prisma/sql/constraints.sql`)

| Constraint | Rule |
|---|---|
| `consignments_driver_status_agree` | `("driverId" IS NULL) = (status = 'UNASSIGNED')` |
| `consignments_pickup_window_ordered` | `pickupBefore ≥ pickupAfter` |
| `consignments_deliver_window_ordered` | `deliverBefore ≥ deliverAfter` |
| `consignments_windows_sequential` | `deliverBefore ≥ pickupAfter` |
| `items_qty_positive` | `qty ≥ 1` |
| `items_weight_non_negative` | `weightLb IS NULL OR weightLb ≥ 0` |
| `items_dimensions_positive` | each of length, width, height is NULL or > 0 |
| `route_stops_seq_positive`, `route_stops_coords_sane`, `routes_start_sane` | seq ≥ 1; coordinates in range and not (0,0) |
| `route_stops_seq_uniq` | `(routeId, seq)` unique, DEFERRABLE INITIALLY DEFERRED |
| `routes_one_active_per_driver` | partial unique index on `driverId WHERE status = 'ACTIVE'` |

Address text has **no** constraint on purpose: the coordinate is what the system routes on.

### Row-level security

Every application table has RLS **enabled with zero policies**, and `anon` / `authenticated` have every
privilege revoked (plus default privileges for future tables). Supabase exposes `public` through
PostgREST with a public key; this is what closes that door. The backend connects as `postgres`, which
bypasses RLS, so it is a no-op for the app. Linter notices about "RLS enabled, no policy" are the intended
state.

The one exception is `realtime.messages`, which has three SELECT policies deciding who may **join** a
topic:

| Topic | Policy | Who |
|---|---|---|
| `chat:<userId>:inbox` | "chat inbox read own" | only that user (`auth.uid()`) |
| `dispatch:tasks` | "dispatch tasks read" | `is_ops_user()` — `public.users` row active and role ≠ driver |
| `dispatch:drivers` | "dispatch drivers read" | `is_ops_user()` |

`is_ops_user()` is `SECURITY DEFINER`, reads `public.users` by `auth.uid()` (not the JWT claim, which is
stale until refresh), and is revoked from PUBLIC. There are no INSERT policies: only triggers publish.

### Realtime triggers (`chat.sql`, `map.sql`, `positions.sql`)

| Trigger | On | Publishes |
|---|---|---|
| `chat_messages_broadcast` | INSERT `chat_messages` | `chat.message.created` with the full Message DTO, to each member's inbox topic |
| `chat_members_broadcast` | INSERT/DELETE `chat_members` | `chat.membership.changed` `{ conversationId, userId, action }` to that user's inbox |
| `map_consignments_ins_del`, `map_consignments_upd` (only when something other than `updatedAt` changed) | `consignments` | `map.task.changed` **`{ id, op: 'upsert' \| 'delete' }`** on `dispatch:tasks` |
| `map_items_changed` | `items` | `map.task.changed` `{ id: consignmentId, op: 'upsert' }` on `dispatch:tasks` |
| `driver_position_changed` | INSERT/UPDATE `driver_positions` | `driver.position` `{ driverId, name, colorIndex, lat, lng, accuracyM, speedMps, headingDeg, recordedAt }` on `dispatch:drivers`; silent for inactive or off-shift drivers |

Why the shapes differ: Realtime computes channel authorization **when a socket joins and caches it for
the socket's life**, so nobody can be promptly revoked from a shared topic. `dispatch:tasks` therefore
carries an invalidation and nothing a demoted operator could read. `dispatch:drivers` carries the whole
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

**Proof upload.** Storage first, then one compare-and-swap transaction (§4.6). Deterministic object
paths mean retries overwrite instead of leaving garbage; the price is guessable paths, which is why the
bucket is private and reads are signed URLs only. Both files are validated by magic bytes before any
network call, and a pre-flight read rejects a wrong status before the upload starts.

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
  60 + 40 = 100 min, 50 free → 50 charged. A stop's wait runs from the newest "arrived" event to that
  stop's proof (`pickedUpAt` / `deliveredAt` as fallback) — `waitsOf`. `invoice_lines.waitMinutes` is
  the combined figure and `invoice_lines.freeWaitMinutes` the allowance used; lines and priced jobs carry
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
| `GOOGLE_ROUTES_API_KEY` | `''` (empty) | Google Routes key. Empty means every routing feature degrades instead of the app refusing to boot |
| `GOOGLE_ROUTES_TIMEOUT_MS` | `5000` | short on purpose: a stale ranking is worth less than one that appears |
| `GOOGLE_ROUTES_TRAFFIC` | `TRAFFIC_AWARE` | `TRAFFIC_UNAWARE` is cheapest, `TRAFFIC_AWARE_OPTIMAL` costs materially more for a marginal gain |
| `GOOGLE_ROUTES_CACHE_TTL_MS` | `3600000` | how long a drawn line may be reused. The engine is metered; planned-route reads no longer call it (§4.10) |
| `GOOGLE_MATRIX_CACHE_TTL_MS` | `60000` | much shorter: drivers move |
| `GOOGLE_ROUTES_DAILY_BUDGET` | `2500` | hard stop on calls per day; past it the engine reads as unavailable |
| `GOOGLE_ROUTES_MAX_WAYPOINTS` | `25` | Google moves at most this many intermediate stops. OSRM managed 100 |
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

### npm scripts (`package.json`)

| Script | Does |
|---|---|
| `dev` | `tsx watch src/server.ts` |
| `build` / `start` | `tsc` → `node dist/server.js` |
| `postinstall`, `prisma:generate` | `prisma generate` |
| `db:push` | `prisma db push` — the only schema-apply mechanism; **there is no `prisma/migrations` directory** |
| `db:constraints` (and the identical `db:chat`, `db:map`, `db:positions`, `db:routes`) | `tsx prisma/applyConstraints.ts` — applies `constraints.sql → chat.sql → map.sql → positions.sql → routes.sql`, then the later feature files ending `… → invoiceBillTo.sql → ratingV2.sql → ratingV3.sql → quotes.sql → invoiceLineChoices.sql → sharedRateCards.sql → alerts.sql → discounts.sql → routeDispatch.sql → routeLine.sql → consignmentNotes.sql → routeRun.sql`, in that order, idempotently, over `pg` (`walkIn.sql` is gone). **Skips** the opt-in `removeWalkIn.sql` and `dropDriverLocations.sql`. `sharedRateCards.sql` needs `btree_gist` (from `financeGuards.sql`) and the `invoice_lines` table; it also seeds the Generic card, so re-run it after anything that TRUNCATEs `rate_cards` (row triggers do not fire on TRUNCATE) |
| `db:removeWalkIn` | the same applier with `--remove-walk-in`: everything above, then `removeWalkIn.sql` (drops `consignments."customerName"`). Run only once the backend that no longer uses the column is live — §4.12 |
| `db:dropTrail` | the same applier with `--drop-trail`: everything above, then `dropDriverLocations.sql` (drops the GPS trail table `driver_locations`). Run only once the backend that no longer writes the trail is live — §4.7 |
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
  constants/statusFlow.ts   TRANSITIONS, canTransition, MANUAL_STATUS_TARGETS, isEditable
  constants/mapTabs.ts      MAP_TAB_STATUSES partition, tabOfStatus, MAP_COLOR_COUNT
  constants/enums.ts        label maps + asOptions for /api/reference
  middleware/auth.ts        JWKS verify → profile cache → req.user
  middleware/rbac.ts        requireMinRole, requireDriver
  middleware/ownership.ts   allowOperatorOrAssignedDriver (403 for missing and not-yours)
  middleware/validate.ts    Zod for body/query/params; getValidatedQuery
  middleware/upload.ts      multer memoryStorage for photo + signature
  middleware/errorHandler.ts, notFound.ts
  types/auth.ts             AuthUser (req.user), SupabaseClaims
  utils/orderNo.ts          atomic order-number allocation
  utils/imageSniff.ts       PNG/JPEG/WebP by magic bytes
  utils/discount.ts         applyDiscount(totalBefore, pct) — discount % off a total, quotes and invoices
  utils/scanMatch.ts        pure: normaliseScan, matchScan (ORDER / PIECE / CLIENT_REF / ITEM_REF),
                            pieceCount, pieceCode (moved from documents.render, re-exported there) — §4.18
  utils/geo.ts              haversineMetres, plottable (fallback only; the engine for anything an operator acts on)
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
  modules/clients/clientCode.ts   pure: generated codes for operator quick-create, reserved codes
  modules/routes/           routes.plan (pure: groupByPin, chooseOpenEnd, collapseConsecutive,
                            routeProgress, pickupModeFor / SAME_PICKUP_M) · routes.notify
                            (fire-and-forget driver pushes, `jobs` channel) ·
                            routes.service also exports dropStopsForOrders (auto-drop, called by consignments)
  modules/consignmentNotes/ the Ops Log (§4.17): consignmentNotes.rules (pure: standing / open / can,
                            DTOs, summary, filter) · routes · controller · service · repository
  schemas/quote.schema.ts, quoteReports.schema.ts, consignmentNote.schema.ts,
          documents.schema.ts (labelsQuerySchema)
prisma/
  schema.prisma             16 models, 10 enums, documented inline
  sql/constraints.sql       CHECKs, RLS lockdown, REVOKEs, manual reset_driver_shifts(); no pg_cron jobs
  sql/chat.sql              chat RLS policy, broadcast triggers, chat table lockdown
  sql/map.sql               is_ops_user(), dispatch:tasks policy, invalidation triggers
  sql/positions.sql         dispatch:drivers policy, position broadcast trigger
  sql/routes.sql            route constraints, one-active index, lockdown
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
                            nullable, last in the order (after consignmentNotes.sql)
  sql/removeWalkIn.sql      drops consignments."customerName" (no walk-in); schema only, opt-in
                            (`npm run db:removeWalkIn`), after the code that stops using it is deployed
  sql/dropDriverLocations.sql  drops driver_locations (the removed GPS trail); opt-in
                            (`npm run db:dropTrail`), after the code that stops writing it is deployed
  applyConstraints.ts       applies the SQL files in order; opt-in files need their flag
  seed.ts                   destructive rebuild
  seedGta.ts                +200 unassigned Mississauga deliveries (GTA-), --clean
  seedBuildings.ts          +72 orders at 58 real GTA buildings (BLD-), --clean
scripts/pdfSpike.ts         label + POD sheet PDF for one order (spike; superseded by §4.15)
tests/                      53 Vitest files (incl. consignmentNotes.rules, pure, and consignmentNotes,
                            which uses the database); helpers/api.ts, factory.ts, files.ts
```

---

## 9. Running it from a fresh clone

Prerequisites: Node 22+, a Supabase project (or the team's), and optionally a `GOOGLE_ROUTES_API_KEY` —
without one every routing feature degrades and says so, which is a usable state for everything except
creating a planned route.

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

35 Vitest files under `tests/`, run serially against one database (`vitest.config.ts`,
`fileParallelism: false`). Counted by `it(` blocks on disk:

| File | Cases | Covers |
|---|---|---|
| `statusFlow` | 7 | pure: every edge and gate; POD states unreachable manually |
| `orderNo` | 3 | concurrent creates get distinct numbers |
| `consignments` | 32 | create/list/update rules (a real active customer required; a deactivated customer's order still editable), items diff, cubic and totals, references, strict bodies |
| `assignment` | 18 | assign/swap/unassign, on-shift 409, driver–status invariant, bulk partial success |
| `serviceLevels` | 10 | list/permissions, uniqueness, delete vs deactivate, link to orders |
| `clients` | 8 | permissions, code and postcode normalisation, address as a value object, code frozen by orders, delete vs deactivate, prefill on `/reference` |
| `pod` | 18 | real Storage, signed URLs, magic bytes, idempotent replay, admin replace |
| `drivers` | 22 | roster, my consignments + nextAction, shift rules, ownership 403s |
| `locations` | 12 | ping batching, the live row, windows |
| `map` · `mapRealtime` | 18 · 12 | pins, counts, filters; who may join `dispatch:*` topics |
| `nearestDrivers` · `driverRoute` | 15 · 14 | written to pass **with or without a routing key**; degraded behaviour asserted |
| `routes` | 32 | create, one-active, reorder as permutation, version conflicts, optimise as preview |
| `chat` · `chatAttachments` · `chatRealtime` · `chatRls` | 36 · 18 · 10 · 8 | rules, uploads, broadcasts, topic policies |
| `releaseLetter` | 11 | upload/replace/clear, PDF accepted and POD still image-only, driver reads only its own |
| `documents` | 6 | label page count = pieces, docket is one sheet, `%PDF-` magic, no-store, operator-only |
| `auth` | 8 | token and profile handling |
| `quoteEngine` · `quoteRules` | 37 · 21 | pure: quote and quoted-job formulas, card parity, source switching; precision, required reasons, hashes, changed-since-quote |
| `quoteCalculate` | 33 | mocked repos: every NO_MATCH reason, MATCHED prefill, a required existing active customer (no walk-in), distance fallbacks, after hours, blockers |
| `quoteReports` | 24 | pure: gap grouping, the date range, query schemas |
| `pricingQuoted` · `invoiceLineEdits` | 14 · 4 | mocked repos: an invoice priced from a quote, mismatched quotes, hand edits and stale writes on a quoted line |
| `clientCode` | 28 | pure: generated codes and reserved codes (`WLK` is not one); quick-create on a stubbed repository, with no reserved name |

These seven files are pure or mock every repository: they touch no database and no auth user.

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
| `PUT /consignments/:id` once past `ASSIGNED` | 409 |
| Same `clientReference` twice for one client | 409 |
| Assign an off-shift driver | 409 |
| Assign the same driver again, or assign past `ASSIGNED` | 409 |
| Upload proof while `ASSIGNED` (not yet at the address) | 409 |
| Upload a PDF renamed `.png` | 400 (magic bytes) |
| Upload the same leg twice without the same `Idempotency-Key` | 409 |
| Driver token on `GET /consignments` | 403 |
| Driver token on another driver's order, or on a nonexistent id | 403 (never 404) |
| Operator token on `POST /users` | 403 |
| Delete a driver with any consignment or proof | 409 |
| Delete a service level in use | 409 |
| Demote or deactivate yourself, or the last active admin | 400 |
| Create a planned route while the routing engine is down | 503 |
| Create a planned route with more than 25 merged stops | 400 (before any Google call) |
| Send a route that is not ACTIVE | 409 |
| Remove a route's only stop, or with a stale `version` | 409 |
| Operator token on `GET /routes/me` | 403 |
| Capture proof with a `scanCode` that is not that order's | 409 `SCAN_MISMATCH` (before any upload) |
| `scanMethod` without `scanCode` | 400 |
| `POST /pickup-batch` with no `Idempotency-Key` | 400 |
| Driver `status-bulk` / `pickup-batch` naming an order that is not theirs, or does not exist | 200, that id in `failed[]` as `FORBIDDEN` with `orderNo: null` |
| `GET /labels.pdf` with an unknown id | 404 |
| Reorder a route with a stale `version` | 409 |
| Reorder with a stop added or missing | 400 |
| Driver opens a chat conversation | 403 |
| Add a driver to a space | 404 (uniform, no role leak) |
| 21st chat message within a second | 429 |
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

No `CANCELLED` / `FAILED` status. No order delete. No COD or fee columns on an order — pricing lives in rate cards, quotes and invoices. No server-side
geocoding (the console captures coordinates from TomTom or a dragged pin). No push notifications. No
chat message edit or delete endpoints (the `deletedAt` column is ready for it). No storage reaper for
orphaned objects beyond the best-effort cleanup on failed uploads. One process only for the chat rate
limiter.

---

## Operator alerts (Phase 1)

Module `src/modules/alerts/`, SQL `prisma/sql/alerts.sql` (applied by `npm run db:constraints`, just before `discounts.sql`;
additive and idempotent). Operators and admins only — every route is behind
`authenticate, requireMinRole('operator')`.

### Rules (`alerts.rules.ts`, pure; thresholds in `THRESHOLDS`)

| Rule | Opens when | Severity | Closes by itself when |
|---|---|---|---|
| `NEEDS_DRIVER` | `UNASSIGNED` and `pickupAfter` ≤ now + 60 min | Warning; Critical once now ≥ `pickupAfter` | A driver is assigned |
| `NOT_STARTED` | `ASSIGNED`, now ≥ `pickupAfter` + 10 min and ≤ `pickupBefore` | Warning | Started, reassigned, or superseded by `LATE_PICKUP` |
| `LATE_PICKUP` | Driver attached, status ASSIGNED / EN_ROUTE_TO_PICKUP / AT_PICKUP, now > `pickupBefore` | Critical | Picked up (records `lateMinutes`) |
| `LATE_DELIVERY` | Driver attached, not delivered, now > `deliverBefore` | Critical | Delivered (records `lateMinutes`) |
| `DRIVER_SILENT` | Driver holds a started job and silence ≥ 10 min | Warning; Critical at 20 | A position or tap arrives |

Silence = now − latest of `driver_positions.updatedAt` (server receive time) and the driver's latest
`tracking_events.recordedAt` on their started orders. One `DRIVER_SILENT` per driver, pointing at their
most urgent order. There is no age cut-off: an order stuck for days alerts like any other, and an
abandoned order (there is no CANCELLED status) is silenced by dismissing it with a reason — or, when
the customer cancelled, by a CANCELLATION in the Ops Log (§4.17). The snapshot reads consignments,
`driver_positions`, `tracking_events` and, only to skip orders with a standing cancellation,
`consignment_notes` (`loadOrderCandidates` and `loadStartedJobs`); such an order's open alerts close on
the next sweep.

`dedupKey` names the situation — e.g. `LATE_PICKUP:{consignmentId}:{driverId}:{pickupBefore}` — so a
reassignment or a time edit is a new alert and the same problem seen every sweep is the same one.

### Checker (`alerts.checker.ts`)

Every 30 s (first run 5 s after start), in one transaction holding
`pg_try_advisory_xact_lock(hashtext('alerts:checker'))` — a second server skips. It snapshots, asks the
rules, diffs against open alerts (`alerts.evaluate.ts`, pure) and writes only the difference: create,
escalate (re-announces; wakes a snooze), wake an expired snooze, refresh facts, resolve (`AUTO` or
`SUPERSEDED`). A situation **dismissed** with a reason stays quiet unless its severity rises. The
heartbeat row `alert_engine_state` records `lastRunAt` / `lastError`; failures are logged at most every
10 min and never crash the server (including before `alerts.sql` is applied). Started from
`server.ts` only; `ALERTS_ENABLED=false` turns it off.

### Endpoints

| Method | Path | Body | Notes |
|---|---|---|---|
| GET | `/api/alerts` | — | `{ data: { open[], resolvedToday[] }, meta: { serverNow, lastRunAt, checkerStale, intervalSeconds } }`. "Today" in the business time zone. Each alert carries the live order (`orderNo`, status, client, windows), the driver (`name`, login `userId` for Chat), `claimedBy`, `facts` |
| POST | `/api/alerts/:id/claim` | — | "I'm on it". First claimant wins; others get 409 "Sara is already on it." |
| POST | `/api/alerts/:id/snooze` | `{ minutes: 15 \| 30 \| 60 }` | Releases any claim; pops again when it ends if still true |
| POST | `/api/alerts/:id/dismiss` | `{ reason: 3..500 chars }` | Resolves as `DISMISSED` with the reason |
| POST | `/api/alerts/check` | — | Runs a sweep now (joins one in flight). The console calls it after an assign made from an alert |
| GET | `/api/alerts/consignment/:id/events` | — | Alert history for an order's Task History |

### Tables

`alerts` (status `OPEN | CLAIMED | SNOOZED | RESOLVED`, `notifiedAt` bumped whenever it should pop
again), `alert_events` (`OPENED | ESCALATED | CLAIMED | SNOOZED | REOPENED | DISMISSED | RESOLVED`, actor
and note), `alert_engine_state` (one row). RLS on, no policies, no grants — like every table. **No
foreign keys to consignments or drivers**, on purpose: seed and test cleanup clear those tables, and an
orphaned alert simply stops being wanted and resolves. Mirrored in `schema.prisma`; the CHECKs and the
partial unique index (`dedupKey` where not resolved) live only in the SQL.

### Realtime

Trigger `alerts_broadcast` sends `{ id, op }` on private topic **`ops:alerts`**, event
`alerts.changed`, read policy `is_ops_user()`. An invalidation only; the console keeps a 60 s poll.

### Deploy

Run `npm run db:constraints` before (or with) deploying this backend. If it has not been applied, the
checker records an error and idles, `GET /api/alerts` fails, and the console simply shows no alerts.

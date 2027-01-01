import { AppError } from '../../utils/httpError.js';
import { toClientAddress } from '../../utils/clientAddress.js';
import type {
  ClientAddressInput,
  CreateClientInput,
  QuickClientInput,
  UpdateClientInput,
} from '../../schemas/client.schema.js';
import { codeBase, phoneDigits, pickCode } from './clientCode.js';
import * as repo from './clients.repository.js';

/*
 * Clients are the companies whose parcels move. Admins maintain the list from
 * the console; every consignment belongs to exactly one.
 *
 * Three rules carry the design:
 *  - name and code are unique case-insensitively, so "TCS" and "tcs" cannot
 *    both exist and split the reports;
 *  - the code is frozen once the client has orders. It is stamped into every
 *    order number already issued and into the order counters, and changing it
 *    would leave DRZ-20260813-0001 belonging to a client now called something
 *    else. Rename freely; recode only while the slate is clean;
 *  - a client any order has used is never deleted — the FK is Restrict and this
 *    service says so with a 409 before Postgres has to. Deactivate instead: it
 *    leaves the dropdown and history stays intact.
 *
 * The default pickup address is a value object, replaced wholesale. Sending
 * `address` sets all ten columns, `address: null` clears them, and omitting it
 * leaves them alone. There is no field-by-field merge, which is what keeps a
 * sequence of valid updates from adding up to an address with no coordinates.
 */

function toDto(row: repo.ClientRow) {
  return {
    id: row.id,
    name: row.name,
    code: row.code,
    active: row.active,
    /** MAIN email: invoices go To this address by default. */
    email: row.email,
    /** Extra invoice recipients, filled into Cc when an invoice is sent. */
    ccEmails: row.ccEmails,
    /** Pays for a driver's hours (customer shifts, README §4.21). */
    billByHours: row.billByHours,
    shiftHourlyRate: row.shiftHourlyRate === null ? null : Number(row.shiftHourlyRate),
    /** Null until it is complete enough to prefill an order and route it. */
    address: toClientAddress(row),
    /** How many orders reference it. Zero means Delete is allowed. */
    usageCount: row._count.consignments,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * The invoice recipients, as columns. Cc drops duplicates and the main address
 * itself, so nobody is sent the same invoice twice. Omitted keys are left alone.
 */
function recipientColumns(
  input: { email?: string | null; ccEmails?: string[] },
  currentMain: string | null,
) {
  const main = input.email !== undefined ? input.email : currentMain;
  return {
    ...(input.email !== undefined ? { email: input.email } : {}),
    ...(input.ccEmails !== undefined
      ? { ccEmails: [...new Set(input.ccEmails)].filter((e) => e !== main) }
      : {}),
  };
}

function hourlyColumns(input: { billByHours?: boolean; shiftHourlyRate?: number | null }) {
  return {
    ...(input.billByHours !== undefined ? { billByHours: input.billByHours } : {}),
    ...(input.shiftHourlyRate !== undefined ? { shiftHourlyRate: input.shiftHourlyRate } : {}),
  };
}

/** Explicit nulls, not `undefined` — Prisma treats undefined as "leave alone". */
function addressColumns(address: ClientAddressInput | null) {
  if (address === null) {
    return {
      contactName: null,
      phone: null,
      line1: null,
      city: null,
      province: null,
      postcode: null,
      lat: null,
      lng: null,
      instructions: null,
    };
  }
  return {
    contactName: address.contactName ?? null,
    phone: address.phone ?? null,
    line1: address.line1,
    city: address.city,
    province: address.province ?? null,
    postcode: address.postcode ?? null,
    lat: address.lat,
    lng: address.lng,
    instructions: address.instructions ?? null,
  };
}

export async function listClients(includeInactive: boolean) {
  const rows = await repo.list(includeInactive);
  return rows.map(toDto);
}

export async function getClient(id: string) {
  const row = await repo.findById(id);
  if (!row) throw AppError.notFound('Client not found');
  return toDto(row);
}

async function assertNameFree(name: string, exceptId?: string) {
  const clash = await repo.findByName(name);
  if (clash && clash.id !== exceptId) {
    throw AppError.conflict(`A client named "${clash.name}" already exists`);
  }
}

async function assertCodeFree(code: string, exceptId?: string) {
  const clash = await repo.findByCode(code);
  if (clash && clash.id !== exceptId) {
    throw AppError.conflict(`The code "${clash.code}" is already taken`);
  }
}

export async function createClient(input: CreateClientInput) {
  await assertNameFree(input.name);
  await assertCodeFree(input.code);

  return toDto(
    await repo.create({
      name: input.name,
      code: input.code,
      ...recipientColumns(input, null),
      ...hourlyColumns(input),
      ...(input.address !== undefined ? addressColumns(input.address) : {}),
    }),
  );
}

export async function updateClient(id: string, input: UpdateClientInput) {
  const existing = await repo.findById(id);
  if (!existing) throw AppError.notFound('Client not found');

  if (input.name !== undefined) await assertNameFree(input.name, id);

  if (input.code !== undefined && input.code !== existing.code) {
    if (existing._count.consignments > 0) {
      throw AppError.conflict(
        `"${existing.name}" has ${existing._count.consignments} order(s) numbered ${existing.code}-… — the code cannot change`,
      );
    }
    await assertCodeFree(input.code, id);
  }

  return toDto(
    await repo.update(id, {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.code !== undefined ? { code: input.code } : {}),
      ...(input.active !== undefined ? { active: input.active } : {}),
      ...recipientColumns(input, existing.email),
      ...hourlyColumns(input),
      ...(input.address !== undefined ? addressColumns(input.address) : {}),
    }),
  );
}

/* ------------------------------------------------------------------ */
/* Customer picker: search + operator quick-create                     */
/* ------------------------------------------------------------------ */

export interface ClientSearchDto {
  id: string;
  name: string;
  code: string;
  contactName: string | null;
  phone: string | null;
  email: string | null;
  matchedBy: 'PHONE' | 'NAME' | 'CODE' | 'EMAIL';
}

export interface QuickClientDto {
  id: string;
  name: string;
  code: string;
  contactName: string | null;
  phone: string;
  email: string | null;
}

const SEARCH_LIMIT = 20;

/** Below this many digits a "phone" search would match half the list. */
const MIN_PHONE_DIGITS = 4;

/** Which text rule found the row, in the order the spec lists them. Postgres decided the match; this only labels it. */
function textMatch(row: repo.ClientHitRow, q: string): ClientSearchDto['matchedBy'] {
  const needle = q.toLowerCase();
  if (row.name.toLowerCase().includes(needle)) return 'NAME';
  if (row.contactName?.toLowerCase().includes(needle)) return 'NAME';
  if (row.code.toLowerCase().startsWith(needle)) return 'CODE';
  if (row.email?.toLowerCase().includes(needle)) return 'EMAIL';
  return 'NAME';
}

/**
 * Active customers only. Phone hits come first — a caller
 * reading out a number is the common case — then name/contact/code/email hits,
 * each group in name order, de-duplicated, at most 20.
 */
export async function searchClients(q: string): Promise<ClientSearchDto[]> {
  const digits = phoneDigits(q);
  const [phoneHits, textHits] = await Promise.all([
    digits.length >= MIN_PHONE_DIGITS ? repo.searchByPhoneDigits(digits) : Promise.resolve([]),
    repo.searchByText(q),
  ]);

  const seen = new Set<string>();
  const out: ClientSearchDto[] = [];
  const add = (row: repo.ClientHitRow, matchedBy: ClientSearchDto['matchedBy']) => {
    if (seen.has(row.id)) return;
    seen.add(row.id);
    out.push({
      id: row.id,
      name: row.name,
      code: row.code,
      contactName: row.contactName,
      phone: row.phone,
      email: row.email,
      matchedBy,
    });
  };
  for (const row of phoneHits) add(row, 'PHONE');
  for (const row of textHits) add(row, textMatch(row, q));
  return out.slice(0, SEARCH_LIMIT);
}

/** One attempt per lost race on the code; the read of taken codes already ruled out everything else. */
const MAX_CODE_ATTEMPTS = 5;

const NO_CODE_MESSAGE = 'Could not pick a customer code — try again.';

/**
 * An operator adds a customer from the quote window without waiting for an
 * admin. Only a name, a phone and optionally an email and company: no address,
 * billing terms left at their defaults. The code is generated (see clientCode.ts),
 * because it is stamped into order numbers and an operator should not have to
 * invent one under pressure on the phone.
 *
 * Duplicates are refused rather than merged: the same phone (last ten digits,
 * any formatting, active or not) or the same name already on file means the
 * operator should pick that customer from the search instead.
 */
export async function quickCreateClient(input: QuickClientInput): Promise<QuickClientDto> {
  const person = input.name.trim();
  const name = input.company?.trim() || person;
  const phone = input.phone.trim();

  const samePhone = await repo.findByPhoneTail(phoneDigits(phone).slice(-10));
  if (samePhone) {
    throw AppError.conflict(
      `This phone number already belongs to "${samePhone.name}"${samePhone.active ? '' : ' (inactive — ask an admin to re-activate them)'}. Pick them from the search instead.`,
    );
  }

  if (await repo.findByName(name)) {
    throw AppError.conflict(
      `A customer named "${name}" already exists — pick them from the search, or add something to tell them apart (for example "${name} – Brampton").`,
    );
  }

  const base = codeBase(name);
  const taken = new Set(await repo.findCodesStartingWith(base.slice(0, 2)));

  for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt++) {
    const code = pickCode(base, taken);
    if (code === null) break;
    try {
      const row = await repo.create({
        name,
        code,
        contactName: person,
        phone,
        email: input.email ?? null,
      });
      return {
        id: row.id,
        name: row.name,
        code: row.code,
        contactName: row.contactName,
        phone: row.phone ?? phone,
        email: row.email,
      };
    } catch (error) {
      // Another create took this code between the read and the insert. Anything
      // else — including a lost race on the name — is not ours to retry.
      if (!repo.isCodeConflict(error)) throw error;
      taken.add(code);
    }
  }
  throw AppError.conflict(NO_CODE_MESSAGE);
}

export async function deleteClient(id: string) {
  const existing = await repo.findById(id);
  if (!existing) throw AppError.notFound('Client not found');
  if (existing._count.consignments > 0) {
    throw AppError.conflict(
      `"${existing.name}" is used by ${existing._count.consignments} order(s) — deactivate it instead`,
    );
  }
  if (existing._count.customerShifts > 0) {
    throw AppError.conflict(
      `"${existing.name}" has ${existing._count.customerShifts} driver shift(s) — deactivate it instead`,
    );
  }
  await repo.remove(id);
}

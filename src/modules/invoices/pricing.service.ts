import type { PriceLineKind } from '@prisma/client';
import { quoteRateCard, type QuoteLine } from '../rateCards/rateCards.service.js';
import { billableDistanceM } from '../routing/routing.google.js';
import * as repo from './invoices.repository.js';
import { businessDate, businessToday, zonedParts } from '../../utils/businessTime.js';
import { priceQuotedJob } from '../quotes/quote.engine.js';

/** One row of the breakdown, ready to be stored or shown. */
export interface PricedLine {
  kind: PriceLineKind;
  key: string;
  label: string;
  detail: string | null;
  amount: number;
  sortOrder: number;
  editable: boolean;
  /*
   * Quoted jobs only (absent on every rate-card job): what each side says this
   * row costs, each side's working, which side is charged (null = typed by
   * hand, or tax), and the quote's reason for the row with who gave it.
   */
  cardAmount?: number | null;
  quotedAmount?: number | null;
  cardDetail?: string | null;
  quotedDetail?: string | null;
  source?: 'CARD' | 'QUOTE' | null;
  reason?: string | null;
  reasonBy?: string | null;
}

/**
 * The four numbers that turn kilometres and minutes into money: the free
 * allowance and the rate beyond it, for distance and for waiting.
 */
export interface Terms {
  freeKm: number;
  ratePerKm: number;
  freeWaitMinutes: number;
  waitRatePerMinute: number;
}

export interface PricedJob {
  consignmentId: string;
  orderNo: string;
  ok: boolean;
  /** Why it could not be priced. Null when `ok`. */
  problem: string | null;
  /**
   * The card behind the card side: the customer's own, or the Generic card when
   * theirs could not price the job. Set too when the customer's card was tried
   * and could not price it (`ok: false`). Null when priced by hand.
   */
  rateCardId: string | null;
  rateCardName: string | null;
  rateCardIsGeneric: boolean;
  /** That card's `revision` at pricing time, so a line can tell the card changed since. */
  rateCardRevision: number | null;
  /** The card's terms for this job (its matched rate). Null when no card priced it. */
  cardTerms: Terms | null;
  /**
   * Why the card named by `rateCardId` priced nothing, in the rate-card
   * engine's words ("This card has no rate to Peel on Expedite"). Set only when
   * a card is named and `cardTerms` is null; a quoted job needs it because its
   * own `problem` is null (the quote priced it).
   */
  cardProblem?: string | null;
  /** The saved quote's terms, when the job is priced from a quote. Null otherwise. */
  quotedTerms: Terms | null;
  levyPct: number;
  distanceKm: number | null;
  /**
   * Billed waiting: pickup wait + delivery wait, in minutes. Null only when
   * neither stop recorded a wait.
   */
  waitMinutes: number | null;
  /**
   * The free minutes the rate came with, taken off `waitMinutes` once inside
   * the quote. Null when no card priced the job (by hand, or not priced).
   */
  freeWaitMinutes: number | null;
  baseAmount: number;
  serviceAmount: number;
  levyAmount: number;
  taxAmount: number;
  grandTotal: number;
  ratingNotes: string;
  lines: PricedLine[];
  warnings: string[];
  /*
   * Set only when the job has a current saved quote (see `applyQuotes`); a job
   * without one carries none of these keys. `quoteNote` says why a quote was
   * NOT used (it is for another customer or service level).
   */
  priceSource?: 'CARD' | 'QUOTE';
  quoteId?: string | null;
  quoteNote?: string | null;
  cardLevyPct?: number | null;
  quotedLevyPct?: number | null;
  cardGrandTotal?: number | null;
  quotedGrandTotal?: number | null;
  cardFreeWaitMinutes?: number | null;
  quotedFreeWaitMinutes?: number | null;
}

/**
 * What a batch is priced under. Both sets are keyed by consignment id and are
 * an admin's choices stored on the invoice line:
 *
 * - `cardOnly` — quotes ignored: the job is priced exactly as if it had none.
 * - `pickedQuotes` — the saved quote VERSION (a quote id) that prices the job
 *   instead of its current one.
 *
 * A job in neither is priced as it always was: from its current quote, if any.
 */
export interface PriceCtx {
  taxPct: number;
  cardOnly?: ReadonlySet<string>;
  pickedQuotes?: ReadonlyMap<string, string>;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Which bucket a quote line belongs to.
 *
 * Keyed off the engine's own `key`, never off the label: a levy renamed in the
 * UI still has to behave like a levy, and the totals depend on it.
 */
function kindOf(key: string): PriceLineKind {
  if (key === 'base') return 'BASE';
  if (key === 'distance') return 'DISTANCE';
  if (key === 'waiting') return 'WAITING';
  if (key === 'levy') return 'LEVY';
  if (key === 'tax') return 'TAX';
  if (key.startsWith('service:')) return 'SERVICE';
  return 'MANUAL';
}

/**
 * Only the carriage is editable (service rows are decided per row, below).
 *
 * Levy and tax are percentages of the rows above them. If a person could type
 * over them the invoice would stop agreeing with its own arithmetic, and the
 * printed "Levy 27.5%" would be a label rather than a fact. Their RATES may be
 * changed on a line (a levy % and a tax %); the amounts always follow from them.
 */
const EDITABLE: PriceLineKind[] = ['BASE', 'DISTANCE', 'WAITING', 'MANUAL'];

/* -------------------------------------------------------- after hours */

/** "08:00" -> 480. Null for anything unparseable, which reads as "no window". */
function minutesOfDay(hhmm: string | null): number | null {
  if (!hhmm) return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/**
 * The AFTER-HOURS ranges themselves — not the working day.
 *
 * `weekdayFrom`–`weekdayTo` is the stretch of a Monday–Friday that is charged
 * as after hours (e.g. 18:00–08:00); `weekendFrom`–`weekendTo` the same for
 * Saturday and Sunday, unless `weekendAllDay` says the whole weekend is. Each
 * range is a pair or nothing: one end alone reads as "no range".
 */
export interface HoursWindows {
  weekdayFrom: string | null;
  weekdayTo: string | null;
  weekendFrom: string | null;
  weekendTo: string | null;
  weekendAllDay: boolean;
}

/**
 * Is minute-of-day `now` inside the range `from`–`to`?
 *
 * The START minute is inside, the END minute is not: 18:00–08:00 charges a
 * pickup at 18:00 and does not charge one at 08:00, so two ranges that meet
 * (or a range and the working day) never both claim the same minute.
 *
 * `from > to` is a range that CROSSES MIDNIGHT (22:00–08:00): inside means
 * "from the start until midnight, or from midnight until the end". `from ===
 * to` and a missing end are no range at all — never after hours, because an
 * absent or degenerate setting must not quietly start charging people.
 */
function inRange(now: number, from: number | null, to: number | null): boolean {
  if (from === null || to === null || from === to) return false;
  if (from < to) return now >= from && now < to;
  return now >= from || now < to;
}

/**
 * Is this moment inside the after-hours range for its own day?
 *
 * Read on the BUSINESS clock (`zonedParts`), not the server's: on a UTC host a
 * 5 PM Toronto pickup would otherwise read as 10 PM and be charged.
 *
 * The day the moment falls on picks the range: Monday–Friday use the weekday
 * range; Saturday and Sunday are after hours all day when `weekendAllDay` is
 * set, and otherwise use the weekend range. So with a weekday range of
 * 22:00–08:00, Monday 02:00 is after hours (the tail of the range) — and
 * Saturday 02:00 is decided by the weekend rule, not by Friday's range.
 *
 * No moment (`null`) is never after hours.
 */
export function inAfterHours(at: Date | null, hours: HoursWindows): boolean {
  if (!at) return false;
  const clock = zonedParts(at);
  const now = clock.hour * 60 + clock.minute;
  const weekend = clock.weekday === 0 || clock.weekday === 6;
  if (weekend) {
    if (hours.weekendAllDay) return true;
    return inRange(now, minutesOfDay(hours.weekendFrom), minutesOfDay(hours.weekendTo));
  }
  return inRange(now, minutesOfDay(hours.weekdayFrom), minutesOfDay(hours.weekdayTo));
}

/**
 * Which after-hours ranges decide this job: a rate card level's own, or the
 * After Hour Charge's standard ones.
 *
 * `own` is the level's After Hour Charge row on the card (null with no card).
 * It wins AS A WHOLE when it says anything at all — any end of either range,
 * or `weekendAllDay` — and is otherwise "use the standard times". Never mixed
 * half-and-half: a level that sets only a weekday range has, by its own
 * account, no weekend after hours, rather than quietly inheriting the
 * standard weekend.
 *
 * Whether a card level charges after hours at all is decided before this is
 * asked (a level that does not list the charge never charges it); this only
 * picks the times.
 */
export function levelAfterHours(standard: HoursWindows, own: HoursWindows | null): HoursWindows {
  const says = (h: HoursWindows) =>
    h.weekendAllDay || Boolean(h.weekdayFrom || h.weekdayTo || h.weekendFrom || h.weekendTo);
  const from = own && says(own) ? own : standard;
  return {
    weekdayFrom: from.weekdayFrom,
    weekdayTo: from.weekdayTo,
    weekendFrom: from.weekendFrom,
    weekendTo: from.weekendTo,
    weekendAllDay: from.weekendAllDay,
  };
}

/* ------------------------------------------------------------ pricing */

/**
 * What one delivered job is worth.
 *
 * Reads nothing back from a previous pricing and writes nothing: the caller
 * decides whether the answer becomes an invoice line. A job that cannot be
 * priced comes back with `ok: false` and a sentence saying why, rather than
 * throwing — a billing run of fifty jobs must not be stopped by one of them.
 */
/**
 * How long the driver waited at each stop, in whole minutes: from the last
 * "arrived" step before that stop's current proof to the proof itself.
 *
 * A stop with no proof waited 0 minutes. `pickedUpAt` / `deliveredAt` never
 * stand in for the proof: dispatch can set those by hand, and "arrived until
 * dispatch corrected the order" is not a wait anyone may be billed for. For the
 * same reason a proof that came late waited 0. Null means the proof is there but
 * no arrival was recorded, which bills the same as zero.
 */
export function waitsOf(
  w: repo.WaitWindow | undefined,
): { pickup: number | null; delivery: number | null } {
  if (!w) return { pickup: null, delivery: null };
  const span = (from: Date | null, to: Date | null, late: boolean | undefined) => {
    if (!to || late) return 0;
    if (!from) return null;
    // A negative gap means the clocks disagree, not that time ran backwards.
    return Math.max(0, Math.round((to.getTime() - from.getTime()) / 60000));
  };
  return {
    pickup: span(w.pickupArrivedAt, w.pickupProvedAt, w.pickupProofLate),
    delivery: span(w.deliveryArrivedAt, w.deliveryProvedAt, w.deliveryProofLate),
  };
}

/** Says why a stop was charged no waiting: nothing proves when it ended. */
function noProofNotes(w: repo.WaitWindow | undefined): string[] {
  if (!w) return [];
  const notes: string[] = [];
  const note = (stop: string, provedAt: Date | null, late: boolean | undefined) => {
    if (!provedAt) notes.push(`No ${stop} proof, so no ${stop} waiting is charged.`);
    else if (late) notes.push(`The ${stop} proof came in late, so no ${stop} waiting is charged.`);
  };
  note('pickup', w.pickupProvedAt, w.pickupProofLate);
  note('delivery', w.deliveryProvedAt, w.deliveryProofLate);
  return notes;
}

/**
 * The billed wait: pickup + delivery, a missing stop counting as zero. Null
 * only when NEITHER stop recorded a wait, so "not measured" stays
 * distinguishable from "measured at zero".
 */
export function combinedWait(waits: { pickup: number | null; delivery: number | null }): number | null {
  if (waits.pickup == null && waits.delivery == null) return null;
  return (waits.pickup ?? 0) + (waits.delivery ?? 0);
}

const minutesOrUnmeasured = (m: number | null) => (m == null ? 'not measured' : String(m));

/**
 * The waiting row's detail with the per-stop split appended, e.g.
 * "… (pickup 60 + delivery 40 min)". Only when both stops are known: with one
 * missing the total already IS the other stop, and a split would add nothing.
 */
function withWaitSplit(
  detail: string | null,
  waits: { pickup: number | null; delivery: number | null },
): string | null {
  if (waits.pickup == null || waits.delivery == null) return detail;
  const split = `pickup ${waits.pickup} + delivery ${waits.delivery} min`;
  return detail ? `${detail} (${split})` : split;
}

export async function priceConsignment(
  job: repo.InvoiceableRow,
  ctx: { taxPct: number },
): Promise<PricedJob> {
  const blank = (problem: string): PricedJob => ({
    consignmentId: job.id,
    orderNo: job.orderNo,
    ok: false,
    problem,
    rateCardId: null,
    rateCardName: null,
    rateCardIsGeneric: false,
    rateCardRevision: null,
    cardTerms: null,
    quotedTerms: null,
    levyPct: 0,
    distanceKm: null,
    waitMinutes: null,
    freeWaitMinutes: null,
    baseAmount: 0,
    serviceAmount: 0,
    levyAmount: 0,
    taxAmount: 0,
    grandTotal: 0,
    ratingNotes: '',
    lines: [],
    warnings: [],
  });

  const on = job.deliveredAt ?? new Date();

  // Cards are valid for whole calendar days, so ask with the business DAY the
  // job was delivered on, not the moment: a job delivered at 8 PM on a card's
  // last day is still that card's. The Generic card is asked the same way.
  const day = businessToday(on);
  const cards = await repo.findActiveCardFor(job.clientId, day);
  // More than one is prevented by an exclusion constraint on active cards, so
  // taking the first is belt and braces rather than a real choice. None is not
  // a failure any more: the job is priced by hand instead (see below).
  const card = cards[0] ?? null;

  /*
   * A postcode and a service level are what a CARD prices from: the zone comes
   * from the one and the rate row from the other. A job priced by hand needs
   * neither, so they are demanded only when there is a card. Checked here,
   * before the metered distance call, so a job that cannot be quoted costs
   * nothing to find out.
   */
  const NO_POSTCODE = 'No delivery postcode, so no zone and no rate.';
  const NO_SERVICE_LEVEL = 'No service level on this job.';
  if (card && !job.receiverPostcode) return blank(NO_POSTCODE);
  if (card && !job.serviceLevelId) return blank(NO_SERVICE_LEVEL);

  const warnings: string[] = [];

  /* --- distance ------------------------------------------------------- */
  let distanceKm: number | null = null;
  if (job.billableDistanceM != null) {
    // Measured when the order was logged (or its pins last moved): no paid lookup.
    distanceKm = round2(job.billableDistanceM / 1000);
  } else if (
    job.senderLat != null &&
    job.senderLng != null &&
    job.receiverLat != null &&
    job.receiverLng != null
  ) {
    try {
      const pins = {
        senderLat: job.senderLat,
        senderLng: job.senderLng,
        receiverLat: job.receiverLat,
        receiverLng: job.receiverLng,
      };
      const m = await billableDistanceM(
        { lat: pins.senderLat, lng: pins.senderLng },
        { lat: pins.receiverLat, lng: pins.receiverLng },
      );
      if (m != null) {
        distanceKm = round2(m / 1000);
        // Not stored when the order was logged (engine down then): keep it now, once.
        await repo.storeBillableDistance(job.id, pins, Math.round(m)).catch(() => undefined);
      } else warnings.push('No road route was found, so distance was not charged.');
    } catch {
      // Degrade rather than fail, the way every other routing caller does.
      warnings.push('The routing engine was unreachable, so distance was not charged.');
    }
  } else {
    warnings.push('One end of this job has no coordinate, so distance was not charged.');
  }

  /* --- waiting -------------------------------------------------------- */
  /*
   * Both stops, added together: the pickup wait plus the delivery wait. The
   * rate's free minutes come off the total ONCE, inside the quote — not once
   * per stop. A stop with no recorded wait counts as zero; the total is null
   * only when neither stop recorded one.
   *
   * Each wait ends when that stop's proof lands. No proof, no wait, and the
   * line says so (see `waitsOf`).
   */
  const window = (await repo.findWaitWindows([job.id])).get(job.id);
  const waits = waitsOf(window);
  const waitMinutes = combinedWait(waits);
  warnings.push(...noProofNotes(window));

  /* --- after hours ----------------------------------------------------- */
  /*
   * Which times, and whether to charge at all:
   *
   * - A card decides per service level. A level that lists the After Hour
   *   Charge follows its own range there (or the standard times when it sets
   *   none); a level that does NOT list it is never charged after hours —
   *   leaving it off the level is how a customer is spared it.
   * - No card: the After Hour Charge's standard times, charged at its standard
   *   price (added as a system line in the hand-priced branch below).
   *
   * The requested times decide this, not the actual ones and not the moment
   * the order was logged. A job booked for collection at 20:00 is an
   * after-hours job whether or not the driver ran late, and a job booked
   * inside hours is not one because the paperwork was typed at midnight.
   *
   * OR, charged once: a run that starts late and finishes later is still one
   * trip, and billing both ends would charge twice for the same evening.
   *
   * Asked per card (`cardId` null = no card): the Generic card, when it prices
   * a job, decides after hours by its own levels exactly as any card does.
   */
  const afterHours = await repo.findAfterHoursService();
  const afterHoursUnder = async (cardId: string | null): Promise<boolean> => {
    if (!afterHours) return false;
    let hours: HoursWindows | null = null;
    if (!cardId) {
      hours = levelAfterHours(afterHours, null);
    } else if (job.serviceLevelId) {
      const levelRow = await repo.findLevelAfterHours(cardId, job.serviceLevelId);
      hours = levelRow ? levelAfterHours(afterHours, levelRow) : null;
    }
    return hours !== null && (inAfterHours(job.pickupAfter, hours) || inAfterHours(job.deliverBefore, hours));
  };
  // Its row's key, on both paths below: the one service row a person may
  // correct even when the system, not the operator, put it there.
  const afterHoursKey = afterHours ? `service:${afterHours.id}` : null;

  /* --- the quote -------------------------------------------------------- */
  /*
   * One card's answer for this job. The extras are what the operator ticked
   * when the order was logged (names were stored; the price comes from the
   * card now, so a renegotiated rate applies to work already done but not yet
   * billed), plus the After Hour Charge when this card's level charges it —
   * priced by the quote from the level's row, as every added service is.
   *
   * No freight item: a rate is card + service level + delivery zone, and the
   * service level also picks each extra's card price.
   */
  const quoteFrom = async (c: repo.PricingCardRow, postcode: string, serviceLevelId: string) => {
    const extras: string[] = [...job.services.map((s) => s.additionalServiceId)];
    if (afterHours && (await afterHoursUnder(c.id)) && !extras.includes(afterHours.id)) {
      extras.push(afterHours.id);
    }
    const quote = await quoteRateCard(c.id, {
      deliveryPostalCode: postcode,
      serviceLevelId,
      distanceKm: distanceKm ?? 0,
      waitMinutes: waitMinutes ?? 0,
      additionalServiceIds: extras,
      taxPct: ctx.taxPct,
      on,
    });
    return { card: c, quote };
  };

  const dropPostcode = job.receiverPostcode;
  const levelId = job.serviceLevelId;
  // The customer's own card first. A card implies both (checked above).
  const own = card && dropPostcode && levelId ? await quoteFrom(card, dropPostcode, levelId) : null;
  let priced = own && own.quote.ok ? own : null;

  /*
   * The Generic card: the price book for everyone whose own card cannot price
   * the job — no card in force, a card with no zone list, a drop outside its
   * zones, or no rate for this service level. Matched exactly as any card is.
   * Not tried for a postcode that is not a postcode at all, nor without a
   * postcode and a service level. When it cannot price the job either (or is
   * switched off, or missing), the job ends exactly where it would have
   * without it: priced by hand, or not priced with its own card's reason.
   */
  let viaGeneric: string | null = null;
  if (!priced && dropPostcode && levelId && (!own || fallsBackToGeneric(own.card, own.quote))) {
    const generic = await repo.findGenericCard(day);
    if (generic && generic.id !== card?.id) {
      const tried = await quoteFrom(generic, dropPostcode, levelId);
      if (tried.quote.ok) {
        priced = tried;
        viaGeneric = own
          ? `${own.card.name} could not price this job: ${missOf(own.card, own.quote, dropPostcode)}`
          : `${job.client.name} has no rate card in force on ${businessDate(on)}`;
      }
    }
  }

  /* --- no rate card: priced by hand ------------------------------------- */
  /*
   * A customer with no active card can still be billed. The job goes onto the
   * invoice with no card attached (`rateCardId: null` is the marker), a $0
   * Base rate and each service the operator ticked at its standard price (or
   * $0 without one), all editable, and the operator types the rest in the
   * invoice's price panel. Approval refuses while such a job's carriage (base)
   * is still at $0, so one cannot be billed for nothing by accident — the
   * carriage, not the total, because the After Hour Charge below can make the
   * total non-zero on its own. Distance and waiting were still measured above,
   * to price from. No postcode or service level is needed here.
   *
   * After hours, when the booked times fall in the standard after-hours range,
   * is added automatically at the After Hour Charge's standard price ($0 with
   * a warning when it has none). The clock decides THAT it is charged; what it
   * costs may still be corrected, so it is editable like a ticked service.
   *
   * Reached only when the Generic card could not price the job either.
   */
  if (!own && !priced) {
    const afterHoursApplies = await afterHoursUnder(null);
    const enterByHand = 'no rate card, enter by hand';
    const lines: PricedLine[] = [
      {
        kind: 'BASE',
        key: 'base',
        label: 'Base rate',
        detail: enterByHand,
        amount: 0,
        sortOrder: 0,
        editable: true,
      },
      // A ticked service starts at its standard price when it has one (the
      // same `defaultRate` a card falls back to), and at $0 only when it has
      // none. Either way the operator may still change it.
      ...job.services.map((s, i): PricedLine => {
        const std = s.additionalService.defaultRate;
        return {
          kind: 'SERVICE',
          key: `service:${s.additionalServiceId}`,
          label: s.additionalService.name,
          detail: std == null ? enterByHand : 'standard price, no rate card',
          amount: std == null ? 0 : round2(Number(std)),
          sortOrder: 10 + i,
          editable: true,
        };
      }),
    ];

    // The automatic After Hour Charge, unless the operator already ticked it
    // (then it is their line, at the price above, and must not appear twice).
    const afterHoursStd = afterHours?.defaultRate ?? null;
    if (afterHours && afterHoursApplies && !lines.some((l) => l.key === afterHoursKey)) {
      lines.push({
        kind: 'SERVICE',
        key: `service:${afterHours.id}`,
        label: afterHours.name,
        detail:
          afterHoursStd == null
            ? 'booked outside business hours, no standard price'
            : 'booked outside business hours, standard price, no rate card',
        amount: afterHoursStd == null ? 0 : round2(Number(afterHoursStd)),
        sortOrder: 10 + job.services.length,
        editable: true,
      });
      if (afterHoursStd == null) {
        warnings.push(
          `Booked outside business hours, but ${afterHours.name} has no standard price, so it was added at $0. Add the charge as a manual line if it applies.`,
        );
      }
    }

    // Tax exactly as `editLine` recomputes it, so the first hand edit does not
    // shift a total the operator never touched. No card means no levy.
    const serviceAmount = round2(lines.reduce((sum, l) => sum + l.amount, 0));
    const taxAmount = ctx.taxPct > 0 ? round2((serviceAmount * ctx.taxPct) / 100) : 0;
    if (taxAmount !== 0) {
      lines.push({
        kind: 'TAX',
        key: 'tax',
        label: 'Tax',
        detail: `${ctx.taxPct}% of ${serviceAmount.toFixed(2)} sub total`,
        amount: taxAmount,
        sortOrder: 950,
        editable: false,
      });
    }

    const day = businessDate(on);
    const handWarnings = [
      ...warnings,
      'No rate card: enter this job\'s base rate by hand on the invoice. Ticked services start at their standard price, or $0 where they have none.',
    ];
    return {
      consignmentId: job.id,
      orderNo: job.orderNo,
      ok: true,
      problem: null,
      rateCardId: null,
      rateCardName: null,
      rateCardIsGeneric: false,
      rateCardRevision: null,
      cardTerms: null,
      quotedTerms: null,
      levyPct: 0,
      distanceKm,
      waitMinutes,
      // No card, so no rate and no free minutes: the operator prices waiting.
      freeWaitMinutes: null,
      baseAmount: 0,
      serviceAmount,
      levyAmount: 0,
      taxAmount,
      grandTotal: round2(serviceAmount + taxAmount),
      ratingNotes: [
        `No active rate card for this customer on ${day}.`,
        'Priced by hand on the invoice.',
        ...(afterHoursApplies && afterHours
          ? [`Booked outside business hours: ${afterHours.name} added at its standard price.`]
          : []),
        `Distance ${distanceKm ?? 'not measured'} km · waiting ${
          waitMinutes == null
            ? 'not measured'
            : `${waitMinutes} min (pickup ${minutesOrUnmeasured(waits.pickup)} + delivery ${minutesOrUnmeasured(waits.delivery)})`
        }.`,
      ].join('\n'),
      lines,
      warnings: handWarnings,
    };
  }

  /* --- the customer's card could not price it --------------------------- */
  // Nor could the Generic card: the customer's own answer stands, as it did
  // before there was a Generic card.
  if (!priced && own) {
    const out = blank(own.quote.problem ?? 'This job could not be priced.');
    out.rateCardId = own.card.id;
    out.rateCardName = own.card.name;
    out.rateCardIsGeneric = own.card.isGeneric;
    out.rateCardRevision = own.card.revision;
    out.cardProblem = out.problem;
    // The distance was measured (and stored) above. Keep it: a saved quote
    // prices this job from the ACTUAL km, and dropping it here would bill the
    // quoted km instead, with a false "not measured" warning.
    out.distanceKm = distanceKm;
    out.warnings = [...warnings, ...own.quote.warnings];
    return out;
  }
  // With no card and no Generic price the job was priced by hand above;
  // repeated so the type narrows.
  if (!priced) return blank('This job could not be priced.');

  const { card: pricedBy, quote } = priced;
  const terms = termsOf(quote);

  /*
   * Which service lines a person may correct.
   *
   * A charge an operator ticked is a judgement they made, so they may change
   * what it costs. So is the After Hour Charge, even when the system added it
   * from the clock: the clock decides THAT it applies, not what this customer
   * pays for it. The ticked ids and that one key are the whole distinction;
   * nothing else has to be looked up. (Levy and tax amounts are never typed.)
   */
  const ticked = new Set(job.services.map((s) => `service:${s.additionalServiceId}`));

  // The quote only ever saw the combined minutes; say where they came from on
  // the waiting row, so the invoice shows both stops and not just a total.
  const quoteLines: QuoteLine[] = quote.lines.map((l: QuoteLine) =>
    l.key === 'waiting' ? { ...l, detail: withWaitSplit(l.detail, waits) } : l,
  );

  const lines: PricedLine[] = quoteLines.map((l: QuoteLine, i: number) => {
    const kind = kindOf(l.key);
    return {
      kind,
      key: l.key,
      label: l.label,
      detail: l.detail,
      amount: l.amount,
      sortOrder: i,
      editable:
        kind === 'SERVICE' ? ticked.has(l.key) || l.key === afterHoursKey : EDITABLE.includes(kind),
    };
  });

  const sumOf = (...kinds: PriceLineKind[]) =>
    round2(lines.filter((l) => kinds.includes(l.kind)).reduce((s, l) => s + l.amount, 0));

  const baseAmount = sumOf('BASE', 'DISTANCE', 'WAITING');
  const serviceAmount = sumOf('SERVICE', 'MANUAL');
  const levyAmount = sumOf('LEVY');
  const taxAmount = sumOf('TAX');

  return {
    consignmentId: job.id,
    orderNo: job.orderNo,
    ok: true,
    problem: null,
    rateCardId: pricedBy.id,
    rateCardName: pricedBy.name,
    rateCardIsGeneric: pricedBy.isGeneric,
    rateCardRevision: pricedBy.revision,
    cardTerms: terms,
    quotedTerms: null,
    levyPct: Number(pricedBy.levyPct),
    distanceKm,
    waitMinutes,
    // Carried only by a successful quote. `ok` is a plain boolean in the
    // quote's type, so the `!quote.ok` return above does not narrow the union.
    freeWaitMinutes: 'freeWaitMinutes' in quote ? quote.freeWaitMinutes : null,
    baseAmount,
    serviceAmount,
    levyAmount,
    taxAmount,
    grandTotal: round2(baseAmount + serviceAmount + levyAmount + taxAmount),
    ratingNotes: ratingNotes({
      quote,
      lines: quoteLines,
      cardName: pricedBy.name,
      customer: job.client.name,
      viaGeneric,
      distanceKm,
      waits,
      waitMinutes,
      terms,
    }),
    lines,
    warnings: [...warnings, ...quote.warnings],
  };
}

/* ------------------------------------------------- card quote, read */

type CardQuote = Awaited<ReturnType<typeof quoteRateCard>>;

/** The matched rate's four terms from a successful card quote; null when it did not match. */
function termsOf(quote: CardQuote): Terms | null {
  const t = quote.ok ? quote.terms : null;
  if (!t) return null;
  return {
    freeKm: Number(t.freeKm),
    ratePerKm: Number(t.ratePerKm),
    freeWaitMinutes: Number(t.freeWaitMinutes),
    waitRatePerMinute: Number(t.waitRatePerMinute),
  };
}

/**
 * Does this miss send the job to the Generic card?
 *
 * Yes when the card has no zone list, the drop is outside its zones
 * (POSTCODE_NOT_IN_ZONE) or the zone has no rate for the job's service level
 * (NO_RATE_FOR_LEVEL). No for a postcode that is not a postcode
 * (INVALID_POSTCODE): every card would refuse it alike.
 */
function fallsBackToGeneric(card: repo.PricingCardRow, quote: CardQuote): boolean {
  if (quote.ok) return false;
  if (card.zoneListId === null) return true;
  return quote.reason === 'POSTCODE_NOT_IN_ZONE' || quote.reason === 'NO_RATE_FOR_LEVEL';
}

/** Why the customer's card missed, in words, for the rating notes. */
function missOf(card: repo.PricingCardRow, quote: CardQuote, postcode: string): string {
  if (card.zoneListId === null) return 'it has no zone list';
  if (quote.reason === 'NO_RATE_FOR_LEVEL') {
    return `it has no ${quote.serviceLevel?.name ?? 'service level'} rate to ${quote.to?.zoneName ?? 'that zone'}`;
  }
  return `postcode ${postcode} is not in its zones`;
}

/* ------------------------------------------------------- rating notes */

const money = (n: number) => `$${n.toFixed(2)}`;
/** A rate: two decimals at least, up to the four a rate column holds ($1.875, $6.00). */
const perUnit = (n: number) => `$${n.toFixed(4).replace(/0{1,2}$/, '')}`;

/** "Distance: 12.40 km driven. First 4.00 km free -> 8.40 km x $6.00/km = $50.40" */
function distanceStep(km: number | null, t: Terms, amount: number): string {
  if (km == null) {
    return amount === 0 ? 'Distance: not measured, so not charged.' : `Distance: not measured; ${money(amount)}.`;
  }
  const billable = round2(Math.max(0, km - t.freeKm));
  const free = t.freeKm > 0 ? `First ${t.freeKm.toFixed(2)} km free` : 'No free km';
  return `Distance: ${km.toFixed(2)} km driven. ${free} -> ${billable.toFixed(2)} km x ${perUnit(t.ratePerKm)}/km = ${money(amount)}`;
}

/**
 * "Waiting: 25 min at pickup + 18 min at delivery = 43 min. First 7 min free
 * -> 36 min x $10.00/min = $360.00"
 */
function waitingStep(
  waits: { pickup: number | null; delivery: number | null },
  total: number | null,
  t: Terms,
  amount: number,
): string {
  if (total == null) {
    return amount === 0 ? 'Waiting: not measured, so not charged.' : `Waiting: not measured; ${money(amount)}.`;
  }
  let said: string;
  if (waits.pickup != null && waits.delivery != null) {
    said = `${waits.pickup} min at pickup + ${waits.delivery} min at delivery = ${total} min`;
  } else if (waits.pickup != null) {
    said = `${waits.pickup} min at pickup; delivery not measured`;
  } else {
    said = `${total} min at delivery; pickup not measured`;
  }
  const billable = Math.max(0, total - t.freeWaitMinutes);
  const free = t.freeWaitMinutes > 0 ? `First ${t.freeWaitMinutes} min free` : 'No free minutes';
  return `Waiting: ${said}. ${free} -> ${billable} min x ${perUnit(t.waitRatePerMinute)}/min = ${money(amount)}`;
}

/**
 * One breakdown row in words: distance and waiting in plain steps when the
 * terms that priced them are known, every other row (and those, without
 * terms) as "Label = amount  (working)" when it costs anything.
 */
function noteFor(
  l: { key: string; label: string; detail: string | null; amount: number },
  terms: Terms | null,
  distanceKm: number | null,
  waits: { pickup: number | null; delivery: number | null },
  waitMinutes: number | null,
): string | null {
  if (terms && l.key === 'distance') return distanceStep(distanceKm, terms, l.amount);
  if (terms && l.key === 'waiting') return waitingStep(waits, waitMinutes, terms, l.amount);
  if (l.amount === 0) return null;
  return `${l.label} = ${l.amount.toFixed(2)}${l.detail ? `  (${l.detail})` : ''}`;
}

/**
 * The working, in words, frozen alongside the money.
 *
 * Written once at pricing time so a biller three months later can see how a
 * number was reached without re-running anything — and so they can see it even
 * after the rate card that produced it has been edited or deleted.
 *
 * Headed with the JOB's customer, never the card's: the Generic card has no
 * customers, and a shared card has several.
 */
function ratingNotes(a: {
  quote: CardQuote;
  lines: QuoteLine[];
  cardName: string;
  customer: string;
  /** Why the Generic card priced this job; null when the customer's own card did. */
  viaGeneric: string | null;
  distanceKm: number | null;
  waits: { pickup: number | null; delivery: number | null };
  waitMinutes: number | null;
  terms: Terms | null;
}): string {
  const { quote } = a;
  const head = `${a.customer} (${quote.serviceLevel?.name ?? 'no service level'})`;
  const route = `${quote.from?.zoneName ?? 'anywhere'} <> ${quote.to?.zoneName ?? 'unzoned'}`;
  const generic = a.viaGeneric ? [`Priced from the Generic rate card: ${a.viaGeneric}.`] : [];
  const body = a.lines
    .map((l) => noteFor(l, a.terms, a.distanceKm, a.waits, a.waitMinutes))
    .filter((s): s is string => s !== null);
  return [
    head,
    route,
    `--- ${a.cardName} ---`,
    ...generic,
    ...body,
    `Total = ${quote.total.toFixed(2)}`,
  ].join('\n');
}

/**
 * A few at a time: one after another made a 30-job batch wait on 30 paid
 * round trips in a row, and unbounded would hammer the routing budget. The
 * routing client still shares identical in-flight lookups and caches answers.
 */
const PRICE_CONCURRENCY = 4;

/**
 * Price a batch, in input order. One job that throws (a database blip, a
 * quote that errors instead of answering) comes back as not priceable with a
 * reason; it no longer takes the whole batch down with a 500.
 */
export async function priceMany(
  jobs: repo.InvoiceableRow[],
  ctx: PriceCtx,
): Promise<PricedJob[]> {
  const out: PricedJob[] = new Array<PricedJob>(jobs.length);
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++;
      const job = jobs[i]!;
      try {
        out[i] = await priceConsignment(job, ctx);
      } catch (err) {
        console.error('[pricing] could not price', job.orderNo, err);
        out[i] = unpriceable(job, 'Could not be priced just now (a lookup failed). Try again.');
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PRICE_CONCURRENCY, jobs.length) }, worker));
  return applyQuotes(jobs, out, ctx);
}

/* ------------------------------------------------------- saved quotes */

/**
 * Re-price, from its saved quote, every job that has one to use: the version
 * an admin picked for it (`ctx.pickedQuotes`), else its current one.
 *
 * A job with no quote to use — none saved, or marked `ctx.cardOnly` — gets back
 * the very object `priceConsignment` returned, no new keys, so it is billed
 * exactly as a customer who never asked for a quote. A card-only job's quotes
 * are not even looked up. A picked version that is gone, or belongs to another
 * order, falls back to the current quote with a warning. A quote that cannot be
 * applied (it throws) falls back to the rate card with a warning, rather than
 * failing the batch.
 *
 * Exported for tests.
 */
export async function applyQuotes(
  jobs: repo.InvoiceableRow[],
  priced: PricedJob[],
  ctx: PriceCtx,
): Promise<PricedJob[]> {
  if (jobs.length === 0) return priced;
  const quotable = jobs.filter((j) => !ctx.cardOnly?.has(j.id)).map((j) => j.id);
  if (quotable.length === 0) return priced;
  const pickIds = [
    ...new Set(quotable.map((id) => ctx.pickedQuotes?.get(id)).filter((q): q is string => q != null)),
  ];
  const [current, picked] = await Promise.all([
    repo.findCurrentQuotes(quotable),
    pickIds.length > 0
      ? repo.findQuotesByIds(pickIds)
      : Promise.resolve(new Map<string, repo.CurrentQuoteRow>()),
  ]);

  // Which quote each job is priced from, and why not the one picked for it.
  const quotes = new Map<string, repo.CurrentQuoteRow>();
  const pickWarnings = new Map<string, string>();
  for (const id of quotable) {
    const pickId = ctx.pickedQuotes?.get(id);
    const pq = pickId ? picked.get(pickId) : undefined;
    if (pq && pq.consignmentId === id) {
      quotes.set(id, pq);
      continue;
    }
    const cur = current.get(id);
    if (cur) quotes.set(id, cur);
    if (pickId) {
      pickWarnings.set(
        id,
        cur
          ? `The quote version picked for this job is no longer available, so its current quote ${cur.ref} v${cur.version} was used.`
          : 'The quote version picked for this job is no longer available, and it has no current quote, so it was priced from the rate card.',
      );
    }
  }
  if (quotes.size === 0 && pickWarnings.size === 0) return priced;

  const ids = [...quotes.keys()];
  const [windows, ah] = await Promise.all([repo.findWaitWindows(ids), repo.findAfterHoursService()]);
  return priced.map((p, i) => {
    const job = jobs[i]!;
    const q = quotes.get(job.id);
    const pickWarning = pickWarnings.get(job.id);
    const warn = (out: PricedJob): PricedJob =>
      pickWarning ? { ...out, warnings: [...out.warnings, pickWarning] } : out;
    if (!q) return warn(p); // same object, unless a pick fell through: parity
    try {
      return warn(quotedJob(job, p, q, windows.get(job.id), ah?.id ?? null, ctx));
    } catch (err) {
      console.error('[pricing] quote not applied', job.orderNo, err);
      return warn({
        ...p,
        warnings: [
          ...p.warnings,
          'The saved quote could not be applied, so this job was priced from the rate card.',
        ],
      });
    }
  });
}

/**
 * One job priced from its saved quote, with the rate card's answer (`cardJob`,
 * today's `priceConsignment` result) kept beside every row so either side can
 * be charged later.
 *
 * A quote made for another customer or service level than the order now has
 * is not used: the card price stands, and the note says why.
 *
 * Exported for tests.
 */
export function quotedJob(
  job: repo.InvoiceableRow,
  cardJob: PricedJob,
  q: repo.CurrentQuoteRow,
  w: repo.WaitWindow | undefined,
  ahId: string | null,
  ctx: { taxPct: number },
): PricedJob {
  if (q.clientId !== job.clientId || q.serviceLevelId !== job.serviceLevelId) {
    const note = `Quote ${q.ref} v${q.version} is for ${q.clientName} · ${q.serviceLevelName}, order is ${job.client.name} · ${job.serviceLevel?.name ?? 'no service level'} — priced from rate card.`;
    return {
      ...cardJob,
      priceSource: 'CARD',
      quoteId: q.id,
      quoteNote: note,
      warnings: [...cardJob.warnings, note],
    };
  }

  const waits = waitsOf(w);
  const waitMinutes = combinedWait(waits);
  const actualKm =
    job.billableDistanceM != null ? round2(job.billableDistanceM / 1000) : cardJob.distanceKm;
  const createdBy = q.createdByName ?? q.createdByEmail;

  const r = priceQuotedJob({
    quote: {
      id: q.id,
      ref: q.ref,
      version: q.version,
      distanceKm: Number(q.distanceKm),
      values: {
        base: Number(q.base),
        freeKm: Number(q.freeKm),
        ratePerKm: Number(q.ratePerKm),
        freeWaitMinutes: Number(q.freeWaitMinutes),
        waitRatePerMinute: Number(q.waitRatePerMinute),
        levyPct: Number(q.levyPct),
      },
      services: q.services.map((s) => ({
        additionalServiceId: s.additionalServiceId,
        name: s.name,
        isAfterHours: s.isAfterHours,
        price: Number(s.price),
      })),
      afterHoursIncluded: q.afterHoursIncluded,
      changes: q.changes.map((c) => ({
        field: c.field,
        label: c.label,
        reason: c.reason,
        automatic: c.automatic,
      })),
      createdBy,
    },
    card: {
      ok: cardJob.ok,
      rateCardId: cardJob.rateCardId,
      levyPct: cardJob.levyPct,
      grandTotal: cardJob.grandTotal,
      lines: cardJob.lines.map((l) => ({
        key: l.key,
        label: l.label,
        detail: l.detail,
        amount: l.amount,
      })),
    },
    actualKm,
    waitMinutes,
    ticked: job.services.map((s) => ({
      id: s.additionalServiceId,
      name: s.additionalService.name,
      defaultRate:
        s.additionalService.defaultRate == null ? null : Number(s.additionalService.defaultRate),
    })),
    afterHoursServiceId: ahId,
    taxPct: ctx.taxPct,
  });

  // The quoted waiting working gets the per-stop split, as the card's does
  // (its `cardDetail` came from the card line, which already went through it).
  const lines: PricedLine[] = r.lines.map((l) =>
    l.key === 'waiting'
      ? { ...l, detail: withWaitSplit(l.detail, waits), quotedDetail: withWaitSplit(l.quotedDetail, waits) }
      : l,
  );

  const quotedTerms: Terms = {
    freeKm: Number(q.freeKm),
    ratePerKm: Number(q.ratePerKm),
    freeWaitMinutes: Number(q.freeWaitMinutes),
    waitRatePerMinute: Number(q.waitRatePerMinute),
  };
  const cardTerms = cardJob.cardTerms ?? null;

  const notes = [
    `Priced from quote ${q.ref} v${q.version} (by ${createdBy}).`,
    ...lines
      .filter((l) => l.amount !== 0)
      .map((l) => `${l.label} = ${l.amount.toFixed(2)}${l.detail ? `  (${l.detail})` : ''}`),
    r.cardGrandTotal !== null
      ? `Rate card price for this job: ${r.cardGrandTotal.toFixed(2)}.`
      : // Every problem sentence ends in a full stop already; do not print two.
        `No rate card price for this job${cardJob.ok ? '' : `: ${(cardJob.problem ?? '').replace(/\.$/, '')}`}.`,
    `Total = ${r.grandTotal.toFixed(2)}`,
  ];

  return {
    consignmentId: job.id,
    orderNo: job.orderNo,
    ok: true,
    problem: null,
    rateCardId: cardJob.rateCardId,
    rateCardName: cardJob.rateCardName ?? null,
    rateCardIsGeneric: cardJob.rateCardIsGeneric ?? false,
    rateCardRevision: cardJob.rateCardRevision ?? null,
    cardTerms,
    // The card named above priced nothing: keep its reason, which `problem`
    // (null — the quote priced the job) cannot carry.
    cardProblem: cardJob.rateCardId !== null && cardTerms === null ? (cardJob.problem ?? null) : null,
    quotedTerms,
    levyPct: r.levyPct,
    distanceKm: r.distanceKm,
    waitMinutes,
    freeWaitMinutes: Number(q.freeWaitMinutes),
    baseAmount: r.baseAmount,
    serviceAmount: r.serviceAmount,
    levyAmount: r.levyAmount,
    taxAmount: r.taxAmount,
    grandTotal: r.grandTotal,
    ratingNotes: notes.join('\n'),
    lines,
    // The card side's warnings are not carried here, so the missing proof is said again.
    warnings: [...noProofNotes(w), ...r.warnings],
    priceSource: 'QUOTE',
    quoteId: q.id,
    quoteNote: null,
    cardLevyPct: r.cardLevyPct,
    quotedLevyPct: r.quotedLevyPct,
    cardGrandTotal: r.cardGrandTotal,
    quotedGrandTotal: r.quotedGrandTotal,
    cardFreeWaitMinutes: cardJob.ok && cardJob.rateCardId !== null ? cardJob.freeWaitMinutes : null,
    quotedFreeWaitMinutes: Number(q.freeWaitMinutes),
  };
}

function unpriceable(job: repo.InvoiceableRow, problem: string): PricedJob {
  return {
    consignmentId: job.id,
    orderNo: job.orderNo,
    ok: false,
    problem,
    rateCardId: null,
    rateCardName: null,
    rateCardIsGeneric: false,
    rateCardRevision: null,
    cardTerms: null,
    quotedTerms: null,
    levyPct: 0,
    distanceKm: null,
    waitMinutes: null,
    freeWaitMinutes: null,
    baseAmount: 0,
    serviceAmount: 0,
    levyAmount: 0,
    taxAmount: 0,
    grandTotal: 0,
    ratingNotes: '',
    lines: [],
    warnings: [],
  };
}

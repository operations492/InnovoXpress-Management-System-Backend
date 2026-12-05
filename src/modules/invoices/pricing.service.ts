import type { PriceLineKind } from '@prisma/client';
import { quoteRateCard, type QuoteLine } from '../rateCards/rateCards.service.js';
import { billableDistanceM } from '../routing/routing.google.js';
import * as repo from './invoices.repository.js';
import { businessDate, businessToday, zonedParts } from '../../utils/businessTime.js';

/** One row of the breakdown, ready to be stored or shown. */
export interface PricedLine {
  kind: PriceLineKind;
  key: string;
  label: string;
  detail: string | null;
  amount: number;
  sortOrder: number;
  editable: boolean;
}

export interface PricedJob {
  consignmentId: string;
  orderNo: string;
  ok: boolean;
  /** Why it could not be priced. Null when `ok`. */
  problem: string | null;
  rateCardId: string | null;
  levyPct: number;
  distanceKm: number | null;
  waitMinutes: number | null;
  baseAmount: number;
  serviceAmount: number;
  levyAmount: number;
  taxAmount: number;
  grandTotal: number;
  ratingNotes: string;
  lines: PricedLine[];
  warnings: string[];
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
 * Only the carriage is editable.
 *
 * Levy and tax are percentages of the rows above them. If a person could type
 * over them the invoice would stop agreeing with its own arithmetic, and the
 * printed "Levy 27.5%" would be a label rather than a fact.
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
 * Is this moment outside the business window for its own day?
 *
 * Weekends get their own pair, because Saturday is not a short Monday. A day
 * with no window configured is treated as entirely within hours: an absent
 * setting must not quietly start charging people.
 */
function outsideHours(
  at: Date,
  hours: {
    weekdayFrom: string | null;
    weekdayTo: string | null;
    weekendFrom: string | null;
    weekendTo: string | null;
  },
): boolean {
  // The business's clock, not the server's: on a UTC host a 5 PM Toronto
  // pickup would otherwise read as 10 PM and be charged as after hours.
  const clock = zonedParts(at);
  const weekend = clock.weekday === 0 || clock.weekday === 6;
  const from = minutesOfDay(weekend ? hours.weekendFrom : hours.weekdayFrom);
  const to = minutesOfDay(weekend ? hours.weekendTo : hours.weekdayTo);
  if (from === null || to === null) return false;

  const now = clock.hour * 60 + clock.minute;
  return now < from || now > to;
}

interface HoursWindows {
  weekdayFrom: string | null;
  weekdayTo: string | null;
  weekendFrom: string | null;
  weekendTo: string | null;
}

/**
 * Which business hours decide After hours for this job.
 *
 * The customer's card wins window by window; a window the card leaves blank
 * falls back to the After hours service's own, the same way a blank price on
 * a card means the standard price. So a card can move only its weekday hours
 * and still inherit the standard weekend.
 */
function effectiveHours(service: HoursWindows, card: HoursWindows | null): HoursWindows {
  const weekday = card?.weekdayFrom && card.weekdayTo ? card : service;
  const weekend = card?.weekendFrom && card.weekendTo ? card : service;
  return {
    weekdayFrom: weekday.weekdayFrom,
    weekdayTo: weekday.weekdayTo,
    weekendFrom: weekend.weekendFrom,
    weekendTo: weekend.weekendTo,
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
 * How long the driver waited at each stop, in whole minutes: from the newest
 * "arrived" tap to the proof for that stop. `pickedUpAt` / `deliveredAt` are
 * the fallbacks because they are stamped in the very transaction that stores
 * the proof, so a job whose photo was since replaced still has its wait. Null
 * means no wait was recorded (an end is missing), which bills the same as zero.
 */
export function waitsOf(
  w: repo.WaitWindow | undefined,
  job: { pickedUpAt: Date | null; deliveredAt: Date | null },
): { pickup: number | null; delivery: number | null } {
  const span = (from: Date | null | undefined, to: Date | null | undefined) => {
    if (!from || !to) return null;
    // A negative gap means the clocks disagree, not that time ran backwards.
    return Math.max(0, Math.round((to.getTime() - from.getTime()) / 60000));
  };
  return {
    pickup: span(w?.pickupArrivedAt, w?.pickupProvedAt ?? job.pickedUpAt),
    delivery: span(w?.deliveryArrivedAt, w?.deliveryProvedAt ?? job.deliveredAt),
  };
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
    levyPct: 0,
    distanceKm: null,
    waitMinutes: null,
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
  // last day is still that card's.
  const cards = await repo.findActiveCardFor(job.clientId, businessToday(on));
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
  // Billed at ONE stop, chosen per order (`waitBasis`, drop-off by default)
  // and switchable on the invoice screen until the invoice is approved.
  const waits = waitsOf((await repo.findWaitWindows([job.id])).get(job.id), job);
  const waitMinutes = job.waitBasis === 'PICKUP' ? waits.pickup : waits.delivery;
  /*
   * The wait ends when the proof lands. `deliveredAt` is the fallback because
   * it is stamped inside the very transaction that stores the proof, so the
   * two cannot disagree — and a job whose photo has since been replaced, or
   * one delivered before proof capture existed, still bills its waiting time.
   */

  /* --- accessorials ------------------------------------------------------ */
  // What the operator ticked when the order was logged. Names were stored;
  // the price comes from the card now, so a renegotiated rate applies to work
  // already done but not yet billed.
  const extras: string[] = [...job.services.map((s) => s.additionalServiceId)];

  /* --- after hours ----------------------------------------------------- */
  const afterHours = await repo.findAfterHoursService();
  let afterHoursApplies = false;
  if (afterHours) {
    /*
     * The requested times decide this, not the actual ones and not the moment
     * the order was logged. A job booked for collection at 20:00 is an
     * after-hours job whether or not the driver ran late, and a job booked
     * inside hours is not one because the paperwork was typed at midnight.
     *
     * OR, charged once: a run that starts late and finishes later is still one
     * trip, and billing both ends would charge twice for the same evening.
     */
    const hours = effectiveHours(afterHours, card);
    if (outsideHours(job.pickupAfter, hours) || outsideHours(job.deliverBefore, hours)) {
      extras.push(afterHours.id);
      afterHoursApplies = true;
    }
  }

  /* --- no rate card: priced by hand ------------------------------------- */
  /*
   * A customer with no active card can still be billed. The job goes onto the
   * invoice with no card attached (`rateCardId: null` is the marker), a $0
   * Base rate and each service the operator ticked at its standard price (or
   * $0 without one), all editable, and the operator types the rest in the
   * invoice's price panel. Approval refuses while such a job is still at $0
   * in total, so one cannot be billed for nothing by
   * accident. Distance and waiting were still measured above, to price from.
   * No postcode or service level is needed here: nothing is looked up.
   *
   * After hours is NOT listed: it is a system charge, which is never editable,
   * and with no card there is no price for it. A warning says it applies; the
   * operator adds it as a manual line if it is charged.
   */
  if (!card) {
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
      ...(afterHoursApplies
        ? ['Booked outside business hours: add the after-hours charge as a manual line if it applies.']
        : []),
    ];
    return {
      consignmentId: job.id,
      orderNo: job.orderNo,
      ok: true,
      problem: null,
      rateCardId: null,
      levyPct: 0,
      distanceKm,
      waitMinutes,
      baseAmount: 0,
      serviceAmount,
      levyAmount: 0,
      taxAmount,
      grandTotal: round2(serviceAmount + taxAmount),
      ratingNotes: [
        `No active rate card for this customer on ${day}.`,
        'Priced by hand on the invoice.',
        `Distance ${distanceKm ?? 'not measured'} km · waiting ${waitMinutes ?? 'not measured'} min${job.waitBasis === 'PICKUP' ? ' at pickup' : ''}.`,
      ].join('\n'),
      lines,
      warnings: handWarnings,
    };
  }

  /* --- the quote -------------------------------------------------------- */
  // Already refused above, before the distance call; repeated so the types
  // narrow, since TypeScript cannot see through the `card &&` guards.
  if (!job.receiverPostcode) return blank(NO_POSTCODE);
  if (!job.serviceLevelId) return blank(NO_SERVICE_LEVEL);

  const quote = await quoteRateCard(card.id, {
    deliveryPostalCode: job.receiverPostcode,
    serviceLevelId: job.serviceLevelId,
    ...(job.freightItemId ? { freightItemId: job.freightItemId } : {}),
    distanceKm: distanceKm ?? 0,
    waitMinutes: waitMinutes ?? 0,
    additionalServiceIds: extras,
    taxPct: ctx.taxPct,
    on,
  });

  if (!quote.ok) {
    const out = blank(quote.problem ?? 'This job could not be priced.');
    out.rateCardId = card.id;
    out.warnings = [...warnings, ...quote.warnings];
    return out;
  }

  /*
   * Which service lines a person may correct.
   *
   * A charge an operator ticked is a judgement they made, so they may change
   * what it costs. A charge the system added from the clock is not — editing
   * it would let the invoice disagree with the rule that produced it. The
   * ticked ids are the whole distinction; nothing else has to be looked up.
   */
  const ticked = new Set(job.services.map((s) => `service:${s.additionalServiceId}`));

  const lines: PricedLine[] = quote.lines.map((l: QuoteLine, i: number) => {
    const kind = kindOf(l.key);
    return {
      kind,
      key: l.key,
      label: l.label,
      detail: l.detail,
      amount: l.amount,
      sortOrder: i,
      editable: kind === 'SERVICE' ? ticked.has(l.key) : EDITABLE.includes(kind),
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
    rateCardId: card.id,
    levyPct: Number(card.levyPct),
    distanceKm,
    waitMinutes,
    baseAmount,
    serviceAmount,
    levyAmount,
    taxAmount,
    grandTotal: round2(baseAmount + serviceAmount + levyAmount + taxAmount),
    ratingNotes: ratingNotes(quote, card.name),
    lines,
    warnings: [...warnings, ...quote.warnings],
  };
}

/**
 * The working, in words, frozen alongside the money.
 *
 * Written once at pricing time so a biller three months later can see how a
 * number was reached without re-running anything — and so they can see it even
 * after the rate card that produced it has been edited or deleted.
 */
function ratingNotes(
  quote: Awaited<ReturnType<typeof quoteRateCard>>,
  cardName: string,
): string {
  const head = `${quote.card.client.name} (${quote.serviceLevel?.name ?? 'no service level'})`;
  const route = `${quote.from?.zoneName ?? 'anywhere'} <> ${quote.to?.zoneName ?? 'unzoned'}`;
  const body = quote.lines
    .filter((l) => l.amount !== 0)
    .map((l) => `${l.label} = ${l.amount.toFixed(2)}${l.detail ? `  (${l.detail})` : ''}`);
  return [head, route, `--- ${cardName} ---`, ...body, `Total = ${quote.total.toFixed(2)}`].join(
    '\n',
  );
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
  ctx: { taxPct: number },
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
  return out;
}

function unpriceable(job: repo.InvoiceableRow, problem: string): PricedJob {
  return {
    consignmentId: job.id,
    orderNo: job.orderNo,
    ok: false,
    problem,
    rateCardId: null,
    levyPct: 0,
    distanceKm: null,
    waitMinutes: null,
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

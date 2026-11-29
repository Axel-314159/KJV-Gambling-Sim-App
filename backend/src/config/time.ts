import { DateTime } from 'luxon';

export const GAME_TZ = 'America/New_York';
export const KJV_TOTAL_VERSES = 31102;

/** How far ahead (in hours) future rounds are queued. */
export const QUEUE_HORIZON_HOURS = 48;

export const MIN_ROUNDS_PER_DAY = 1;
export const MAX_ROUNDS_PER_DAY = 96;

export function computeMaxVersesPerPlayer(registeredCount: number, minSegmentLength = 3): number {
  const m = Math.max(1, registeredCount);
  const raw = Math.floor((KJV_TOTAL_VERSES * 0.15) / m);
  return Math.max(minSegmentLength, Math.min(500, raw));
}

function parseHm(hm: string): { hour: number; minute: number } {
  const [h, m] = hm.split(':').map(Number);
  return { hour: h || 0, minute: m || 0 };
}

/** Nominal round length in minutes (may be fractional, e.g. 7/day = 205.71 min). */
export function nominalSlotMinutes(roundsPerDay: number): number {
  return 1440 / roundsPerDay;
}

/**
 * Slot boundaries for the "schedule day" that begins at the ET anchor time containing `t`.
 * Boundary i sits at anchor + round(i * 1440 / N) minutes (whole minutes so the 1-minute
 * scheduler tick always lands on them). The final boundary is always the next day's anchor,
 * so DST-change days get one slightly shorter/longer final slot instead of drifting.
 */
function boundariesForScheduleDayContaining(t: Date, roundsPerDay: number, anchorHm: string): Date[] {
  const { hour, minute } = parseHm(anchorHm);
  const ny = DateTime.fromJSDate(t, { zone: GAME_TZ });
  let dayAnchor = ny.set({ hour, minute, second: 0, millisecond: 0 });
  if (dayAnchor > ny) dayAnchor = dayAnchor.minus({ days: 1 });
  const nextAnchor = dayAnchor.plus({ days: 1 });

  const out: Date[] = [dayAnchor.toUTC().toJSDate()];
  for (let i = 1; i < roundsPerDay; i++) {
    const b = dayAnchor.plus({ minutes: Math.round((i * 1440) / roundsPerDay) });
    if (b >= nextAnchor) break;
    out.push(b.toUTC().toJSDate());
  }
  out.push(nextAnchor.toUTC().toJSDate());
  return out;
}

/** Smallest slot boundary strictly after `t`. */
export function nextSlotBoundaryAfter(t: Date, roundsPerDay: number, anchorHm: string): Date {
  const bounds = boundariesForScheduleDayContaining(t, roundsPerDay, anchorHm);
  const found = bounds.find((b) => b.getTime() > t.getTime());
  // The last boundary (next day's anchor) is always > t, so `found` is defined.
  return found ?? bounds[bounds.length - 1];
}

/**
 * End time for a round that starts at `start`. Normally the next grid boundary; if that would
 * leave a stub shorter than half a slot (e.g. right after a rounds-per-day change, or a cold
 * start mid-slot), the stub is merged into the following slot instead.
 */
export function roundEndFor(start: Date, roundsPerDay: number, anchorHm: string): Date {
  const halfSlotMs = (nominalSlotMinutes(roundsPerDay) * 60_000) / 2;
  let end = nextSlotBoundaryAfter(start, roundsPerDay, anchorHm);
  if (end.getTime() - start.getTime() < halfSlotMs) {
    end = nextSlotBoundaryAfter(end, roundsPerDay, anchorHm);
  }
  return end;
}

/** ET calendar date (YYYY-MM-DD) of an instant, used for rounds.round_date. */
export function gameDateOf(t: Date): string {
  return DateTime.fromJSDate(t, { zone: GAME_TZ }).toISODate()!;
}

/** Truncate to the start of the current minute. */
export function floorToMinute(t: Date): Date {
  const d = new Date(t);
  d.setSeconds(0, 0);
  return d;
}

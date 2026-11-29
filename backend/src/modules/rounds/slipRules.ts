import { z } from 'zod';
import type { PoolClient } from 'pg';

export const slipSchema = z.object({
  segments: z
    .array(
      z.object({
        startVerseId: z.number().int().min(1).max(31102),
        endVerseId: z.number().int().min(1).max(31102),
        stake: z.number().int().min(1),
      })
    )
    .min(1)
    .max(50),
});

export type SlipSegmentInput = z.infer<typeof slipSchema>['segments'][number];

export interface RoundRules {
  min_segment_length: number;
  max_segment_length: number;
  min_segments: number;
  max_segments: number;
  min_stake_per_verse: number;
  /** null while a round is QUEUED: the verse cap is only fixed at round start. */
  max_verses_per_player: number | null;
}

export class SlipError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string
  ) {
    super(message);
  }
}

/** SQL predicate: user may take part in a round right now. Expects the users table aliased as `u`. */
export const ELIGIBLE_USER_SQL = `(
  (u.status = 'ACTIVE' AND (u.suspended_until IS NULL OR u.suspended_until <= NOW()))
  OR (u.status = 'SUSPENDED' AND u.suspended_until IS NOT NULL AND u.suspended_until <= NOW())
)`;

/** Sorts segments by start verse and checks shape rules that don't depend on the round. */
export function normalizeSegments(segments: SlipSegmentInput[]): SlipSegmentInput[] {
  const sorted = [...segments].sort((a, b) => a.startVerseId - b.startVerseId);
  for (let i = 0; i < sorted.length; i++) {
    if (sorted[i].stake % 20 !== 0) {
      throw new SlipError(400, 'WHOLE_SHEKELS_ONLY', 'Wagers must be placed in whole Shekels.');
    }
    if (sorted[i].endVerseId < sorted[i].startVerseId) {
      throw new SlipError(400, 'INVALID_RANGE', 'End verse must be >= start verse.');
    }
    if (i > 0 && sorted[i].startVerseId <= sorted[i - 1].endVerseId) {
      throw new SlipError(400, 'SELF_OVERLAP', 'Your own segments cannot overlap.');
    }
  }
  return sorted;
}

/** Checks a normalized slip against a round's snapshotted rules. */
export function validateAgainstRules(sorted: SlipSegmentInput[], rules: RoundRules): void {
  if (sorted.length < rules.min_segments || sorted.length > rules.max_segments) {
    throw new SlipError(
      400,
      'INVALID_SEGMENT_COUNT',
      `You must submit between ${rules.min_segments} and ${rules.max_segments} segments.`
    );
  }

  let totalVerses = 0;
  for (const seg of sorted) {
    const len = seg.endVerseId - seg.startVerseId + 1;
    if (len < rules.min_segment_length || len > rules.max_segment_length) {
      throw new SlipError(
        400,
        'INVALID_LENGTH',
        `Each segment must be ${rules.min_segment_length} to ${rules.max_segment_length} verses.`
      );
    }
    const minRequiredStake = len * rules.min_stake_per_verse;
    if (seg.stake < minRequiredStake) {
      throw new SlipError(
        400,
        'STAKE_BELOW_MINIMUM',
        `A ${len}-verse segment requires a minimum stake of ${minRequiredStake} Gerahs (${rules.min_stake_per_verse}/verse).`
      );
    }
    totalVerses += len;
  }

  if (rules.max_verses_per_player !== null && totalVerses > rules.max_verses_per_player) {
    throw new SlipError(
      400,
      'VERSE_CAP_EXCEEDED',
      `Total verses (${totalVerses}) exceeds round limit (${rules.max_verses_per_player}).`
    );
  }
}

export function totalStakeOf(segments: SlipSegmentInput[]): number {
  return segments.reduce((acc, s) => acc + s.stake, 0);
}

/**
 * Places a validated slip as live bets: debits the wallet, writes SLIP_STAKE ledger rows,
 * adds to the round pot, and bumps the registration's submission_count.
 * Caller must hold row locks on the user, round and registration, and have refunded any
 * previous bets first. `startingBalance` is the wallet balance to debit from.
 */
export async function placeBets(
  tx: PoolClient,
  params: { roundId: number; userId: string; sorted: SlipSegmentInput[]; startingBalance: number }
): Promise<void> {
  const { roundId, userId, sorted } = params;
  let workingBalance = params.startingBalance;
  let potDelta = 0;

  for (const seg of sorted) {
    workingBalance -= seg.stake;
    potDelta += seg.stake;

    const { rows: insertedBet } = await tx.query(
      `INSERT INTO bets (round_id, user_id, start_verse_id, end_verse_id, stake)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [roundId, userId, seg.startVerseId, seg.endVerseId, seg.stake]
    );

    await tx.query(
      `INSERT INTO wallet_ledger (user_id, round_id, bet_id, entry_type, amount, balance_after)
       VALUES ($1, $2, $3, 'SLIP_STAKE', $4, $5)`,
      [userId, roundId, insertedBet[0].id, -seg.stake, workingBalance]
    );
  }

  await tx.query(`UPDATE users SET wallet_balance = $1 WHERE id = $2`, [workingBalance, userId]);
  await tx.query(`UPDATE rounds SET total_pot = total_pot + $1 WHERE id = $2`, [potDelta, roundId]);
  await tx.query(
    `UPDATE round_registrations
     SET submission_count = submission_count + 1, last_submitted_at = NOW()
     WHERE round_id = $1 AND user_id = $2`,
    [roundId, userId]
  );
}

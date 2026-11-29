import { PgBoss } from 'pg-boss';
import type { PoolClient } from 'pg';
import { env } from '../config/env.js';
import { pool, withTransaction } from '../db/pool.js';
import {
  QUEUE_HORIZON_HOURS,
  computeMaxVersesPerPlayer,
  floorToMinute,
  gameDateOf,
  roundEndFor,
} from '../config/time.js';
import { settleRound, registerPlayersAtRoundStart } from '../modules/settlement/engine.js';
import { fillRoundWithBots, placeBotBets } from '../modules/bots/bots.js';
import {
  ELIGIBLE_USER_SQL,
  SlipError,
  normalizeSegments,
  placeBets,
  totalStakeOf,
  validateAgainstRules,
  type SlipSegmentInput,
} from '../modules/rounds/slipRules.js';

/** Safety valve: 96 rounds/day * 2 days = 192, so this is never hit in normal operation. */
const MAX_ROUNDS_CREATED_PER_FILL = 500;

async function refreshRegisteredCount(tx: PoolClient, roundId: number): Promise<number> {
  const { rows } = await tx.query<{ registered_count: number }>(
    `UPDATE rounds
     SET registered_count = (SELECT COUNT(*)::int FROM round_registrations WHERE round_id = $1)
     WHERE id = $1
     RETURNING registered_count`,
    [roundId]
  );
  return rows[0]?.registered_count ?? 0;
}

/** Inserts PRIORITY registrations for the given users into a round (skipping any already registered). */
async function addPriorityRegistrations(
  tx: PoolClient,
  roundId: number,
  regs: { user_id: string; registered_at: Date }[]
): Promise<void> {
  for (const reg of regs) {
    await tx.query(
      `INSERT INTO round_registrations (round_id, user_id, source, registered_at)
       VALUES ($1, $2, 'PRIORITY', $3)
       ON CONFLICT (round_id, user_id) DO NOTHING`,
      [roundId, reg.user_id, reg.registered_at]
    );
  }
  await refreshRegisteredCount(tx, roundId);
}

async function earliestQueuedRoundId(tx: PoolClient): Promise<number | null> {
  const { rows } = await tx.query<{ id: number }>(
    `SELECT id FROM rounds WHERE status = 'QUEUED' ORDER BY betting_opens_at ASC LIMIT 1`
  );
  return rows[0]?.id ?? null;
}

/**
 * Appends QUEUED rounds back-to-back after the last scheduled round until the queue reaches
 * QUEUE_HORIZON_HOURS from now. Each new round snapshots the current game_config rules.
 * Returns the number of rounds created.
 */
export async function fillRoundQueue(tx: PoolClient): Promise<number> {
  const { rows: cfgRows } = await tx.query(`SELECT * FROM game_config WHERE id = 1 FOR UPDATE`);
  const cfg = cfgRows[0];

  // Tail as epoch ms, rounded UP: Postgres keeps microseconds but JS Dates only milliseconds, so a
  // truncated tail (e.g. one written with NOW()) would start the next round inside the previous one.
  const { rows: tailRows } = await tx.query<{ tail_ms: string | null }>(
    `SELECT CEIL(EXTRACT(EPOCH FROM MAX(betting_closes_at)) * 1000)::bigint AS tail_ms
     FROM rounds WHERE status <> 'CANCELLED'`
  );
  const now = new Date();
  const tail = tailRows[0]?.tail_ms != null ? new Date(Number(tailRows[0].tail_ms)) : null;
  const nowFloor = floorToMinute(now);

  let start = tail && tail > nowFloor ? tail : nowFloor;
  const horizon = new Date(now.getTime() + QUEUE_HORIZON_HOURS * 3_600_000);

  let created = 0;
  while (start < horizon && created < MAX_ROUNDS_CREATED_PER_FILL) {
    const end = roundEndFor(start, cfg.rounds_per_day, cfg.schedule_anchor_time);
    await tx.query(
      `INSERT INTO rounds (
         round_date, status, betting_opens_at, betting_closes_at,
         min_segment_length, max_segment_length, min_segments, max_segments,
         max_registered_players, min_stake_per_verse, start_book, end_book
       )
       VALUES ($1, 'QUEUED', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        gameDateOf(start),
        start,
        end,
        cfg.min_segment_length,
        cfg.max_segment_length,
        cfg.min_segments,
        cfg.max_segments,
        cfg.max_registered_players,
        cfg.min_stake_per_verse,
        cfg.start_book,
        cfg.end_book,
      ]
    );
    start = end;
    created++;
  }
  return created;
}

/**
 * Deletes every QUEUED round (their saved slips cascade away; no Gerahs were taken) and
 * regenerates the queue on the current game_config grid. PRIORITY registrations are carried
 * over to the new first queued round. Caller must have already updated game_config in `tx`.
 */
export async function rebuildRoundQueue(tx: PoolClient): Promise<{ discardedSlips: number; rebuiltRounds: number }> {
  const { rows: priorityRegs } = await tx.query<{ user_id: string; registered_at: Date }>(
    `SELECT DISTINCT ON (rr.user_id) rr.user_id, rr.registered_at
     FROM round_registrations rr
     JOIN rounds r ON r.id = rr.round_id
     WHERE r.status = 'QUEUED' AND rr.source = 'PRIORITY'
     ORDER BY rr.user_id, r.betting_opens_at ASC`
  );

  const { rows: slipRows } = await tx.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count
     FROM queued_slips qs JOIN rounds r ON r.id = qs.round_id
     WHERE r.status = 'QUEUED' AND qs.status = 'PENDING'`
  );

  await tx.query(
    `DELETE FROM round_registrations WHERE round_id IN (SELECT id FROM rounds WHERE status = 'QUEUED')`
  );
  await tx.query(`DELETE FROM rounds WHERE status = 'QUEUED'`);

  const rebuiltRounds = await fillRoundQueue(tx);

  const firstQueued = await earliestQueuedRoundId(tx);
  if (firstQueued !== null && priorityRegs.length) {
    await addPriorityRegistrations(tx, firstQueued, priorityRegs);
  }

  return { discardedSlips: slipRows[0]?.count ?? 0, rebuiltRounds };
}

/**
 * QUEUED rounds whose whole window passed without being started (server downtime) are
 * CANCELLED. Their saved slips are rejected (no Gerahs were taken) and any PRIORITY
 * registrations roll forward to the next queued round.
 */
export async function cancelMissedRounds(): Promise<void> {
  await withTransaction(async (tx) => {
    const { rows: missed } = await tx.query<{ id: number }>(
      `SELECT id FROM rounds
       WHERE status = 'QUEUED' AND betting_closes_at <= NOW()
       ORDER BY betting_opens_at ASC
       FOR UPDATE`
    );
    if (!missed.length) return;
    const missedIds = missed.map((r) => r.id);

    const { rows: priorityRegs } = await tx.query<{ user_id: string; registered_at: Date }>(
      `SELECT DISTINCT ON (user_id) user_id, registered_at
       FROM round_registrations
       WHERE round_id = ANY($1::int[]) AND source = 'PRIORITY'
       ORDER BY user_id, registered_at ASC`,
      [missedIds]
    );

    await tx.query(`UPDATE rounds SET status = 'CANCELLED' WHERE id = ANY($1::int[])`, [missedIds]);
    await tx.query(
      `UPDATE queued_slips SET status = 'REJECTED', reject_reason = 'ROUND_MISSED', updated_at = NOW()
       WHERE round_id = ANY($1::int[]) AND status = 'PENDING'`,
      [missedIds]
    );
    await tx.query(`DELETE FROM round_registrations WHERE round_id = ANY($1::int[])`, [missedIds]);
    await tx.query(`UPDATE rounds SET registered_count = 0 WHERE id = ANY($1::int[])`, [missedIds]);

    // Make sure there is somewhere for the priority players to go
    await fillRoundQueue(tx);
    const target = await earliestQueuedRoundId(tx);
    if (target !== null && priorityRegs.length) {
      await addPriorityRegistrations(tx, target, priorityRegs);
    }

    console.warn({ cancelledRoundIds: missedIds }, 'Cancelled QUEUED rounds whose window was missed');
  });
}

/** Turns one saved slip into live bets, or returns the rejection code. Runs inside the activation tx. */
async function activateQueuedSlip(
  tx: PoolClient,
  round: {
    id: number;
    min_segment_length: number;
    max_segment_length: number;
    min_segments: number;
    max_segments: number;
    min_stake_per_verse: number;
    max_verses_per_player: number;
  },
  slip: { id: string; user_id: string }
): Promise<string | null> {
  const { rows: regRows } = await tx.query(
    `SELECT submission_count FROM round_registrations WHERE round_id = $1 AND user_id = $2 FOR UPDATE`,
    [round.id, slip.user_id]
  );
  if (!regRows.length) return 'ROUND_FULL';

  const { rows: userRows } = await tx.query(
    `SELECT u.wallet_balance, u.max_bet_override, ${ELIGIBLE_USER_SQL} AS eligible
     FROM users u WHERE u.id = $1 FOR UPDATE`,
    [slip.user_id]
  );
  const user = userRows[0];
  if (!user || !user.eligible) return 'ACCOUNT_INACTIVE';

  const { rows: segRows } = await tx.query<SlipSegmentInput>(
    `SELECT start_verse_id AS "startVerseId", end_verse_id AS "endVerseId", stake
     FROM queued_slip_segments WHERE slip_id = $1 ORDER BY start_verse_id ASC`,
    [slip.id]
  );

  try {
    const sorted = normalizeSegments(segRows);
    validateAgainstRules(sorted, round);
    const total = totalStakeOf(sorted);
    if (user.max_bet_override && total > Number(user.max_bet_override)) return 'ADMIN_BET_LIMIT';
    if (total > Number(user.wallet_balance)) return 'INSUFFICIENT_FUNDS';

    await placeBets(tx, {
      roundId: round.id,
      userId: slip.user_id,
      sorted,
      startingBalance: Number(user.wallet_balance),
    });
    return null;
  } catch (err) {
    if (err instanceof SlipError) return err.code;
    throw err;
  }
}

/**
 * Starts the QUEUED round whose window contains now: registers players by priority tier,
 * tops up to MIN_PLAYERS_PER_ROUND with house bots, fixes the verse cap from the starting player
 * count (bots included), activates saved slips (debiting stakes), then places the bots' slips. All in one transaction, so there is no separate registration phase.
 */
export async function activateDueRound(): Promise<void> {
  await withTransaction(async (tx) => {
    const { rows: openRows } = await tx.query(
      `SELECT id FROM rounds WHERE status IN ('BETTING_OPEN', 'SETTLING') LIMIT 1`
    );
    if (openRows.length) return; // previous round not yet settled

    const { rows: roundRows } = await tx.query(
      `SELECT id, max_registered_players, min_stake_per_verse, min_segment_length,
              max_segment_length, min_segments, max_segments, start_book, end_book
       FROM rounds
       WHERE status = 'QUEUED' AND betting_opens_at <= NOW() AND betting_closes_at > NOW()
       ORDER BY betting_opens_at ASC
       LIMIT 1
       FOR UPDATE`
    );
    if (!roundRows.length) return;
    const round = roundRows[0];

    const { slipRegistered, autoRegistered } = await registerPlayersAtRoundStart(tx, {
      id: round.id,
      maxRegisteredPlayers: round.max_registered_players,
      minStakePerVerse: Number(round.min_stake_per_verse),
      minSegmentLength: Number(round.min_segment_length),
      minSegments: Number(round.min_segments),
    });

    // Top up to MIN_PLAYERS_PER_ROUND with house bots (outside the real-player limit)
    const botIds = await fillRoundWithBots(tx, round.id);

    const totalRegisteredM = await refreshRegisteredCount(tx, round.id);
    const cap = computeMaxVersesPerPlayer(totalRegisteredM, round.min_segment_length);
    await tx.query(
      `UPDATE rounds SET status = 'BETTING_OPEN', max_verses_per_player = $1 WHERE id = $2`,
      [cap, round.id]
    );

    const { rows: slips } = await tx.query<{ id: string; user_id: string }>(
      `SELECT id, user_id FROM queued_slips
       WHERE round_id = $1 AND status = 'PENDING'
       ORDER BY created_at ASC
       FOR UPDATE`,
      [round.id]
    );

    let activated = 0;
    let rejected = 0;
    for (const slip of slips) {
      // Savepoint so an unexpected DB error on one slip can't abort the whole round start
      await tx.query('SAVEPOINT slip_activation');
      let rejectReason: string | null;
      try {
        rejectReason = await activateQueuedSlip(tx, { ...round, max_verses_per_player: cap }, slip);
      } catch (err) {
        await tx.query('ROLLBACK TO SAVEPOINT slip_activation');
        console.error({ err, slipId: slip.id }, 'Unexpected error activating queued slip');
        rejectReason = 'ACTIVATION_ERROR';
      }
      await tx.query('RELEASE SAVEPOINT slip_activation');

      await tx.query(
        `UPDATE queued_slips SET status = $1, reject_reason = $2, updated_at = NOW() WHERE id = $3`,
        [rejectReason ? 'REJECTED' : 'ACTIVATED', rejectReason, slip.id]
      );
      if (rejectReason) rejected++;
      else activated++;
    }

    const botsBetting = await placeBotBets(tx, round, cap, botIds);

    console.info(
      {
        roundId: round.id,
        totalRegisteredM,
        slipRegistered,
        autoRegistered,
        bots: botIds.length,
        botsBetting,
        cap,
        activated,
        rejected,
      },
      'Round started'
    );
  });
}

export async function processRoundLifecycleTick() {
  // 1. Settle BETTING_OPEN -> COMPLETED once betting_closes_at arrives
  const { rows: toClose } = await pool.query(
    `SELECT id FROM rounds WHERE status IN ('BETTING_OPEN', 'SETTLING') AND betting_closes_at <= NOW() ORDER BY id ASC`
  );
  for (const r of toClose) {
    await settleRound(r.id);
  }

  // 2. Cancel any queued rounds that were missed entirely (server downtime)
  await cancelMissedRounds();

  // 3. Keep the queue topped up to the 48h horizon (adds a round at the back as each one starts)
  await withTransaction((tx) => fillRoundQueue(tx));

  // 4. Start the round whose window has arrived
  await activateDueRound();
}

export async function startScheduler() {
  const boss = new PgBoss(env.DATABASE_URL);
  boss.on('error', (err) => console.error('[pg-boss error]', err));
  await boss.start();

  await boss.createQueue('round-lifecycle-tick');
  await boss.schedule('round-lifecycle-tick', '* * * * *');
  await boss.work('round-lifecycle-tick', async () => {
    await processRoundLifecycleTick();
  });

  await processRoundLifecycleTick();
  return boss;
}

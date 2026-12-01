import { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import { pool, withTransaction } from '../../db/pool.js';
import { requireActivePlayer } from '../../plugins/auth.js';
import {
  SlipError,
  normalizeSegments,
  placeBets,
  slipSchema,
  totalStakeOf,
  validateAgainstRules,
} from './slipRules.js';

const roundIdParams = z.object({ id: z.coerce.number().int().positive() });

const ROUND_RULE_COLUMNS = `
  min_segment_length, max_segment_length, min_segments, max_segments,
  max_registered_players, min_stake_per_verse, start_book, end_book`;

function serializeRules(r: any) {
  return {
    minSegmentLength: r.min_segment_length,
    maxSegmentLength: r.max_segment_length,
    minSegments: r.min_segments,
    maxSegments: r.max_segments,
    maxRegisteredPlayers: r.max_registered_players,
    minStakePerVerse: r.min_stake_per_verse,
    startBook: r.start_book,
    endBook: r.end_book,
  };
}

function sendSlipError(reply: FastifyReply, err: unknown) {
  if (err instanceof SlipError || (err as any)?.statusCode) {
    const e = err as SlipError;
    return reply.status(e.statusCode).send({ code: e.code, message: e.message });
  }
  throw err;
}

/** The player limit caps real players only; house bots (bot_count) sit outside it. */
function isRoundFull(round: { registered_count: number; bot_count: number; max_registered_players: number | null }) {
  return (
    round.max_registered_players !== null &&
    round.registered_count - (round.bot_count ?? 0) >= round.max_registered_players
  );
}

async function refreshRegisteredCount(tx: PoolClient, roundId: number) {
  await tx.query(
    `UPDATE rounds
     SET registered_count = (SELECT COUNT(*)::int FROM round_registrations WHERE round_id = $1)
     WHERE id = $1`,
    [roundId]
  );
}

const SEGMENT_LABEL_JOINS = `
  JOIN kjv_verses vs ON vs.verse_id = s.start_verse_id
  JOIN kjv_verses ve ON ve.verse_id = s.end_verse_id`;

const SEGMENT_SELECT = `
  s.start_verse_id AS "startVerseId", s.end_verse_id AS "endVerseId",
  s.verse_length AS "verseLength", s.stake,
  vs.book_name || ' ' || vs.chapter || ':' || vs.verse AS "startLabel",
  ve.book_name || ' ' || ve.chapter || ':' || ve.verse AS "endLabel"`;

export async function roundRoutes(app: FastifyInstance) {
  // 1. Current open round, its rules, and the player's state in it
  app.get('/api/rounds/current', { preHandler: requireActivePlayer }, async (req, reply) => {
    const userId = req.currentUser!.id;

    const { rows: roundRows } = await pool.query(
      `SELECT id, round_date, status, betting_opens_at, betting_closes_at, registered_count,
              max_verses_per_player, total_pot, bot_count, ${ROUND_RULE_COLUMNS}
       FROM rounds
       WHERE status IN ('BETTING_OPEN', 'SETTLING')
       ORDER BY betting_opens_at DESC LIMIT 1`
    );

    if (!roundRows.length) {
      return reply.status(503).send({ code: 'NO_ACTIVE_ROUND', message: 'Round schedule initializing.' });
    }
    const r = roundRows[0];

    const [{ rows: regRows }, { rows: betRows }, { rows: slipRows }, { rows: nextRows }, { rows: cfgRows }] =
      await Promise.all([
        pool.query(
          `SELECT submission_count, source FROM round_registrations WHERE round_id = $1 AND user_id = $2`,
          [r.id, userId]
        ),
        pool.query(
          `SELECT s.id, ${SEGMENT_SELECT}, s.outcome, s.payout
           FROM bets s ${SEGMENT_LABEL_JOINS}
           WHERE s.round_id = $1 AND s.user_id = $2
           ORDER BY s.start_verse_id ASC`,
          [r.id, userId]
        ),
        pool.query(`SELECT status, reject_reason FROM queued_slips WHERE round_id = $1 AND user_id = $2`, [
          r.id,
          userId,
        ]),
        pool.query(
          `SELECT r.id, r.betting_opens_at, r.registered_count, r.max_registered_players,
                  EXISTS (
                    SELECT 1 FROM round_registrations rr
                    WHERE rr.round_id = r.id AND rr.user_id = $1 AND rr.source = 'PRIORITY'
                  ) AS has_priority
           FROM rounds r WHERE r.status = 'QUEUED'
           ORDER BY r.betting_opens_at ASC LIMIT 1`,
          [userId]
        ),
        pool.query(`SELECT jackpot_balance FROM game_config WHERE id = 1`),
      ]);

    const next = nextRows[0] ?? null;
    const isFull = isRoundFull(r);

    return {
      serverTimeUtc: new Date().toISOString(),
      jackpotBalance: Number(cfgRows[0]?.jackpot_balance ?? 0),
      round: {
        id: r.id,
        roundDate: new Date(r.round_date).toISOString().slice(0, 10),
        status: r.status,
        bettingOpensAt: new Date(r.betting_opens_at).toISOString(),
        bettingClosesAt: new Date(r.betting_closes_at).toISOString(),
        registeredCount: r.registered_count,
        botCount: r.bot_count,
        maxVersesPerPlayer: r.max_verses_per_player,
        totalPot: r.total_pot,
        isFull,
        ...serializeRules(r),
      },
      playerState: {
        isRegistered: regRows.length > 0,
        registrationSource: regRows[0]?.source ?? null,
        submissionCount: regRows.length > 0 ? regRows[0].submission_count : 0,
        activeBets: betRows,
        queuedSlipStatus: slipRows[0]?.status ?? null,
        queuedSlipRejectReason: slipRows[0]?.reject_reason ?? null,
      },
      nextRound: next
        ? {
            id: next.id,
            bettingOpensAt: new Date(next.betting_opens_at).toISOString(),
            registeredCount: next.registered_count,
            maxRegisteredPlayers: next.max_registered_players,
            hasPriority: Boolean(next.has_priority),
          }
        : null,
    };
  });

  // 2. Queued future rounds (next 48h) with a summary of the player's saved slip for each
  app.get('/api/rounds/queue', { preHandler: requireActivePlayer }, async (req) => {
    const userId = req.currentUser!.id;
    const { rows } = await pool.query(
      `SELECT r.id, r.round_date, r.betting_opens_at, r.betting_closes_at, r.registered_count,
              ${ROUND_RULE_COLUMNS.replace(/(\w+)/g, 'r.$1')},
              qs.status AS slip_status, qs.reject_reason, qs.updated_at AS slip_updated_at,
              COUNT(seg.id)::int AS segment_count,
              COALESCE(SUM(seg.stake), 0)::bigint AS total_stake,
              COALESCE(SUM(seg.verse_length), 0)::int AS total_verses,
              (rr.user_id IS NOT NULL) AS has_priority
       FROM rounds r
       LEFT JOIN queued_slips qs ON qs.round_id = r.id AND qs.user_id = $1
       LEFT JOIN queued_slip_segments seg ON seg.slip_id = qs.id
       LEFT JOIN round_registrations rr
              ON rr.round_id = r.id AND rr.user_id = $1 AND rr.source = 'PRIORITY'
       WHERE r.status = 'QUEUED'
       GROUP BY r.id, qs.id, rr.user_id
       ORDER BY r.betting_opens_at ASC`,
      [userId]
    );

    return {
      serverTimeUtc: new Date().toISOString(),
      rounds: rows.map((r) => ({
        id: r.id,
        roundDate: new Date(r.round_date).toISOString().slice(0, 10),
        status: 'QUEUED' as const,
        bettingOpensAt: new Date(r.betting_opens_at).toISOString(),
        bettingClosesAt: new Date(r.betting_closes_at).toISOString(),
        registeredCount: r.registered_count,
        ...serializeRules(r),
        hasPriority: Boolean(r.has_priority),
        slip: r.slip_status
          ? {
              status: r.slip_status,
              rejectReason: r.reject_reason,
              segmentCount: r.segment_count,
              totalStake: Number(r.total_stake),
              totalVerses: r.total_verses,
              updatedAt: new Date(r.slip_updated_at).toISOString(),
            }
          : null,
      })),
    };
  });

  // 3. The player's saved slip for a queued round
  app.get('/api/rounds/:id/slip', { preHandler: requireActivePlayer }, async (req) => {
    const { id } = roundIdParams.parse(req.params);
    const userId = req.currentUser!.id;

    const { rows: slipRows } = await pool.query(
      `SELECT id, status, reject_reason, updated_at FROM queued_slips WHERE round_id = $1 AND user_id = $2`,
      [id, userId]
    );
    if (!slipRows.length) {
      return { roundId: id, status: null, rejectReason: null, updatedAt: null, segments: [] };
    }
    const slip = slipRows[0];
    const { rows: segments } = await pool.query(
      `SELECT ${SEGMENT_SELECT}
       FROM queued_slip_segments s ${SEGMENT_LABEL_JOINS}
       WHERE s.slip_id = $1
       ORDER BY s.start_verse_id ASC`,
      [slip.id]
    );
    return {
      roundId: id,
      status: slip.status,
      rejectReason: slip.reject_reason,
      updatedAt: new Date(slip.updated_at).toISOString(),
      segments,
    };
  });

  // 4. Save a slip. QUEUED round: replace the saved draft (unlimited edits, no Gerahs move).
  //    BETTING_OPEN round: initial submission (0 -> 1) or the one allowed revision (1 -> 2).
  app.put('/api/rounds/:id/slip', { preHandler: requireActivePlayer }, async (req, reply) => {
    const { id } = roundIdParams.parse(req.params);
    const { segments } = slipSchema.parse(req.body);
    const userId = req.currentUser!.id;

    try {
      const sorted = normalizeSegments(segments);

      const { rows: statusRows } = await pool.query(`SELECT status FROM rounds WHERE id = $1`, [id]);
      if (!statusRows.length) throw new SlipError(404, 'ROUND_NOT_FOUND', 'Round not found.');

      if (statusRows[0].status === 'QUEUED') {
        const warnings = await saveQueuedSlip(id, userId, sorted);
        return { message: 'Slip saved. Stakes are taken when the round starts.', warnings };
      }
      if (statusRows[0].status === 'BETTING_OPEN') {
        await submitLiveSlip(id, userId, sorted);
        return { message: 'Bet slip submitted.', warnings: [] };
      }
      throw new SlipError(400, 'BETTING_CLOSED', 'Betting is closed for this round.');
    } catch (err) {
      return sendSlipError(reply, err);
    }
  });

  // 5. Discard a saved slip for a queued round
  app.delete('/api/rounds/:id/slip', { preHandler: requireActivePlayer }, async (req, reply) => {
    const { id } = roundIdParams.parse(req.params);
    const userId = req.currentUser!.id;

    try {
      await withTransaction(async (tx) => {
        const { rows } = await tx.query(
          `SELECT id FROM rounds WHERE id = $1 AND status = 'QUEUED' AND betting_opens_at > NOW() FOR SHARE`,
          [id]
        );
        if (!rows.length) {
          throw new SlipError(400, 'ROUND_STARTED', 'This round has already started; its slip can no longer be discarded.');
        }
        await tx.query(`DELETE FROM queued_slips WHERE round_id = $1 AND user_id = $2`, [id, userId]);
      });
      return { message: 'Saved slip discarded.' };
    } catch (err) {
      return sendSlipError(reply, err);
    }
  });

  // 6. Join the in-progress round (until the player limit is reached)
  app.post('/api/rounds/current/register', { preHandler: requireActivePlayer }, async (req, reply) => {
    const userId = req.currentUser!.id;

    try {
      await withTransaction(async (tx) => {
        const { rows } = await tx.query(
          `SELECT id, registered_count, bot_count, max_registered_players
           FROM rounds
           WHERE status = 'BETTING_OPEN' AND betting_closes_at > NOW()
           ORDER BY betting_opens_at DESC LIMIT 1
           FOR UPDATE`
        );
        if (!rows.length) {
          throw new SlipError(400, 'REGISTRATION_CLOSED', 'There is no round open for registration right now.');
        }
        const round = rows[0];

        const { rows: existing } = await tx.query(
          `SELECT 1 FROM round_registrations WHERE round_id = $1 AND user_id = $2`,
          [round.id, userId]
        );
        if (existing.length) return;

        if (isRoundFull(round)) {
          throw Object.assign(
            new SlipError(
              400,
              'REGISTRATION_FULL',
              `This round is full (${round.max_registered_players} players). You can claim a priority place in the next round.`
            ),
            { canRegisterNext: true }
          );
        }

        await tx.query(
          `INSERT INTO round_registrations (round_id, user_id, source) VALUES ($1, $2, 'MANUAL')
           ON CONFLICT DO NOTHING`,
          [round.id, userId]
        );
        await refreshRegisteredCount(tx, round.id);
      });
      return { message: 'Registered for the current round.' };
    } catch (err: any) {
      if (err?.canRegisterNext) {
        return reply.status(400).send({ code: err.code, message: err.message, canRegisterNext: true });
      }
      return sendSlipError(reply, err);
    }
  });

  // 7. Priority registration for the next round (only while the current round is full)
  app.post('/api/rounds/next/register', { preHandler: requireActivePlayer }, async (req, reply) => {
    const userId = req.currentUser!.id;

    try {
      await withTransaction(async (tx) => {
        const { rows: currentRows } = await tx.query(
          `SELECT id, registered_count, bot_count, max_registered_players
           FROM rounds WHERE status = 'BETTING_OPEN'
           ORDER BY betting_opens_at DESC LIMIT 1`
        );
        const current = currentRows[0];
        if (!current || !isRoundFull(current)) {
          throw new SlipError(
            400,
            'CURRENT_NOT_FULL',
            'Priority places are only offered while the current round is full. Register for the current round instead.'
          );
        }
        const { rows: inCurrent } = await tx.query(
          `SELECT 1 FROM round_registrations WHERE round_id = $1 AND user_id = $2`,
          [current.id, userId]
        );
        if (inCurrent.length) {
          throw new SlipError(400, 'ALREADY_REGISTERED', 'You are already playing in the current round.');
        }

        const { rows: nextRows } = await tx.query(
          `SELECT id, registered_count, bot_count, max_registered_players
           FROM rounds WHERE status = 'QUEUED'
           ORDER BY betting_opens_at ASC LIMIT 1
           FOR UPDATE`
        );
        const next = nextRows[0];
        if (!next) throw new SlipError(503, 'NO_QUEUED_ROUND', 'The next round has not been scheduled yet.');

        const { rows: existing } = await tx.query(
          `SELECT 1 FROM round_registrations WHERE round_id = $1 AND user_id = $2`,
          [next.id, userId]
        );
        if (existing.length) return;

        if (isRoundFull(next)) {
          throw new SlipError(400, 'REGISTRATION_FULL', 'All priority places for the next round are taken.');
        }

        await tx.query(
          `INSERT INTO round_registrations (round_id, user_id, source) VALUES ($1, $2, 'PRIORITY')
           ON CONFLICT DO NOTHING`,
          [next.id, userId]
        );
        await refreshRegisteredCount(tx, next.id);
      });
      return { message: 'Priority place reserved for the next round.' };
    } catch (err) {
      return sendSlipError(reply, err);
    }
  });

  // 8. Give up a priority place in the next round
  app.delete('/api/rounds/next/register', { preHandler: requireActivePlayer }, async (req) => {
    const userId = req.currentUser!.id;
    await withTransaction(async (tx) => {
      const { rows } = await tx.query(
        `SELECT id FROM rounds WHERE status = 'QUEUED' ORDER BY betting_opens_at ASC LIMIT 1 FOR UPDATE`
      );
      if (!rows.length) return;
      await tx.query(
        `DELETE FROM round_registrations WHERE round_id = $1 AND user_id = $2 AND source = 'PRIORITY'`,
        [rows[0].id, userId]
      );
      await refreshRegisteredCount(tx, rows[0].id);
    });
    return { message: 'Priority place released.' };
  });
}

/** Replaces the player's draft slip for a QUEUED round. Returns non-blocking warnings. */
async function saveQueuedSlip(
  roundId: number,
  userId: string,
  sorted: ReturnType<typeof normalizeSegments>
): Promise<string[]> {
  return withTransaction(async (tx) => {
    // FOR SHARE: blocks round activation (FOR UPDATE) until this save commits, and vice versa
    const { rows: roundRows } = await tx.query(
      `SELECT id, min_segment_length, max_segment_length, min_segments, max_segments, min_stake_per_verse
       FROM rounds WHERE id = $1 AND status = 'QUEUED' AND betting_opens_at > NOW()
       FOR SHARE`,
      [roundId]
    );
    if (!roundRows.length) {
      throw new SlipError(409, 'ROUND_STARTED', 'This round has just started. Reload to edit your live slip.');
    }
    validateAgainstRules(sorted, { ...roundRows[0], max_verses_per_player: null });

    const { rows: userRows } = await tx.query(
      `SELECT wallet_balance, max_bet_override FROM users WHERE id = $1`,
      [userId]
    );
    const user = userRows[0];
    const total = totalStakeOf(sorted);
    if (user.max_bet_override && total > Number(user.max_bet_override)) {
      throw new SlipError(403, 'ADMIN_BET_LIMIT', 'Exceeds admin bet limit.');
    }

    const { rows: slipRows } = await tx.query(
      `INSERT INTO queued_slips (round_id, user_id) VALUES ($1, $2)
       ON CONFLICT (round_id, user_id)
       DO UPDATE SET status = 'PENDING', reject_reason = NULL, updated_at = NOW()
       RETURNING id`,
      [roundId, userId]
    );
    const slipId = slipRows[0].id;

    await tx.query(`DELETE FROM queued_slip_segments WHERE slip_id = $1`, [slipId]);
    for (const seg of sorted) {
      await tx.query(
        `INSERT INTO queued_slip_segments (slip_id, start_verse_id, end_verse_id, stake)
         VALUES ($1, $2, $3, $4)`,
        [slipId, seg.startVerseId, seg.endVerseId, seg.stake]
      );
    }

    const warnings: string[] = [];
    if (total > Number(user.wallet_balance)) {
      warnings.push(
        'This slip costs more than your current balance. It will be rejected at round start unless your balance covers it by then.'
      );
    }
    return warnings;
  });
}

/** Submits or revises the player's live slip for the BETTING_OPEN round (1 edit allowed). */
async function submitLiveSlip(
  roundId: number,
  userId: string,
  sorted: ReturnType<typeof normalizeSegments>
): Promise<void> {
  await withTransaction(async (tx) => {
    const { rows: userRows } = await tx.query(
      `SELECT wallet_balance, max_bet_override FROM users WHERE id = $1 FOR UPDATE`,
      [userId]
    );
    const user = userRows[0];

    const { rows: roundRows } = await tx.query(
      `SELECT id, betting_closes_at, max_verses_per_player,
              min_segment_length, max_segment_length, min_segments, max_segments, min_stake_per_verse
       FROM rounds WHERE id = $1 AND status = 'BETTING_OPEN' FOR UPDATE`,
      [roundId]
    );
    if (!roundRows.length || new Date() >= new Date(roundRows[0].betting_closes_at)) {
      throw new SlipError(400, 'BETTING_CLOSED', 'Betting is currently closed.');
    }
    const round = roundRows[0];
    validateAgainstRules(sorted, round);

    const { rows: regRows } = await tx.query(
      `SELECT submission_count FROM round_registrations
       WHERE round_id = $1 AND user_id = $2 FOR UPDATE`,
      [round.id, userId]
    );
    if (!regRows.length) {
      throw new SlipError(403, 'NOT_REGISTERED', 'You are not registered for this round.');
    }
    const submissionCount = regRows[0].submission_count;
    if (submissionCount >= 2) {
      throw new SlipError(403, 'MAX_EDITS_REACHED', 'You have already used your 1 allowed edit.');
    }

    let workingBalance = Number(user.wallet_balance);

    if (submissionCount === 1) {
      const { rows: prevRows } = await tx.query(
        `SELECT COALESCE(SUM(stake), 0)::bigint AS prev_total FROM bets WHERE round_id = $1 AND user_id = $2`,
        [round.id, userId]
      );
      const refund = Number(prevRows[0].prev_total);
      if (refund > 0) {
        workingBalance += refund;
        await tx.query(`DELETE FROM bets WHERE round_id = $1 AND user_id = $2`, [round.id, userId]);
        await tx.query(`UPDATE rounds SET total_pot = total_pot - $1 WHERE id = $2`, [refund, round.id]);
        await tx.query(
          `INSERT INTO wallet_ledger (user_id, round_id, entry_type, amount, balance_after)
           VALUES ($1, $2, 'SLIP_EDIT_REFUND', $3, $4)`,
          [userId, round.id, refund, workingBalance]
        );
      }
    }

    const newTotalStake = totalStakeOf(sorted);
    if (user.max_bet_override && newTotalStake > Number(user.max_bet_override)) {
      throw new SlipError(403, 'ADMIN_BET_LIMIT', 'Exceeds admin bet limit.');
    }
    if (newTotalStake > workingBalance) {
      throw new SlipError(400, 'INSUFFICIENT_FUNDS', 'Insufficient Shekels.');
    }

    await placeBets(tx, { roundId: round.id, userId, sorted, startingBalance: workingBalance });
  });
}

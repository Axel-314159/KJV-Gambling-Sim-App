import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool, withTransaction } from '../../db/pool.js';
import { requireRole } from '../../plugins/auth.js';
import type { PoolClient } from 'pg';
import { processRoundLifecycleTick, rebuildRoundQueue } from '../../jobs/scheduler.js';
import { MAX_ROUNDS_PER_DAY, MIN_ROUNDS_PER_DAY, nominalSlotMinutes } from '../../config/time.js';

const configUpdateSchema = z
  .object({
    roundsPerDay: z.number().int().min(MIN_ROUNDS_PER_DAY).max(MAX_ROUNDS_PER_DAY),
    scheduleAnchorTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    minSegmentLength: z.number().int().min(1).max(31102),
    maxSegmentLength: z.number().int().min(1).max(31102),
    minSegments: z.number().int().min(1).max(50),
    maxSegments: z.number().int().min(1).max(50),
    maxRegisteredPlayers: z.number().int().min(1).nullable(),
    minStakePerVerse: z.number().int().min(1),
    startBook: z.number().int().min(1).max(66),
    endBook: z.number().int().min(1).max(66),
    /** Required when a schedule change would discard players' saved queued slips. */
    confirmDiscardSlips: z.boolean().optional(),
  })
  .refine((d) => d.minSegmentLength <= d.maxSegmentLength, {
    message: 'Min segment length cannot exceed max segment length.',
  })
  .refine((d) => d.minSegments <= d.maxSegments, {
    message: 'Min segments cannot exceed max segments.',
  });


const jackpotUpdateSchema = z
  .object({
    jackpotStartVerseId: z.number().int(),
    jackpotEndVerseId: z.number().int()
  });


export async function adminRoutes(app: FastifyInstance) {
  app.get('/api/admin/users', { preHandler: requireRole(['ADMIN']) }, async () => {
    const { rows } = await pool.query(
      `SELECT id, username, email, role, status, suspended_until AS "suspendedUntil",
              max_bet_override AS "maxBetOverride", wallet_balance AS "walletBalance", created_at AS "createdAt"
       FROM users WHERE is_bot = FALSE ORDER BY created_at DESC LIMIT 200`
    );
    return rows;
  });

  app.patch('/api/admin/users/:id', { preHandler: requireRole(['ADMIN']) }, async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = z
      .object({
        status: z.enum(['ACTIVE', 'SUSPENDED', 'DEACTIVATED']).optional(),
        suspendedUntil: z.string().datetime().nullable().optional(),
        maxBetOverride: z.number().int().positive().nullable().optional(),
        role: z.enum(['PLAYER', 'MODERATOR', 'ADMIN']).optional(),
      })
      .parse(req.body);

    const { rows } = await pool.query(
      `UPDATE users
       SET status = COALESCE($1, status),
           suspended_until = CASE WHEN $1 = 'SUSPENDED' THEN $2::timestamptz ELSE NULL END,
           max_bet_override = COALESCE($3, max_bet_override),
           role = COALESCE($4, role)
       WHERE id = $5 RETURNING id`,
      [body.status ?? null, body.suspendedUntil ?? null, body.maxBetOverride ?? null, body.role ?? null, id]
    );

    if (!rows.length) {
      return reply.status(404).send({ code: 'NOT_FOUND', message: 'User not found.' });
    }

    if (body.status === 'SUSPENDED' || body.status === 'DEACTIVATED') {
      await pool.query(`DELETE FROM sessions WHERE user_id = $1`, [id]);
    }

    return { message: 'User updated.' };
  });

  // Get schedule + rule defaults, the locked open round, and a summary of the queue
  app.get('/api/admin/config', { preHandler: requireRole(['ADMIN']) }, async () => {
    const { rows: cfgRows } = await pool.query(`SELECT * FROM game_config WHERE id = 1`);
    const cfg = cfgRows[0];

    const { rows: roundRows } = await pool.query(
      `SELECT id, round_date, status, betting_opens_at, betting_closes_at,
              registered_count, max_verses_per_player, min_segment_length, max_segment_length,
              min_segments, max_segments, max_registered_players, min_stake_per_verse,
              start_book, end_book
       FROM rounds
       WHERE status IN ('BETTING_OPEN', 'SETTLING')
       ORDER BY betting_opens_at DESC LIMIT 1`
    );
    const r = roundRows[0] ?? null;

    const summary = await getQueueSummary(pool);

    return {
      defaultConfig: {
        roundsPerDay: cfg.rounds_per_day,
        scheduleAnchorTime: cfg.schedule_anchor_time,
        roundLengthMinutes: nominalSlotMinutes(cfg.rounds_per_day),
        minSegmentLength: cfg.min_segment_length,
        maxSegmentLength: cfg.max_segment_length,
        minSegments: cfg.min_segments,
        maxSegments: cfg.max_segments,
        maxRegisteredPlayers: cfg.max_registered_players,
        minStakePerVerse: cfg.min_stake_per_verse,
        startBook: cfg.start_book,
        endBook: cfg.end_book,
      },
      activeRound: r
        ? {
            id: r.id,
            roundDate: new Date(r.round_date).toISOString().slice(0, 10),
            status: r.status,
            registeredCount: r.registered_count,
            maxVersesPerPlayer: r.max_verses_per_player,
            bettingOpensAt: new Date(r.betting_opens_at).toISOString(),
            bettingClosesAt: new Date(r.betting_closes_at).toISOString(),
            minSegmentLength: r.min_segment_length,
            maxSegmentLength: r.max_segment_length,
            minSegments: r.min_segments,
            maxSegments: r.max_segments,
            maxRegisteredPlayers: r.max_registered_players,
            minStakePerVerse: r.min_stake_per_verse,
            startBook: r.start_book,
            endBook: r.end_book,
          }
        : null,
      queueSummary: summary,
    };
  });

  // Update config. The open round stays locked; rules apply to every QUEUED round.
  // A rounds-per-day / anchor change rebuilds the queue (discarding saved slips, after confirmation).
  app.put('/api/admin/config', { preHandler: requireRole(['ADMIN']) }, async (req, reply) => {
    const body = configUpdateSchema.parse(req.body);

    try {
      const result = await withTransaction(async (tx) => {
        const { rows: cfgRows } = await tx.query(`SELECT * FROM game_config WHERE id = 1 FOR UPDATE`);
        const cfg = cfgRows[0];
        const scheduleChanged =
          cfg.rounds_per_day !== body.roundsPerDay || cfg.schedule_anchor_time !== body.scheduleAnchorTime;

        const summary = await getQueueSummary(tx);
        if (scheduleChanged && summary.pendingSlips > 0 && !body.confirmDiscardSlips) {
          throw Object.assign(
            new Error(
              `Changing the schedule rebuilds the queue and discards ${summary.pendingSlips} saved slip${
                summary.pendingSlips === 1 ? '' : 's'
              } for queued rounds. Confirm to continue.`
            ),
            { statusCode: 409, code: 'CONFIRM_DISCARD_SLIPS', pendingSlips: summary.pendingSlips }
          );
        }

        if (body.maxRegisteredPlayers !== null && body.maxRegisteredPlayers < summary.maxQueuedRegistrations) {
          throw Object.assign(
            new Error(
              `Cannot set max players (${body.maxRegisteredPlayers}) below the ${summary.maxQueuedRegistrations} priority places already reserved in a queued round.`
            ),
            { statusCode: 400, code: 'BELOW_CURRENT_REGISTRATIONS' }
          );
        }

        await tx.query(
          `UPDATE game_config
           SET rounds_per_day = $1, schedule_anchor_time = $2,
               min_segment_length = $3, max_segment_length = $4,
               min_segments = $5, max_segments = $6,
               max_registered_players = $7, min_stake_per_verse = $8,
               start_book = $9, end_book = $10,
               updated_at = NOW()
           WHERE id = 1`,
          [
            body.roundsPerDay,
            body.scheduleAnchorTime,
            body.minSegmentLength,
            body.maxSegmentLength,
            body.minSegments,
            body.maxSegments,
            body.maxRegisteredPlayers,
            body.minStakePerVerse,
            body.startBook,
            body.endBook,
          ]
        );

        if (scheduleChanged) {
          const rebuilt = await rebuildRoundQueue(tx);
          return {
            message: `Schedule updated: rebuilt ${rebuilt.rebuiltRounds} queued rounds${
              rebuilt.discardedSlips ? `, discarding ${rebuilt.discardedSlips} saved slips` : ''
            }. The open round is unchanged.`,
          };
        }

        const { rowCount } = await tx.query(
          `UPDATE rounds
           SET min_segment_length = $1, max_segment_length = $2,
               min_segments = $3, max_segments = $4,
               max_registered_players = $5, min_stake_per_verse = $6,
               start_book = $7, end_book = $8
           WHERE status = 'QUEUED'`,
          [
            body.minSegmentLength,
            body.maxSegmentLength,
            body.minSegments,
            body.maxSegments,
            body.maxRegisteredPlayers,
            body.minStakePerVerse,
            body.startBook,
            body.endBook,
          ]
        );
        return {
          message: `Rules applied to ${rowCount ?? 0} queued rounds. The open round is unchanged. Saved slips that no longer fit the rules will be rejected when their round starts.`,
        };
      });

      // Pick up any schedule effects immediately
      await processRoundLifecycleTick();
      return result;
    } catch (err: any) {
      if (err.statusCode) {
        return reply
          .status(err.statusCode)
          .send({ code: err.code, message: err.message, pendingSlips: err.pendingSlips });
      }
      throw err;
    }
  });

  /* Jackpotc verse setting GET */
  app.get('/api/admin/jackpot', { preHandler: requireRole(['ADMIN']) }, async () => {
    const { rows: cfgRows } = await pool.query(`SELECT * FROM game_config WHERE id = 1`);
    const cfg = cfgRows[0];

    return {
      jackpotStartVerseId: cfg.jackpot_start_verse_id,
      jackpotEndVerseId: cfg.jackpot_end_verse_id
    };
  });

  /* Jackpot verse setting PUT */
  app.put('/api/admin/jackpot', { preHandler: requireRole(['ADMIN']) }, async (req, reply) => {
    const body = jackpotUpdateSchema.parse(req.body);

    if (body.jackpotStartVerseId && body.jackpotEndVerseId) {
      if (body.jackpotStartVerseId > body.jackpotEndVerseId) {
        return reply.status(400).send({
          code: 'INVALID_WINDOW',
          message: 'Jackpot end verse must be after start verse.',
        });
      }
    }

    try {
      const _appliedToGameConfig = await withTransaction(async (tx) => {
        const { rows: _roundRows } = await tx.query(
          `UPDATE game_config
           SET jackpot_start_verse_id = $1, jackpot_end_verse_id = $2 
           WHERE id = 1`,
          [body.jackpotStartVerseId, body.jackpotEndVerseId]
        );
      });

    } catch (err: any) {
      if (err.statusCode) {
        return reply.status(err.statusCode).send({ code: err.code, message: err.message });
      }
      throw err;
    }
  });

  // 1. Search players by username
  app.get('/api/admin/users/search', { preHandler: requireRole(['ADMIN']) }, async (req) => {
      const { q } = z.object({ q: z.string().trim().min(1).max(40),}).parse(req.query);

      const escaped = q.replace(/[\\%_]/g, '\\$&');

      const { rows } = await pool.query<{
        id: string;
        username: string;
        email: string;
        status: string;
        wallet_balance: string;
      }>(
        `SELECT id, username, email, status, wallet_balance
         FROM users
         WHERE username ILIKE $1 ESCAPE '\\' AND is_bot = FALSE
         ORDER BY username ASC
         LIMIT 25`,
        [`%${escaped}%`]
      );

      return rows.map((u) => ({
        id: u.id,
        username: u.username,
        email: u.email,
        status: u.status,
        walletBalance: Number(u.wallet_balance),
      }));
    }
  );

  // 2. Grant Shekels (converted to Gerahs) to one or more selected players
  app.post('/api/admin/users/grant-shekels', { preHandler: requireRole(['ADMIN']) }, async (req) => {
      const { userIds, amountGerahs } = z
        .object({
          userIds: z.array(z.string().uuid()).min(1, 'Select at least one player.'),
          amountGerahs: z
            .number()
            .int()
            .positive('Grant amount must be at least 1 Shekel.')
            .refine((val) => val % 20 === 0, 'Grant amount must be in whole Shekels.'),
        })
        .parse(req.body);

      const uniqueIds = Array.from(new Set(userIds));

      const updatedCount = await withTransaction(async (tx) => {
        let count = 0;

        for (const userId of uniqueIds) {
          const { rows } = await tx.query<{ wallet_balance: string }>(
            `UPDATE users
             SET wallet_balance = wallet_balance + $1
             WHERE id = $2
             RETURNING wallet_balance`,
            [amountGerahs, userId]
          );

          if (!rows.length) {
            throw Object.assign(new Error(`User ${userId} not found.`), {
              statusCode: 404,
              code: 'USER_NOT_FOUND',
            });
          }

          const newBalance = Number(rows[0].wallet_balance);

          await tx.query(
            `INSERT INTO wallet_ledger (user_id, entry_type, amount, balance_after)
             VALUES ($1, 'ADMIN_ADJUSTMENT', $2, $3)`,
            [userId, amountGerahs, newBalance]
          );

          count += 1;
        }

        return count;
      });

      const shekelsGranted = amountGerahs / 20;
      return {
        message: `Granted ${shekelsGranted.toLocaleString()} Shekels to ${updatedCount} player${
          updatedCount === 1 ? '' : 's'
        }.`,
      };
    }
  );
}

async function getQueueSummary(db: PoolClient | { query: PoolClient['query'] }) {
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS queued_rounds,
            MIN(betting_opens_at) AS first_opens_at,
            MAX(betting_closes_at) AS last_closes_at,
            COALESCE(MAX(registered_count), 0)::int AS max_queued_registrations,
            (SELECT COUNT(*)::int FROM queued_slips qs JOIN rounds q ON q.id = qs.round_id
              WHERE q.status = 'QUEUED' AND qs.status = 'PENDING') AS pending_slips
     FROM rounds WHERE status = 'QUEUED'`
  );
  const row = rows[0];
  return {
    queuedRounds: row.queued_rounds as number,
    pendingSlips: row.pending_slips as number,
    maxQueuedRegistrations: row.max_queued_registrations as number,
    firstOpensAt: row.first_opens_at ? new Date(row.first_opens_at).toISOString() : null,
    lastClosesAt: row.last_closes_at ? new Date(row.last_closes_at).toISOString() : null,
  };
}

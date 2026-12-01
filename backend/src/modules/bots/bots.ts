import crypto from 'node:crypto';
import type { PoolClient } from 'pg';
import { placeBets, normalizeSegments, validateAgainstRules, type SlipSegmentInput } from '../rounds/slipRules.js';

/** Every round starts with at least this many players; house bots make up the difference. */
export const MIN_PLAYERS_PER_ROUND = 20;

/** Reserved username prefix for house bots (sign-up rejects it). */
export const BOT_USERNAME_PREFIX = 'arena_bot_';

/** Bot stakes are 1x..BOT_MAX_STAKE_MULTIPLIER x the round's per-verse minimum. */
const BOT_MAX_STAKE_MULTIPLIER = 5;
const GERAHS_PER_SHEKEL = 20;

export interface BotRoundRules {
  id: number;
  min_segment_length: number;
  max_segment_length: number;
  min_segments: number;
  max_segments: number;
  min_stake_per_verse: number;
  start_book: number;
  end_book: number;
}

/**
 * Registers house bots so the round has at least MIN_PLAYERS_PER_ROUND players. Bots sit outside
 * max_registered_players (they never take a real player's place). Reuses existing bot accounts and
 * creates new ones as needed. Returns the ids of the bots added.
 */
export async function fillRoundWithBots(tx: PoolClient, roundId: number): Promise<string[]> {
  const { rows: countRows } = await tx.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM round_registrations WHERE round_id = $1`,
    [roundId]
  );
  const needed = MIN_PLAYERS_PER_ROUND - (countRows[0]?.count ?? 0);
  if (needed <= 0) {
    await tx.query(`UPDATE rounds SET bot_count = 0 WHERE id = $1`, [roundId]);
    return [];
  }

  const { rows: existing } = await tx.query<{ id: string }>(
    `SELECT u.id FROM users u
     WHERE u.is_bot = TRUE AND u.status = 'ACTIVE'
       AND NOT EXISTS (SELECT 1 FROM round_registrations rr WHERE rr.round_id = $1 AND rr.user_id = u.id)
     ORDER BY u.username
     LIMIT $2`,
    [roundId, needed]
  );
  const botIds = existing.map((r) => r.id);

  if (botIds.length < needed) {
    const { rows: totalRows } = await tx.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM users WHERE is_bot = TRUE`
    );
    let n = (totalRows[0]?.count ?? 0) + 1;
    let attempts = 0;
    while (botIds.length < needed && attempts < 1000) {
      attempts++;
      const name = `${BOT_USERNAME_PREFIX}${String(n++).padStart(2, '0')}`;
      // No password hash, so the account can never log in
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO users (username, email, role, status, is_bot, auto_register, initial_grant, wallet_balance)
         VALUES ($1, $2, 'PLAYER', 'ACTIVE', TRUE, FALSE, 0, 0)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [name, `${name}@bots.invalid`]
      );
      if (rows.length) botIds.push(rows[0].id);
    }
  }

  for (const botId of botIds) {
    await tx.query(
      `INSERT INTO round_registrations (round_id, user_id, source) VALUES ($1, $2, 'BOT')
       ON CONFLICT DO NOTHING`,
      [roundId, botId]
    );
  }
  await tx.query(`UPDATE rounds SET bot_count = $1 WHERE id = $2`, [botIds.length, roundId]);
  return botIds;
}

function randInt(min: number, max: number): number {
  return min >= max ? min : crypto.randomInt(min, max + 1);
}

/** Random non-overlapping slip within the round's rules, verse cap and book pool, or null if none fits. */
export function buildRandomBotSlip(
  rules: BotRoundRules,
  verseCap: number,
  pool: { lo: number; hi: number }
): SlipSegmentInput[] | null {
  const poolSize = pool.hi - pool.lo + 1;
  const maxTotal = Math.min(verseCap, poolSize);

  let k = randInt(rules.min_segments, rules.max_segments);
  if (k * rules.min_segment_length > maxTotal) k = Math.floor(maxTotal / rules.min_segment_length);
  if (k < rules.min_segments) return null;

  const maxLenEach = Math.min(rules.max_segment_length, Math.floor(maxTotal / k));
  if (maxLenEach < rules.min_segment_length) return null;

  for (let attempt = 0; attempt < 20; attempt++) {
    const chosen: SlipSegmentInput[] = [];
    for (let i = 0; i < k; i++) {
      const len = randInt(rules.min_segment_length, maxLenEach);
      let placed = false;
      for (let tries = 0; tries < 50 && !placed; tries++) {
        const start = randInt(pool.lo, pool.hi - len + 1);
        const end = start + len - 1;
        if (chosen.some((c) => start <= c.endVerseId && end >= c.startVerseId)) continue;
        const minStake = len * rules.min_stake_per_verse * randInt(1, BOT_MAX_STAKE_MULTIPLIER);
        const stake = Math.ceil(minStake / GERAHS_PER_SHEKEL) * GERAHS_PER_SHEKEL; // whole Shekels
        chosen.push({ startVerseId: start, endVerseId: end, stake });
        placed = true;
      }
      if (!placed) break;
    }
    if (chosen.length === k) return chosen;
  }
  return null;
}

/**
 * Places a random slip for each bot. A bot's wallet is topped up (BOT_TOP_UP ledger entry) to cover
 * its stakes first, so the ledger stays balanced. Returns how many bots placed bets.
 */
export async function placeBotBets(
  tx: PoolClient,
  rules: BotRoundRules,
  verseCap: number,
  botIds: string[]
): Promise<number> {
  if (!botIds.length) return 0;

  const { rows: poolRows } = await tx.query<{ lo: number; hi: number }>(
    `SELECT MIN(verse_id)::int AS lo, MAX(verse_id)::int AS hi FROM kjv_verses
     WHERE book_number BETWEEN LEAST($1::int, $2::int) AND GREATEST($1::int, $2::int)`,
    [rules.start_book, rules.end_book]
  );
  const pool = poolRows[0];
  if (!pool?.lo || !pool?.hi) return 0;

  let placed = 0;
  for (const botId of botIds) {
    const raw = buildRandomBotSlip(rules, verseCap, pool);
    if (!raw) continue;
    const sorted = normalizeSegments(raw);
    validateAgainstRules(sorted, { ...rules, max_verses_per_player: verseCap });
    const total = sorted.reduce((acc, s) => acc + s.stake, 0);

    const { rows: userRows } = await tx.query<{ wallet_balance: number }>(
      `SELECT wallet_balance FROM users WHERE id = $1 AND is_bot = TRUE FOR UPDATE`,
      [botId]
    );
    if (!userRows.length) continue;
    let balance = Number(userRows[0].wallet_balance);

    if (balance < total) {
      const topUp = total - balance;
      balance = total;
      await tx.query(`UPDATE users SET wallet_balance = $1 WHERE id = $2`, [balance, botId]);
      await tx.query(
        `INSERT INTO wallet_ledger (user_id, round_id, entry_type, amount, balance_after)
         VALUES ($1, $2, 'BOT_TOP_UP', $3, $4)`,
        [botId, rules.id, topUp, balance]
      );
    }

    await placeBets(tx, { roundId: rules.id, userId: botId, sorted, startingBalance: balance });
    placed++;
  }
  return placed;
}

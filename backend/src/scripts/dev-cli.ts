import crypto from 'node:crypto';
import { hash } from '@node-rs/argon2';
import { env } from '../config/env.js';
import { KJV_TOTAL_VERSES } from '../config/time.js';
import { pool, withTransaction } from '../db/pool.js';
import { settleRound } from '../modules/settlement/engine.js';
import { activateDueRound, cancelMissedRounds, fillRoundQueue } from '../jobs/scheduler.js';

if (env.NODE_ENV === 'production') {
  console.error('ABORT: dev-cli.ts cannot be executed when NODE_ENV=production.');
  process.exit(1);
}

interface RoundRow {
  id: number;
  round_date: Date;
  status: 'QUEUED' | 'BETTING_OPEN' | 'SETTLING' | 'COMPLETED' | 'CANCELLED';
  registered_count: number;
  max_verses_per_player: number | null;
  total_pot: number;
  betting_opens_at: Date;
  betting_closes_at: Date;
}

const ROUND_COLS = `id, round_date, status, registered_count, max_verses_per_player,
  total_pot, betting_opens_at, betting_closes_at`;

async function getOpenRound(): Promise<RoundRow | null> {
  const { rows } = await pool.query<RoundRow>(
    `SELECT ${ROUND_COLS} FROM rounds
     WHERE status IN ('BETTING_OPEN', 'SETTLING')
     ORDER BY betting_opens_at DESC LIMIT 1`
  );
  return rows[0] ?? null;
}

async function getNextQueuedRound(): Promise<RoundRow | null> {
  const { rows } = await pool.query<RoundRow>(
    `SELECT ${ROUND_COLS} FROM rounds WHERE status = 'QUEUED' ORDER BY betting_opens_at ASC LIMIT 1`
  );
  return rows[0] ?? null;
}

/** Ends the open round now (shrinking its window) and settles it. */
async function closeAndSettle(round: RoundRow) {
  await pool.query(
    `UPDATE rounds SET betting_closes_at = LEAST(betting_closes_at, NOW()) WHERE id = $1`,
    [round.id]
  );
  console.log(`Settling Round #${round.id}...`);
  await settleRound(round.id);

  const { rows: summary } = await pool.query(
    `SELECT outcome, COUNT(*)::int AS count, COALESCE(SUM(stake), 0) AS total_stake, COALESCE(SUM(payout), 0) AS total_payout
     FROM bets WHERE round_id = $1 GROUP BY outcome ORDER BY outcome`,
    [round.id]
  );

  console.log(`\n=== Round #${round.id} Settlement Summary ===`);
  if (!summary.length) {
    console.log('No bets were placed in this round.');
  } else {
    console.table(summary);
  }
}

// 1. status: Print current round, bet telemetry and queue summary
async function cmdStatus() {
  const round = await getOpenRound();
  const { rows: queueRows } = await pool.query(
    `SELECT COUNT(*)::int AS queued, MIN(betting_opens_at) AS first_opens, MAX(betting_closes_at) AS last_closes,
            (SELECT COUNT(*)::int FROM queued_slips qs JOIN rounds q ON q.id = qs.round_id
              WHERE q.status = 'QUEUED' AND qs.status = 'PENDING') AS pending_slips
     FROM rounds WHERE status = 'QUEUED'`
  );
  const q = queueRows[0];

  if (!round) {
    console.log('No open round. Run `npm run cli -- start-next` to start the next queued round now.');
  } else {
    const { rows: betStats } = await pool.query(
      `SELECT COUNT(*)::int AS bet_count, COUNT(DISTINCT user_id)::int AS active_bettors
       FROM bets WHERE round_id = $1`,
      [round.id]
    );

    console.log('\n=== Open Round Status ===');
    console.log(`Round ID:          #${round.id} (${new Date(round.round_date).toISOString().slice(0, 10)})`);
    console.log(`Phase:             ${round.status}`);
    console.log(`Window:            ${round.betting_opens_at.toISOString()} -> ${round.betting_closes_at.toISOString()}`);
    console.log(`Registered (M):    ${round.registered_count}`);
    console.log(`Max Verses/Player: ${round.max_verses_per_player ?? 'Unset'}`);
    console.log(`Active Bettors:    ${betStats[0].active_bettors}`);
    console.log(`Total Segments:    ${betStats[0].bet_count}`);
    console.log(`Total Pot:         ${round.total_pot.toLocaleString()} Gerahs`);
  }

  console.log('\n=== Queue ===');
  console.log(`Queued rounds:     ${q.queued}`);
  if (q.queued > 0) {
    console.log(`Spans:             ${new Date(q.first_opens).toISOString()} -> ${new Date(q.last_closes).toISOString()}`);
  }
  console.log(`Pending slips:     ${q.pending_slips}\n`);
}

// 2. start-next: End + settle the open round now (if any), then start the next queued round now
async function cmdStartNext() {
  const open = await getOpenRound();
  if (open) await closeAndSettle(open);

  // Like the scheduler: drop queued rounds whose window already passed (e.g. after downtime)
  await cancelMissedRounds();
  await withTransaction((tx) => fillRoundQueue(tx));
  const next = await getNextQueuedRound();
  if (!next) throw new Error('No queued round found.');

  // Pull the next round's start back to now (the gap before it is free once the open round is closed)
  await pool.query(`UPDATE rounds SET betting_opens_at = NOW() WHERE id = $1`, [next.id]);
  await activateDueRound();
  await withTransaction((tx) => fillRoundQueue(tx));

  const started = await getOpenRound();
  console.log(
    started
      ? `Round #${started.id} is now BETTING_OPEN (M=${started.registered_count}, maxVersesPerPlayer=${started.max_verses_per_player}).`
      : 'Next round could not be started; check backend logs.'
  );
}

// 3. settle: End the open round now and settle it. The next queued round starts on schedule.
async function cmdSettle() {
  const round = await getOpenRound();
  if (!round) throw new Error('No open round to settle.');
  await closeAndSettle(round);

  const next = await getNextQueuedRound();
  if (next) {
    console.log(
      `Next round #${next.id} starts at ${next.betting_opens_at.toISOString()}. Run \`start-next\` to start it now.\n`
    );
  }
}

// 4. seed-bots [count]: Ensure active bot players exist (and register them in the open round)
async function cmdSeedBots(count = 5) {
  const defaultHash = await hash('BotPassword123!');
  const round = await getOpenRound();

  const botIds: string[] = [];

  await withTransaction(async (tx) => {
    for (let i = 1; i <= count; i++) {
      const username = `bot_player_${i}`;
      const email = `bot${i}@kjv-arena.local`;

      const { rows } = await tx.query(
        `INSERT INTO users (username, email, password_hash, role, status, wallet_balance)
         VALUES ($1, $2, $3, 'PLAYER', 'ACTIVE', 20000)
         ON CONFLICT (username) DO UPDATE SET status = 'ACTIVE'
         RETURNING id, wallet_balance`,
        [username, email, defaultHash]
      );

      const bot = rows[0];
      botIds.push(bot.id);

      // Top up bot if balance dropped below 1000 Gerahs (50 shekels) during repeated testing
      if (bot.wallet_balance < 1000) {
        const topUp = 20000 - bot.wallet_balance;
        await tx.query(`UPDATE users SET wallet_balance = 20000 WHERE id = $1`, [bot.id]);
        await tx.query(
          `INSERT INTO wallet_ledger (user_id, entry_type, amount, balance_after)
           VALUES ($1, 'ADMIN_ADJUSTMENT', $2, 20000)`,
          [bot.id, topUp]
        );
      }

      if (round && round.status === 'BETTING_OPEN') {
        const regRes = await tx.query(
          `INSERT INTO round_registrations (round_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [round.id, bot.id]
        );
        if (regRes.rowCount && regRes.rowCount > 0) {
          await tx.query(`UPDATE rounds SET registered_count = registered_count + 1 WHERE id = $1`, [round.id]);
        }
      }
    }
  });

  console.log(
    `Ensured ${count} active bot players (bot_player_1 .. bot_player_${count})` +
      (round?.status === 'BETTING_OPEN' ? ` and registered them for Round #${round.id}.` : '.')
  );
  return botIds;
}

// 5. sim-bets [--collide]: Submit randomized valid bet slips for bot players in BETTING_OPEN round
async function cmdSimBets(forceCollision: boolean) {
  const round = await getOpenRound();
  if (!round || round.status !== 'BETTING_OPEN') {
    throw new Error('Round must be in BETTING_OPEN before simulating bets. Run `start-next` first.');
  }

  const botIds = await cmdSeedBots(5);

  // Check if there is an existing human bet we can deliberately collide with when --collide is passed
  const { rows: existingBets } = await pool.query<{ start_verse_id: number; end_verse_id: number }>(
    `SELECT start_verse_id, end_verse_id FROM bets WHERE round_id = $1 LIMIT 1`,
    [round.id]
  );

  let collisionInjected = false;

  for (let bIdx = 0; bIdx < botIds.length; bIdx++) {
    const botId = botIds[bIdx];

    await withTransaction(async (tx) => {
      // Ensure bot is registered even if the round started before seed-bots
      const regIns = await tx.query(
        `INSERT INTO round_registrations (round_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [round.id, botId]
      );
      if (regIns.rowCount && regIns.rowCount > 0) {
        await tx.query(`UPDATE rounds SET registered_count = registered_count + 1 WHERE id = $1`, [round.id]);
      }

      const { rows: regRows } = await tx.query(
        `SELECT submission_count FROM round_registrations WHERE round_id = $1 AND user_id = $2 FOR UPDATE`,
        [round.id, botId]
      );
      if (regRows[0].submission_count > 0) return; // Bot already bet this round

      const { rows: uRows } = await tx.query(
        `SELECT wallet_balance FROM users WHERE id = $1 FOR UPDATE`,
        [botId]
      );
      let balance = BigInt(uRows[0].wallet_balance);
      const maxVerses = round.max_verses_per_player ?? 500;

      // Build 1–3 non-overlapping segments within maxVerses
      const segCount = crypto.randomInt(1, 4);
      const segments: Array<{ start: number; end: number; stake: number }> = [];
      let versesUsed = 0;

      for (let s = 0; s < segCount; s++) {
        const remainingBudget = maxVerses - versesUsed;
        if (remainingBudget < 3) break;

        const len = crypto.randomInt(3, Math.min(35, remainingBudget) + 1);
        let start: number;
        let end: number;

        // If --collide is requested, make the first bot overlap an existing bet (or Genesis 1:1-5)
        if (forceCollision && !collisionInjected) {
          const targetVerse = existingBets[0]?.start_verse_id ?? 1;
          start = Math.max(1, Math.min(KJV_TOTAL_VERSES - len + 1, targetVerse));
          end = start + len - 1;
          collisionInjected = true;
        } else {
          start = crypto.randomInt(1, KJV_TOTAL_VERSES - len + 1);
          end = start + len - 1;
        }

        // Skip if self-overlapping
        if (segments.some((existing) => start <= existing.end && end >= existing.start)) {
          continue;
        }

        const stake = crypto.randomInt(15, 85);
        if (BigInt(stake) > balance) break;

        segments.push({ start, end, stake });
        versesUsed += len;
        balance -= BigInt(stake);
      }

      if (!segments.length) return;

      let potAdded = 0n;
      for (const seg of segments) {
        potAdded += BigInt(seg.stake);
        const { rows: betRow } = await tx.query(
          `INSERT INTO bets (round_id, user_id, start_verse_id, end_verse_id, stake)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [round.id, botId, seg.start, seg.end, seg.stake]
        );
        await tx.query(
          `INSERT INTO wallet_ledger (user_id, round_id, bet_id, entry_type, amount, balance_after)
           VALUES ($1, $2, $3, 'SLIP_STAKE', $4, $5)`,
          [botId, round.id, betRow[0].id, -seg.stake, Number(balance)]
        );
      }

      await tx.query(`UPDATE users SET wallet_balance = $1 WHERE id = $2`, [Number(balance), botId]);
      await tx.query(`UPDATE rounds SET total_pot = total_pot + $1 WHERE id = $2`, [Number(potAdded), round.id]);
      await tx.query(
        `UPDATE round_registrations SET submission_count = 1, last_submitted_at = NOW()
         WHERE round_id = $1 AND user_id = $2`,
        [round.id, botId]
      );
    });
  }

  console.log(
    `Simulated bot bet slips for Round #${round.id}` +
      (forceCollision ? ' (including an intentional verse collision!).' : '.')
  );
  await cmdStatus();
}

async function main() {
  const [, , command, arg] = process.argv;

  try {
    switch (command) {
      case 'status':
        await cmdStatus();
        break;
      case 'start-next':
        await cmdStartNext();
        break;
      case 'settle':
        await cmdSettle();
        break;
      case 'seed-bots':
        await cmdSeedBots(arg ? parseInt(arg, 10) : 5);
        break;
      case 'sim-bets':
        await cmdSimBets(arg === '--collide');
        break;
      case 'fill-queue': {
        const created = await withTransaction((tx) => fillRoundQueue(tx));
        console.log(`Created ${created} queued round(s).`);
        break;
      }
      default:
        console.log(`
JSTW — Dev CLI

Usage: npm run cli -- <command>

Commands:
  status                 Show open round (M, verse cap, pot) and the queue
  seed-bots [N]          Create/top-up N active bot players (default 5) and register them in the open round
  start-next             End + settle the open round now, then start the next queued round now
  sim-bets [--collide]   Place random valid bet slips for bots (--collide overlaps an active bet)
  settle                 End the open round now and settle it (next round starts on schedule)
  fill-queue             Top the queue up to the 48h horizon
        `);
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('CLI Error:', err.message);
  process.exit(1);
});
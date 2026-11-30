import { withTransaction } from '../../db/pool.js';
import type { PoolClient } from 'pg';
import { ELIGIBLE_USER_SQL } from '../rounds/slipRules.js';

export interface JackpotAwardResult {
  awardedGerahs: bigint;
  remainingJackpotGerahs: bigint;
  winnerNewBalanceGerahs: bigint;
}

export interface RawBet {
  id: string;
  user_id: string;
  start_verse_id: number;
  end_verse_id: number;
  verse_length: number;
  stake: number;
  is_bot?: boolean;
}


/**
 * Fills a round's registrations at the moment it starts, up to max_registered_players.
 * Fill order (earliest request first within each tier):
 *   (a) PRIORITY rows — players turned away from the previous full round (already inserted)
 *   (b) SLIP — players who saved a queued slip for this round
 *   (c) AUTO — users with auto_register = TRUE who can afford the smallest legal slip
 * Returns how many players each of tiers (b) and (c) added.
 */
export async function registerPlayersAtRoundStart(
  tx: PoolClient,
  round: {
    id: number;
    maxRegisteredPlayers: number | null;
    minStakePerVerse: number;
    minSegmentLength: number;
    minSegments: number;
  }
): Promise<{ slipRegistered: number; autoRegistered: number }> {
  const remainingSlots = async (): Promise<number | null> => {
    if (round.maxRegisteredPlayers === null) return null;
    const { rows } = await tx.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM round_registrations WHERE round_id = $1`,
      [round.id]
    );
    return Math.max(0, round.maxRegisteredPlayers - (rows[0]?.count ?? 0));
  };

  // (b) Players with a pending queued slip
  let slots = await remainingSlots();
  let slipRegistered = 0;
  if (slots === null || slots > 0) {
    const { rowCount } = await tx.query(
      `INSERT INTO round_registrations (round_id, user_id, source)
       SELECT $1, qs.user_id, 'SLIP'
       FROM queued_slips qs
       JOIN users u ON u.id = qs.user_id
       WHERE qs.round_id = $1
         AND qs.status = 'PENDING'
         AND ${ELIGIBLE_USER_SQL}
         AND NOT EXISTS (
           SELECT 1 FROM round_registrations rr WHERE rr.round_id = $1 AND rr.user_id = qs.user_id
         )
       ORDER BY qs.created_at ASC
       LIMIT $2
       ON CONFLICT (round_id, user_id) DO NOTHING`,
      [round.id, slots]
    );
    slipRegistered = rowCount ?? 0;
  }

  // (c) Auto-register opt-ins who can afford the smallest legal slip
  slots = await remainingSlots();
  let autoRegistered = 0;
  if (slots === null || slots > 0) {
    const minRequiredBalance = round.minStakePerVerse * round.minSegmentLength * round.minSegments;
    const { rowCount } = await tx.query(
      `INSERT INTO round_registrations (round_id, user_id, source)
       SELECT $1, u.id, 'AUTO'
       FROM users u
       WHERE u.auto_register = TRUE
         AND ${ELIGIBLE_USER_SQL}
         AND u.wallet_balance >= $2
         AND NOT EXISTS (
           SELECT 1 FROM round_registrations rr WHERE rr.round_id = $1 AND rr.user_id = u.id
         )
       ORDER BY u.created_at ASC
       LIMIT $3
       ON CONFLICT (round_id, user_id) DO NOTHING`,
      [round.id, minRequiredBalance, slots]
    );
    autoRegistered = rowCount ?? 0;
  }

  return { slipRegistered, autoRegistered };
}

/**
 * Deducts the running jackpot (or a specific Gerah amount) from game_config,
 * records the negative debit in jackpot_ledger, and credits the winning user.
 */
export async function awardJackpot(
  tx: PoolClient,
  params: {
    userId: string;
    roundId?: number | null;
    betId?: string | null;
    /** Optional partial payout in Gerahs; defaults to 100% of current jackpot_balance */
    amountGerahs?: bigint;
  }
): Promise<JackpotAwardResult | null> {
  const { userId, roundId = null, betId = null, amountGerahs } = params;

  // 1. Lock the singleton config row to prevent concurrent jackpot race conditions
  const { rows: cfgRows } = await tx.query<{ jackpot_balance: string }>(
    `SELECT jackpot_balance FROM game_config WHERE id = 1 FOR UPDATE`
  );
  const currentJackpot = BigInt(cfgRows[0]?.jackpot_balance ?? 0);

  if (currentJackpot <= 0n) {
    return null;
  }

  const payout = amountGerahs !== undefined ? amountGerahs : currentJackpot;
  if (payout <= 0n || payout > currentJackpot) {
    throw new Error(`Invalid jackpot payout (${payout}) against balance (${currentJackpot}).`);
  }

  // 2. Subtract the payout from game_config.jackpot_balance
  const { rows: updatedCfg } = await tx.query<{ jackpot_balance: string }>(
    `UPDATE game_config
     SET jackpot_balance = jackpot_balance - $1, updated_at = NOW()
     WHERE id = 1 RETURNING jackpot_balance`,
    [payout.toString()]
  );
  const remainingJackpot = BigInt(updatedCfg[0].jackpot_balance);

  // 3. Record the negative deduction in jackpot_ledger
  await tx.query(
    `INSERT INTO jackpot_ledger (round_id, user_id, entry_type, amount, balance_after)
     VALUES ($1, $2, 'JACKPOT_PAYOUT', $3, $4)`,
    [roundId, userId, (-payout).toString(), remainingJackpot.toString()]
  );

  // 4. Credit the winner's wallet and record the matching entry in wallet_ledger
  const { rows: updatedUser } = await tx.query<{ wallet_balance: string }>(
    `UPDATE users
     SET wallet_balance = wallet_balance + $1
     WHERE id = $2
     RETURNING wallet_balance`,
    [payout.toString(), userId]
  );
  if (!updatedUser.length) {
    throw new Error(`Jackpot winner user ${userId} not found.`);
  }
  const winnerNewBalance = BigInt(updatedUser[0].wallet_balance);

  await tx.query(
    `INSERT INTO wallet_ledger (user_id, round_id, bet_id, entry_type, amount, balance_after)
     VALUES ($1, $2, $3, 'JACKPOT_WINNING', $4, $5)`,
    [userId, roundId, betId, payout.toString(), winnerNewBalance.toString()]
  );

  return {
    awardedGerahs: payout,
    remainingJackpotGerahs: remainingJackpot,
    winnerNewBalanceGerahs: winnerNewBalance,
  };
}

/**
 * 
 * @param tx PoolClient
 * @param params userId: current user, betId: id of the segment for which to compute a score
 * @returns A numeric Streak Score
 */
export async function computeStreakScore(
  tx: PoolClient,
  params: {
    userId: string;
    betId?: string | null;
  }
): Promise<number | null> {
  const { rows: betsHistory } = await tx.query<RawBet>(
    `SELECT id, user_id, start_verse_id, end_verse_id
      FROM bets WHERE user_id = $1 AND outcome = 'WON'
      ORDER BY start_verse_id ASC, end_verse_id DESC`,
    [params.userId]
  );

  const { rows: thisBetRows } = await tx.query<RawBet>(
    `SELECT id, user_id, start_verse_id, end_verse_id
      FROM bets WHERE id = $1 AND user_id = $2`,
    [params.betId, params.userId]
  );

  const thisBet = thisBetRows[0];

  let streakScoreNum = 0;
  let streakScoreDenom = (thisBet.end_verse_id + 1) - thisBet.start_verse_id;

  for (let i = thisBet.start_verse_id; i < thisBet.end_verse_id; i++ ) {
    const matchingBets = betsHistory.filter((bet) => bet.start_verse_id <= i && bet.end_verse_id >= i);
    streakScoreNum += matchingBets.length + 1;
  }

  return streakScoreNum / streakScoreDenom;
}


export async function settleRound(roundId: number) {
  await withTransaction(async (tx) => {
    const { rows: roundRows } = await tx.query(
      `SELECT id, status FROM rounds WHERE id = $1 FOR UPDATE`,
      [roundId]
    );
    if (!roundRows.length || roundRows[0].status === 'COMPLETED') return;

    await tx.query(`UPDATE rounds SET status = 'SETTLING' WHERE id = $1`, [roundId]);

    const { rows: bets } = await tx.query<RawBet>(
      `SELECT b.id, b.user_id, b.start_verse_id, b.end_verse_id, b.verse_length, b.stake, u.is_bot
       FROM bets b JOIN users u ON u.id = b.user_id
       WHERE b.round_id = $1
       ORDER BY b.start_verse_id ASC, b.end_verse_id DESC`,
      [roundId]
    );

    if (bets.length === 0) {
      await tx.query(`UPDATE rounds SET status = 'COMPLETED' WHERE id = $1`, [roundId]);
      return;
    }

    // Phase A: O(N log N) Sweep-Line Collision Detection
    const collidedIds = new Set<string>();
    let maxEnd = -1;
    let maxEndBetId = '';

    for (const bet of bets) {
      if (bet.start_verse_id <= maxEnd) {
        collidedIds.add(bet.id);
        collidedIds.add(maxEndBetId);
      }
      if (bet.end_verse_id > maxEnd) {
        maxEnd = bet.end_verse_id;
        maxEndBetId = bet.id;
      }
    }

    const winners = bets.filter((b) => !collidedIds.has(b.id));

    /* Jackpot checking and Payout */
    const { rows: jackpotVerseIds } = await tx.query(`SELECT jackpot_start_verse_id, jackpot_end_verse_id FROM game_config WHERE id = 1`);
    const jackpotStartId = Number(jackpotVerseIds[0]?.jackpot_start_verse_id ?? -1);
    const jackpotEndId = Number(jackpotVerseIds[0]?.jackpot_end_verse_id ?? -1);
    
    // House bots can't win the jackpot (their surplus winnings flow into it)
    for (const winner of winners) {
      if (
        !winner.is_bot &&
        winner.start_verse_id <= jackpotEndId && 
        winner.start_verse_id >= jackpotStartId &&
        winner.end_verse_id >= jackpotStartId &&
        winner.end_verse_id <= jackpotEndId
      ) {
        // Jackpot won by this player
        await awardJackpot(tx, {
          userId: winner.user_id,
          roundId,
          betId: winner.id
        });
      }
    }

    // Zero-Winner Branch: Refund all stakes
    if (winners.length === 0) {
      for (const bet of bets) {
        await tx.query(`UPDATE bets SET outcome = 'REFUNDED', payout = $1 WHERE id = $2`, [bet.stake, bet.id]);
        const { rows: uRows } = await tx.query(
          `UPDATE users SET wallet_balance = wallet_balance + $1 WHERE id = $2 RETURNING wallet_balance`,
          [bet.stake, bet.user_id]
        );
        await tx.query(
          `INSERT INTO wallet_ledger (user_id, round_id, bet_id, entry_type, amount, balance_after)
           VALUES ($1, $2, $3, 'ROUND_NO_WINNER_REFUND', $4, $5)`,
          [bet.user_id, roundId, bet.id, bet.stake, uRows[0].wallet_balance]
        );
      }
      await tx.query(`UPDATE rounds SET status = 'COMPLETED' WHERE id = $1`, [roundId]);
      return;
    }

    // Mark collided bets
    if (collidedIds.size > 0) {
      await tx.query(
        `UPDATE bets SET outcome = 'COLLIDED', payout = 0 WHERE id = ANY($1::uuid[])`,
        [[...collidedIds]]
      );
    }

    // Phase B: Pluggable Formula v1 with Largest Remainder Integer Distribution
    // W_i = ( (B_i * L_i * (ln(S_i) + 1)) / sum(B_j * L_j * (ln(S_j) + 1)) ) * totalPot
    const totalPot = bets.reduce((acc, b) => acc + b.stake, 0);

    const weighted: {bet: RawBet, weight: number}[] = [];

    for (const w of winners) {
      const streakScore = await computeStreakScore(tx, { userId: w.user_id, betId: w.id });
      weighted.push({bet: w, weight: w.stake * w.verse_length * (Math.log(streakScore ?? 1) + 1)})
    }
    
    const totalWeight = weighted.reduce((acc, item) => acc + item.weight, 0);

    const allocations = weighted.map((item) => {
      const numerator = totalPot * item.weight;
      const maxPayout = numerator / totalWeight;
      const floorPayout = Math.floor(numerator / totalWeight);
      const remainder = maxPayout - floorPayout;
      return { bet: item.bet, payout: floorPayout, remainder };
    });

    // Compute proportional Gerah payouts (floored)
    const totalPaidOut = allocations.reduce((acc, alloc) => acc + alloc.payout, 0);

    // Route fractional Gerah remainder into the running Jackpot
    const remainderGerahs = totalPot - totalPaidOut;
    if (remainderGerahs > 0) {
      const { rows: jpRows } = await tx.query(
        `UPDATE game_config
          SET jackpot_balance = jackpot_balance + $1, updated_at = NOW()
          WHERE id = 1
          RETURNING jackpot_balance`,
        [Number(remainderGerahs)]
      );

      await tx.query(
        `INSERT INTO jackpot_ledger (round_id, entry_type, amount, balance_after)
          VALUES ($1, 'ROUND_DUST', $2, $3)`,
        [roundId, Number(remainderGerahs), Number(jpRows[0].jackpot_balance)]
      );
    }
    
    // House bots keep winnings only up to their total stake in this round (collided segments included);
    // anything beyond that goes to the running jackpot.
    const botStakeToRecover = new Map<string, number>();
    for (const b of bets) {
      if (b.is_bot) botStakeToRecover.set(b.user_id, (botStakeToRecover.get(b.user_id) ?? 0) + Number(b.stake));
    }

    const creditWallet = async (bet: RawBet, amount: number) => {
      if (amount <= 0) return;
      const { rows: uRows } = await tx.query(
        `UPDATE users SET wallet_balance = wallet_balance + $1 WHERE id = $2 RETURNING wallet_balance`,
        [amount, bet.user_id]
      );
      await tx.query(
        `INSERT INTO wallet_ledger (user_id, round_id, bet_id, entry_type, amount, balance_after)
         VALUES ($1, $2, $3, 'ROUND_WINNING', $4, $5)`,
        [bet.user_id, roundId, bet.id, amount, uRows[0].wallet_balance]
      );
    };

    // distribute payouts to winners
    for (const alloc of allocations) {
      const payoutNum = Number(alloc.payout);
      await tx.query(`UPDATE bets SET outcome = 'WON', payout = $1 WHERE id = $2`, [payoutNum, alloc.bet.id]);

      if (!alloc.bet.is_bot) {
        await creditWallet(alloc.bet, payoutNum);
        continue;
      }

      const remaining = botStakeToRecover.get(alloc.bet.user_id) ?? 0;
      const toWallet = Math.min(payoutNum, remaining);
      const surplus = payoutNum - toWallet;
      botStakeToRecover.set(alloc.bet.user_id, remaining - toWallet);

      await creditWallet(alloc.bet, toWallet);
      if (surplus > 0) {
        const { rows: jpRows } = await tx.query(
          `UPDATE game_config SET jackpot_balance = jackpot_balance + $1, updated_at = NOW()
           WHERE id = 1 RETURNING jackpot_balance`,
          [surplus]
        );
        await tx.query(
          `INSERT INTO jackpot_ledger (round_id, user_id, entry_type, amount, balance_after)
           VALUES ($1, $2, 'BOT_WINNINGS', $3, $4)`,
          [roundId, alloc.bet.user_id, surplus, Number(jpRows[0].jackpot_balance)]
        );
      }
    }

    await tx.query(`UPDATE rounds SET status = 'COMPLETED' WHERE id = $1`, [roundId]);
  });
}
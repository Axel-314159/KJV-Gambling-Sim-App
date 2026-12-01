export type UserRole = 'PLAYER' | 'MODERATOR' | 'ADMIN';
export type UserStatus = 'PENDING_APPROVAL' | 'AWAITING_PASSWORD' | 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED';
export type RoundStatus = 'QUEUED' | 'BETTING_OPEN' | 'SETTLING' | 'COMPLETED' | 'CANCELLED';
export type QueuedSlipStatus = 'PENDING' | 'ACTIVATED' | 'REJECTED';
export type RegistrationSource = 'MANUAL' | 'PRIORITY' | 'AUTO' | 'SLIP';

export interface UserProfile {
  id: string;
  username: string;
  email: string;
  role: UserRole;
  status: UserStatus;
  suspendedUntil: string | null;
  walletBalance: number; // In Shekels
  createdAt: string;
  autoRegister: boolean;
}

/** Rules snapshotted onto every round (current or queued). */
export interface RoundRules {
  minSegmentLength: number;
  maxSegmentLength: number;
  minSegments: number;
  maxSegments: number;
  maxRegisteredPlayers: number | null;
  minStakePerVerse: number;
  startBook: number | null;
  endBook: number | null;
}

export interface ActiveRoundState {
  serverTimeUtc: string;
  jackpotBalance: number;
  round: RoundRules & {
    id: number;
    roundDate: string;
    status: RoundStatus;
    bettingOpensAt: string;
    bettingClosesAt: string;
    /** All players incl. house bots (the M in the verse budget). */
    registeredCount: number;
    /** House bots added at round start to reach 20 players; they don't count against the limit. */
    botCount: number;
    maxVersesPerPlayer: number | null;
    totalPot: number;
    isFull: boolean;
  };
  playerState: {
    isRegistered: boolean;
    registrationSource: RegistrationSource | null;
    submissionCount: 0 | 1 | 2;
    activeBets: BetSegment[];
    /** Outcome of the player's saved queued slip for this round, if they had one. */
    queuedSlipStatus: QueuedSlipStatus | null;
    queuedSlipRejectReason: string | null;
  };
  nextRound: {
    id: number;
    bettingOpensAt: string;
    registeredCount: number;
    maxRegisteredPlayers: number | null;
    hasPriority: boolean;
  } | null;
}

export interface QueuedRoundSummary extends RoundRules {
  id: number;
  roundDate: string;
  status: 'QUEUED';
  bettingOpensAt: string;
  bettingClosesAt: string;
  registeredCount: number;
  hasPriority: boolean;
  slip: {
    status: QueuedSlipStatus;
    rejectReason: string | null;
    segmentCount: number;
    totalStake: number;
    totalVerses: number;
    updatedAt: string;
  } | null;
}

export interface RoundQueueResponse {
  serverTimeUtc: string;
  rounds: QueuedRoundSummary[];
}

export interface QueuedSlipResponse {
  roundId: number;
  status: QueuedSlipStatus | null;
  rejectReason: string | null;
  updatedAt: string | null;
  segments: BetSegment[];
}

export interface SaveSlipResponse {
  message: string;
  warnings: string[];
}

export interface AdminGameConfigResponse {
  defaultConfig: {
    roundsPerDay: number;
    scheduleAnchorTime: string;
    roundLengthMinutes: number;
    minSegmentLength: number;
    maxSegmentLength: number;
    minSegments: number;
    maxSegments: number;
    maxRegisteredPlayers: number | null;
    minStakePerVerse: number;
    startBook: number;
    endBook: number;
  };
  activeRound: {
    id: number;
    roundDate: string;
    status: RoundStatus;
    registeredCount: number;
    maxVersesPerPlayer: number | null;
    bettingOpensAt: string;
    bettingClosesAt: string;
    minSegmentLength: number;
    maxSegmentLength: number;
    minSegments: number;
    maxSegments: number;
    maxRegisteredPlayers: number | null;
    minStakePerVerse: number;
    startBook: number;
    endBook: number;
  } | null;
  queueSummary: {
    queuedRounds: number;
    pendingSlips: number;
    maxQueuedRegistrations: number;
    firstOpensAt: string | null;
    lastClosesAt: string | null;
  };
}

export interface AdminJackpotConfigResponse {
  jackpotStartVerseId: number;
  jackpotEndVerseId: number;
}

export interface KjvVerse {
  verseId: number; // 1..31102
  testament: 'OLD' | 'NEW';
  bookNumber: number;
  bookName: string;
  chapter: number;
  verse: number;
  text: string;
}

export interface BetSegment {
  id?: string;
  startVerseId: number;
  endVerseId: number;
  startLabel?: string; // e.g., "Genesis 1:1"
  endLabel?: string;   // e.g., "Genesis 1:5"
  verseLength: number;
  stake: number;
  outcome?: 'PENDING' | 'WON' | 'COLLIDED' | 'REFUNDED';
  payout?: number;
}

export interface AutoSelectRequest {
  testament?: 'OLD' | 'NEW';
  bookNumbers?: number[];
  customRange?: [number, number];
  segmentCount: number; // 1..5
  totalLength: number;
  roundId?: number;
}

export interface LedgerEntry {
  id: number;
  roundId: number | null;
  entryType: string;
  amount: number;
  balanceAfter: number;
  createdAt: string;
  verseRange: string | null;
  verseCount: number | null;
}

export interface WeeklyStatsResponse {
  weekStartDate: string;
  weekEndDate: string;
  totalRoundsSettled: number;
  totalGerahsWagered: number;
  mostContestedBooks: { bookName: string; collisionCount: number }[];
  topWinners: { username: string; netGerahsWon: number; survivingSegments: number }[];
}

export interface KjvBookMeta {
  bookNumber: number;
  bookName: string;
  testament: 'OLD' | 'NEW';
  chapterCount: number;
  startVerseId: number;
  endVerseId: number;
}

export interface PlayerDataResponse {
  ledgerData: { date: string; walletBalance: number }[];
}

export interface SegmentReuseScore {
  startVerseId: number;
  endVerseId: number;
  startLabel?: string; // e.g., "Genesis 1:1"
  endLabel?: string;   // e.g., "Genesis 1:5"
  score: number;
}

export interface RandomSectionRequest {
  fullTextPct: number;
  marginPct: number;
}

export interface KjvSection {
  startBook: number;
  endBook: number;
  pctOfText: number;
}
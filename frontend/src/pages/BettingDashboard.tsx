import { useState, useEffect, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Trash2, CheckCircle2, Lock, AlertTriangle, Clock, Star } from 'lucide-react';
import { apiFetch, ApiError } from '../lib/api';
import type {
  ActiveRoundState,
  BetSegment,
  KjvVerse,
  KjvBookMeta,
  UserProfile,
  AutoSelectRequest,
  RoundQueueResponse,
  QueuedSlipResponse,
  SaveSlipResponse,
} from '../types/api';
import { useServerCountdown } from '../hooks/useServerClock';
import { KjvExplorer } from '../components/KjvExplorer';
import { RoundQueuePicker } from '../components/RoundQueuePicker';
import { GERAHS_PER_SHEKEL, formatCurrency, toGerahs } from '../lib/currency';
import { getBookRangeSummary } from '../lib/kjvBooks';

/** Upper bound of the per-player verse budget; the real cap is fixed when a round starts. */
const MAX_POSSIBLE_VERSE_BUDGET = 500;

const REJECT_REASON_LABELS: Record<string, string> = {
  ROUND_FULL: 'the round was full',
  INSUFFICIENT_FUNDS: 'your balance did not cover the stakes',
  VERSE_CAP_EXCEEDED: "it exceeded the round's verse budget",
  ADMIN_BET_LIMIT: 'it exceeded your bet limit',
  ACCOUNT_INACTIVE: 'your account was not active',
  INVALID_SEGMENT_COUNT: 'the segment count no longer fit the rules',
  INVALID_LENGTH: 'a segment length no longer fit the rules',
  STAKE_BELOW_MINIMUM: 'a stake was below the minimum',
  ROUND_MISSED: 'the round was cancelled',
  ACTIVATION_ERROR: 'of a server error',
};

const timeFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' });

function rejectLabel(code: string | null) {
  return code ? REJECT_REASON_LABELS[code] ?? code : 'of an unknown reason';
}

export function BettingDashboard({ user }: { user: UserProfile }) {
  const queryClient = useQueryClient();
  const [draftSegments, setDraftSegmentsRaw] = useState<BetSegment[]>([]);
  const [isDirty, setIsDirty] = useState(false);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [feedbackInfo, setFeedbackInfo] = useState<string | null>(null);
  const [bulkWagerShekels, setBulkWagerShekels] = useState<string>('');
  /** null = the current open round; otherwise a queued round id */
  const [selectedRoundId, setSelectedRoundId] = useState<number | null>(null);

  /** User edits go through here so we know when there are unsaved changes. */
  const setDraftSegments = (segs: BetSegment[]) => {
    setDraftSegmentsRaw(segs);
    setIsDirty(true);
  };

  const { data: state, isLoading } = useQuery<ActiveRoundState>({
    queryKey: ['activeRound'],
    queryFn: () => apiFetch<ActiveRoundState>('/rounds/current'),
    refetchInterval: 15_000,
  });

  const { data: queue } = useQuery<RoundQueueResponse>({
    queryKey: ['roundQueue'],
    queryFn: () => apiFetch<RoundQueueResponse>('/rounds/queue'),
    refetchInterval: 30_000,
  });

  const { data: books, isLoading: isLoadingBooks } = useQuery<KjvBookMeta[]>({
    queryKey: ['kjvBooks'],
    queryFn: () => apiFetch<KjvBookMeta[]>('/kjv/books'),
    staleTime: Infinity,
  });

  const round = state?.round;
  const playerState = state?.playerState;
  const queuedRounds = queue?.rounds ?? [];

  // A selected queued round that has since started drops out of the queue -> fall back to current
  const selectedQueued =
    selectedRoundId !== null ? queuedRounds.find((r) => r.id === selectedRoundId) ?? null : null;
  const isQueuedMode = selectedQueued !== null;
  const editingRoundId = isQueuedMode ? selectedQueued.id : round?.id ?? null;

  const { data: queuedSlip, isFetched: isQueuedSlipFetched } = useQuery<QueuedSlipResponse>({
    queryKey: ['queuedSlip', selectedQueued?.id],
    queryFn: () => apiFetch<QueuedSlipResponse>(`/rounds/${selectedQueued!.id}/slip`),
    enabled: isQueuedMode,
  });

  const submissionCount = playerState?.submissionCount ?? 0;
  const draftStorageKey = editingRoundId && user ? `kjv_draft_slip_${editingRoundId}_${user.id}` : null;

  // Hydrate the editor once per round: unsaved local draft first, else what the server has
  const hydratedForRoundId = useRef<number | null>(null);
  useEffect(() => {
    if (editingRoundId === null || hydratedForRoundId.current === editingRoundId) return;
    if (isQueuedMode ? !isQueuedSlipFetched : !playerState) return;

    const serverSegments = isQueuedMode ? queuedSlip?.segments ?? [] : playerState?.activeBets ?? [];
    const canUseLocalDraft = isQueuedMode || submissionCount === 0;
    let local: BetSegment[] | null = null;
    if (canUseLocalDraft && draftStorageKey) {
      try {
        const parsed = JSON.parse(localStorage.getItem(draftStorageKey) ?? 'null');
        if (Array.isArray(parsed) && parsed.length > 0) local = parsed;
      } catch {
        localStorage.removeItem(draftStorageKey);
      }
    }

    setDraftSegmentsRaw(local ?? serverSegments);
    setIsDirty(local !== null);
    setBulkWagerShekels('');
    setFeedbackError(null);
    setFeedbackInfo(null);
    hydratedForRoundId.current = editingRoundId;
  }, [editingRoundId, isQueuedMode, isQueuedSlipFetched, queuedSlip, playerState, submissionCount, draftStorageKey]);

  // Persist unsaved edits locally so switching rounds or reloading doesn't lose them
  useEffect(() => {
    if (!draftStorageKey || hydratedForRoundId.current !== editingRoundId) return;
    if (!isDirty) {
      localStorage.removeItem(draftStorageKey);
      return;
    }
    if (!isQueuedMode && submissionCount > 0) return;
    if (draftSegments.length > 0) localStorage.setItem(draftStorageKey, JSON.stringify(draftSegments));
    else localStorage.removeItem(draftStorageKey);
  }, [draftSegments, isDirty, draftStorageKey, editingRoundId, isQueuedMode, submissionCount]);

  const countdown = useServerCountdown(
    state?.serverTimeUtc ?? queue?.serverTimeUtc,
    isQueuedMode ? selectedQueued.bettingOpensAt : round?.bettingClosesAt
  );

  const invalidateRoundData = () => {
    queryClient.invalidateQueries({ queryKey: ['activeRound'] });
    queryClient.invalidateQueries({ queryKey: ['roundQueue'] });
  };

  const onMutationError = (err: ApiError) => {
    setFeedbackInfo(null);
    setFeedbackError(err.message);
    if (err.code === 'ROUND_STARTED') {
      hydratedForRoundId.current = null;
      invalidateRoundData();
    }
  };

  const registerMutation = useMutation({
    mutationFn: () => apiFetch('/rounds/current/register', { method: 'POST' }),
    onSuccess: () => {
      setFeedbackError(null);
      invalidateRoundData();
    },
    onError: onMutationError,
  });

  const priorityMutation = useMutation({
    mutationFn: (reserve: boolean) =>
      apiFetch('/rounds/next/register', { method: reserve ? 'POST' : 'DELETE' }),
    onSuccess: () => {
      setFeedbackError(null);
      invalidateRoundData();
    },
    onError: onMutationError,
  });

  const saveSlipMutation = useMutation({
    mutationFn: ({ roundId, segments }: { roundId: number; segments: BetSegment[] }) =>
      apiFetch<SaveSlipResponse>(`/rounds/${roundId}/slip`, {
        method: 'PUT',
        body: JSON.stringify({
          segments: segments.map((s) => ({
            startVerseId: s.startVerseId,
            endVerseId: s.endVerseId,
            stake: s.stake,
          })),
        }),
      }),
    onSuccess: (res, { roundId }) => {
      if (draftStorageKey) localStorage.removeItem(draftStorageKey);
      setIsDirty(false);
      setFeedbackError(res.warnings?.length ? res.warnings.join(' ') : null);
      setFeedbackInfo(res.message);
      invalidateRoundData();
      queryClient.invalidateQueries({ queryKey: ['queuedSlip', roundId] });
      queryClient.invalidateQueries({ queryKey: ['me'] });
      // Live slip: re-hydrate from the server's bets (labels, ids) after submit
      if (!isQueuedMode) hydratedForRoundId.current = null;
    },
    onError: onMutationError,
  });

  const discardSlipMutation = useMutation({
    mutationFn: (roundId: number) => apiFetch(`/rounds/${roundId}/slip`, { method: 'DELETE' }),
    onSuccess: (_res, roundId) => {
      if (draftStorageKey) localStorage.removeItem(draftStorageKey);
      setDraftSegmentsRaw([]);
      setIsDirty(false);
      setFeedbackError(null);
      setFeedbackInfo('Saved slip discarded.');
      invalidateRoundData();
      queryClient.invalidateQueries({ queryKey: ['queuedSlip', roundId] });
    },
    onError: onMutationError,
  });

  const autoSelectMutation = useMutation({
    mutationFn: (payload: AutoSelectRequest) =>
      apiFetch<BetSegment[]>('/kjv/auto-select', {
        method: 'POST',
        body: JSON.stringify(isQueuedMode ? { ...payload, roundId: selectedQueued.id } : payload),
      }),
    onSuccess: (generated) => {
      setDraftSegments(generated);
      setFeedbackError(null);
    },
    onError: onMutationError,
  });

  // Early return sits AFTER all hooks
  if (isLoading || !state || !round || !playerState) {
    return <div className="text-slate-400">Loading round schedule...</div>;
  }

  // Rules of whichever round is being edited
  const rules = isQueuedMode ? selectedQueued : round;
  const bookPool = getBookRangeSummary(rules.startBook ?? undefined, rules.endBook ?? undefined);
  const isBettingOpen = round.status === 'BETTING_OPEN';
  const hasEditsRemaining = submissionCount < 2;
  const canEditDraft = isQueuedMode || (isBettingOpen && hasEditsRemaining);

  // Queued rounds have no verse cap until they start; only the hard upper bound applies
  const verseCap = isQueuedMode ? null : round.maxVersesPerPlayer;
  const maxVerses = verseCap ?? MAX_POSSIBLE_VERSE_BUDGET;

  const totalDraftVerses = draftSegments.reduce((sum, s) => sum + s.verseLength, 0);
  const totalDraftStake = draftSegments.reduce((sum, s) => sum + (Number(s.stake) || 0), 0);
  const committedStake = isQueuedMode
    ? 0
    : (playerState.activeBets ?? []).reduce((sum, b) => sum + (Number(b.stake) || 0), 0);
  const availableGerahs = user.walletBalance + committedStake;

  const minShekelsFor = (verseLength: number) =>
    Math.max(1, Math.ceil((verseLength * rules.minStakePerVerse) / GERAHS_PER_SHEKEL));

  const hasInvalidStake = draftSegments.some(
    (s) => (Number(s.stake) || 0) < toGerahs(minShekelsFor(s.verseLength), 0)
  );
  const isSegmentCountValid =
    draftSegments.length >= rules.minSegments && draftSegments.length <= rules.maxSegments;
  const isVerseBudgetValid = totalDraftVerses <= maxVerses;
  const isBalanceValid = totalDraftStake <= availableGerahs;

  const slipRuleProblem =
    draftSegments.length < rules.minSegments
      ? `Select at Least ${rules.minSegments} Segment${rules.minSegments === 1 ? '' : 's'}`
      : draftSegments.length > rules.maxSegments
      ? `Maximum ${rules.maxSegments} Segments Allowed`
      : !isVerseBudgetValid
      ? `Exceeds ${maxVerses}-Verse Budget`
      : hasInvalidStake
      ? 'Segment Stake Below Minimum'
      : null;

  // Live slip: hard balance check. Queued slip: balance is only checked at round start (warning only).
  const submitDisabledReason = isQueuedMode
    ? slipRuleProblem
    : !playerState.isRegistered
    ? 'Register for Round to Submit'
    : !hasEditsRemaining
    ? 'Maximum Slip Submissions Reached'
    : slipRuleProblem ??
      (!isBalanceValid ? `Insufficient Balance (Max ${formatCurrency(availableGerahs)})` : null);

  const canSubmitSlip =
    editingRoundId !== null &&
    submitDisabledReason === null &&
    isSegmentCountValid &&
    (isQueuedMode || isBettingOpen);

  const handleAddSegment = (first: KjvVerse, second: KjvVerse) => {
    const startVerse = first.verseId <= second.verseId ? first : second;
    const endVerse = first.verseId <= second.verseId ? second : first;
    const length = endVerse.verseId - startVerse.verseId + 1;

    if (length < rules.minSegmentLength || length > rules.maxSegmentLength) {
      setFeedbackError(
        `Each segment must be between ${rules.minSegmentLength} and ${rules.maxSegmentLength} verses inclusive.`
      );
      return;
    }
    if (draftSegments.length >= rules.maxSegments) {
      setFeedbackError(`Maximum of ${rules.maxSegments} discrete segments allowed per round.`);
      return;
    }
    const overlapsSelf = draftSegments.some(
      (s) => startVerse.verseId <= s.endVerseId && endVerse.verseId >= s.startVerseId
    );
    if (overlapsSelf) {
      setFeedbackError('This range overlaps with one of your existing segments.');
      return;
    }
    if (totalDraftVerses + length > maxVerses) {
      setFeedbackError(`Adding this segment exceeds your ${maxVerses}-verse budget.`);
      return;
    }

    setFeedbackError(null);
    setDraftSegments([
      ...draftSegments,
      {
        startVerseId: startVerse.verseId,
        endVerseId: endVerse.verseId,
        startLabel: `${startVerse.bookName} ${startVerse.chapter}:${startVerse.verse}`,
        endLabel: `${endVerse.bookName} ${endVerse.chapter}:${endVerse.verse}`,
        verseLength: length,
        stake: toGerahs(minShekelsFor(length), 0),
      },
    ]);
  };

  const totalMinSlipShekels = draftSegments.reduce((sum, seg) => sum + minShekelsFor(seg.verseLength), 0);

  const handleDistributeShekels = () => {
    if (!canEditDraft || draftSegments.length === 0) return;

    const targetTotal = Math.floor(Number(bulkWagerShekels) || 0);
    if (targetTotal < totalMinSlipShekels) {
      setFeedbackError(
        `Total wager must be at least ${totalMinSlipShekels} Shekels to cover minimum stakes across all selected segments.`
      );
      return;
    }

    // 1. Guarantee each segment's minimum whole-Shekel stake first
    const minPerSegment = draftSegments.map((seg) => minShekelsFor(seg.verseLength));
    const surplus = targetTotal - totalMinSlipShekels;
    const totalVerses = draftSegments.reduce((sum, s) => sum + s.verseLength, 0);

    // 2. Distribute remaining Shekels proportionally by verseLength (largest-remainder method)
    const allocations = draftSegments.map((seg, idx) => {
      const exactBonus =
        totalVerses > 0 ? (surplus * seg.verseLength) / totalVerses : surplus / draftSegments.length;
      const flooredBonus = Math.floor(exactBonus);
      return { idx, shekels: minPerSegment[idx] + flooredBonus, remainder: exactBonus - flooredBonus };
    });

    const allocatedSum = allocations.reduce((sum, a) => sum + a.shekels, 0);
    const leftover = targetTotal - allocatedSum;

    const byRemainder = [...allocations].sort((a, b) => b.remainder - a.remainder);
    for (let i = 0; i < leftover; i++) {
      byRemainder[i % byRemainder.length].shekels += 1;
    }

    const finalByIdx = new Map(allocations.map((a) => [a.idx, a.shekels]));

    setFeedbackError(null);
    setDraftSegments(
      draftSegments.map((seg, idx) => ({
        ...seg,
        stake: toGerahs(finalByIdx.get(idx) ?? minPerSegment[idx], 0),
      }))
    );
  };

  const startBookName = books?.find((b) => b.bookNumber === rules.startBook)?.bookName;
  const endBookName = books?.find((b) => b.bookNumber === rules.endBook)?.bookName;
  const nextRound = state.nextRound;
  const savedSlipExists = isQueuedMode && Boolean(queuedSlip?.status);

  const slipBadgeText = isQueuedMode
    ? isDirty
      ? 'Unsaved Changes'
      : queuedSlip?.status === 'PENDING'
      ? 'Saved • Editable Until Start'
      : queuedSlip?.status === 'REJECTED'
      ? 'Rejected'
      : 'No Slip Saved'
    : submissionCount === 0
    ? 'Initial Submission'
    : submissionCount === 1
    ? '1 Edit Remaining'
    : 'Locked (Final Slip)';

  return (
    <div className="space-y-6">
      <RoundQueuePicker
        currentRound={{ id: round.id, bettingClosesAt: round.bettingClosesAt }}
        queuedRounds={queuedRounds}
        selectedRoundId={isQueuedMode ? selectedQueued.id : null}
        onSelect={setSelectedRoundId}
      />

      {/* 1. Round Schedule & Status Banner */}
      <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-3">
            <span
              className={`text-xs font-bold uppercase tracking-wider px-2.5 py-1 rounded ${
                isQueuedMode ? 'bg-sky-500/20 text-sky-300' : 'bg-amber-500/20 text-amber-300'
              }`}
            >
              {isQueuedMode ? 'QUEUED' : round.status.replace('_', ' ')}
            </span>
            <span className="text-sm text-slate-400">
              Round #{editingRoundId} •{' '}
              {timeFmt.format(new Date(rules.bettingOpensAt))} – {timeFmt.format(new Date(rules.bettingClosesAt))}
            </span>
          </div>
          <h1 className="text-xl font-semibold mt-2">
            {isQueuedMode
              ? 'Build a Slip for an Upcoming Round'
              : round.status === 'BETTING_OPEN'
              ? 'Blind Betting Window Active'
              : 'Round Settling'}
          </h1>
          <p className="text-sm text-slate-400 mt-1">
            Players:{' '}
            <strong className="text-slate-200">
              {isQueuedMode ? selectedQueued.registeredCount : round.registeredCount - round.botCount}
              {rules.maxRegisteredPlayers !== null ? ` / ${rules.maxRegisteredPlayers}` : ''}
            </strong>
            {isQueuedMode ? (
              <span className="text-slate-500"> (priority places so far; house bots fill to 20 at start)</span>
            ) : (
              round.botCount > 0 && <span className="text-slate-500"> + {round.botCount} house bots</span>
            )}
            {' '}• Verse Budget:{' '}
            <strong className="text-amber-300">
              {verseCap !== null ? `${verseCap} verses` : `set at start (max ${MAX_POSSIBLE_VERSE_BUDGET})`}
            </strong>
            {' '}• Min Stake: <strong className="text-slate-200">{formatCurrency(rules.minStakePerVerse)}</strong>/verse
            {!isQueuedMode && (
              <>
                {' '}• Pot: <strong className="text-slate-200">{formatCurrency(round.totalPot)}</strong>
              </>
            )}
            {' '}• Running Jackpot: <strong className="text-emerald-300">{formatCurrency(state.jackpotBalance)}</strong>
          </p>
          <p className="text-sm text-slate-400 mt-1">
            <strong className="text-slate-400">Book Range:</strong> [&nbsp;
            {isLoadingBooks ? 'Loading books...' : <strong className="text-amber-300">{startBookName}</strong>}
            &nbsp;&ndash;&nbsp;
            {isLoadingBooks ? 'Loading books...' : <strong className="text-amber-300">{endBookName}</strong>}
            &nbsp;]
            {' '}• <span className="text-slate-200">({bookPool.availableVerses} verses)</span>
          </p>
        </div>

        <div className="text-right">
          <div className="text-xs uppercase tracking-wider text-slate-400">
            {isQueuedMode ? 'Starts In' : 'Betting Closes In'}
          </div>
          <div className="text-3xl font-mono font-bold text-amber-400">{countdown.formatted}</div>

          <div className="mt-3">
            {isQueuedMode ? (
              selectedQueued.hasPriority ? (
                <span className="inline-flex items-center gap-1.5 text-sm text-sky-300 font-medium">
                  <Star className="w-4 h-4" /> Priority place reserved
                </span>
              ) : (
                <span className="text-xs text-slate-400">
                  {user.autoRegister
                    ? 'You are auto-registered when this round starts (if places remain).'
                    : 'Saving a slip registers you when this round starts (if places remain).'}
                </span>
              )
            ) : !isBettingOpen ? null : playerState.isRegistered ? (
              <span className="inline-flex items-center gap-1.5 text-sm text-emerald-400 font-medium">
                <CheckCircle2 className="w-4 h-4" /> Registered for This Round
              </span>
            ) : !round.isFull ? (
              <button
                onClick={() => registerMutation.mutate()}
                disabled={registerMutation.isPending}
                className="bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold px-4 py-2 rounded-lg text-sm transition"
              >
                {registerMutation.isPending ? 'Registering...' : 'Join This Round'}
              </button>
            ) : nextRound?.hasPriority ? (
              <div className="space-y-1">
                <span className="inline-flex items-center gap-1.5 text-sm text-sky-300 font-medium">
                  <Star className="w-4 h-4" /> Priority place reserved for next round
                </span>
                <button
                  onClick={() => priorityMutation.mutate(false)}
                  disabled={priorityMutation.isPending}
                  className="block ml-auto text-xs text-slate-400 hover:text-rose-300 underline"
                >
                  Release priority place
                </button>
              </div>
            ) : (
              <div className="space-y-1.5">
                <div className="text-xs text-rose-400 font-medium">
                  Round Full ({round.maxRegisteredPlayers} players max)
                </div>
                {nextRound && (
                  <button
                    onClick={() => priorityMutation.mutate(true)}
                    disabled={priorityMutation.isPending}
                    className="bg-sky-500 hover:bg-sky-400 text-slate-950 font-semibold px-4 py-2 rounded-lg text-sm transition"
                  >
                    {priorityMutation.isPending
                      ? 'Reserving...'
                      : `Get Priority for Next Round (${timeFmt.format(new Date(nextRound.bettingOpensAt))})`}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {feedbackError && (
        <div className="bg-rose-950/60 border border-rose-800 text-rose-200 px-4 py-3 rounded-lg flex items-center gap-2 text-sm">
          <AlertTriangle className="w-4 h-4 shrink-0 text-rose-400" />
          {feedbackError}
        </div>
      )}
      {feedbackInfo && !feedbackError && (
        <div className="bg-emerald-950/50 border border-emerald-800 text-emerald-200 px-4 py-3 rounded-lg flex items-center gap-2 text-sm">
          <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
          {feedbackInfo}
        </div>
      )}

      {/* 2. Main Split Workspace: KJV Navigator (Left) + Bet Slip (Right) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-7">
          <KjvExplorer
            isSlipLocked={!canEditDraft}
            maxVerses={maxVerses}
            minSegmentLength={rules.minSegmentLength}
            maxSegmentLength={rules.maxSegmentLength}
            minSegments={rules.minSegments}
            maxSegments={rules.maxSegments}
            onAddSegment={handleAddSegment}
            onAutoSelect={(req) => autoSelectMutation.mutate(req)}
            isAutoSelecting={autoSelectMutation.isPending}
            startBook={rules.startBook}
            endBook={rules.endBook}
          />
        </div>

        {/* Right: Bet Slip */}
        <div className="lg:col-span-5 bg-slate-900 border border-slate-800 rounded-xl p-5 flex flex-col justify-between space-y-4">
          <div className="space-y-4">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h2 className="font-semibold text-lg">
                {isQueuedMode ? `Saved Slip • Round #${selectedQueued.id}` : 'Your Round Slip'}
              </h2>
              <span
                className={`text-xs px-2.5 py-1 rounded-full ${
                  isQueuedMode && isDirty ? 'bg-amber-500/20 text-amber-300' : 'bg-slate-800 text-slate-300'
                }`}
              >
                {slipBadgeText}
              </span>
            </div>

            {isQueuedMode && queuedSlip?.status === 'REJECTED' && !isDirty && (
              <div className="text-xs text-rose-200 bg-rose-950/40 border border-rose-800/60 p-3 rounded-lg">
                This slip was rejected because {rejectLabel(queuedSlip.rejectReason)}. Save it again to retry.
              </div>
            )}

            {!isQueuedMode && playerState.queuedSlipStatus === 'REJECTED' && submissionCount === 0 && (
              <div className="text-xs text-rose-200 bg-rose-950/40 border border-rose-800/60 p-3 rounded-lg">
                Your saved slip for this round was not placed because{' '}
                {rejectLabel(playerState.queuedSlipRejectReason)}.
                {playerState.isRegistered ? ' You can still submit a slip now.' : ''}
              </div>
            )}

            <div className="grid grid-cols-2 gap-3 text-xs bg-slate-950 p-3 rounded-lg border border-slate-800">
              <div>
                <span className="text-slate-400">
                  Segments ({rules.minSegments}–{rules.maxSegments} req)
                </span>
                <div
                  className={`text-base font-mono font-semibold ${
                    draftSegments.length > 0 && !isSegmentCountValid ? 'text-rose-400' : 'text-slate-100'
                  }`}
                >
                  {draftSegments.length} / {rules.maxSegments}
                </div>
              </div>
              <div>
                <span className="text-slate-400">Total Verses{verseCap === null ? ' (max possible)' : ''}</span>
                <div
                  className={`text-base font-mono font-semibold ${
                    totalDraftVerses > maxVerses ? 'text-rose-400' : 'text-slate-100'
                  }`}
                >
                  {totalDraftVerses} / {maxVerses}
                </div>
              </div>
            </div>

            {/* Bulk wager distribution section */}
            {draftSegments.length > 0 && canEditDraft && (
              <div className="bg-slate-950 border border-slate-800 rounded-lg p-3 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <label htmlFor="bulk-wager-input" className="text-slate-400 font-medium">
                    Distribute Total Wager
                  </label>
                  <span className="text-slate-500">Min {totalMinSlipShekels} SHK</span>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    id="bulk-wager-input"
                    type="number"
                    min={totalMinSlipShekels}
                    step={1}
                    placeholder={`${totalMinSlipShekels}`}
                    value={bulkWagerShekels}
                    onChange={(e) => setBulkWagerShekels(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleDistributeShekels();
                      }
                    }}
                    className="flex-1 bg-slate-900 border border-slate-700 rounded px-2.5 py-1.5 text-right font-mono text-sm text-slate-100"
                  />
                  <span className="text-xs text-slate-400">Shekels</span>
                  <button
                    type="button"
                    onClick={handleDistributeShekels}
                    disabled={!bulkWagerShekels || Math.floor(Number(bulkWagerShekels)) < totalMinSlipShekels}
                    className="bg-amber-500 hover:bg-amber-400 disabled:bg-slate-800 disabled:text-slate-500 text-slate-950 font-semibold text-xs px-3 py-2 rounded transition"
                  >
                    Distribute
                  </button>
                </div>
              </div>
            )}

            {/* Segments list */}
            {draftSegments.length === 0 ? (
              <div className="py-12 text-center text-sm text-slate-500 border border-dashed border-slate-800 rounded-lg">
                No segments staged yet. Pick {rules.minSegments}–{rules.maxSegments} ranges (
                {rules.minSegmentLength}–{rules.maxSegmentLength} verses each) from the KJV navigator or use
                Auto-Select.
              </div>
            ) : (
              <div className="space-y-2.5">
                {draftSegments.map((seg, idx) => {
                  const minSegShekels = minShekelsFor(seg.verseLength);
                  const currentShekels = Math.floor((Number(seg.stake) || 0) / GERAHS_PER_SHEKEL);
                  const isSegStakeTooLow = (Number(seg.stake) || 0) < toGerahs(minSegShekels, 0);

                  return (
                    <div
                      key={`${seg.startVerseId}-${seg.endVerseId}`}
                      className={`bg-slate-950 border rounded-lg p-3 flex items-center justify-between gap-3 ${
                        isSegStakeTooLow ? 'border-rose-700' : 'border-slate-800'
                      }`}
                    >
                      <div>
                        <div className="text-sm font-medium text-amber-300">
                          {seg.startLabel ?? `#${seg.startVerseId}`} → {seg.endLabel ?? `#${seg.endVerseId}`}
                        </div>
                        <div className="text-xs text-slate-400">
                          {seg.verseLength} verses • min {minSegShekels} SHK
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        <input
                          type="number"
                          min={minSegShekels}
                          step={1}
                          disabled={!canEditDraft}
                          placeholder={String(minSegShekels)}
                          value={currentShekels === 0 ? '' : currentShekels}
                          onChange={(e) => {
                            const raw = e.target.value;
                            const wholeShekels = raw === '' ? 0 : Math.max(0, Math.floor(Number(raw) || 0));
                            setDraftSegments(
                              draftSegments.map((s, i) =>
                                i === idx ? { ...s, stake: toGerahs(wholeShekels, 0) } : s
                              )
                            );
                          }}
                          className="w-24 bg-slate-900 border border-slate-700 rounded px-2 py-1 text-right font-mono text-sm"
                        />
                        <span className="text-xs text-slate-400">Shekels</span>
                        {canEditDraft && (
                          <button
                            onClick={() => setDraftSegments(draftSegments.filter((_, i) => i !== idx))}
                            className="text-slate-500 hover:text-rose-400 p-1"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="border-t border-slate-800 pt-4 space-y-3">
            <div className="flex justify-between text-sm">
              <span className="text-slate-400">Total Slip Wager</span>
              <span className="font-mono font-bold text-amber-300">{formatCurrency(totalDraftStake)}</span>
            </div>

            {isQueuedMode ? (
              <>
                <div className="flex items-start gap-2 bg-sky-950/40 border border-sky-800/60 text-sky-200 text-xs rounded-lg px-3 py-2">
                  <Clock className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>
                    Edit and save as often as you like until the round starts. Stakes are taken from your wallet
                    at the start, and the verse budget is fixed then; after that you get the usual 1 edit.
                  </span>
                </div>
                {!isBalanceValid && (
                  <div className="text-xs text-amber-300 bg-amber-950/40 border border-amber-800/60 p-3 rounded-lg">
                    This slip costs more than your current balance ({formatCurrency(availableGerahs)}). It will be
                    rejected at round start unless your balance covers it by then.
                  </div>
                )}
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => saveSlipMutation.mutate({ roundId: selectedQueued.id, segments: draftSegments })}
                    disabled={!canSubmitSlip || saveSlipMutation.isPending || (!isDirty && savedSlipExists && queuedSlip?.status === 'PENDING')}
                    className="flex-1 bg-emerald-500 hover:bg-emerald-400 disabled:bg-slate-800 disabled:text-slate-500 text-slate-950 font-bold py-2.5 rounded-lg transition"
                  >
                    {saveSlipMutation.isPending
                      ? 'Saving Slip...'
                      : submitDisabledReason ??
                        (!isDirty && queuedSlip?.status === 'PENDING' ? 'Slip Saved' : 'Save Slip')}
                  </button>
                  {savedSlipExists && (
                    <button
                      type="button"
                      onClick={() => discardSlipMutation.mutate(selectedQueued.id)}
                      disabled={discardSlipMutation.isPending}
                      className="px-3 py-2.5 rounded-lg border border-slate-700 text-slate-300 hover:border-rose-600 hover:text-rose-300 text-sm transition"
                    >
                      Discard
                    </button>
                  )}
                </div>
              </>
            ) : !playerState.isRegistered && isBettingOpen ? (
              <div className="text-xs text-amber-300 bg-amber-950/40 border border-amber-800/60 p-3 rounded-lg">
                {round.isFull
                  ? 'This round is full. Reserve a priority place in the next round above, or build slips for upcoming rounds from the round strip.'
                  : 'Join this round above to submit a slip.'}
              </div>
            ) : submissionCount >= 2 ? (
              <div className="flex items-center justify-center gap-2 text-sm text-slate-400 bg-slate-950 py-3 rounded-lg border border-slate-800">
                <Lock className="w-4 h-4" /> Final slip submitted. Awaiting settlement.
              </div>
            ) : (
              <button
                type="button"
                onClick={() => saveSlipMutation.mutate({ roundId: round.id, segments: draftSegments })}
                disabled={!canSubmitSlip || saveSlipMutation.isPending}
                className="w-full bg-emerald-500 hover:bg-emerald-400 disabled:bg-slate-800 disabled:text-slate-500 text-slate-950 font-bold py-2.5 rounded-lg transition"
              >
                {saveSlipMutation.isPending
                  ? 'Submitting Slip...'
                  : submitDisabledReason ?? (submissionCount === 1 ? 'Submit Edited Slip' : 'Submit Bet Slip')}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

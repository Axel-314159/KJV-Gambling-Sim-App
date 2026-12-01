import { useMemo } from 'react';
import type { QueuedRoundSummary } from '../types/api';
import { formatCurrency } from '../lib/currency';

interface RoundQueuePickerProps {
  currentRound: { id: number; bettingClosesAt: string } | null;
  queuedRounds: QueuedRoundSummary[];
  /** null = the current open round */
  selectedRoundId: number | null;
  onSelect: (roundId: number | null) => void;
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

function slipBadge(r: QueuedRoundSummary) {
  if (r.slip?.status === 'PENDING') return { dot: 'bg-emerald-400', label: 'Slip saved' };
  if (r.slip?.status === 'REJECTED') return { dot: 'bg-rose-400', label: 'Slip rejected' };
  if (r.hasPriority) return { dot: 'bg-sky-400', label: 'Priority place' };
  return null;
}

/** Horizontal strip: the open round first, then every queued round grouped by local day. */
export function RoundQueuePicker({ currentRound, queuedRounds, selectedRoundId, onSelect }: RoundQueuePickerProps) {
  const groups = useMemo(() => {
    const out: { day: string; rounds: QueuedRoundSummary[] }[] = [];
    for (const r of queuedRounds) {
      const day = dayFmt.format(new Date(r.bettingOpensAt));
      const last = out[out.length - 1];
      if (last && last.day === day) last.rounds.push(r);
      else out.push({ day, rounds: [r] });
    }
    return out;
  }, [queuedRounds]);

  const savedCount = queuedRounds.filter((r) => r.slip?.status === 'PENDING').length;

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-semibold text-sm text-slate-200">Rounds</h2>
        <span className="text-xs text-slate-400">
          {queuedRounds.length} queued over the next 48h • {savedCount} saved slip{savedCount === 1 ? '' : 's'}
        </span>
      </div>

      <div className="flex gap-4 overflow-x-auto pb-2">
        {currentRound && (
          <div className="shrink-0">
            <div className="text-[11px] uppercase tracking-wider text-slate-500 mb-1">Now</div>
            <button
              type="button"
              onClick={() => onSelect(null)}
              className={`px-3 py-2 rounded-lg border text-left text-xs transition ${
                selectedRoundId === null
                  ? 'border-amber-400 bg-amber-500/15 text-amber-200'
                  : 'border-slate-700 bg-slate-950 text-slate-300 hover:border-slate-500'
              }`}
            >
              <div className="font-semibold">Current #{currentRound.id}</div>
              <div className="text-slate-400">until {timeFmt.format(new Date(currentRound.bettingClosesAt))}</div>
            </button>
          </div>
        )}

        {groups.map((g) => (
          <div key={g.day} className="shrink-0">
            <div className="text-[11px] uppercase tracking-wider text-slate-500 mb-1">{g.day}</div>
            <div className="flex gap-1.5">
              {g.rounds.map((r) => {
                const badge = slipBadge(r);
                const isSelected = selectedRoundId === r.id;
                return (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => onSelect(r.id)}
                    title={
                      `Round #${r.id}: ${timeFmt.format(new Date(r.bettingOpensAt))}–${timeFmt.format(new Date(r.bettingClosesAt))}` +
                      (badge ? ` • ${badge.label}` : '') +
                      (r.slip ? ` • ${r.slip.segmentCount} segments, ${formatCurrency(r.slip.totalStake)}` : '')
                    }
                    className={`relative px-2.5 py-2 rounded-lg border font-mono text-xs transition ${
                      isSelected
                        ? 'border-amber-400 bg-amber-500/15 text-amber-200'
                        : 'border-slate-700 bg-slate-950 text-slate-300 hover:border-slate-500'
                    }`}
                  >
                    {timeFmt.format(new Date(r.bettingOpensAt))}
                    {badge && <span className={`absolute top-1 right-1 w-1.5 h-1.5 rounded-full ${badge.dot}`} />}
                  </button>
                );
              })}
            </div>
          </div>
        ))}

        {!currentRound && !queuedRounds.length && (
          <div className="text-xs text-slate-500 py-2">No rounds scheduled yet.</div>
        )}
      </div>

      <div className="flex flex-wrap gap-4 text-[11px] text-slate-500">
        <span className="inline-flex items-center gap-1.5"><span className="w-1.5 h-1.5 rounded-full bg-emerald-400" /> Slip saved</span>
        <span className="inline-flex items-center gap-1.5"><span className="w-1.5 h-1.5 rounded-full bg-rose-400" /> Slip rejected</span>
        <span className="inline-flex items-center gap-1.5"><span className="w-1.5 h-1.5 rounded-full bg-sky-400" /> Priority place</span>
      </div>
    </div>
  );
}

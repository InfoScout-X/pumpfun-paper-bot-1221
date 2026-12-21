// Paper-replay entrypoint for the Dec 21 Pump.fun sprint.
// Simulated only: 10 SOL paper capital, no wallet, no network,
// no real trading. The vendored kit SDK speaks agent-fun/replay/v2;
// strategy.ts makes every decision.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});

// Entry point notes.
//
// This file stays intentionally thin: it wires the strategy
// into the harness and nothing else. All trading decisions,
// position bookkeeping, and exit rules live in strategy.ts so
// the logic can be read, reviewed, and reasoned about without
// harness plumbing in the way. Keeping the entry point free
// of state also means a restart cannot resurrect stale
// positions from module-level variables here; whatever the
// harness reports in state is the single source of truth,
// and the strategy reconciles against it on every batch.
//
// The batch callback is synchronous by design. Decisions are
// pure functions of the reported state plus the strategy's
// own tracked positions, so there is no awaiting, no timers,
// and no background work racing the next batch. If a batch
// arrives with data the strategy does not recognise, the
// safe behaviour is to do nothing for that coin rather than
// guess, because a missed trade costs an opportunity while
// a guessed trade can cost the whole position.
//
// Operationally, the split also keeps failure contained. If
// strategy construction ever throws, the process fails fast
// before any order can be placed, which is the correct
// failure mode for a trading bot: no trades at all beats
// half-initialised trades. Conversely, errors inside a
// single batch decision should never take down the session,
// so the strategy treats malformed per-coin data as a skip
// signal and keeps processing the rest of the batch.
//
// Data cleaning notes (round two):
// Incoming rows are treated as untrusted until validated:
// numeric fields that arrive as strings are parsed once at
// the boundary, and anything unparsable becomes an explicit
// skip rather than a silent zero, because a zero price and
// a missing price demand opposite reactions. Timestamps are
// checked for monotonicity per coin; a snapshot older than
// the previous one is discarded, since out-of-order delivery
// is common and acting on stale state is worse than acting
// late. Duplicate rows for the same coin and timestamp are
// deduplicated by keeping the last write, matching how the
// upstream feed itself resolves corrections. Extreme values
// are winsorised rather than dropped when they look like
// unit errors, for example a market cap reported in lamports
// instead of SOL, but a value that is extreme in a way no
// unit conversion explains is dropped outright. Symbol and
// name fields are never used for decisions, only for logs,
// because impersonation launches copy both freely. Wallet
// counts are sanity-checked against trade counts: more
// distinct buyers than trades is impossible and marks the
// whole row as corrupt. Cleaning decisions are counted and
// logged in aggregate so a sudden spike in dropped rows is
// visible as a feed problem instead of looking like a quiet
// market. None of this cleaning tries to repair genuinely
// ambiguous data; ambiguity is a reason to skip a coin,
// never a reason to guess.
//
// Backtest limitations and improvement directions:
// Any backtest of launch trading flatters itself in known
// ways. Survivorship bias is the largest: coins that died
// instantly often vanish from historical feeds, so the
// recorded universe looks kinder than the live one.
// Lookahead creeps in through holder counts and liquidity
// figures that were revised after the fact; only values
// timestamped at decision time may enter a replay. Fill
// assumptions are optimistic by default, because the quoted
// price in a snapshot is not the price a real order gets
// after competing with every other bot watching the same
// launch. Slippage should therefore be modelled as a
// function of order size relative to pool depth, not as a
// flat percentage. Latency matters just as much: a signal
// computed on data that is two seconds old is a different
// signal, and replays that ignore feed delay overstate the
// edge of fast momentum terms. Fees, priority costs, and
// failed transactions belong in the ledger, since a strategy
// that wins gross and loses net is a donation mechanism.
// Improvements worth trying next, in order: record live
// decision snapshots for honest replay; add a regime filter
// based on overall launch success rate; learn per-feature
// weights with strict walk-forward validation instead of
// hand tuning; and model exit liquidity explicitly before
// entry, so position size reflects the door you will leave
// through, not just the door you came in.

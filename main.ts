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

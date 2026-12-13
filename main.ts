// Entry point for the Second-Wave Dip Recovery bot.
//
// The vendor shim owns the wire protocol (stdin/stdout JSON lines); this file
// only wires the strategy in and leaves two summary lines on stderr -- one at
// hello, one at done -- staying far below the harness stderr cap. Strategy
// parameters live in strategy.ts; see README.md for the plain-English version.

import { runBot } from './vendor/makefun-bot.ts';
import { DipRecovery } from './strategy.ts';

const strategy = new DipRecovery();
const STRATEGY_NAME = 'second-wave-dip-recovery';
let batches = 0;

await runBot({
  onHello(state) {
    strategy.onHello(state);
    const caps = state.hello.caps;
    console.error(
      `${STRATEGY_NAME} hello capital=${state.hello.capital.lamports} ` +
        `max_open=${caps.max_open_positions} max_orders=${caps.max_orders_per_batch} ` +
        `latency=${state.hello.latency_slots}`,
    );
  },
  onBatch(state, batch) {
    batches += 1;
    return strategy.onBatch(state, batch);
  },
  onDone(state, done) {
    console.error(
      `${STRATEGY_NAME} done reason=${done.reason} batches=${batches} ` +
        `round_trips=${strategy.roundTrips()} cash=${state.cash.toString()}`,
    );
  },
});

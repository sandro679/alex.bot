// Child process for the interrupted-write test (started by store-durability.test.js, never by
// itself): saves a large made-up state as fast as it can, with the bot's own Store, until it is
// killed. Each save has a new counter, so the parent can see that saves really happened.

import { Store } from '../src/store.js';

const [file] = process.argv.slice(2);
const store = new Store(file, { log: { info() {}, warn() {}, error() {} } });
const big = Array.from({ length: 3000 }, (_, i) => ({ mint: `FakeMint${i}`.padEnd(44, 'x'), amount: String(1e6 + i), costSol: 0.1 }));
store.data.history = big;
for (let n = (store.data.counter ?? 0) + 1; ; n++) {
  store.data.counter = n;
  store.saveNow();
}

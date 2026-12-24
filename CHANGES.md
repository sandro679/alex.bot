# Alex Bot v4.9.9: changes since v4.7.0

## v4.16.0 (24 Dec 2026): Own take-profit per wallet

One wallet can have its own take-profit, while every other trader keeps the normal one:

- `/takeprofit NAME 60` sells its coins at +60%.
- `/takeprofit NAME 60 70 30` sells 70% at +60%. The rest is sold when the trader sells, or once it falls 30% from its peak.
- `/takeprofit NAME normal` goes back to the normal take-profit, ladder and trailing stop.
- It also counts for that wallet's coins already open. The stop-loss, live stop-loss, crash exit, time stop and copied sells stay as they are.
- `/wallets` and the Wallets panel show it. Adding the wallet again keeps it. It is saved with the wallet, not in .env.
- Off until you set it: no wallet has one after the update.

- Tests: `test/v4160-wallet-take-profit.test.js` (WT1–WT6).

## v4.15.0 (24 Dec 2026): Coin rules per wallet

One wallet can have its own coin rules, while every other trader keeps the normal ones:

- `/pools NAME on` copies its coins even when they already trade in a pool (`off` = never, `normal` = the `nopool` setting).
- `/mcap NAME 400-1000` copies only its coins between 400 and 1000 SOL market cap (`/mcap NAME 1000` = only a maximum, `normal` = the `maxmcap` setting).
  With a minimum, a coin whose market cap can't be read is not copied.
- `/wallets` and the Wallets panel show them. Adding the wallet again keeps them. They are saved with the wallet, not in .env.
- Every other check stays: buy size, daily limits, price limit, rug shield, "already up", take-profit and stop-loss.
- The live stop-loss can't watch a coin in a pool: there the stop-loss works on the regular price check, so a crash can cost more than the stop-loss %.

- Tests: `test/v4150-wallet-coin-rules.test.js` (WR1–WR5).

## v4.14.0 (24 Dec 2026): No pool coins

**New setting `nopool`** (Settings → Protection, `NO_POOL_COINS` in .env, **on by default**): a coin that already left its pump.fun or letsbonk launch curve
and trades in a pool is not copied. `/set nopool 0` copies those coins again.

- Read from the trader's own transaction, before any price is asked, so a copy is not slower. If the trade doesn't show where it happened, it is skipped too.
- Skips are counted as "pool coin" in the evening summary. Coins already held are sold as before.
- Checked on the traders' real transactions of 90 past copies: right every time.

Replay of 95 copied buys since 17 Dec (take-profit 40%, stop-loss 35%, instant sell): the 12 pool coins made −0.04 SOL together (5 won or broke even, 7 lost), so the total
goes from +2.03 to +2.07 SOL. That is about even: the rule is here because the live stop-loss can't watch coins in a pool, not because it earns more.

**Tested and not built: a rug filter from the coin's history before the buy.** 24 signals (developer's share and selling, same-block buyers, top holders, age,
fall from the peak, buying and selling in the last 30 seconds, and more) on 80 copies. 23 of them did no better than luck or cut too many winners.
One looked real: 250 or more trades in the 30 seconds before the buy. It would have skipped 6 copies, none a winner (−1.29 SOL), and on 71 coins the bot never
copied it picked 7 (1 winner, −0.93 SOL). The bot can't count this fast enough: most transactions on a launch curve are not trades, and quick counts that
include them cut 35 winners.

- Tests: `test/v4140-pool-coins.test.js` (PC1–PC4).

## v4.13.0 (23 Dec 2026): Morning report

**New setting `morning`** (Settings → Reports, `MORNING_REPORT_HOUR` in .env, off by default): the hour at which Telegram gets a short report of the
12 hours before it. With `/set morning 9` that is 21:00 to 9:00: coins won and lost, total SOL, the best and worst trader, and how many coins are open.

- A coin sold in parts counts once. Sales by hand count too. Only the current mode is counted.
- Sent once a day. If the PC was off or asleep at that hour, it goes out when the bot is back, less than 6 hours late; the report then runs until that moment.
- The evening summary (`DAILY_SUMMARY_HOUR`) is unchanged. No trading rule, limit or trader changed.

**Tested and not built: a live take-profit.** Replay of 90 copied buys since 17 Dec, 0.5 SOL each, with take-profit 40% and `copysellwait 0`:

| Take-profit checked | Total SOL | 17–18 Dec | 19–21 Dec | 22–23 Dec |
|---|---|---|---|---|
| Every 20 s (as now) | +2.17 | +0.06 | +1.18 | +0.94 |
| Live, launch-curve coins | +1.37 | −0.26 | +0.78 | +0.85 |
| Live, launch-curve coins, and pool coins every 5 s | +1.45 | −0.07 | +0.69 | +0.83 |
| Everything every 5 s | +1.78 | −0.02 | +0.89 | +0.91 |

A live take-profit sells at the first touch of +40%. The 20-second check often finds the coin well above that.

- Tests: `test/morning-report.test.js` (MR1–MR5).

## v4.12.0 (23 Dec 2026): Live stop-loss

The bot checked the prices of open coins every 20 seconds, one coin after another. On 23 Dec KOLLECT fell from about −28% to −56% between two checks,
so the stop-loss (−35%) and the crash exit (−40%) only acted at −57.6%.

**New setting `livestop`** (Settings → Selling, `LIVE_STOP` in .env, off by default). When it is on:

- For each open coin still on its pump.fun launch curve, the live feed also sends the curve's account after every trade (`src/curve-price.js`).
  When the curve says the stop-loss or the crash exit is passed, Jupiter is asked at once, and the coin is sold only if Jupiter's price says so too.
  Otherwise it asks again, up to 4 times, then not for 5 seconds.
- The crash exit still compares with the last 20-second check. A fall that now ends at the stop-loss is a stop-loss: it does not pause the trader.
  A sudden rug is still a crash exit and still pauses the trader.
- **Take-profit, ladder, trailing stop and time stop stay on the 20-second check.** So do coins in a pool. If the feed drops, the 20-second check goes on alone.
- Practice mode only. The watch uses the feed connection the bot already has; the busiest coin measured used about 3.4 Helius credits a minute.

**Replay** of the 82 copied buys since 17 Dec that fit today's buying rules, 0.5 SOL each, every option on the same trades:

| Option | Wins | Total SOL | Against current |
|---|---|---|---|
| Current: wait 120 s, checks every 20 s | 43.6 | +1.13 | |
| Copy the trader's sell at once (`copysellwait 0`) | 39.8 | +1.23 | +0.10, worse on 19–21 Dec |
| `copysellwait 30` | 40.8 | +1.31 | +0.18, worse on 19–21 Dec |
| `copysellwait 60` | 40.9 | +1.09 | −0.04 |
| Everything checked every 5 s | 45.4 | +1.37 | +0.24, worse on 19–21 Dec |
| **Live stop-loss and crash exit** | 43.6 | +1.36 | **+0.24, better in all three periods** |
| Live take-profit too | 46.9 | +1.27 | +0.15, worse on 19–21 Dec |

Wins are averages over 20 check timings. The gain is small: 8 trades better, 4 worse, about half of it from one coin, and nothing is left without the best three.
A few of these trades were already in a pool; for launch-curve coins alone the gain is +0.18. `copysellwait` stays as it was: shorter waits also failed the larger, older replay.

- Tests: `test/live-stop.test.js` (LS1–LS10).

## v4.11.0 (22 Dec 2026): Leaderboard of the copied traders

New screen in the menu: **Leaderboard**. It ranks the traders you copy by what the bot itself made from copying them, in the current mode.
Display only: no trader, setting, limit or trading rule changed.

- Each row shows the closed profit in SOL, finished coins won and lost, and the win rate. The order is profit, then win rate, then more
  finished coins. A coin closed at 0 or better counts as won, as everywhere else in the app.
- A trader is ranked after the first copied sale. Before that they are listed under "No result yet", never as 0 SOL or 0%.
- Under 5 finished coins the row says "few trades". Coins still open are not counted.
- The sums below the list show these traders together, traders you removed, and the bot's total, so the numbers can be checked.
- It reads the scorecards the bot has always kept per trader, so past results count from the first day.
- On the **Traders** screen the tab that was called Leaderboard is now **30-day score**: it scores the traders' *own* trades. Nothing in it changed.
- Tests: `test/copy-leaderboard.test.js` (LB1–LB7).

## v4.10.0 (22 Dec 2026): Copies about 3x faster

Speed only. No trader, setting, limit or safety rule changed.

**Measured on real pump.fun buys on the PC, practice only, old and new code running side by side** (trade seen → copy decided and recorded):

| | Copies | Median | Fastest | Slowest 10% from |
|---|---|---|---|---|
| v4.9.9 | 10 | 654 ms | 625 ms | 805 ms |
| v4.10.0, the feed names the coin | 11 | **208 ms** | 188 ms | 286 ms |
| v4.10.0, it doesn't | 13 | **411 ms** | 217 ms | 436 ms |

The feed named the coin for 79 of the bot's last 138 copied buys (57%).

What changed:

- **Connections stay open** (`src/warm.js`). Trades come minutes apart, so each copy opened new connections to Helius, Jupiter and
  RugCheck: 200–300 ms each. One HTTP/2 connection per service now stays open with small pings, which use no Helius credits. Only
  reads use it, a trade order never does, and `fetch()` takes over whenever it can't answer.
- **The checks start at once** (`src/hint.js`). pump.fun writes each trade into the log lines the feed already sends. The price, the scam
  filter, the sell-back quote and RugCheck are now asked while the trader's transaction is still being read. The copy is still decided on
  the confirmed transaction with every check. An early refusal or a missing answer doesn't count: it is asked again. Practice mode only.
- **The second read comes sooner**: reads of the trader's transaction start 100 ms apart, not 100 ms after the last answer.
- Each copied buy records `decideMs` and `early`.

What is left is the internet itself: about 90 ms for one question and answer between this PC and Helius, and the wait until the trade is
confirmed. A delay of 1 ms is not possible from here. Earlier measurements (v4.9.7) also showed that most of the price jump happens
inside the trader's own block, so faster copies don't promise better results.

- Tests: `test/speed-v410.test.js` (SP1–SP17).

## v4.9.9 (22 Dec 2026): Two early buyers to copy

The trading rules and settings are the same as in v4.9.8. New is a checked trader list and a small tool that adds it to a running bot:

- `node tools/traders/add-traders.mjs` shows what it would add; `--add` adds the list (`tools/traders/v4.9.9.json`); `--remove` takes
  exactly those traders out again. It leaves the traders you already copy alone, never changes a setting, and refuses to run in live
  mode or above 25 traders.

**The rule for a new trader:** profit in their own closed trades over the last 7 days *and* the last 24 hours, *and* a better replay.
The target was 10 pump.fun / letsbonk traders plus 1 or 2 early buyers. Of 145 wallets with a full history read, **only 2 passed, both early buyers**:

| Trader | Usual first buy (their last 12 coins) | Own 7 days: SOL / trades / won | Own 24 hours | Copied by the bot's rules since 17 Dec |
|---|---|---|---|---|
| Tim | 1 second after launch (median) | +23.8 / 24 / 75% | +10.0 / 4 / 100% | +1.03 SOL (12 copies, 66% won) |
| Hash | 4 minutes after launch (median) | +24.1 / 11 / 73% | +0.9 / 1 / 100% | +0.71 (2 copies, 100%) |

**Closest misses:**

| Trader | Own 7 days: SOL / won | Own 24 hours: SOL | Copied since 17 Dec | Why not |
|---|---|---|---|---|
| Bishop_eth | +484.0 / 43% | −10.3 | +1.21 (3) | lost in the last 24 hours |
| Saito | +26.9 / 60% | −0.1 | +0.64 (9) | just below zero in the last 24 hours |
| T1m0n | +37.6 / 52% | +3.7 | +0.12 (14); −0.01 (22) if a pause ends after 24 h | no clear gain |
| YNWACRYPTO | +30.1 / 40% | +9.1 | +0.11 (7); 0.00 (12) if a pause ends after 24 h | no clear gain, low win rate |
| Lordeddy | +105.8 / 37% | −7.6 | −0.34 (3) | lost in the last 24 hours and when copied |
| higjdih | +4.5 / 73% | +0.7 | −0.24 (2) | lost when copied |
| bystevenr | +469.4 / 49% | +212.8 | no copies | buys coins above the 300 SOL limit or of another type |

**Replay, same rules, 0.5 SOL per copy, all their on-chain buys since 17 Dec:**

| | 9 traders (v4.9.8) | 11 traders (v4.9.9) |
|---|---|---|
| 17–18 Dec | +0.12 SOL (6 copies, 35% won) | +1.05 (11, 55%) |
| 19–21 Dec, 08:06 UTC | +0.61 (20, 66%) | +1.28 (27, 67%) |
| 21 Dec, 08:06–18:15 UTC | no copies | no copies |
| 21 Dec evening – 22 Dec morning | no copies | +0.12 (3, 62%) |
| **Together** | **+0.72 (26, 59%)** | **+2.46 (40, 63%)** |
| Same, a pause ends after 24 h | +2.89 (63, 63%) | +4.62 (77, 64%) |
| Same, take-profit never above +30% | −0.17 | +0.89 |
| Same, entry 3% worse | +2.01 | +3.26 |

Read it with care:
- The traders were chosen after looking at the same days, so this is not a blind test, and with this many wallets a few look good by luck.
- It rests on about 14 copies. Without its 3 best buys the gain is +0.83 SOL instead of +1.73.
- Tim's older copies (August to 6 Dec) lost 0.77 SOL in 30 copies. Coins often fall fast after he sells: the median price 2 minutes later was
  60% lower in 12 coins checked. With `copysellwait 120` a very early sell of his is copied late.
- The replay is more optimistic than the bot: on 135 real copies it gave +0.13 SOL where the bot made −0.70.

- Tests: `test/v499-traders.test.js` (T1–T6).

## v4.9.8 (22 Dec 2026): Which buys and sells are worth copying

New rules, **all off by default** (or set to exactly what the bot did before), so nothing changes until you
turn one on in **Settings**, with `/set` in Telegram, or in `.env`.

**Which buys are copied** (Settings → 🛡 Protection). Each skip says why and has its own count in the evening
summary. They add to the rug shield, the scam filter and every limit; none of those changed.

- **Coin type** (`/set onlypump 1`, `ONLY_PUMP`): copies only pump.fun and letsbonk coins (the address ends
  in `pump` or `bonk`). Counted as "coin type".
- **Market cap** (`/set maxmcap 300`, `MAX_MCAP_SOL`): skips a coin worth 300 SOL or more in total, at the
  price the trader paid. A pump.fun or letsbonk coin always counts as 1 billion tokens, so nothing has to
  be looked up; for other coins the supply is read next to the quote. Unknown = copied. Counted as "market cap".
- **Price spike** (`/set maxrise5 30`, `MAX_RISE5_PCT`): skips a coin that rose 30% or more in the 5 minutes
  before the trader's buy. Worked out from how many tokens the coin's own pool held then and just before
  their buy: one extra Helius call (10 credits) per buy, made next to the price quote (115 ms median) and
  given up after 1 second. When it can't be told (a coin under 5 minutes old, a slow or failed answer, a pool
  that isn't in the answer) the coin is copied. The figure, or "unknown", is kept with each buy (`rise5`), and with
  each skip made after this check. An RPC without this call turns the check off until the next start. Counted as "price spike".
- **Falling price** (`/set dip 1`, `MAX_DIP_PCT`): skips a copy when the price is already more than 1%
  *below* what the trader paid. The skip says "the price already fell 3.2% below what they paid (your limit
  is −1%)" and counts as "price falling". Little evidence so far (3 trades in the check period).

**When a coin is sold** (Settings → 🔴 Selling):

- **Which trader sells are copied:**
  - `/set copysells 0` (`COPY_SELLS`): never copy the traders' sells; only your own exits sell (stop-loss,
    take-profit, ladder, trailing stop, time stop, rug shield). 1 = copy them, as before (the default).
    The missed-sell check doesn't sell either.
  - `/set copysellmin 50` (`COPY_SELL_MIN_PCT`): copy a trader's sell only when it is at least 50% of their
    coins, or their last sell (which empties their bag). 0 = copy every sell (the default).
  - A sell that isn't copied is still recorded for **Bot vs trader**, and you are told once per coin per
    day ("ℹ️ Not copied: …"), with a warning if none of your own exits is on.
- **Wait before copying an early sell** (`/set copysellwait 120`, `COPY_SELL_WAIT_SEC`): a trader's sell in
  the first 120 seconds after our buy is copied once our coin is 120 seconds old, at the price then (the
  exit check runs every 20 seconds, so up to 20 seconds later). Several sells add up. Your stop-loss,
  take-profit and crash exit still work during the wait. The waiting sell is saved, so it survives a
  restart; an emergency stop holds it, and the resume screen lists it when it is due; Pause doesn't stop it (pausing
  stops buys only). With `copysellmin`, only sells big enough to be copied wait. 0 = copy at once (the default).
- **Time stop** (`/set timestop 10` and `/set timestoppct 5`, `TIME_STOP_MIN`, `TIME_STOP_PCT`): after 10
  minutes, sell a coin that is not up 5%. The sale says "time stop: 10 min and not up 5% (now +2.0%)"; Bot
  vs trader tags it TIME. `timestoppct` 0 = sold unless in profit; −20 = sold only if down more than 20%.
  `timestop` 0 = off (the default).
- **Ladder size** (`/set laddersize 70`, `LADDER_SELL_PCT`): the share the take-profit ladder (`ladder`)
  sells. 50 = half, as before (the default); the sale then says "sold 70%".

**Settings that beat v4.9.7 in the replay:** `onlypump 1`, `maxmcap 300`, `copysellmin 97`, `copysellwait 120`,
everything else unchanged (stop-loss 35, take-profit 20, pause after 3 losses). Replay of the watched traders' buys at
0.5 SOL per copy, with real entry gaps; a paused trader stays paused, as in the bot:

| | 17–18 Dec: v4.9.7 → v4.9.8 | 19–21 Dec: v4.9.7 → v4.9.8 |
|---|---|---|
| Every trader watched at the time | -1.46 SOL (94 trades) → -0.19 (51) | +0.35 (21) → +1.84 (28) |
| Today's traders, buys the bot saw | +0.46 (7) → +0.67 (2) | +0.35 (21) → +1.84 (28) |
| Today's traders, all their buys | +0.22 (12) → +1.88 (14) | +0.26 (6) → +1.69 (27) |

Better in both periods in 41 of 42 harder variants (worse entries, lower fills, added costs). Read it with care:
- It is a replay of 5 days, and 19–21 Dec had already been looked at when the rules were chosen.
- The pass is narrow: if pauses end after 24 hours, the gain for all traders on 19–21 Dec is +0.04 SOL without its 3 best
  buys, and the same settings without `copysellmin` don't pass.
- The replay is optimistic: on 135 real copies it gives +0.13 SOL where the bot made -0.70.
- Win rate on 19–21 Dec: 67–68% (v4.9.7: 53–58%).

Tested and left off: `maxrise5` (no gain on 19–21 Dec; the rise is unknown for more than half the buys), stop-loss 50, pausing
after 5 losses (no clear gain for today's traders), 63 rug checks before buying, and faster crash checks (none helped in both periods).

- Tests: `test/v498-rules.test.js` (V1–V25), `test/v498-entry-rules.test.js` (E1–E14).

## v4.9.7 (19 Dec 2026): Faster copies, measured

Asked: "make Alex bot profitable", "add some world's best FOMO traders", "make Alex bot run 10x faster".

**Code (speed):**

- The trader's transaction is read at once and then every 100 ms (was: after 150 ms, then every 150 ms).
  Old and new side by side on the same 18 live trades: median 415 ms → 330 ms, mean 386 → 298 ms.
- The early "can we sell it back?" quote covers a copy up to 20% cheaper than the trader paid, so a second
  quote is awaited on 5 of 131 practice buys instead of 47 of 131.
- Each copied buy records `priceSec` and `decideSec` next to `lagSec`.
- Tests: `test/copy-speed.test.js` (CS1–CS3). Measurements: `docs/superpowers/specs/2026-12-18-v4.9.7-copy-speed-design.md`.

**What speed can't fix:** the price right after a trader's buy (340 buys by 18 traders, read from the
chain) is about the same 1, 3 or 5 slots later: median +17.9%, +18.3%, +18.3% above what they paid. The
jump is inside the trader's own slot. The feed itself is not late (0 slots behind the newest slot), and
this Helius plan refuses `transactionSubscribe`.

**Settings changed on the PC (not code), after a replay:** stop-loss 15% → 35%; wallet14 and Zef removed;
Apollo (`7zTnUTHMd5qFUpZrrbXazpvGwC1Hvb3g5rFjnFAygLSo`, Kolscan) added. Practice mode, daily limit 100 SOL
and daily loss limit 5 SOL unchanged.

Replay: each trader's last 20 coins from 14–18 Dec whose first buy passes the rug shield; our price is the
real price 3 slots after their buy +1%, skipped above the price limit (+10%, NFTBoi +50%); exits on
GeckoTerminal minute prices; a copied sell at their price × 0.91 (the bot's average on 29 copied sells;
× 0.984 is the median). 67 copies had prices.

| | Copies | Won | SOL (× 0.91) | SOL (× 0.984) |
|---|---|---|---|---|
| Current traders, stop-loss 15% (before) | 45 | 13 | -1.48 | -1.21 |
| Same traders, stop-loss 35% | 45 | 18 | -0.43 | +0.29 |
| Without Zef and wallet14, with Apollo, stop-loss 35% (after) | 32 | 20 | +1.73 | +2.12 |

The traders were picked on the same replay, so the last row flatters. The stop-loss change also helps on
the bot's own last 100 trades (-1.443 → -1.213 SOL): a 15–25% stop is the worst zone in both replays
(the coin dips, the stop sells, and it then reaches +20%). Copying the traders' sells instead of the
take-profit and stop-loss lost more in both (-3.25 SOL on the 67 copies).

**Checked and not added:** the famous Kolscan traders (Idontpaytaxes, The Doc, gr3g, cap, Limfork,
MarlonTrades, Gfree): 1.2 s after their buys the price is a median 16–45% above what they paid, so the
price limit skips most of their buys; the 1–3 left each are too few to judge (-0.19 to +0.24 SOL). Coins bought by two watched traders
within 30 min did no better (median 0.94×, 40% winners vs 39%).

## v4.9.6 (18 Dec 2026): A price limit per wallet

Asked for NFTBoi: the 10% "no chasing" limit skipped his buys that were 15–25% above his price. The
limit now works per wallet as well:

- **Own price limit:** `/chase NAME 50` (Telegram or the app's chat), **Wallets → Price limit → change**
  in the app, or the AI after your Approve tap (`set_wallet_chase`). That wallet's buys are skipped
  only when the price is already more than 50% above what it paid. `/chase NAME normal` (or 0) goes
  back to the normal limit (`/set chase`). Every other trader keeps the normal limit. A skip says whose
  limit it was: "(your limit for NFTBoi is +50%)".
- `/wallets`, the app's wallet card and the AI's wallet list show the limit.
- Tests: `test/wallet-chase.test.js` (WC1–WC6).

**Replay on the bot's practice log** (18 Dec; GeckoTerminal minute prices; today's exits: take-profit
20%, stop-loss 15%, sell half at +200%; 0.5 SOL per buy; skips of the 10% limit since 22 Nov that were
at most +50%, 17 of 24 with prices):

| Price limit | Extra buys | Won | Result of those buys (SOL) |
|---|---|---|---|
| 10% for everyone (v4.9.5 as it ran) | 0 | – | 0 |
| 50% for everyone | 17 | 7 | -0.388 |
| **50% for NFTBoi only (v4.9.6 as set up)** | 3 | 2 | **+0.189** |

**Checked and not changed** (same replay; no code change):

- **Higher take-profit or a trailing stop:** on the last 100 closed trades (23 reached the take-profit,
  17 with minute prices) every variant did worse than take-profit 20% (-1.85 SOL): take-profit 30%
  -2.46, 50% -3.66, 100% -3.62, 200% -3.48, no take-profit -4.94, trailing 10/20/30% -3.98/-4.37/-4.66,
  trailing 20% + take-profit 100% -3.16, sell half at +20% and the rest at +100% -3.61. NFTBoi's 5
  trades: +0.586 at 20%, +0.394 at 30%, +0.160 at 50% or more. Most coins that reach +20% fall back.
- **Wallet6 "already up 100–200%":** the v4.9.5 "already up" rule at 50% does better than 100% or 200%
  on wallet6's Nov–Dec history (every buy: -6.48 / -8.92 / -9.75 SOL). Measured from the coin's launch,
  any limit would block every wallet6 buy (its first buys are at 17–21× the launch price).

## v4.9.5 (18 Dec 2026): First-entry rule with a win cap, and the "already up" rule

v4.9.1 was never released: everything below ships as v4.9.5.

### First-entry rule with a win cap (per wallet)

Asked for wallet6: "when it enters, we buy; after we won, don't buy more, because after the first or
second win it gets rugged". A per-wallet setting (`/firstentry NAME`, the app's Wallets, or the AI after
your Approve tap):

- **First entry only:** a wallet's buy is copied only if it is its first buy of that coin: it held none
  of it before (read from its own transaction) and the bot has not seen it buy the coin. A transaction
  that can't be read is not copied. Its later buys of the coin are only logged (not listed as skips:
  wallet6 buys every ~55 minutes).
- **Never again:** a coin bought under the rule is never bought again, from that wallet or any other.
- **Win cap:** after N closed wins (`/set wincap`, 1 or 2, default 2; `FIRST_ENTRY_WIN_CAP`) the wallet
  is paused ("stopped by the first-entry rule"). Telegram and the app's chat say so; its open coins are
  still sold as usual. `/resume NAME` (Telegram, or typed in the app's chat without the AI) or **Copy
  again** in Wallets turns it back on and starts the count again. The AI has no tool to do this (the
  "no stop or resume tool for the AI" rule stays).
- **Rug shield:** the wash-trade and top-up checks are not used for a wallet with the rule (they skip
  every wallet6 buy). The per-trader limits, crash exit, circuit breaker, RugCheck and scam filter
  still apply to it, and every other trader keeps the whole rug shield.
- Fixed: the wash-trade hint said "none of the other 136 logged trades"; it is 138 (152 buys minus
  wallet6's 14).

**Replay on the bot's real practice log** (149 closed trades, `node tools/replay/rug-replay.mjs`,
pinned by `test/rug-replay.test.js` RP7–RP8): v4.9.5 with the rule for wallet6 keeps 80 trades, -0.9534
SOL (v4.9.0: 78, -1.0537). Wallet6's first entries CSM (+0.0409) and FOLIO (+0.0594) are copied and
win, then wallet6 is stopped at 10:33 UTC on 17 Dec, before both rugs. Win cap 1 gives the same here.
Both wins were closed by hand an hour after buying.

**Replay on wallet6's own history, Nov–Dec 2026** (154 coins, the early-entry research simulator: 0.5 SOL per
copy, 1.5% per side, +20% / -15% exits, the rug shield's limits and breaker):

| Rule (wallet6 only) | Copies | Won | Result SOL |
|---|---|---|---|
| v4.8.1: every buy | 322 | 238 | -15.21 |
| v4.9.0 (running until now) | 2 | 2 | +0.18 |
| First entry, no win cap | 55 | 38 | -3.54 |
| First entry, win cap 2, never turned back on | 3 | 2 | -0.30 |
| First entry, win cap 1, never turned back on | 1 | 1 | +0.09 |
| First entry, win cap 2, turned back on 24 h after each stop | 38 | 26 | -3.07 |
| First entry, win cap 1, turned back on 24 h after each stop | 30 | 19 | -3.19 |

One "turn it on, wait for the wins" round, started on each day from 11 Nov: with cap 2 a round averages
-0.12 SOL and 20 of 35 rounds lost money (each of those had a rug); with cap 1 a round averages -0.10
SOL and 14 of 37 lost. A win is about +0.09 SOL, a rug about -0.49.

### "Already up" rule (every trader)

Asked on 18 Dec: "once a coin's price is up 50% or more from our first entry, we don't buy that coin a
second time". On by default for every copied trader (`/set rebuy`, 0 = off, default 50;
`REBUY_MAX_RISE_PCT`):

- The bot remembers its **first buy** of each coin (price per token, per mode, the last 3,000 coins) and
  the **best price seen since**: the coin's value while we hold it (checked every minute and before
  every exit), the price we sold at, and the price quoted for a new buy.
- Once that best price was the setting's % above the first buy, a new buy of the coin (from any trader)
  is skipped: `📈 already up: this coin was +62% above our first buy (your limit is +50%), so I don't buy
  it a second time`. Listed with the skips, told in Telegram once per coin per day, counted as "already
  up" in the evening summary.
- The first buy itself is never blocked; a second buy under the limit is allowed and the first buy stays
  the reference. Coins open when v4.9.5 starts get their reference from that position; coins sold
  before v4.9.5 have none (the bot didn't record the price per token).

**Replay on the bot's practice log** (prices from each trader's own buy transaction, in what it paid
with: 100 buys paid in USDC/USDT, 52 in SOL; pinned by RP9–RP11): 29 of the 92 coins were bought more
than once (60 repeat buys).

| Setup | Kept | Result SOL | Skipped by the rule |
|---|---|---|---|
| No rug shield (v4.8.1) | 149 | -1.6820 | |
| No rug shield + already up 50% | 143 | -0.5814 | 6 (they lost -1.1006: HUGH x4, and the TENEO and FOLIO rugs at +210% / +258%) |
| v4.9.0 rug shield | 78 | -1.0537 | |
| v4.9.0 + already up 50% (v4.9.5 defaults) | 78 | -1.0537 | 1 (hCAT #38, which the top-up check skipped anyway) |
| v4.9.0 + already up 25% | 74 | -1.0829 | the 50% limit is the default: 25% cost 0.0292 SOL |

**Replay on wallet6's own history** (the same simulator as above; `rebuy.mjs` in the replay folder):

| Setup (wallet6 only) | Rule off | Already up 50% |
|---|---|---|
| v4.8.1: every buy, no shield | 322 copies, -15.21 | 187 copies, -6.48 (268 repeat buys skipped) |
| Every buy, with the per-trader limits and breaker | 81 copies, -5.18 | 76 copies, -2.42 |
| v4.9.0 (wash and top-up checks) | 2 copies, +0.18 | same |
| First entry only (any win cap) | -3.54 | same (it never buys a coin twice anyway) |

It never made a result worse at 50%, so it is on for every trader.

### Also

- **Tests:** new `test/first-entry.test.js` (12, through the copy engine, Telegram, the app server and
  the AI tools), `test/already-up.test.js` (7, through the copy engine and `/set`), and RP7–RP11 in
  `test/rug-replay.test.js`. Updated pins: `chat-log` C3 (a 4th kind of chat line), `rug-guard` R15 (the
  new defaults; the v4.9.0 replay variants run with the new rule off). Fixed a timing race in `ti-service` TS5 (there since v4.9.0):
  a wallet's save, 150 ms after adding it, could land during the ranking refresh under a loaded test run
  and fail the "state unchanged" check; the test now writes that save first.
- Still practice only, with the live lock on.


## v4.9.0 (18 Dec 2026): Rug shield

What happened: on 17-18 Dec one copied trader (wallet6) won 7 of its first 9 practice trades (+0.996
SOL), then two of its coins (TENEO, FOLIO) were rugged and the copies sold at -96% (-0.4827 and
-0.4796 SOL); its total came back to +0.0336 SOL. Reading its transactions showed why: every buy it
made was a **wash trade** (inside the same transaction another wallet sold it the same coins, so the
price hardly moved but copy bots saw "a good trader buying"), it already held 15M+ tokens before each
late buy, and the group dumped three bags in one transaction. The computer had also been asleep from
15:12 to 23:40 that day, so for 8.5 hours no exit rule ran (that is why two coins were sold at -97%
and two at +170%).

The rug shield (on by default; every number is a setting, group "🧯 Rug shield"):

- **Wash-trade check:** skips a buy when other real wallets (not pools) sold more than 25% of what the
  trader got, in the trader's own transaction. Pools and other program accounts are told apart from
  wallets exactly as Solana does (the ed25519 curve check, tested against real token accounts).
- **Top-up check:** skips a buy when the trader already held more than 10x what it is buying now.
- **Per-trader limits:** at most 3 open coins and 1.5 SOL from one trader at a time.
- **Crash exit:** sells at once when a coin falls 40% or more between two price checks.
- **Circuit breaker:** a crash exit, or a coin closed at -60% or worse, pauses that trader at once and
  sells its other open coins (turn "sell its other coins" off to keep them). Resume it in Wallets or
  with `/resume NAME`.
- **RugCheck (optional outside opinion):** only RugCheck's "danger" risks block; a slow (2.5 s) or failed
  answer never blocks. Note: RugCheck rated TENEO and FOLIO "warn" only, so it would not have caught them;
  the on-chain checks above did.
- **Sleep:** after a gap of 3 minutes or more the bot says how long the computer was asleep and checks
  every open coin at once. While the app window is open (not minimized), it keeps the screen on with the
  browser's standard wake lock so Windows doesn't sleep. The sure fix is Windows sleep "Never" when
  plugged in. (No PowerShell or system calls: the antivirus rule of this app stays.)
- **Off by default, available:** a share-of-all-tokens bag limit, a minimum pool size and a maximum
  share of the pool (the replay found no signal in them).
- **Where you see it:** a Rug shield card on the Overview (what is on, what it blocked today, who is
  paused), a "🧯 Rug shield: PASSED (…)" line on every copied buy, skip reasons that start with
  "🧯 rug shield:", and "rug shield" as its own group in the evening summary.

**Replay on the bot's real practice log** (152 copied buys, 22 Nov - 18 Dec 2026; 149 closed: 53 wins,
-1.6820 SOL). A skipped trade simply didn't happen; a kept trade ends as it really ended:

| Rules | Kept | Result (SOL) | Losses of 60%+ avoided | The two rugs |
|---|---|---|---|---|
| v4.8.1 (none) | 149 | -1.6820 | 0 of 6 | both taken |
| wash check only | 138 | -1.7156 | 4 | both skipped |
| top-up check only (10x) | 101 | -0.0339 | 3 | both skipped |
| per-trader limits only | 144 | -2.0462 | 1 | FOLIO skipped |
| circuit breaker only | 122 | -0.5415 | 2 | both skipped |
| **v4.9.0 defaults** | **78** | **-1.0537** | **5 of 6** | **both skipped** |

The wash check also skips wallet6's 9 earlier trades (+0.996 SOL), whose big wins and losses came from
the 8.5 hours of sleep, and its 3 coins still open on 18 Dec (1.5 SOL). The replay cannot show the crash
exit or the sleep notice (no price paths were recorded). `node tools/replay/rug-replay.mjs` prints the
table; `test/rug-replay.test.js` pins it; the data (trader addresses replaced) is
`test/fixtures/rug-replay-2026-12.json`.

- **Tests:** new `test/rug-guard.test.js` (15: every check on its own and on the real rug transactions),
  `test/rug-shield.test.js` (9: through the copy engine), `test/rugcheck.test.js` (3),
  `test/rug-replay.test.js` (6). The speed test lifts the per-trader limits (its one trader buys 30 coins).
  Whole suite on 18 Dec 2026: 667 tests, 666 pass, 0 fail, 1 skipped; tripwire: 0 forbidden calls in 373
  processes; network guard: 0 outside connections in 80 processes; copy time median 200 ms (v4.8.1: 209 ms).
  Security tests: 8 pass, 0 fail, 9 skipped (they need Linux).
- Still practice only, with the live lock on.

## v4.8.1 (11 Dec 2026)

- The Overview's profit line can be read and zoomed: point at it (or tap it) for the closed profit
  and time of a trade; **1h / 24h / 7d / All**; drag across it to zoom in; **Reset zoom** or a
  double-click shows all of it. Details under "Profit line you can read and zoom" below.
- Nothing else changed: still practice only, with the live lock on.

## v4.8.0 in short (practice-only release)

- **Practice only.** The safety lock keeps live trading off; there is no way to switch it on in this
  version. No real money is bought or sold.
- **Trader Intelligence (new):** 🏆 Traders page with a 30-day leaderboard, weekly reports (Monday
  00:00 Tbilisi), the practice portfolio, deterioration alerts and a seven-sheet Excel export; a weekly
  summary and alerts in Telegram. Information only: it never changes buy sizes, copied wallets, pauses
  or the mode. Observed (the trader's own trades) and simulated (the bot's practice copies) are never
  added together; a figure without a price is "unavailable", never 0.
- **Report cards** count coins still held (realized / still held / net) with fees and tips.
- **Reliability and safety since v4.7.0:** Telegram commands can't run twice after a crash (command
  log); restart safety (always back to practice, startup report); damaged saved data stops safely and
  can be restored; one copy at a time per data folder and bot wallet; a check for other programs
  writing `state.json`; the scam filter fails closed; an emergency stop; skip records.
- **Upgrading:** quit v4.7.0 (on a server: `systemctl stop` **and** `disable` its service), extract
  v4.8.0 into a new folder, copy `.env`, `bot-wallet.json` and `data` into it, start it. **Never run
  v4.7.0 and v4.8.0 at the same time** against the same data folder, and never two copies with the same
  bot wallet or Telegram bot on any computer. Going back to v4.7.0 works on v4.8.0's data (tested); see
  the README.
- **Moved to v4.9.0:** the R4 sale-safety decision functions; the copy-gap alert; changing alert
  thresholds in Settings; corrections to past weekly reports; drawdown dates and liquidity risk in the
  Excel export; the older network-guard gaps listed under Step 5.

## Development record

Every entry is practice-mode and fake-service work. Nothing here enables live trading or changes the
trading strategy, signing, wallet or execution code.

## Telegram command safety (R1–R3), before Step 1

The problem: Telegram keeps a message until the bot next asks for messages, and v4.7.0 remembers
what it has handled only in memory. After a crash, the restarted bot can run a typed command again
(R1). A repeated `/sell 1` sells the next coin in the list (R2). A repeated `/resume` can undo a later
Pause tap (R3). Plan: a command log in `state.json`, in stages A–F, each reviewed before the next.

### Stage A: tests only (no `src/` changes)

- `test/fakeworld.js`: the fake Telegram follows the real confirmation rule (a request for messages
  from number N deletes everything below N; the rest is delivered again). Also: `limit`, a record of
  the requests, `say`/`tap` return the update (`say` can backdate it), `unconfirmed(u)`, and a hook for
  crash tests. All 115 existing tests pass with it.
- `test/telegram-replay.test.js`: the replay tests from the investigation, moved into the repository.
- `test/crashkit.js` + `test/crashkit-child.mjs`: run the app in a separate process and kill it hard
  (or stop it like closing the window) at a chosen moment, just before the fake answers a chosen
  Telegram or Jupiter request. A child stops by itself if the test process disappears.
- `test/telegram-crash.test.js`: crash, replay and conflicting-command tests.
- Tests for behaviour that later stages add are marked `todo` with their stage. They run and report,
  but don't fail `npm test` until their stage removes the mark. In Stage A, all 17 fail against
  v4.7.0 for the expected reason. One more finding came out of them: v4.7.0 saves 150 ms after a
  command, and the bot asks for new messages sooner, so a hard kill at that moment loses the
  command's result (e.g. a `/pause`) and then runs the command again.
- `test/long/grand47.mjs`, two fixes needed by the stricter fake:
  - "Bot caught up with Telegram" now means "Telegram holds no unconfirmed messages". It used to
    read the last message from the fake's list, which now empties once messages are confirmed.
  - An exception that escapes the test script now ends the run as a failure (exit code 1). It used
    to leave the run hanging.

### Stage B: command log and duplicate skipping (`src/` changes)

- `src/telegram.js`: a command log in `state.json` (`telegram.handled`, `telegram.open`).
  - **Duplicates:** an update is skipped only if its update number **and** its identity (chat +
    message for a typed message, the tap's own id for a tap) are already in the log. There is no
    "below the last number" rule, so a genuinely new message is accepted even when Telegram's
    numbers restart lower. Entries are kept for 24 hours (at most 500).
  - **Before a command runs:** "in progress" is saved to disk at once. If that save fails, a command
    that only shows something still runs; anything else is refused with a message ("I couldn't save
    to disk, so I didn't run … Nothing was done.").
  - **After it runs:** it is marked handled and saved at once, in the same write as what the command
    changed, before the bot asks Telegram for more messages.
  - **After a restart:** a command that was interrupted is not run again automatically, unless it
    only shows something (then Telegram's re-delivery shows it again). You get a message: "I
    restarted while I was running … It may or may not have finished, so I didn't do it again."
  - The text of messages to the AI is never stored, only the word "text".
- `src/commands.js`: `riskOf()` says whether a command only shows something ('view') or not
  ('action'). No command was changed.
- `src/store.js`: an empty `telegram` default (an old `state.json` loads with an empty log).
- `src/index.js`: gives the Telegram part the command log and `riskOf`.
- Moved from Stage C into Stage B, because Stage B's requirements need them: the "in progress"
  record, the refusal when it can't be saved, and not re-running interrupted commands. Stage C still
  adds `/sell` bound to the coin address and messages naming the coin.
- Compatibility: v4.7.0 state files load with an empty log; v4.7.0 reads new state files normally
  and keeps the log when it saves (tested against an exact copy of v4.7.0's `store.js` in
  `test/fixtures/store-v4.7.0.js`).
- Tests: `test/command-log.test.js` (10 new); R1, R2, R3, the batch, save-failure and AI tests are no
  longer pending; new crash tests for an interrupted `/sell 1`, `/status` and tap, a view when saves
  fail, and the disk breaking in the middle of `/sell 1`. The crash kit's disk fault now starts when
  the message arrives (`failSavesFrom`) or once the command is running (`failSavesDuring`).
- Unchanged: trading, the wallet, signing, Jupiter, the AI files, the dashboard, settings and limits.
- Known, not changed here: a disk error in the bot's own background saves still stops the bot, as
  in v4.7.0. After the restart the interrupted command is not run again (tested). Saves are Stage E.

### Long test: Chrome is always closed

- `test/long/grand47.mjs` closes its Chrome however the run ends, failures included.
- Why: the 6-minute run after Stage A produced 441 buys instead of 548–566. The same code on a
  clean machine produced 548, and its event-loop delay was at most 53 ms against 1,367 ms in the
  441 run. So the machine was busy during that run; the stricter fake was not the cause. The
  likely cause, not provable because the machine restarted in between: Chrome left running by two
  earlier failed runs.

### Stage C: sales are bound to exact coin addresses (`src/commands.js`, `src/telegram.js`, `src/index.js`)

- **`/sell N` asks first.** It names the coin by symbol and address ("Sell $PEPE (Abc1…xyz9)?") and
  says which list it means.
  - N means #N on the **last positions list the bot showed you** in Telegram (saved as addresses,
    per mode, in `state.telegram.shown`), or the current list if it hasn't shown one. It is never
    counted again later.
  - If that coin is already closed: "#1 on the list I showed you … was $COIN1, and it's already sold.
    I didn't sell anything else."
- **One-time "✅ Yes" buttons.** Every sell confirmation (🔴 Sell → Yes, `/sell N`, `/sell $SYMBOL`,
  Sell all, AI-prepared sells) points to a record in `state.telegram.confirms` with the exact coin
  addresses.
  - A record works once. After it's used or you said "No", the button sells nothing and says so.
    Records are kept for 24 hours; after that the button says it has expired and sells nothing.
- **Sell all** lists the exact coins and sells only those. A coin bought after the question is not
  included.
- **`/sell $SYMBOL`** asks first (symbols aren't unique). If two open coins share the symbol, nothing
  is sold and the list is shown.
- **`/sell ADDRESS` and `/sell all`** still sell at once, by address.
- **Before any sale begins**, the coin addresses are added to the command's "in progress" record and
  saved to disk. If that save fails, the sale is refused with a message naming the coins, and
  nothing is sold.
- **A coin that is already closed** (sold elsewhere, or by a racing sale) is reported: "… was already
  sold, so I didn't sell it again. Nothing else was sold." No other coin is ever tried instead.
- **After a restart, an interrupted sale** is never repeated. The report names each coin (symbol and
  address) with one of:
  - **sold:** only when a sell of that coin is recorded after the command started;
  - **still open:** comes with a 🔴 Sell button that asks first;
  - **unknown:** no longer open but no recorded sell, or listed as open in live mode, where the sale
    may have gone through on the chain.
- **Buttons from before Stage C:** an old "Yes" (`s!`) still sells only the coin whose address it
  holds. An old "Sell all" (`sa!`) sells nothing, because it can't say which coins it showed; it
  shows the current list instead.
- Not changed: `trader.js` (sales still go through `sellPosition` by address, as before), the
  wallet, signing, Jupiter, the AI files and the dashboard.
- Tests:
  - `test/sell-binding.test.js` (14 new): a moved list, a stale button, reuse, No, expiry, Sell all
    with a later coin, a racing sale, two taps in one batch, a repeated symbol, sale by address,
    old-style buttons, and the restart report (sold / still open / unknown).
  - The crash tests for sales use the confirmation flow, plus three save-failure tests (when
    `/sell` arrives, when the Yes tap arrives, when the addresses are saved).
  - The seven replay tests now check both ways: with the command log off, the command really runs
    twice and gives the same result; with it on, it runs once.
  - `app.test.js` and `e2e.test.js` now check that the Yes button is one-time and bound to exactly
    the coin.

### Stage D: the backlog after a start is planned before anything runs (`src/telegram.js`, `src/commands.js`, `src/index.js`)

- **The plan.** On its first check of Telegram after a start, the bot takes everything that piled
  up, plus a command that was interrupted, and decides about each item before running any of it.
  The decisions (skipped items marked handled, the interrupted record closed, safe defaults) are
  saved first.
  - "Sent while the bot was off" means dated before the Telegram part started, with 2 s of slack.
    A message sent after that is handled as usual.
  - While further checks come back full (100 messages), they are planned the same way.
- **Groups.** Each command or tap belongs to what it changes: buying paused, mode, one setting
  (setting names are normalised, so `/set buy` and the buy-size buttons match), a wallet's
  existence, a wallet's size / pause / name. **Latest choice:** in each group only the newest item
  counts; older ones are skipped and listed as replaced.
  - If the newest is a tap (taps are still never run from the backlog), a typed command over
    2 minutes old, or a command needing a fresh confirmation, nothing in that group runs. You're
    told the current state and, for pause/resume, given a button.
- **Money commands** sent while the bot was off (`/sell ADDRESS`, `/sell all`, `/live CONFIRM`)
  never run from the backlog. They ask again with a fresh, one-time confirmation. `/live CONFIRM`
  shows the live checklist and never switches mode by itself.
- **AI messages** sent while the bot was off are not run. You're told the time and asked to send
  them again; the text is never shown. Keyboard buttons (e.g. "📊 Positions") still open their screen.
- **Typed commands older than 2 minutes** are still not run (as in v4.7.0), and are now listed with
  their time instead of being dropped silently.
- **Interrupted settings commands** (`/pause`, `/resume`, `/resume NAME`, `/set`, `/size`,
  `/rename`, `/add`, `/remove`, `/practice`) run again only if nothing newer is in their group, and
  if they are under 2 minutes old. `/pause` and `/practice` are re-applied at any age. You're told
  each time.
  - **Safe default:** if an interrupted `/pause` or `/practice` meets a newer conflicting choice
    that can't be confirmed (a tap, an old command, or one needing a fresh confirmation), the bot
    is paused / in practice, and you're told why. A newer choice that can be run wins.
  - Everything else interrupted (sales, `/live CONFIRM`, `/check`, AI messages, taps) is never run
    again, as in Stages B–C.
- **The outbox.** Restart notices (interrupted commands and sales, the backlog summary) are saved
  in `state.telegram.outbox` before they are sent, and removed once Telegram has them.
  - A notice Telegram refuses or can't receive is retried every 15 seconds while the bot is
    checking Telegram, for up to 24 hours, then written to the bot log and dropped.
  - If the bot stops after Telegram may have taken a notice, the resent copy starts with "(I may
    have sent this already.)".
  - Refusals because the disk can't be saved are sent directly, because they can't be stored.
- The old "While I was off, you tapped N buttons" message is kept word for word inside the notice.
- Unchanged: trading, the wallet, signing, Jupiter, the AI files, the dashboard, `store.js`. The
  new data is inside the existing `telegram` field, and v4.7.0 ignores it.
- Tests:
  - `test/backlog.test.js` (26 new): pause/resume, practice/live, money commands and AI messages
    from the backlog, interrupted commands (re-applied, the newer choice wins, safe default, old,
    from the saved record alone), wallet groups, and the outbox (refused then delivered, saved
    before a crash, older than 24 hours).
  - Five new hard-kill tests in `test/telegram-crash.test.js`, including the outbox's "possible
    repeat" mark.
  - "Run twice, same result" tests for `/size`, `/resume NAME`, `/rename` and `/practice`.
  - The 3 pending Stage D tests are no longer pending.
  - Test kit: the fake Telegram can answer with an error; the crash kit can let Telegram take a
    message just before the bot dies.

### Stage E: forced disk saves (`src/store.js`)

- **`saveNow()` now writes durably** (`writeFileDurable` in `src/store.js`):
  1. write `state.json.tmp`;
  2. force it onto the disk (`fsync`) and close it;
  3. rename it over `state.json`;
  4. on Linux / macOS, force the folder entry onto the disk too. Windows has no such call; its
     file system journal records the rename.
  - Before, a power cut could leave an empty or garbled `state.json`, and the bot would then start
    with empty settings, wallets and positions.
- **Windows rename retries.** If another program holds `state.json` for a moment (antivirus, the
  search indexer, OneDrive), the rename is retried up to 5 times, 20 ms apart. Other errors, or a
  rename still blocked after that, fail as before.
- **Failures are unchanged.** Any failed step throws as before, and `state.json` stays as it was. So
  the Stage B–D protections still apply (a command is refused if its "in progress" record can't be
  saved).
- **Not changed:** how often the bot saves (150 ms after a change), what it saves, how a broken
  file is loaded, the daily backups, `.env` writing, and how `bot-wallet.json` is created.
- **`tools/perf/save-cost.mjs` + `Measure disk saves.bat`:** measure the cost on your own PC (made-up
  data in a temp folder only; no paths or names in the output). Results go to
  `tools/perf/save-cost-results.txt` (in `.gitignore`).
- **Tests:** `test/store-durability.test.js` (11 new):
  - the order of the steps, Linux and Windows;
  - the force-onto-disk step failing (an error, no rename, old file intact, the Stage B refusal
    still works);
  - a blocked rename retried, still blocked, or a different error;
  - a half-written temp file ignored;
  - 200 hard kills of a process saving non-stop: `state.json` was complete every time, and 76 of
    the kills landed in the middle of a write;
  - the measurement program itself.
- `test/telegram-replay.test.js`: five tests now wait until the command is marked done before they
  stop the bot. Stopping earlier means the command was interrupted, which Stage D handles
  differently (an interrupted `/pause` is re-applied). One run failed that way once the slower
  saves widened the gap.
- **Measured here (Linux, 150 KB):** a save takes 1.6 ms (median) instead of 0.45 ms. During a burst
  at the bot's highest save rate, the wait for other work stayed under 5 ms worst-case, as before.
  **Windows not measured yet:** run the `.bat` on the PC.

### Stage F fix: money commands from the backlog always ask again (`src/commands.js`)

- **The defect, found by the 300-scenario random crash run** (8 of 300 scenarios broke rule 2:
  seeds 17, 42, 73, 76, 162, 258, 276, 277). A `/sell ADDRESS` or `/sell all` sent while the bot
  was down, within about 2 seconds before it started listening, was sold at once instead of asking
  for a fresh confirmation. The cause: the Stage D planner decides "sent while the bot was off" by
  comparing Telegram's time with the start time, with 2 seconds of slack for clock differences.
- **The fix:** in a backlog plan, `/sell ADDRESS`, `/sell all` and `/live CONFIRM` **always** ask for a
  fresh confirmation, whatever their time. No clock comparison decides whether a sale or the live
  switch runs. The only cost: a money command typed in the first moment after the bot starts
  listening gets one extra tap.
- **Known limit, unchanged:** a message to the AI sent while the bot was off, within about 2 seconds
  before it started listening, is answered like a message sent while it was running. The AI can
  change settings but cannot sell (sales are buttons that ask first).
- **Regression tests:**
  - `telegram-crash.test.js`: `/sell ADDRESS`, `/sell all` and `/live CONFIRM` sent 0 s and 1 s
    before an immediate restart. Nothing is sold, each asks again, and the bot stays in practice.
  - `backlog.test.js`: a planner test where money commands dated after the start still ask.
  - All three fail without the fix and pass with it.

### Stage F.2: long-test timing per phase

- `test/long/grand47.mjs` reports, for each phase, dashboard reply times (median, 95th percentile,
  worst) and the event-loop delay (95th percentile, worst), plus the 5 slowest dashboard replies
  with time and phase. Warnings (dashboard 95th percentile over 100 ms, or event-loop delay over
  500 ms) are reported, not counted as failures.
- The project-folder path now works on Windows too (`fileURLToPath`).
- `test/long/random-crash.mjs`: its report explains why the guard's process count is low (bot
  copies killed with SIGKILL write no summary line; blocked connections and real key reads are
  recorded the moment they happen).
- **Results (Linux):**
  - 6, 12 and 20 minutes: 0 problems and 0 timing warnings. All four checks passed, and every buy
    was accounted for.
  - Dashboard: median 2–3 ms, 95th percentile 7–9 ms, slowest single reply 15 / 26 / 48 ms.
  - Worst event-loop delay: 24 / 20 / 69 ms.
  - Guard: 0 outside connections. Trap: self-check passed, only Chrome's own calls to Google were
    caught (all refused).

### Stage F.3: security tests on other systems; a Windows test runner

- `tools/security/test/security.test.mjs`: checks that need git or unzip are skipped only off Linux
  and only if the tool is missing ("not available on this computer: git"). The Chrome trap check is
  skipped off Linux as "Linux-specific". Each skip shows its reason. **On Linux nothing is ever
  skipped:** a new first test fails if git, unzip or Chrome is missing. The scanner, guard, trap and
  hook code is unchanged.
- `tools/windows/Run tests.bat` + `run-tests.mjs` (+ README): run every bot test, 30 random crash
  scenarios (seeds 1001–1030) and the security tests, all under the network guard. The summary
  (counts, failures, skips with reasons, the guard's record; no paths or user names) goes to
  `tools/windows/test-results.txt` (in `.gitignore`).
- **Linux check:** the security tests ran 15 of 15 with 0 skipped. The runner reported 250 of 250
  bot tests, 30 of 30 scenarios with 0 problems, 15 of 15 security tests with 0 skipped, and a
  guard record of 0 outside connections and 0 real key or `.env` reads.
- **Checked off Linux with a simulated Windows without git:** 7 security tests ran and 8 were
  skipped, each with its reason (7 for a missing tool, 1 Linux-specific).

### Stage F.3b: the git checks also need a git copy of the project

- The Windows test zip is not a git repository (`git archive` leaves out `.git`). With git
  installed, the git-based security tests would have failed with "not a git repository". They
  now also need "a git copy of the project": off Linux they are skipped with that reason
  ("not available on this computer: a git copy of the project"). On Linux, a missing git copy is a
  failure, never a skip.
- Checked with a simulated Windows that has git, in an extracted zip: 7 ran, 8 were skipped, each
  with its reason. On Linux: 15 of 15 ran, 0 skipped.

## Restart safety (roadmap R1: L1, L10, L18, L19)

Name clash: the earlier "R1–R3" above were the Telegram problems. This R1 is the v4.8.0 roadmap
stage: restarts always return to practice, live positions stay managed, a reliable startup notice,
and protection when the bot wallet changes. In three commits, each reviewed before the next.

### R1.1: no test may go live, sign or execute (tests only, plus one behaviour-preserving split)

The rule is absolute: no test switches the running bot to live mode, signs anything or executes a
trade, even with fake services, throwaway keys or the network guard.

- `test/no-live-tripwire.mjs`, loaded into every test process. It replaces, with a recorder that
  also throws: `CopyTrader.setMode('live')`, reading a live mode, saving a live mode,
  `CopyTrader.liveSwap`, the real and fake Jupiter execute, and every Node signing call
  (`crypto.sign`, `crypto.createSign`, WebCrypto `subtle.sign`, the named `sign` import). Each hit is
  written to a ledger file at once and marks the process as failed, so a hit can't be hidden by code
  that catches errors (`liveSwap` does).
- `test/run.mjs` (`npm test` now runs it): creates and checks the ledger, starts node with the
  tripwire both as `--import` and in `NODE_OPTIONS` (so child processes have it too, before any of
  their code), keeps any `NODE_OPTIONS` already set (the network guard), and after the run fails if
  the ledger can't be read, has any hit, or fewer processes reported the tripwire than there were
  test files. `--script FILE` runs a long test the same way. The Windows runner uses it for all three
  of its runs and reports the tripwire result for each.
- Every test file, crash-kit child, durability child and long test refuses to run without the
  tripwire.
- `test/no-live-tripwire.test.js`: the tripwire is present in each test process and in children;
  every route is caught (direct calls, the Telegram `/live CONFIRM` and 💰 tap, the dashboard live
  switch, all signing calls; run in a child with its own ledger); the bot never imports test code or
  replaces `liveSwap`/`setMode`; signing exists only at `wallet.js` (`crypto.sign`); no test switches
  to live directly; `npm test` is the launcher.
- `src/trader.js`: `copyBuy` now calls `copyBuyAs(this.mode, …)`, the same body as before. Tests call
  `copyBuyAs('live', …)` with recording stand-ins while the bot stays in practice. No change in what
  the bot does.
- Converted tests (nothing goes live, signs or executes any more):
  - `trader.test.js`, 4 live tests: the live buy and sale paths with a wallet that has only an address
    and a recording stand-in for `liveSwap`. Kept: one buy request, the price-check order is the one
    used, a failed sale is tried again and sells what the wallet really holds, an unknown buy result
    is never retried and is tracked if the tokens arrived, the fee reserve refusal, no second trade
    when the price ran away. No longer checked here: that the real `liveSwap` retries inside itself
    and that a real signature verifies (that would need signing).
  - `stress.test.js` live: 15 buys at once through the live path with stand-ins: one request per
    position, no order used twice. No longer checked: signature validity.
  - `e2e.test.js` (💰 tap) and `app.test.js` (dashboard): a recording stand-in on that bot's
    `setMode` proves the confirmed request asks for live exactly once; the bot stays in practice.
  - `wallet.test.js`: the RFC 8032 key test now *verifies* the RFC's published signature with our
    key (no signing). The three `signTransaction` tests use the tripwire's recording stand-in for
    `crypto.sign`: they check exactly which bytes would be signed, with which key, where the
    signature goes, the signer index and the transaction id. No longer checked: that a real
    signature verifies (Node's own crypto; the RFC check covers the key).
  - `store.test.js`: the backup test changes `paused` instead of saving a live mode.
  - `test/long/grand47.mjs`: the fake live phase (switch to live, real signing on a fake chain) is
    replaced by prepared live positions written into the saved state during the restart (mode stays
    practice), managed through a recording `liveSwap` stand-in: a stop-loss, a copied sale and a
    missed sale must each happen for the right reason; any live buy attempt is a violation. No longer
    covered end to end: live buys copied in the whole app (covered by the trader tests above).
- `test/helpers.js`, `test/fakeworld.js`: the fake Jupiter execute (and the fake `/jup/execute`
  route) is now a tripwire hit.
- `tools/security/test/security.test.mjs`: the pinned `npm test` script value is now
  `node test/run.mjs` (the check itself is unchanged).

### R1.2: every start is in practice; a durable startup notice (`src/startup.js`, `src/index.js`)

- **Always practice at start (L1).** Right after `state.json` is loaded, before anything can trade,
  the mode is set to practice, whatever was saved (`live`, an unreadable value, or nothing). Positions
  are not touched: live positions keep every exit (copied sells, stop-loss, take-profit, trailing stop,
  the ladder, the missed-sell check, manual sales), because sales use each position's own mode.
  New live buys need the existing confirmation again (`/live CONFIRM`, 💰 Go live, or the dashboard).
- **The startup notice goes through the durable outbox (L10).** It is put into the outbox and saved
  **in the same disk save as the switch to practice**, so a crash can't lose it or the fact that the
  bot was live. It says: the mode, whether it was live before, practice and live position counts,
  whether live positions are still managed (and which exits are on), paused, wallets, a new bot
  wallet, and warnings (an unreadable `state.json`, an earlier start message that was never delivered,
  a failed startup save).
- **If the startup save fails:** the bot runs in practice anyway (memory), and the notice says the
  switch is **not** saved (the next start switches again). Nothing claims it was saved.
- **No misleading duplicates:** starts before a notice was delivered become one notice ("Started 3
  times since 20:01"); a notice that may already have reached you is replaced and says so. Quick
  restarts with nothing changed within 10 minutes of a delivered notice are summed up in one message
  when the window ends ("I restarted 2 more times since …"). A restart from live, changed counts, a
  warning, a new wallet or an unreadable mode is always reported at once.
- **"Delivered" only when Telegram confirms** (`src/telegram.js` records it). A notice that can't be
  delivered for 24 hours is dropped as before, and the next start says so. `/api/state` has a
  read-only `startupNotice` (queued, delivered, pending, dropped, quiet restarts); no controls.
- `src/store.js`: an unreadable `state.json` is still handled as before, and is now reported in the
  startup notice.
- The three "Live mode is ON" messages (two in Telegram, one from the dashboard) and the dashboard's
  switch dialog now say: "After any restart, Alex Bot returns to practice mode. Fresh explicit
  confirmation is required before new live purchases."
- Tests: `startup-notice.test.js` (8), `live-position-management.test.js` (8), `restart-safety.test.js`
  (10, whole app with the crash kit), one more check in `app.test.js`. The crash kit gained
  `failSavesAtStart` and per-copy recording stand-ins for `liveSwap`/`setMode`. Saved live modes come
  only from prepared state files; no test goes live, signs or executes.
- Test harness only: in the crash kit's test-only "no command log" mode (the counter-check), the
  startup notice is sent directly, as v4.7.0 did, because without the command log there is no outbox.
  The counter-check is unchanged: 12 of 25 caught, the same seeds as before.

**Defect found while testing R1.2, recorded for R2 (L20, Low, latent):** after `app.stop()`, a
stopped bot can still handle a Telegram message from a poll it was already waiting on, and save
`state.json` (`Telegram.stop()` only sets a flag). Reproduced with a script outside the project. The
real app always exits its process right after stopping, so this can't happen there today; it would
matter if the bot were ever stopped and restarted inside one process, or for two writers (R2). Not
fixed now. The long test restarts inside one process, so its restart step now switches off the stopped
copy's saves (as if its process had exited) and checks, byte for byte, that the prepared state file is
unchanged right before the new copy starts; any change fails the test. (This race was also in the R1.1
version of the long test, which passed because no message arrived at that moment.)
- Long test, screen-leak check (test only): it now compares two reference measurements of the
  **same** dashboard screen (Overview, no panel or dialog, top, fixed 1920x1080, traffic held, page
  settled and garbage collected), early in the run and at the end, instead of two snapshots of
  whatever screen was open. The thresholds are unchanged (2.5 times the elements and over 3,000; 60 MB
  of page memory); a reference that can't be taken is a violation. Why: a 20-minute run failed with
  1,895 → 4,883 elements although its final count was lower than in runs that passed and page memory
  stayed at 1.3–2.8 MB; counts differ between screens (about 1,900 to 15,000). Details in
  `test/long/README.md`.
- Correction (27 Nov, R1.2 review): `test/long/README.md` said the Overview's lists were capped at
  20 trades, 10 skips and 10 round trips (those are the Results panel's limits) and that the chat
  history held up to 150 messages. The 150 limit applies only to the copy saved in browser storage;
  the transcript in the page is not capped (defect L21, recorded for a separately approved fix). The
  README now lists the Overview's real limits and the limits of the screen-leak comparison:
  background updates continue during the measurements, the hidden transcript and the closed side
  panel differ between them, and `chatMessages` counts only typed messages. Code, check and
  thresholds unchanged; the R1.2 test results stand.

### R1.3: the global live lock, wallet identity, state preservation, L19

**Global live lock until R4 (`src/wallet-identity.js`, `src/trader.js`).** `LIVE_LOCK` is a constant in
the code; no setting, environment variable, file, backup, command, dashboard action or AI action can
change it. It refuses every live buy, every live sale, switching to live mode and every real `liveSwap`.
The guards are the first statement of `copyBuy`, `doBuy` (before any side effect), `sellPosition`,
`doSell` (before the balance read and both places that remove a position), `liveSwap` and `setMode`
(through `liveSwitchRefusal`). Telegram (`/live CONFIRM`, 💰, `/sell live …`, 🔴, old "Yes" buttons, sell-all,
AI-prepared buttons) and the dashboard refuse first, with: "The bot will not sell live positions while
the safety lock is active. No sale was attempted." / "Live mode stays off while the safety lock is
active. Nothing was changed." Live positions are watched: each refused sale is recorded as a blocked
exit (one record per trader sale, per coin and kind, or per coin and source; at most 20 copied-sale
records per coin and 500 in all, then counters) and alerted at most once per kind per coin per 24 h,
plus once per new trader sale, with a one-time "Mute alerts" button bound to the exact position. No
R1.3 message points to selling in another wallet app. Practice is unchanged. Field upgrades
(`prepareTraderTracking`) skip live positions, so their records stay exactly as saved. Decision Z (a
zero balance never deletes a position) is covered by the `doSell` guard.

**Pure functions (behaviour-preserving):** `liveSaleAmount` (the live sale amount) and `buildPosition`
(the position record; live positions also record `buyWallet`, the public address of the buying wallet,
which proves only which wallet bought). Live execution and retries are tested in R4.

**Wallet identity, holds and permanent markers.** At start, before anything trades, the loaded wallet is
checked against the live positions: an identity hold is set for older positions without `buyWallet`, a
newly created wallet, a changed wallet, a damaged identity record, quarantined entries, or an unreadable
marker file. A hold is status and marking only (the lock already refuses all live trading) and is saved in
the same forced save as the switch to practice. Every live position present during a hold gets a
permanent marker, kept in the state and in the append-only `data/sale-locks.jsonl`; the two are merged at
start, so an old backup can't remove one. Lifting a hold (e.g. the original `bot-wallet.json` restored)
never removes a marker, never unlocks a live sale or buy, and never overrides the lock; only R4's
recovery procedure may address markers. Finalized `getTransaction` lookups (`rpc.getTransaction` gained a
`commitment` option; the default stays `confirmed`, the old-RPC fallback keeps the commitment) are
diagnostic only: they name likely original wallets and never lift a hold.

**State preservation (`src/store.js`, `src/preserve.js`, `src/index.js`).** Safe stop (no trading in
either mode; nothing written, renamed or deleted; the owner is told directly; the dashboard shows it):
an unreadable `state.json` (it used to be renamed to `.broken-…` with an empty start), a missing
`state.json` while backups, `.broken`, temp or preserved files exist, or a bad position structure.
Damaged live entries: the exact original file is copied first to `data/preserved/` (unique name, `'wx'`,
never overwritten, fsync, read back, folder fsync where supported), then the entries move to
`state.quarantine` with the original embedded (`{ base64, sha256, size }`, checked before the save), and a
hold. The forced save on that path writes a uniquely named temp file and renames it only if `state.json`
still has exactly the bytes read at start; afterwards the saved copy is read back. Any failure: safe stop.
The parsed quarantine copy is only a convenience (JSON keeps the last of duplicate keys and loses digits
past 2^53); the original bytes are the authoritative record.
- *Durability:* a process crash at any point leaves at least one exact copy of the original. After an
  operating-system crash or power loss, Linux guarantees the preserved file (contents and name) is on
  disk before `state.json` is rewritten, if the drive honours flushes. On Windows, Node can't fsync a
  folder ("folder sync unavailable", not a failure): the preserved file's contents are flushed, but that
  its name is on disk first is not guaranteed; the embedded copy covers it, as expected from NTFS but not
  guaranteed. A drive that ignores flushes defeats any guarantee.
- *Concurrency:* the check detects another program changing `state.json` during start-up, on the
  malformed-entry path only. A change in the one-call gap between the last comparison and the rename
  can't be detected and would be overwritten. R1.3 does not prevent concurrent writers: the
  coexistence rule stays mandatory; R2 adds locks and the writer check for all saves.

**L19:** sell confirmations are bound to the exact position (`mode`, coin, `openedAt`, `buyTx`). A stale
"Yes" never sells a newly opened position of the same coin; old records without a binding are refused;
old "Yes" (`s!`) buttons ask again; `/sell N` refuses a listed position that was closed and bought again;
the sell questions show when the position was opened; single dashboard sales and AI-prepared dashboard
buttons are bound too.
- *Applies in practice and live (deliberate exception to "practice unchanged").* The R1.3 approvals
  said practice behaviour stays unchanged except for safe stop; L19 changes how practice sales are
  confirmed. Alex accepted this on 29 Nov as a clarification of the earlier approvals; it does not
  allow any other practice change.
- *Single dashboard sale:* needs the position's `openedAt`. A request without it is refused with
  "…Nothing was sold. Refresh the page and try again."
- *Dashboard "Sell all" and the panic button (review decision 3, 29 Nov):* they sell every position
  open on the server at that moment, as in `90fe41d` (no list from the page, so a position bought after
  the page last refreshed is sold too). The result counts against that: "Sold X of the Y positions
  open." The R1.3 commit `4ba5aab` had made both send the page's list, which could leave out positions
  opened in the last 2.5 seconds; that is reverted.
- *AI-prepared "Sell all" (review decision 4):* stays bound to the positions that answer showed. The
  result says how many were sold, any shown positions that were closed or bought again since, and that
  newer positions were not included (with their number).

**Dashboard:** a read-only banner ("Live trading is locked by the safety lock: live positions are
watched, not bought or sold.") with any hold, its checks, likely original wallets, blocked sales and
quarantine; live sell buttons are shown as locked. No new controls.

**Requirement changes in existing tests (approved; old → new):**
- `live-position-management` 1–7: one stand-in live sale per trigger → one blocked-exit record of the same
  kind, fraction and reason, 0 stand-in calls; amounts through `liveSaleAmount`.
- `trader.test` live buy + sale, unknown buy outcome, order reuse; `stress` 15 live buys: executed through
  stand-ins → refused at the `doBuy` guard with 0 side effects; records and amounts through the pure
  functions (execution: R4). The fee-reserve refusal is unchanged, plus "doBuy never called".
- `restart-safety`: "still managed with real money" → watched, never managed, plus the hold line;
  `/live CONFIRM` asked for live once → refused, nothing asked for; "exactly three places can switch to
  live" → none, and `setMode` refuses live first; the quick-restart fixture uses a practice position
  (live positions without `buyWallet` now always set a hold, which is important and never held back).
- `startup-notice`: the notice text (watched, not sold; live mode stays off).
- `e2e`, `app.test`: `/live` "not enough SOL", "Yes, use real money" and one live request → the lock's
  text and refusals, no "use real money" button, 0 requests.
- `no-live-tripwire` self-test: Telegram `/live CONFIRM`, 💰 and the dashboard used to have to hit the
  tripwire → each must now be refused by the lock with its message and 0 hits; added: the app's own
  trader `setMode('live')` must still hit the tripwire. The `copyBuy` shape check includes the guard.
- `store.test`: a damaged file renamed and an empty start → safe stop, nothing renamed or written.
- `sell-binding`: old `s!` buttons sold at once → they ask again, bound to the open position.
- `grand47`: the three live exits sold through a stand-in → recorded as blocked exits, 0 live swaps;
  dashboard random sales send `openedAt`.
- `live-routes` (added 29 Nov, nothing removed): the L19 dashboard test also checks that the refusal
  says to refresh the page; new tests for review decisions 3 (server-side "Sell all" and panic button,
  page sends no list) and 4 (AI "Sell all" bound, result wording, a shown position bought again).

**Not in R1.3:** R2 (saves, locks, writer check for all saves; the background save behaviour is
unchanged), R3 (recovery itself; only "stop and preserve" is brought forward), R4 (live-sale safety,
verification of purchases, the unlock), R-b.

### Test kit: random crash test rule 4, completion-marker race (30 Nov)

Found while verifying R1.3: seed 80 broke rule 4 ("buying ends paused, but your last completed choice
was resume") 4 times in 200 runs on the new code **and** 4 in 200 on unchanged `95c8021`. Cause: the
crash-kit child wrote its `ran` marker only after the bot's command log had already saved the command
as handled; a kill in that 1–3 ms window made rule 4 treat a finished `/pause` as interrupted, while
the bot (correctly) stayed paused and gave no "I restarted…" notice. The bot behaved correctly.

- `test/crashkit-child.mjs`: new `handlerEnd` record with the exact Telegram update ID, written when
  that update's command returns (not if it throws, never ran, or the process died first).
- `test/randomcrash-kit.js`: `completedAt()` counts a command as finished when `ran` was seen (as
  before), or when the same update's `handlerEnd` (same update, same process, after its `run`) exists
  AND the bot's saved command log lists that update as handled. Records of another update or process
  never count. Rule 4 moved into an exported `rule4()`; its assertion and accepted messages are
  unchanged; no other rule changed.
- `test/randomcrash-rule4.test.js`: 10 tests (C1–C6 completion cases, R1–R4 the whole rule).
- Evidence: seed 80 × 200 with the fix: 0 failures on the new code and 0 on `95c8021` + the kit files
  (was 4 and 4); the counter-check still catches 12 of 25, same seeds and rule counts.

### R1.3: "Sell all" as one operation, and the after-wait check on sales you confirm (30 Nov)

Decided with Alex on 30 Nov (design reviews B1–B5, outcomes, dashboard disconnects). Practice only;
the global live lock and every live guard are unchanged (live "Sell all" is refused by the lock before
any of this runs).

- **One operation (`src/sell-all.js`)** for the dashboard's "Sell all", the panic button, the AI
  "Sell all" (dashboard and Telegram), Telegram's "Sell all" question and `/sell all`.
  - *One at a time per mode, shared by all of them.* A second request starts nothing and gets the
    running operation (ID, where it came from, progress): HTTP 409 on the dashboard, a reply in
    Telegram (the "Yes" button stays usable). In memory only: after a restart there is no lock and no
    record (restart recovery is a separate, later design).
  - *Fixed at confirmation* (when the request arrives, or when "Yes" is tapped): every position open
    then, or the listed positions that still match then. Positions opened later are never part of it.
  - *Checked twice:* right before each position's turn, and inside `sellPosition` after any sale of
    the same coin has finished (`expect`, below). A closed position is `alreadyClosed`; one bought
    again is `reopened` and the new position is never sold.
  - *Outcomes:* `sold` (a recorded sale), `failed` (only a confirmed practice failure: the paper
    sale's price request failed before anything was recorded, or nothing was left to sell), `unknown`
    (anything not proven, including an error after a sale was recorded; every live failure would be
    unknown until R4 defines proof), `alreadyClosed`, `reopened`, `notProcessed`, plus
    `openedDuringSale` and `notIncluded` (bound lists). The first `unknown` stops the operation; nothing
    is retried automatically.
  - *Partial sales:* only recorded token amounts: `amountAtConfirmation`, `amountProcessed` and
    `amountReducedSinceConfirmation`. Earlier sales of a position: "token amount not recorded" (the
    original amount isn't stored; cost basis is not a token quantity, so nothing is derived from it).
  - *Messages:* the first sentence is unchanged ("Sold X of the Y positions open.", or the AI
    wording); more is added only when there is something to report.
- **`sellPosition` `expect` option (`src/trader.js`):** `{ openedAt, buyTx }`, checked after the
  wait for any in-flight sale of the coin; on a mismatch it sells nothing. Passed by every sale you
  confirm (the runner, Telegram single sales: `s?`, `/sell N`, `/sell ADDRESS`, AI buttons; the
  single dashboard sale). Automatic exits and copied sales pass none and are unchanged.
- **Dashboard disconnects:** the operation keeps running when the browser goes away. Every page
  "Sell all" carries a request ID saved in the browser's local storage before sending (it survives a
  refresh, a closed tab or another tab; only a random ID and two times). After a dropped connection
  or a reload the page asks `POST /api/sell-all/status` and shows one of: still running (progress),
  the bot's final report, "the bot restarted, outcome unknown", or "can't reach the bot, outcome
  unknown". It never says a sale finished without the bot's report. (`src/ui/sell-status.js`, served
  as `/sell-status.js`.)
- **Tests:** new `test/sell-all.test.js` (20 tests: binding before and during the wait, partial
  amounts, every outcome, the shared lock, Telegram, single sales, disconnect, refresh, a real
  SIGKILL restart via the new `test/dashboard-child.mjs`, a 40-second run with the server's request
  limits lowered to 2 s, the page logic and storage). Requirement change: `live-lock` LK3 finds
  `sellPosition` by name (`async sellPosition(`) instead of its full first line, so the new option
  doesn't hide it; the assertion (the live-lock guard is its first statement) is unchanged. No other
  existing test or assertion changed.
- **Limits:** no restart recovery for a dashboard "Sell all" (Telegram's Stage C restart report is
  unchanged); a practice sale finished just before a crash but not yet saved can reappear as open
  (existing save behaviour, R2); the status request is a POST (the dashboard passes a body only to
  POST requests).

### Test kit: the Chrome trap no longer crashes on a reset tunnel (30 Nov)

Test tooling only; the bot is unchanged. Found when a 12-minute long test stopped at 0.0 min with an
uncaught `ECONNRESET` (stack `TCP.onStreamRead`, in the test process). Cause: the trap's `CONNECT`
handler refused each tunnel but put no error handler on the raw socket (Node adds none), so a browser
that resets a refused tunnel at once crashes the process running the trap. Pre-existing since
`2636cb8`; a timing race, reproduced 200 of 200 times with a client that resets right after the
`CONNECT`. Fix: the refused socket ignores its own errors; every tunnel is still recorded and refused.
Regression test in `tools/security/test/security.test.mjs` (fails without the fix).

### R2: saves, one copy per folder and per wallet, the writer check, L20 (accepted design, 26 Nov)

Practice only; the global live lock and every live guard are unchanged.

- **Saves (L2, `src/store.js`).** Saves stay synchronous. A change counter: "unsaved" clears only after a
  save that started after the latest change. A save requested during a save runs once afterwards
  (nested-save guard). `saveSeq` is stored in `state.json` and grows by one per successful save. A
  failing background save no longer ends the process: it is recorded, reported once in Telegram
  ("I can't save to disk"), and retried (5 s, growing to 60 s). **While saving fails, no new buys;
  sells and exits continue.** When a save works again: reported, and buys resume.
- **Writer check.** Before every save, `state.json` must still be exactly what this copy last wrote
  (or read at start: SHA-256 and size). Changed, created or deleted by another program: nothing is
  overwritten, you are told, and **all trading stops** (no buys, no sells) until a restart. Detection
  only, after the fact: not a substitute for the coexistence rule.
- **One copy per data folder (`src/instance-lock.js`).** An OS-held slot per folder (Windows: named
  pipe `\\.\pipe\alexbot-folder-…`; Linux: abstract socket), named from the folder's real path, plus
  `data/alex-bot.lock` (computer, PID, start identity, boot, token, slot, version), created
  atomically (hard link; exclusive create where hard links aren't supported). A lock file is stale
  only when it was written on this computer, its slot is gone ("doesn't exist" / "refused" only), we
  hold our own slot, and on Linux its PID isn't running with the recorded start identity and boot. A
  blank or unreadable lock file: refuse to start, file kept. Taken before anything is read or written;
  released on stop (the file is removed only if it is still ours); a refused start changes nothing.
- **One copy per bot wallet on this computer.** A second OS-held slot named from a hash of the wallet's
  public address: two v4.8.0 copies can't use the same wallet, even from different folders.
  **Limits:** no protection across computers; v4.7.0 doesn't know these locks; not a cross-machine lock.
  The coexistence rule stays mandatory.
- **L20.** `Telegram.stop()` abandons the waiting poll (abort), runs nothing it returns, and stops
  mid-batch (the rest is delivered again at the next start). After `stop()` the store writes nothing.
- **App / command line.** A refused start shows its reason on the dashboard (no bot, nothing changed);
  the command-line start prints it and exits.
- **Tests:** `test/r2-saves.test.js` (S1–S5 saves and failures, W1–W4 writer check, L20 store and
  Telegram, K12 app), `test/instance-lock.test.js` (K1–K11, including a SIGKILL-stale lock and a
  15-round two-process race), helper `test/lock-child.mjs`.
- **Deliberate test changes (follow the accepted design, not weakened):**
  - `telegram-crash` "the disk breaks once the sale has started" expected v4.7.0's behaviour (a
    failed background save stops the bot). R2 changes that by design: the bot keeps running, tells
    you, stops new buys and keeps retrying. The test now checks that, and keeps every safety check of
    the old test: the sale ran once, a kill and restart don't repeat it, COIN2 is untouched, the
    report says COIN1 is still open.
  - The crash kit's disk fault moved from replacing `Store.saveNow` to the disk itself (opening a
    save's temp file under the test folder fails with ENOSPC), so failed saves go through the bot's
    real failure handling. All 29 Telegram crash tests and the random crash scenarios pass with it.
  - The long test's restart phase saved the stopped copy itself and then switched its saves off (the
    L20 workaround). With L20 fixed, a stopped copy refuses to save, so the test now checks exactly
    that, and compares the restarted copy with what the stopped copy actually saved on disk.
- **Windows:** named-pipe behaviour is covered here by unit tests only; the lock race on real Windows
  is part of the Windows test run on Alex's PC (release gate: lock races on Windows and Linux).

### R3: recovering a damaged or missing state.json (accepted design, 26 Nov)

Builds on R1.3's safe stop ("stop and preserve"); practice only; the live lock is unchanged.

- **Copy, never rename (`src/recovery.js`).** On a safe stop for an unreadable, missing (with recoverable
  files) or badly structured `state.json`, the damaged file is copied to `data/preserved/` and checked
  byte for byte (R1.3's `preserveOriginal`). If that copy fails, recovery is **read only**: candidates are
  listed, nothing can be restored from the dashboard. A missing `state.json` with backups or older copies
  is recovery, never a fresh start. Other safe stops (another program changed the file, a failed copy
  of damaged live entries) are not recovered here.
- **Candidates, read only:** daily backups, `.broken` copies, temp files and preserved copies, each
  checked (valid JSON and structure) with what it holds (positions per mode, wallets, last trade).
- **Restore (dashboard, asks first):** the chosen file's exact bytes become `state.json`, only if the
  candidate is still exactly what was shown (SHA-256) and `state.json` is still exactly what recovery
  found; then read back. A refused or failed restore changes nothing. Recovery writes (the copy and the
  restore) happen while holding the folder lock (R2).
- **Review:** after a restore, `data/recovery-review.json` keeps **all trading stopped** (no buys, no
  automatic exits, no manual sales: Telegram and dashboard refuse up front) across restarts, and you
  are told positions are not managed meanwhile. The dashboard shows each restored position next to the
  wallet's **actual balance read from the chain** (read only; practice positions are marked as paper);
  *Finish review* (asks first) resumes trading and keeps the marker as a dated record. An unreadable
  marker still counts as a pending review. No daily backups or pruning during recovery or review.
- **Tests:** `test/recovery.test.js` (RC1–RC9: listing read only, the verified copy, exact-byte
  restore, five refused restores that change nothing, the app flow with a restart during review, a
  missing file, read-only recovery, an unreadable marker).

### Test kit: rule 1 counts executions, not confirmation prompts (seed 519, approved 1 Dec)

Test kit only (`test/crashkit-child.mjs`, `test/randomcrash-kit.js`); the bot is unchanged.
- **Found:** random crash seed 519 failed rule 1 ("update 1 (typed sell all) ran 2 times") in 1 of
  600 scenarios. Reproduced 4/100 on the L21 tree, 8/100 on `b11efeb` and 10/100 on `289af0f`:
  pre-existing, a timing race in the kit. In all 22 failures the first process was killed after the
  kit's "run" marker but before the command started, and after the restart the bot correctly asked
  you to confirm again (a money command found waiting is never run by itself). The kit counted that
  prompt as a second run; the sale never executed in any of them.
- **Fix:** the child records an "ask" (with its update, through the run's async context) when the
  bot asks again instead of running; rule 1 (now `rule1Runs`) treats a run with an "ask" for the
  same update in the same process as a prompt and counts every other run as an execution, exactly
  as before (including a run killed before its command started). New: asking again about a command
  that had already finished is a violation.
- **Tests:** `test/randomcrash-rule1.test.js` Q1–Q9: the seed-519 pattern passes; genuine duplicate
  executions are still caught (finished then run again; interrupted money command run again; killed,
  asked, then executed in a third process); an ask from another process or update exempts nothing;
  view and re-runnable commands unchanged; end to end with the real bot (a "/sell all" waiting after
  a start is recorded as an ask and nothing is sold; one sent while running is an execution).
  Mutation checks: with prompts counted again, asks from any process accepted, the "already ran"
  check removed, every run exempted, or the child not recording (or not tagging) the prompt, the
  matching tests fail. The counter-check still finds exactly 12/25 (same seeds and rules).

### L21: the dashboard's chat keeps its newest 150 entries in the page (approved 30 Nov)

Page code only: trading, saving, the trade history, the Results screen and Telegram are unchanged.
- **Cause:** every trade and skip since the page opened stayed in the page's chat list; the 150 limit
  applied only to the copy in browser storage, so a page left open kept growing until a reload.
- **Fix (`src/ui/chat-log.js`, `src/ui/app.js`):** every addition to the chat (messages, trades, skips)
  goes through `addToChat`, which keeps the newest 150 entries, the same limit as browser storage; a
  stored list is trimmed when loaded. Older lines leave the page, as after a reload today. The page's
  redraw check now uses a counter of every entry added (`chatSeq`): once the list is full its length
  no longer changes, and without the counter new trades would stop appearing. The dashboard serves
  the new module (`/chat-log.js`).
- **Tests:** `test/chat-log.test.js` C1–C7 (newest 150 kept in order; large batches; the counter
  changes for every entry, also when full; storage and loading; every addition goes through
  `addToChat`; the dashboard serves every module the page imports; page-only). Mutation checks: with
  the limit removed, the load limit removed, the counter removed from the redraw check, one addition
  not counted, a direct push, or the module not served, the matching tests fail.
- **Option A (approved 1 Dec): the chat is built only while it is on screen** (the Chat tab, or the
  setup steps). Away from it the page copy is emptied and nothing is built; the entries themselves
  are kept, so opening Chat draws the newest 150, including those added while it was closed, and
  refreshes and new messages update it while it is open. Reason: with the chat built in the
  background, a busy 6-minute long test filled it to 150 entries (~2,000 page elements) and the
  existing page-growth rule (2.5× the start) failed by 37 elements; the rule was not loosened.
  Tests C8–C10 and mutation checks (chat built while off screen, the hidden copy not redrawn in
  full, leaving Chat not emptying it, setup hidden).
- **Long test (thresholds unchanged; additions only):** a new step after the final measurement (which
  stays on the Overview screen): on Overview no chat entries are built; then it opens the Chat tab and
  checks that it holds at most 150 entries (+ the AI card and the "working" line) and that the newest
  trade in the bot's history appears within 10 s; then, with Chat still open, a trader buys, the bot
  copies it, and the copied trade must appear within 10 s (live updates). A first version of these
  checks ran on the Overview screen, where the chat could be out of date; it was corrected before any
  commit.

### Step 4b and 4c: copied buys need a fresh SOL price when paid in dollars, and are skipped when too late (approved 30 Nov)

Copy-buy decision only (`src/trader.js`, `copyBuyAs` and the price refresh). Sells, exits, signing,
the wallet, live code and `LIVE_LOCK` are unchanged.
- **4b (refuse dollar-paid buys without a fresh SOL price):** a trader's buy paid in USDC/USDT is
  converted to SOL with the bot's SOL price to check the minimum trader buy and the trader's price.
  Before, with no price the size was unknown and the minimum check was skipped (the buy was copied);
  with an old price it was computed from that old price. Now such a buy is skipped unless the price
  was refreshed within 20 minutes (`SOL_PRICE_MAX_AGE_MS`; the refresh runs every 10 minutes, so one
  missed refresh is tolerated). A failed or nonsensical refresh (zero, not a number) keeps the last
  good price and its age, so it never counts as fresh. Buys paid in SOL never need the price; dollar
  changes under $0.50 count as rounding, as in the parser. The skip is logged every time and
  announced at most once an hour.
- **4c (skip copied buys older than 120 s):** the trade's age is measured when the bot would buy
  (after the transaction was loaded), from its on-chain block time, or from when it reached the bot
  if it has none. Older than `MAX_COPY_AGE_MS` (120 s) is skipped; 120 s exactly is copied. A block
  time ahead of this computer's clock is not counted as old. **Sells are never skipped for age:** an
  old sell is still copied, because skipping an exit would leave the bot holding a coin the trader
  already left (the safer reading of "copied trades"). The skip is logged every time and announced at
  most once an hour, with a hint to check the computer's clock if it happens on every buy.
- **Tests:** `test/execution-safety.test.js` (8 tests: the 120 s limit by block time and its edge;
  arrival time and slow loading; old sells still copied and a future block time; the hourly notice;
  no price, a fresh price, the 20-minute edge, a failed refresh, SOL-paid buys and dollar dust; the
  live lock). Mutation checks: 13/13 caught (each check removed, either limit off by one, arrival time
  instead of block time, the age frozen at arrival, a future time counted as old, a daily instead of
  hourly notice, the price age ignored, a bad refresh counted as fresh, the refresh time not recorded,
  dust counted as dollars, the price required for SOL-paid buys).
- **One existing test input completed, no expected result changed:** `test/realdata.test.js` replays a
  real USDC-paid buy with a set SOL price of $140; it now also sets when that price was refreshed
  (`solPriceAt`), which the scenario always meant (a current price). Its assertions are unchanged.

### Step 4c follow-up: the copy age can't be understated by a bad block time, and is checked again just before buying

Found in a focused re-check of `f79b3ba` (6 Dec). Copy-buy path only (`src/trader.js`).
- **A future block time no longer makes a late buy look fresh.** Before, a block time ahead of this
  computer's clock counted as "not old", even when the transaction had reached the bot minutes ago
  (shown: a year-2100 block time on a buy received 10 minutes earlier was copied). The trade can't be
  later than its arrival, so the trade time is now the earlier of the block time and the arrival
  time. A block time that isn't a positive number (missing, null, 0, negative, text, NaN) is ignored
  and the arrival time is used.
- **The age is checked a second time, right before the buy.** The first check runs before the price
  quote and the token safety checks, which can take seconds; a buy that passed at 119 s could be
  placed later. Both checks share one function (`copyTooLate`). A buy handed over without a trade
  time counts from when it was received.
- **Known limit (not changed):** in the faster "transaction" stream mode (Helius Developer plan) the
  notification carries no block time, and in the default mode a node can return none. The age then
  counts from arrival, so a delay *before* the notification reached the bot can't be seen.
- **Tests:** 3 new in `test/execution-safety.test.js` (missing/invalid/future block times with late
  and fresh arrivals; the stream path with a slow safety check and a slow quote; a buy without a trade
  time); no existing test or expected result changed. Mutation checks: 17/17 caught.

### Step 1: AI permission control — every AI change waits for your tap; hard limits the AI can't override (practice only)

Fixes the audit finding "the AI acts without a tap" (High). `LIVE_LOCK` is unchanged and permanent;
nothing here can switch to live mode, sign or touch keys.
- **One backend gate (`src/policy.js`, `decide`).** Every tool call the AI makes passes it before
  anything runs. Reading, and preparing a sale (which already needed your tap), are allowed. Pausing
  happens at once (it only lowers risk). **Every other change** (settings, adding, removing or
  renaming wallets, per-wallet buy sizes, resuming) only creates an **Approve** button. Unknown tools,
  bad input and values above a hard limit are refused. The AI has no other way in: it only calls
  `toolbox.run`, and the toolbox exposes only `run`, `approve`, `decline` and the tool list.
- **Approvals:** in Telegram (✅ Approve / ✖ No) and in the app's chat. Each is bound to the exact,
  cleaned change shown on the button (a frozen copy, not the AI's object), works once, expires after
  10 minutes, and is kept only in memory, so a restart cancels every pending approval. At the tap the
  rules are checked again (a wallet removed meanwhile, a limit) before anything changes. A change that
  couldn't work anyway (invalid address, unknown wallet, the bot's own wallet, 25 wallets) is refused
  at once instead of becoming a button. At most 20 are pending.
- **Hard limits** (SOL): per buy, per coin and per day, from `.env` only (`HARD_MAX_BUY`,
  `HARD_MAX_COIN`, `HARD_MAX_DAILY`); empty means 0.5 / 0.5 / 10. Read once at start, checked (a
  value that isn't a positive number stops the start), frozen. The trader applies them to every
  copied buy whatever the settings, per-wallet size or smart size say: a bigger buy size buys the
  hard limit (said once an hour); the daily hard limit wins over a higher daily setting, and its
  message says it can only be changed in `.env`. The AI can't even propose a buy size, coin maximum
  or daily limit above them, and `get_overview` shows them. A trader created without limits gets the
  defaults, so no path runs without them.
- **The AI's instructions** now say it changes nothing by itself and must say what is waiting.
- **Independent review (fresh reviewer, 6 Dec): "Not yet", fixed before commit.**
  - H1 (introduced by this change): an `await` for the hard-limit notice sat between the limit checks
    and the moment a buy was registered, so buys arriving together could pass the daily hard limit
    (reproduced: 2.0 SOL against 1). H2 (older): two wallets buying the same coin at once could both
    buy it. M1 (older): buys still running were counted at the current buy's size. **Fix:** one
    synchronous claim block: the holding, position, loss and daily checks and the registration of the
    buy run with no `await` in between, and running buys reserve their own SOL (`reservedBuys`).
  - M2: Telegram cut the Approve button text at 60 characters, so a value could look different (30
    shown as 3). Buttons now carry only a number (`✅ Approve #1`, `✖ No #1`); the full change is in
    the message text.
  - M3: wallet approvals were bound to a name; a rename before the tap could hit another wallet. Now
    bound to the address, and the button text shows name and address.
  - Low, fixed: "No" says truthfully what happened (already made, already declined, expired, unknown);
    proposals of a buy size are checked against the lower of the per-buy and per-coin limits;
    add-wallet approvals show the full address; approval-only replies no longer show a second "No".
  - Low, not changed (fail safe): one tap clears all buttons on that Telegram message; the 10-minute
    expiry follows the computer's clock (an expired approval stays expired if the clock is set back,
    but a clock set back before expiry lengthens it); 20 new proposals push out the oldest pending one.
- **Tests:** new `test/policy.test.js` (7 tests: every tool's verdict and the exact change shown;
  refusals for unknown tools including JavaScript-internal names and bad input; hard-limit refusals and
  "exactly at the limit"; approvals bound, once, 10-minute edge, declined, restart, at most 20;
  the toolbox end to end including the re-check at the tap; hard limits on real copied buys per buy,
  per coin, per wallet and per day; limits from `.env`, validated, frozen and wired into the bot; the
  live lock and that the AI can't approve; buys arriving together against each hard limit; a wallet
  renamed before the tap; truthful "No" replies; mutation checks 32/32). The app test now also approves and declines through the
  app (`/api/ai/approve`) and in Telegram (`ap!`), including a second tap and an unknown approval.
- **Existing tests changed because the requirement changed (approved: the AI no longer acts without a
  tap), each made at least as strict:** `test/ai.test.js` "Claude: calls tools…" now checks nothing
  changed after the AI's turn, the two exact Approve buttons, the change after each tap, and that a
  second tap does nothing. "set_wallet_size" checks the same flow; its 500 SOL case is now refused by
  the hard limit (stronger than the old 0.001–100 range check, which is still tested with 0.0001).
  `test/app.test.js` "chat like Grok" checks the wallet isn't copied before the tap and is after it.
- **Verification note (long test, not changed):** in one 20-minute run the "panic sell" phase ended with
  3 practice positions open. Its pause log shows the test's own simulated user sent `/resume` during that
  phase (19.1 min), so copying correctly resumed while the test was selling everything. The same
  resume appears in earlier runs before Step 1, and the rerun passed. A race in the test, not in the
  bot; changing the test needs Alex's approval.

### Step 1 on Windows (fixes found by the Windows runs, 8 Dec)

- **Bot fix:** the preserved copy's name is recorded as `preserved/<name>` on every system (Windows
  recorded `preserved\<name>`, which recovery and `store.js` could not match).
- **Tests made portable, none weakened:** PF-D1–D3 simulate the folder fsync on Windows instead of
  skipping; PF-C4 requires a "KILLED AT" marker plus the platform's kill exit; the interrupted-writes
  test kills a child that stopped saving (a left-running child was the Windows hang) and says why;
  the reset-tunnel security test waits for the trap on Windows; I1/I2 holds the other sale until this
  sale waits behind it (a timing race); `os.tmpdir()` instead of `/tmp`.
- Two Windows runs from `90d7b1c`: 454 pass, 0 fail, 1 skipped; security 8 pass, 8 skipped; random
  crash 30 scenarios, 0 problems; 0 blocked.

## S + W1–W4: setup only in first-run setup, and clearer recovery wording (approved 7 Dec)

- **S (`claude/s-yes-design.md`):** setup requests are allowed only while the app started without a
  complete `.env`, the bot isn't running or starting, and there is no safe stop or lock refusal. Every
  other state refuses (an allow-list; `ctx.setupAllowed()` gives the reason). Three independent layers:
  - the dashboard gate (`setupGate`): checked on the raw path before any handler or body, so slashes,
    case, percent-escapes, backslashes or a query can't slip by; an undecodable path is refused;
    answer 409 with a fixed message; one log line with the route and reason, never a value;
  - `ctx.finishSetup()` refuses by itself before writing `.env`;
  - the setup helper's `lock()`: called at start-up when `.env` is complete and just before setup
    starts the bot. It stops the message loop, drops the Telegram client, and every check throws before
    any network call or change to its memory (also if it was locked while a service was answering).
  The R1.3 safe-stop Telegram notice is kept. Recovery routes and first-run setup are unchanged.
- **W1:** the read-only recovery screen says "state.json is damaged and could not be copied first, so
  it was left exactly as it is" instead of "missing".
- **W2:** the read-only reason names the step and the system error code, never a path:
  "…couldn't be copied safely into data/preserved/ (step: create; system error: ENOTDIR)".
- **W3:** during a safe stop the header says "Stopped safely · recovery needed" and the input box is
  disabled with "Recovery first: choose a backup above (or restore one by hand)." During a folder or
  wallet lock refusal the box is also disabled ("Close the other copy of Alex Bot first."), header
  "Not started · another copy is running" (not in the reviewed wording; added so the page matches
  the server, which refuses setup there too).
- **W4:** the review dialog's first line matches what was compared (practice only, or live with the chain).
- **Tests:** new `test/setup-gate.test.js` (G1–G12, W1, W3, W4): every setup call in each refused state
  (damaged, missing, read-only recovery, folder lock, wallet lock, running) → 409 with no request to the
  fake Telegram/Helius/Jupiter in the window (strict while the bot is stopped; while it runs, no setup
  request and no typed value), the helper's memory unchanged, no typed value in memory, answers or log,
  `.env` byte-identical, no temp files; bypass spellings and methods; internal bypasses; first run
  works, a failed finish doesn't lock out, a first run ending in a safe stop locks. `test/fakeworld.js`
  records every request (additive). `test/recovery.test.js`: the W2 and W4 asserts updated to the new
  wording, each as strict (W2 adds a check that no path appears). Mutation checks: 8/8 caught.
- **Independent review:** found and fixed before commit, each with a test that fails without the fix:
  dot segments (`/api/./setup/…`, `/api/setup//../…`) passed the gate (layers 2 and 3 still refused;
  the gate now also checks the URL parser's own path); two `finish` requests at once both wrote `.env`
  and started the bot (now closed at once while finishing); a helper locked while Telegram answered
  could still clear the owner (now checked first). Final verdict: safe to commit.

## Step 4 completion: 4e emergency stop + 4a check before a sale retry (approved 9 Dec)

Design: `claude/step4-emergency-stop-design.md` (with Alex's decision: manual sells stay possible).

- **4e emergency stop** (`src/emergency.js`, `src/trader.js`, `src/commands.js`, `src/dashboard.js`,
  `src/ui/app.js`, `src/policy.js`, `src/assistant-tools.js`, `src/sell-all.js`, `src/startup.js`):
  - **On:** `/stop` or the 🛑 button (Telegram status, the dashboard header). One tap, no confirmation.
    Saved onto the disk (forced) before it is reported; if that save fails, the stop still holds and the
    save is retried. A damaged stop record counts as on.
  - **Blocked:** copy buys (also a buy being prepared when the stop starts), automatic exits (stop-loss,
    take-profit, ladder, trailing), copied sells, missed-sell checks, automatic retries, every AI change
    and AI-prepared sale (also at an approval tap); pending AI approvals are cancelled; sell buttons
    from before the stop, AI-made ones and "Sell all" are refused; a running "Sell all" ends (the rest is
    not sold).
  - **Allowed:** manual sales, one position at a time, each with a new confirmation made during the stop
    (Telegram: single use, 10 minutes; dashboard: the page's confirmation names this stop); a failed
    manual sale is not retried. Viewing, prices for display, recovery.
  - **Positions** are kept exactly as they are. The notice lists any position already past an exit.
  - **Restart:** the stop holds; the startup notice says so (never held back by the quiet window). A
    `/stop` (or the 🛑 tap) that arrived while the bot was off is applied whatever its age.
  - **Resume:** only the owner, in two steps: the offer (positions held, those an automatic exit would
    sell at once) and its own "Yes, resume all automatic trading" (single use, 10 minutes, bound to the
    current offer); the dashboard also needs a ticked "I understand". Saved before it takes effect; if
    the save fails the stop stays on. `/resume`, ▶️ Resume buys, the AI, a restart or an old button
    don't lift it. The AI has no stop or resume tool.
  - `checkExits` now uses the same exit rule as the resume summary (`exitDecision`), unchanged.
- **4a:** before retrying a failed sale, the position is read again: no retry if it closed, was bought
  again, its amount changed or a sale of it was recorded since; the owner is told why.
- **Tests:** `test/emergency-stop.test.js` (19) and `test/emergency-stop-app.test.js` (11): every
  boundary above, persistence, damaged records, save failures, the two-step resume, the page (source).
  Mutation checks: 20/20 caught (each guard removed → a test fails). The toolbox's exact surface test is
  unchanged (the stop reaches it through a trader event, not a new method).
- **Independent review, fixed before commit (each with a test):** a stop that started during the wait
  before a retry no longer lets the retry run (H1); during the stop `/sell ADDRESS` asks first instead of
  selling at once (H2); a manual dashboard sale during the stop needs a server-side confirmation that is
  single-use, bound to this stop and position, and valid 10 minutes (M1, `/api/sell/confirm`); a 🛑 tap
  that arrived while the bot was off is applied at the start; AI buttons on the page are disabled during
  the stop; the team view shows the exit checker as stopped; an automatic sale refused by the stop is
  reported to you once. **Long test:** the 20-minute test's simulated user no longer taps the 🛑 and
  resume buttons at random (a random stop ended all automatic trading for the rest of the run, which its
  phases rely on; the stop has its own tests). **Known limit (not changed):** restoring an older backup through R3 recovery
  (only after state.json was damaged) restores that backup's stop state; the restored bot still waits
  for your review before any trading.

## Step 2: the scam filter fails closed (approved 9 Dec)

- **Verdicts** (`src/scam-filter.js`, used by `src/trader.js`): PASSED (copied), BLOCKED (a known
  danger) or NEEDS REVIEW (safety couldn't be established). Only PASSED is copied; the other two are
  skipped with the reason in the skip record and the Telegram message (`scam filter: BLOCKED: …` /
  `scam filter: NEEDS REVIEW: …`).
- **Token checks:** the account must be a real mint (`isMint`, from the parsed account type) of the
  Token or Token-2022 program; no freeze or mint authority; no dangerous extension (BLOCKED); any
  extension not on the known-safe list (metadata, groups, interest display, close authority, transfer
  fee) NEEDS REVIEW; a transfer fee above 5% is BLOCKED, an unreadable one NEEDS REVIEW. The fee is now
  the higher of the current and the scheduled fee (`src/rpc.js`).
- **Sell-back check:** no route BLOCKED; a loss above 20% BLOCKED; no quote, or a value that can't be
  worked out, NEEDS REVIEW.
- **Never a pass:** a read error, missing data, a busy service, an inconclusive value. A failed read or
  a busy Jupiter gets one retry (300 ms), then NEEDS REVIEW. Before Step 2 these copied the coin.
- **No stale data:** a PASSED token check is reused for at most 60 s (was 10 minutes; a fee can be
  raised), BLOCKED for 10 minutes, NEEDS REVIEW never.
- **Recorded explanation for copies too:** the position and the buy record carry `safety` (verdict and
  every check's result, e.g. `program: Token · freeze: none · mint: none · extensions: none · fee: 0% ·
  sell-back: −2%`), and the "Copied BUY" message shows it. With the filter turned off (your setting,
  unchanged) the record says `scam filter off (your setting)`.
- **Tests:** new `test/scam-filter.test.js` (11): the rules, mint reading, missing data, unavailable
  services (retry once, then refused; recovering → copied), stale cache, suspicious tokens, false
  positives (plain, Token-2022 with metadata, 1% fee) and the records. Mutation checks 12/12 (one
  equivalent: caching a NEEDS REVIEW result has no effect because the cache only serves PASSED/BLOCKED).
  `test/trader.test.js`: the two assertions that required the old fail-open behaviour (an unreadable
  token and a busy Jupiter were copied) now require a refusal; the skip count follows. Test stubs of
  the mint reader add `isMint: true` (what the real reader returns for a mint); `FakeRpc` gets a clean
  default mint reader (before, its missing reader made the filter pass by failing open).
- **Independent review, fixed before commit (each with a test):** the early sell-back quote (for an
  estimated amount) is used only if it covers at least the amount really bought; otherwise the quote is
  made again for that amount (H1: a smaller estimate hid a thin pool after a price drop). An empty or
  non-integer fee is unreadable, not 0% (L1). Only Jupiter's 400 "no route" means no way out; other
  refusals (a bad key, an unreadable answer) NEED REVIEW (L2). A quote error without a message can no
  longer crash the bot, and an early quote that is never used can't become an unhandled rejection (L3).
  A fee extension without a readable state is unreadable, not 0% (re-check). BLOCKED reuse (10 minutes)
  is now tested. The re-check found only this last fee case; it is fixed with a test.

## Skip records for five refusals (approved 9 Dec)

Five checks refused a buy with only a log line and a throttled notice, so the bot's records had no
trace of the refused buy (found while tracing a "missing buy" in the 20-minute long test, which was the
hard daily limit working correctly). Now each of them also leaves a skip entry:

- **Which:** stale SOL price on a dollar-paid buy (4b), too late to copy (4c, both checks), max open
  positions, daily loss limit, daily limit (your setting or the hard limit HARD_MAX_DAILY; the reason
  says which).
- **What is recorded:** time, mode, coin, the trader, the trader's transaction, a plain reason (e.g.
  `daily hard limit (HARD_MAX_DAILY) reached: spent 9.9600 SOL today, and this buy of 0.1000 SOL would
  go over 10.0000 SOL`) and a `kind`. The skipped counts (today's results and the trader's scorecard)
  include them, so they show in the app, `/status`, the daily summary and the assistant's results.
- **What does not change:** the decision (each check still refuses the buy exactly as before), every
  limit, and every notice and its throttling. The new `recordSkip` makes no network read, sends no
  message and does not await, so it can sit inside the buy's claim without letting two buys pass a limit
  together. The skip list stays capped at 100 entries; a day of refusals at the daily limit can push
  older skip entries out of that list (the counts are not capped).
- **Visible effects of the records (found in the independent review, kept as approved):** the app's
  chat shows a "⏭ Skipped …" line for each skip entry, as it already did for scam-filter and chasing
  skips, so at a limit it shows one line per refused buy (no popup, no sound, Telegram unchanged). The
  Guard card's and the evening summary's skipped counts include these refusals (the summary groups
  them under "other"). Today's skipped figure in the summary is counted from the capped list, so on a
  day with more than 100 skips it stops at 100 while the running count continues (as before for any
  100+ skip day; now more likely).
- **Tests:** new `test/skip-records.test.js` (11): each refusal leaves one record per refused buy with
  the right reason and transaction; the notices are unchanged; buys running at the same moment still
  pass only what fits; the same trades give the same buys, positions, spending and notices with and
  without the records, crossing all five refusals (exact count of each kind); the cap. Mutation checks
  9/9 (removing any of the five calls, the trader's transaction on the second too-late check, the
  scorecard count or the cap, or adding a notice in the helper, fails a test).

## Long test: hard daily limit, held user, emergency stop phase (test only, approved 9 Dec)

Only `test/long/grand47.mjs` and `test/long/README.md` change; no bot code.

- **Hard daily limit:** the app in the test runs with `HARD_MAX_DAILY=60` (equal to its daily limit
  setting), and the test records a violation at the start if the bot doesn't use it. The limit rule checked every
  second, the "bot free to buy" check and the accounting of refused buys use the effective limit (the
  smaller of the setting and the hard limit). Before, the default hard limit of 10 SOL stopped buys in
  the 20-minute run and the test, expecting 60, couldn't explain the refusal.
- **Held simulated user:** during the panic sell and the new emergency stop phase only the simulated
  user waits (random `/pause`, `/resume` and Pause/Resume taps or clicks, or a random dashboard sale, could
  undo the phase's own state); trader traffic and network chaos keep running. Everything the user already sent is handled
  first.
- **Emergency stop phase (at 18 of 20 minutes):** the stop is started from the dashboard during extra
  trader traffic (about three times the usual rate, 30 s). Checked: the stop is on the disk when it is
  confirmed; no buy starts and no automatic sale runs during it (trades already in flight may finish);
  a fresh position (bought for the check with all traffic held, then no longer traded by its trader)
  pushed below its stop-loss stays open; trades since the stop are found by time (the history keeps
  only 300 entries); three deterministic buys are refused with the stop
  as the reason. After the two-step resume (offer, confirm) the stop-loss sale follows, and a copy check
  (5 clean buys) passes. Random 🛑 taps stay excluded. If the phase fails part-way it still lifts
  the stop. Fault runs (6 minutes, bot code changed in a throwaway copy only): with both buy gates for
  the stop removed, 5 buys during the stop were reported; with the copied-sell gate removed, 2 copied
  sells; with both exit gates removed, 2 stop-loss sales and the watched position sold. With only the
  exit check's gate removed nothing was sold, because the sale itself still refuses during the stop
  (both layers hold), and the phase correctly passed. Independent review findings fixed before commit: the first draft compared history by
  position (blind once the history held 300 entries), let random dashboard sales run, watched any
  open position, waited only 30 s for the stop-loss sale and could leave the stop on after an error.
- The accounting recognises the stop's refusals ("Emergency stop: not copying buys", "dropped the buy").

## Skip lines in the app chat capped at 50; exact skip total in the summary (approved 10 Dec)

- **App chat (display only):** the chat keeps at most the newest 50 "⏭ Skipped …" lines (also when it
  loads the copy kept in browser storage); older skip lines leave the page, every other chat entry
  stays, and the 150-entry chat limit is unchanged. New skip lines carry a `skip` flag; lines stored
  before are recognised by their text. The bot's skip records, counts, `/status`, the Results screen
  and Telegram are untouched.
- **Exact total:** today's skips are counted in the day's record (`daily.skipped`, per mode, with the
  summary's groups) every time a skip is recorded, instead of being counted from the skip list, which
  keeps only its newest 100 entries. So the evening summary, `/today`, the AI's results and the Guard
  card give the exact number on a day with more than 100 skips. A day saved before this counter
  existed, or a damaged counter, starts from the day's entries in the list (as before), then counts on.
  At the change of day the counter starts again from the new day's entries in the list (normally
  none), so skips recorded before the day's first count are not lost.
- **Independent review:** nothing significant. Hardened after it: a damaged counter (an array, or
  non-numeric reason counts) is rebuilt instead of kept; the restart test goes through a real save
  and load.
- **Tests:** new `test/skip-display.test.js` (12). The existing summary test (`trader.test.js`, which
  adds skips straight to the list) passes unchanged. Mutation checks 12/12.

## Step 5: network guard inside `npm test` (approved 11 Dec)

- `npm test` (`test/run.mjs`) now loads the network guard into every test process itself, like the
  no-live tripwire; `--script` runs (the long tests) get it too, so no `NODE_OPTIONS`/`GUARD_LOG` is
  needed any more. After the run the guard's log is checked: a blocked outside connection, a
  `bot-wallet.json` or `.env` opened outside the temp folder, an unreadable or invalid log, or fewer
  guarded processes than test files fails the run, even when every test passed. Prints `GUARD OK …`.
  An outer `GUARD_LOG` (Windows runner) still receives the records.
- **Self-test before every run** (`test/guard-selftest.mjs`, `guard-probe.mjs`, `guard-probe-spy.mjs`):
  a probe process with a spy loaded under the guard tries outside connections five ways (`net` by
  address and by name, `http`, `https`, `fetch`), one local connection and two key-file opens at
  paths that don't exist. Tests don't start unless the guard stopped and recorded every outside
  attempt, the spy saw none (so nothing could leave the computer even with a broken guard), the local
  connection worked and the tripwire loaded.
- Proxy settings (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, lower case too, `NODE_USE_ENV_PROXY`) are
  removed for the tests and the probe, and `NODE_OPTIONS` with `--use-env-proxy` is refused: a local
  proxy would count as local and forward requests outside (found in the independent review).
- Tests: `test/guard-runner.test.js` (14) with fixtures in `test/fixtures/guard/`. Mutation checks
  11/11. Not covered: the "fewer guarded processes than test files" check (as with the tripwire's
  count, one missing process can hide behind the runner's own).
- Known guard gaps found in the review, older than Step 5 and left for v4.9.0: callback `fs.readFile`,
  `fs.open`, `createReadStream` and `fs.promises.open` aren't watched; direct `dns.*`, UDP and a custom
  `lookup` returning an outside address aren't covered. No test or bot code uses these on key files or
  outside addresses today.
- Not changed: the guard's rules, the tripwire, the bot, the security tests.

## Step 5 follow-up: G2/G13 read both test reporters (Windows, Node 26)

- The two guard-runner tests looked for Node 22's TAP summary ("# pass 1"); Node 26 prints "ℹ pass 1".
  They now accept either. Tests only.

## Step 3: report cards count coins still held

- `src/accounting.js` (shared with Trader Intelligence): average cost per coin with the wallet's own
  network fee and Jito tips; realized, unrealized and net kept apart; gross figures and cost drag;
  finished trades (sold down to 3% dust); sells without a buy and unknown amounts left out and counted.
- `check_wallet` values coins still held with a sell quote (at most 8, quotes only); no quote =
  "unavailable", never 0, and net is marked incomplete. Grade caps: down overall while up on sold coins
  → at most C; any unavailable coin → at most B (20% or more → C); confidence medium → B, low → C.
- Tests: accounting (8), report card and check_wallet (7).

## Trader Intelligence (A–D): rankings, weekly reports, risk, alerts, Excel

Information only, practice data only. `src/ti/` imports only its own files, `accounting.js`,
`parse.js` and Node built-ins (checked by a test); it writes only under `data/ti/` and never changes
`state.json`, buy sizes, copied wallets, pauses or the mode.

- **A, ledger and leaderboard:** an append-only monthly ledger (trader swaps, practice copies,
  "watching" beats every 2 minutes, 90 days kept); observed vs simulated metrics, risk figures, coverage;
  a 30-day leaderboard (30/25/15/20/10 weights with caps, provisional and not-ranked reasons); one rank
  record per local day. The trader reports swaps through `emitSafe`: a Trader Intelligence failure can
  never break a copy. Dashboard: 🏆 Traders page.
- **B, weekly reports:** `data/ti/weeks/YYYY-Www.json` after Monday 00:00 Tbilisi, written once with a
  checksum, never rewritten (a damaged one is copied aside). Late weeks (bot off at the cut-off) have no
  prices or frozen ranks; incomplete weeks are labelled. Telegram summary (top 5, bottom 3, no buttons).
- **C, Excel:** a built-ins-only .xlsx writer (text is never a formula; text starting with = + - @ gets
  an apostrophe; SOL to 9 decimals); seven sheets; `data/ti/exports/`, the last 12 kept.
- **D, alerts and portfolio:** eight rules (rank drop, drawdown, win rate, copyability, cost drag,
  inactive, unpriced, data gap) with default thresholds shown read-only; each fires once and clears past
  a margin; at most one per trader and rule a day and 10 an hour to Telegram; provisional traders raise
  none. The practice portfolio over all copied wallets: realized, still held, net, drawdown, worst day,
  concentration, overlap, contribution, and correlation of weekly results from 6 weeks.
- **Load:** recording a trade does no disk work during the copy (written on the next turn); the ledger
  reads only what was appended; long ledgers yield between traders (worst case measured: 66 MB, longest
  pause about 0.5 s).
- Tests: ti-core T1–T14, ti-service TS1–TS8, ti-weekly TW1–TW6, ti-export TX1–TX3, ti-alerts TA1–TA6 and
  TP1–TP3.

## Release check: fresh install and upgrade v4.7.0 → v4.8.0 → back

- `test/long/release-check.mjs` (not part of `npm test`): `--fresh-install` installs the package from
  scratch through the setup screen and copies a practice buy; then v4.7.0 (from the tag, in the temp
  folder) and v4.8.0 take turns on one data folder: v4.7.0 → v4.8.0 → v4.7.0 → v4.8.0, each in its own
  process that ends when it stops (`release-child.mjs`), checking that copied wallets, coins, sales, buy
  size and practice mode are kept, each version copies new trades, nothing is copied or run twice,
  Trader Intelligence records under `data/ti`, and a sale waiting in Telegram at v4.8.0's first start
  is asked again, never run.
- Found while building it: v4.7.0 confirms a Telegram message only when it next asks for messages
  (R1). Quit within a moment of a reply, that command reaches v4.8.0's first start again, which plans
  it like a message sent while the bot was off (settings under 2 minutes old applied again, money
  commands asked again, taps never run). The README's upgrade steps say to wait a few seconds after
  the last command before quitting v4.7.0.
- The no-live tripwire can now arm another copy of the bot (`armCopy`): v4.7.0's own trader, store and
  Jupiter classes get the same tripwires before any of its code runs (v4.7.0 has no safety lock). The
  tripwire self-test covers the five routes on another copy.

## Release package: exact committed bytes

- The first Windows run on the release-candidate zip failed 5 tests: the zip held CRLF files, because
  `git archive` follows `core.autocrlf`, which Git for Windows turns on system-wide.
  `tools/security/make-backup.mjs` now archives with `core.autocrlf=false`, and a security test checks
  that the files in the zip are byte for byte the committed ones while `core.autocrlf` is on.

## Dashboard redesign and button check (approved 11 Dec)

- New look, same screens and the same element ids: dark harbour-blue glass panels with a lit top
  edge, champagne for the main buttons, Bahnschrift for money and numbers, sentence-case labels, line
  icons in the menu and the round top-bar buttons (with names for screen readers). Blur only on what
  floats (pop-ups, messages, and the side panels when they cover the page). The top bar keeps one line
  down to 1024 px and wraps into three rows on a phone. Reduced motion is respected.
- Names match: the top tab "Rules" is now "Settings" and the menu item "Smart wallets" is "Wallets",
  as their panels are titled; the mode badge reads "Practice".
- Money panel: with the safety lock on (always, in this version) it shows a disabled
  "🔒 Real money is locked" with the reason, instead of offering "Switch to real money…".
- Report card: an unknown look-back period reads "No recent Solana trades" / "so far" instead of
  "the last ? hours".
- Fixed: "Check first" redrew the Wallets panel and emptied the copy form, so the next "Copy" failed;
  and typed but unsaved settings could vanish when an update from the bot redrew the panel. Typing in
  both forms now stays until it is copied or saved, or another panel is opened (`src/ui/drafts.js`).
- Every button and tab was clicked in the browser against a practice-only copy
  (`test/long/dashboard-demo.mjs`: fake services, live lock on). Not clicked on purpose: revealing the
  bot wallet's key, and the outside links (Solscan, DEX Screener). `test/dashboard-buttons.test.js`
  checks that every route a button calls is served, every menu item opens the screen it names, a
  button without an action is disabled, the Money panel never offers real money while locked, the
  balance check keeps practice on, and typed form values survive a redraw.

## Profit line you can read and zoom (after the release, 11 Dec)

- Pointing at the Overview's profit line (or tapping it on a phone) shows the closed profit and the
  time of the nearest closed trade, with a dot on the line.
- **1h / 24h / 7d / All** pick the time shown; dragging across the line zooms into that span;
  **Reset zoom** or a double-click shows all of it. A shorter span starts at the closed total that
  stood at its start, not at 0. The times show the day when the line covers more than a day.
- The line now redraws apart from the numbers above it, so a price update doesn't wipe a hover or a
  drag. The maths is in `src/ui/profit-chart.js`; `test/profit-chart.test.js` covers it. Checked in
  the browser against the practice-only demo copy.

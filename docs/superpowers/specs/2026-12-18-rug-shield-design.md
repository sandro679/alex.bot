# Rug shield (v4.9.0): design

Written 18 Dec 2026 during an overnight job; Aleqs asked for the work to go ahead without questions,
so the decisions below were made from the data and are listed for him to check.

## Why

On 17-18 Dec one copied trader (wallet6) won 7 of 9 practice trades (+0.996 SOL), then two of its
coins (TENEO, FOLIO) were rugged and the copies sold at -96% (-0.4827, -0.4796 SOL). Aleqs: "we lost
everything ... make a solution for this and rugging".

What the chain shows (Helius, jsonParsed transactions):

- Every wallet6 buy was a **wash trade**: in the same transaction, signed by both, another real wallet
  sold it the same amount of the coin (e.g. TENEO tx: wallet6 +0.627M tokens, FmYLGxfg… -0.641M). The
  price hardly moves; copy bots see a "good trader" buying.
- Before each late buy wallet6 already held 15M+ tokens it never bought where the bot could see.
- The dump: one transaction sold three wallets' bags (15.9M + 15.9M + 15.7M) through one pool.
- RugCheck rated both coins "warn" (score 14, "Low amount of LP Providers"): it would not have helped.
- The PC slept 15:12-23:40 on 17 Dec (Windows Kernel-Power events; the bot's heartbeat gap matches):
  no exit rule ran for 8.5 hours. That made two coins close at -97% and two at +170%.

Over the whole log (152 copied buys since 22 Nov) the wash pattern appears in all 14 wallet6 buys and
in none of the 138 others.

## Goals, non-goals

- Goal: don't buy coins whose "buy signal" is staged; when one trader rugs, stop it from taking more.
- Goal: every threshold is a setting with a sensible default; every skip says which check and numbers.
- Goal: real numbers from a replay of the real log, pinned by a test.
- Non-goal: predicting rugs from price action; changing the scam filter; anything live (the live lock
  stays on).
- Anti-goal: an outside service that can block trading when it is down (RugCheck fails open); anything
  that trips antivirus (no PowerShell, no system calls: the app's own rule, tested).

## Approaches considered

1. **Outside scores only (RugCheck and similar):** easy, but it rated these coins "warn" and its answers
   describe the coin *now*, so they can't be backtested. Kept only as an optional extra opinion.
2. **Exit-side only (tighter stop-loss, trailing):** a -96% fall in one block passes any stop-loss; the
   biggest losses here happened while no exit could run. Kept as the crash exit, not as the main defence.
3. **Read the trader's own buy transaction (chosen as the core):** the evidence of manipulation is in the
   transaction the bot already downloads to copy it. No extra network call, testable on real data.

## Design

Pure rules in `src/rug-guard.js`; `src/trader.js` runs them and keeps the records.

| Layer | When | Rule (default) | Setting |
|---|---|---|---|
| Wash-trade check | before a buy | other on-curve wallets sold > 25% of what the trader got, same tx | `wash` |
| Top-up check | before a buy | trader held > 10x this buy before it | `bagx` |
| Share of supply | before a buy | off (no signal in the replay) | `bagsupply` |
| Pool depth / share | before a buy | off (no signal in the replay) | `minpool`, `poolshare` |
| RugCheck | before a buy, in parallel | only "danger" risks of known kinds block; failure passes | `rugcheck` |
| Per-trader limits | at the claim | 3 open coins, 1.5 SOL per trader | `tradermax`, `tradersol` |
| Crash exit | every exit check | -40% since the previous price check: sell | `crash` |
| Circuit breaker | crash exit, or a coin closed at -60% | pause the trader, sell its other coins | `rugpause`, `rugsellall` |
| Sleep | every 30 s | gap of 3+ minutes: tell, check all coins now | (always) |
| Screen on | app window | browser screen wake lock while visible | `awake` |

Wallet vs pool: an address on the ed25519 curve is a wallet; program-derived addresses (pools, vaults,
bonding curves) are off it. Implemented exactly (BigInt point decompression), verified by deriving two
real token accounts from the 18 Dec transactions (one needs bump 252).

An unreadable trader buy is NEEDS REVIEW (refused), like the scam filter, which fails closed. All 152
real buys can be read (tested), so this does not refuse real trades.

## Decisions made without Aleqs (please check)

- Defaults on, with the numbers above. The replay favoured the top-up check alone (-0.0339 SOL vs
  -1.0537 for all defaults), but the difference is wallet6's 9 lucky trades (+0.996 SOL) whose wins and
  losses came from the 8.5 hours of sleep; the wash check is kept because it targets the actual scam.
- "Sell its other coins" on: a group that rugs one coin usually rugs the others next (TENEO and FOLIO
  were dumped 10 minutes apart).
- The circuit breaker never un-pauses by itself; resuming is a tap in Wallets or `/resume`.
- Keep-awake uses the browser's wake lock, not a helper program: the app's antivirus test forbids
  PowerShell and SetThreadExecutionState. The sure fix (Windows sleep "Never" when plugged in) is a
  setting only Aleqs should change; it is shown in the app and the summary.

## Left to the builder / later

- Price paths are not recorded, so the crash exit's effect can't be replayed; record value samples per
  position if a future replay should include exits.
- Trader-level wash detection over its history (before copying a new wallet) would catch such wallets
  earlier; the Traders page could flag them.

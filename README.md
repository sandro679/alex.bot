# Alex Bot: a Solana copy-trading app you can talk to

Alex Bot watches wallets you pick, including Fomo traders. When one of them **buys** a token, the bot buys it too. When they **sell**, the bot sells the same share: if they sell half, it sells half.

- **A Windows app.** It has an icon on your desktop and opens in its own window. A small black window runs the bot's engine in the background (minimize it).
- **Chat with it like Grok.** The app is a conversation with your bot: an animated Alex Bot, the wallets it copies in the sidebar, live trade cards, and approval cards before any sell. Type things like *"how am I doing?"*, *"copy this wallet …"*, *"is this wallet any good?"* or *"pause buying"*. This works in the app and in Telegram.
- **Phone app = Telegram.** You get an alert for every trade, plus buttons to sell, pause or change settings.
- **Practice mode first.** It uses real prices but no real money until you switch it on.

> ⚠️ **Read this first**
> - Copying memecoin traders often **loses money**. The bot copies 1–3 seconds after the trader, and the price may already have jumped by then. Some "smart" wallets even sell into the people copying them.
> - Run practice mode for 1–2 weeks first. After that, only use money you can afford to lose completely.
> - **Never** share your keys, the `.env` file, `bot-wallet.json` or the bot's private key with anyone.
> - This is software, not financial advice.

---

## Install it on Windows

1. **Install Node.js** (one time): go to **https://nodejs.org**, click the **LTS** download and install it.
2. **Unzip:** right-click `alex-bot.zip` → **Extract All…** → **Extract**.
   **Don't delete this folder afterwards: the bot lives in it.**
3. **Open the new `alex-bot` folder**, open the **alex-bot** folder inside it, and double-click **Start Alex Bot**.
   - If Windows says "Unknown Publisher" or "Windows protected your PC", click **Run** (or **More info → Run anyway**).
   - A **black window** opens. That's the bot's engine; **keep it open** and minimize it. Then the app opens in its own window.
4. **Set it up by chatting:** the bot walks you through 4 steps in the chat (your Telegram bot, your phone, a Helius key and a Jupiter key). Paste each key into the message box.
5. **Desktop icon:** right-click **Start Alex Bot** → **Show more options** → **Send to** → **Desktop (create shortcut)**.
   - Optional: right-click the new desktop icon → **Properties** → **Change Icon…** → **Browse…**, and pick `assets\alex-bot-gold.ico` in the bot folder.
6. **Optional: give it a brain.** In the chat, the bot offers this: choose **Claude** (recommended) or **Grok**, paste an API key, and click **Turn on**.

### Everyday use
- **Start it** with the **Alex Bot** icon on your desktop.
- **The black window** is the bot running. Minimize it, but don't close it.
- **The app window** can be closed at any time. Double-click the icon again to reopen it while the bot runs.
- **To stop it completely,** click **Quit** in the app or close the black window.
- **Keep the PC awake:** Settings → System → Power → Screen and sleep → "When plugged in, put my device to sleep after" → **Never**. The bot stops while the PC sleeps: nothing watches your coins. Since v4.9.0 the app window also keeps the screen on while it is open (not minimized), and the bot tells you after a sleep.
- **Optional, start with Windows:** press **Windows + R**, type `shell:startup`, press Enter, and copy the Alex Bot desktop icon into the folder that opens.

### Updating to a new version
1. Wait a few seconds after your last Telegram command, then click **Quit** in the old version and
   make sure its black window is closed. On a server, stop
   **and** disable the old service (`sudo systemctl stop alex-bot` and `sudo systemctl disable alex-bot`),
   or it starts again by itself.
2. Extract the new version into a **new folder**, not over the old one.
3. **Copy** (don't move) your `.env`, `bot-wallet.json` and the `data` folder from the old bot folder
   into the new one. The old folder stays exactly as it was.
4. Double-click **Start Alex Bot** in the new folder. It starts in practice mode.

**Never run two versions at the same time,** and never two copies with the same bot wallet or the same
Telegram bot, on any computer. v4.7.0 doesn't know v4.8.0's "one copy at a time" check.

**Going back from v4.8.0 to v4.7.0:** click **Quit** in v4.8.0 first. The v4.7.0 folder still has its
data from the day you upgraded. To keep what happened in v4.8.0, copy the v4.8.0 `data` folder over
the one in the v4.7.0 folder before you start v4.7.0. v4.7.0 reads it (tested: copied wallets, coins,
sales and settings are kept) and ignores what it doesn't know (`data\ti`, the command log). **v4.7.0
has no safety lock:** keep it in practice mode.

---

## Chat with it (like Grok)

Write in normal words, in Georgian or English, in the app's message box or in your Telegram bot's chat. For example:

- *How am I doing?* · *What do I hold right now?* · *Which wallet made the most?*
- *Copy this wallet 7xKX…sAsU and call it whale* · *Stop copying sniper sam*
- *Is this wallet any good? 7xKX…* (it looks at the wallet's recent buys and sells)
- *Pause buying* · *Use 0.2 SOL per trade* · *Set a 40% stop-loss*
- *Sell my PEPE*. It **never sells on its own**: it shows a **✅ Sell** button and only sells if you tap it.

**What it can't do:** switch to real money, move money out, or show your keys. You do those yourself with the buttons, on purpose.

**Cost:** you pay the AI company directly.
- **Claude** (recommended): get a key at **platform.claude.com** and add a little credit, for example $5. A message usually costs less than 1 cent.
- **Grok:** get a key at **console.x.ai**. It costs about 20× more per message.

---

## Your phone app (Telegram)

The buttons at the bottom of your bot's chat:

| Button | What it does |
|---|---|
| 📊 **Positions** | What the bot holds, the profit on each, and **Sell** buttons (it asks before selling) |
| 💰 **Results** | Profit so far and the last trades |
| 👛 **Wallets** | Who you copy, with **Stop copying** buttons |
| ⚙️ **Settings** | Tap to change the buy size, daily limit, max positions, stop-loss and take-profit |
| ℹ️ **Status** | **Pause** or **Resume** buys, and switch between **Practice** and **Live** |

Every buy alert has a **🔴 Sell now** button. With chat on, anything else you type goes to the AI. With chat off, pasting a wallet address offers **Yes, copy it**.

---

## Finding wallets to copy

- **Fomo traders:** if a trader's Fomo profile shows their Solana wallet address, copy it. The bot also follows their Fomo trades (paid in USDC through Fomo's own wallet), and the app marks those wallets with a **Fomo** tag. Only their **Solana** trades can be copied.
- **Any Solana wallet:** you can find active traders on Solscan, GMGN or Birdeye. Then ask the chat *"is this wallet any good?"*.
- **Tips:** prefer wallets that trade a few times a day. Avoid wallets with hundreds of tiny trades a day; they're usually bots that are too fast to copy. Compare wallets in practice mode, and remove the losers.

---

## How it protects you (v4.1)

Copying memecoins is risky, and **no bot can promise a profit**. These protections stop the most common ways copy-bots lose money. They work the same in practice mode, so practice results are realistic.

- **No chasing (on, +15%):** before every copy, the bot compares the price it would pay with the price the trader paid. If it's already more than 15% higher, it skips: the easy profit is gone and you'd be the late buyer. Change it in **Settings** ("Skip a copy if the price is already up…") or in Telegram (**Chase** buttons). 0 = off.
- **Scam filter (on):** skips coins whose creator can **freeze** your tokens, **print more** of them, take them from your wallet, or block selling. It also skips coins with a big hidden tax, and coins it **can't sell back**, or only at a loss of more than 20%. 0 = off.
- **Trailing stop (off by default):** for example 30 = once a coin is up 20% or more, sell it if it falls 30% from its highest point. This keeps some profit when a coin pumps and then crashes while the trader holds on. Turn it on in **Settings** or with the Telegram **Trail** buttons.
- **Every skip says why:** you'll see a line in the app chat ("⏭ Skipped niuniu's buy of $XYZ: …"), a message in Telegram (once per coin per day), and a list under **Results**. Ask the chat *"why didn't you copy that?"*.
- **Every copy shows its speed:** for example "0.9s after them, price +3.1%". That's how far behind the trader you were, and how much more you paid.

---

## New in v4.14.0: No pool coins

The bot copies only coins that are still on their pump.fun or letsbonk launch curve. A coin that already trades in a pool is skipped, because the live
stop-loss can't watch it. On by default; `/set nopool 0` (or Settings → Protection) copies those coins again.

## New in v4.13.0: Morning report

`/set morning 9` (or Settings → Reports): every morning at 9:00 Telegram gets a short report of the 12 hours before it: coins won and lost, total SOL,
the best and worst trader, and what is still open. Off by default. The evening summary at 21:00 stays, so the two together cover the day.

## New in v4.12.0: Live stop-loss

`/set livestop 1` (or Settings → Selling): for open coins still on their pump.fun launch curve, the bot sees every trade, so the stop-loss and
the crash exit act at once instead of at the next 20-second check. Off by default. The replay behind it is in CHANGES.md.

## New in v4.11.0: Leaderboard

**Leaderboard** in the menu ranks the traders you copy by the bot's own results from copying them: profit in SOL, won and lost, win rate.
It only shows results; it never changes what is copied. Traders → 30-day score still rates the traders' own trades. Details: CHANGES.md.

## New in v4.10.0: Copies about 3x faster

In a side-by-side test on real trades the time from seeing a trade to copying it fell from 654 to 208 ms (411 ms when the live feed
does not name the coin). Nothing to set up; traders, settings and safety checks are the same. Details: CHANGES.md.

## New in v4.9.9: Two early buyers to copy

Two traders who usually buy within seconds or minutes of a coin's launch. With the bot running, open a terminal in its folder:

- `node tools/traders/add-traders.mjs` shows what it would add (nothing changes);
- `node tools/traders/add-traders.mjs --add` adds them; `--remove` takes the same ones out again.

Nothing else changes: no setting, no practice/live switch. Who they are, their results and the limits of the replay: CHANGES.md.

## New in v4.9.8: Which buys and sells are worth copying

New rules, all off until you turn them on in **Settings** (or `/set` in Telegram):

- **Buys:** copy only pump.fun and letsbonk coins (`/set onlypump 1`), skip coins worth 300 SOL or more
  (`/set maxmcap 300`), skip coins that jumped 30% or more in the 5 minutes before the trader bought
  (`/set maxrise5 30`), skip a price that is already falling (`/set dip 1`).
- **Sells:** wait before copying a trader's very early sell (`/set copysellwait 120`), ignore small or all
  trader sells (`copysellmin`, `copysells`), sell a coin that goes nowhere (`timestop`), and choose how much
  the ladder sells (`laddersize`).

Each rule is explained under "Off until you turn them on" below; the replay behind them is in CHANGES.md.

## New in v4.9.7: Faster copies, and what speed can't fix

- The trader's transaction is read at once and then every 100 ms (was: after 150 ms, then every 150 ms).
  Measured on 18 live trades: median 415 ms → 330 ms.
- The "can we sell it back?" check needs one quote instead of two on almost every buy (two were needed
  on 47 of 131 practice buys, now on 5 of 131).
- Each copy records when its price was fixed (`priceSec`) and when it was decided (`decideSec`).

Measured on 340 buys by 18 traders: the price 1, 3 or 5 slots (0.4–2 s) after their buy is about the
same (median +18%). Most of the jump happens inside the trader's own slot, which no copy can reach, so a
faster copy hardly gets a better price. Details: `docs/superpowers/specs/2026-12-18-v4.9.7-copy-speed-design.md`.

## New in v4.16.0: Own take-profit per wallet

`/takeprofit NAME 60 70 30` sells 70% of that wallet's coins at +60% and keeps the rest until the trader sells or it falls
30% from its peak. `/takeprofit NAME 60` sells everything at +60%. `/takeprofit NAME normal` goes back to the normal take-profit.

## New in v4.15.0: Coin rules per wallet

A trader who does well with bigger coins can be copied on those without opening them for everyone.
`/pools NAME on` copies that wallet's pool coins; `/mcap NAME 400-1000` copies only its coins between 400 and
1000 SOL market cap. `/pools NAME normal` and `/mcap NAME normal` go back to the normal settings.
The live stop-loss can't watch a pool coin, so a sudden crash there can cost more than your stop-loss %.

## New in v4.9.6: A price limit per wallet

The "no chasing" limit can be different for one wallet. `/chase NFTBoi 50` (Telegram or the app's chat)
or **Wallets → Price limit → change**: that wallet's buys are skipped only when the price is already
more than 50% above what it paid, while every other trader keeps the normal limit (`/set chase`).
`/chase NFTBoi normal` goes back to the normal limit. `/wallets` shows each wallet's own limit.

## New in v4.9.5: "Already up" rule (every trader)

Once a coin's price was **50% above the bot's first buy of it**, the bot doesn't buy that coin a second
time, whoever buys it. The price counts while the bot holds the coin, when it sells, and when a trader
buys the coin again. Change the % with `/set rebuy 50` (or Settings → 🧯 Rug shield); `/set rebuy 0`
turns it off. These skips start with "📈 already up".

## New in v4.9.5: First-entry rule (per wallet)

For a trader whose coins get rugged after a win or two (wallet6). Turn it on for one wallet with
`/firstentry wallet6` (Telegram or the app's chat) or **Wallets → first-entry rule…**:

- **Only its first buy of each coin is copied.** Its later buys of that coin are not, and the bot never
  buys that coin again (not after selling it, not if the wallet comes back to it, not from another trader).
- **After 2 wins it stops** (`/set wincap 1` or `2`). Telegram and the app's chat say so. Its open coins
  are still sold as usual. To copy it again type `/resume wallet6` (Telegram or the app's chat) or press
  **Copy again** in Wallets; the win count starts again.
- The rug shield's wash-trade and top-up checks don't apply to that wallet (they skip every wallet6 buy);
  the per-trader limits, the crash exit, the circuit breaker, RugCheck and the scam filter still do.
  Every other trader keeps the full rug shield. `/firstentry wallet6 off` turns it off.

The replay of wallet6's Nov–Dec history says this still loses money on average: see CHANGES.md.

## New in v4.9: Rug shield

Built after two rugs on 18 Dec 2026: a copied trader won 7 of 9 trades, then two of its coins were
dumped and the copies sold at -96%. Its buys turned out to be **wash trades**: inside its own
transaction another wallet sold it the coins, to make copy bots buy. The rug shield (on by default,
group **🧯 Rug shield** in Settings, or `/set` in Telegram):

- **Wash-trade check** (`/set wash 25`): skips a buy when other wallets sold more than 25% of what the
  trader "bought" in the same transaction (not for a wallet with the v4.9.5 first-entry rule).
- **Top-up check** (`/set bagx 10`): skips a buy when the trader already held more than 10x what it is
  buying now.
- **Per-trader limits** (`/set tradermax 3`, `/set tradersol 1.5`): one trader can't fill your book.
- **Crash exit** (`/set crash 40`): sells at once if a coin falls 40% between two price checks.
- **Circuit breaker** (`/set rugpause 60`, `/set rugsellall 1`): a crash, or a coin closed at -60% or
  worse, pauses that trader and sells its other coins. Turn it back on in **Wallets** or with `/resume`.
- **RugCheck** (`/set rugcheck 1`): an outside opinion; only its "danger" risks block, a failed answer
  never does.
- **Sleep:** the bot tells you how long the PC slept and checks every coin at once; the app window keeps
  the screen on while it is open (`/set awake 1`).

On the bot's real practice log (149 closed trades, 22 Nov - 18 Dec) the defaults would have kept 78
trades: -1.0537 SOL instead of -1.6820, 5 of the 6 losses of 60% or more avoided, both rugs skipped.
Details and every rule on its own: CHANGES.md. 0 turns any of these off.

## New in v4.8: Trader Intelligence (practice only)

- **🏆 Traders page:** a 30-day score of the wallets you copy, a **weekly report** (weeks start
  Monday 00:00 Tbilisi time), the **practice portfolio** (all copied wallets together: realized, still
  held, net, drawdown, how concentrated it is) and **alerts** when a trader gets worse (rank drop,
  drawdown, win rate, too fast to copy, costs, inactive, coins without a price, the bot not watching).
- **⬇ Excel:** one workbook with seven sheets (Leaderboard, Weekly Results, Trade History, Risk
  Analysis, Fees & Slippage, Portfolio Overview, Alerts). A copy is kept in `data\ti\exports`.
- **Telegram:** a weekly summary on Monday and alerts as they happen (at most 10 an hour).
- **Two kinds of results, never added together:** *observed* = the trader's own trades on chain;
  *simulated* = the bot's practice copies of that trader. A figure without a price says
  "unavailable", never 0.
- **Information only:** rankings and alerts never change buy sizes, copied wallets, pauses or the mode,
  and never enable live trading.
- **Report cards count coins still held:** realized, still held and net, with the trader's network fees
  and tips; a trader who is down overall can't get an A from the coins they sold.
- **Safety, since v4.7:** live trading is locked; Telegram commands can't run twice after a crash;
  damaged saved data stops the bot safely and can be restored from the dashboard; one copy at a time
  per data folder and bot wallet; the scam filter fails closed; an emergency stop.

## New in v4.7: bot vs trader, honest report cards, renaming

- **🆚 Bot vs trader** (Results, and 💰 Results in Telegram): for every coin the bot finished, your % next to the trader's own % on the same coin, why it sold (COPIED = the trader sold, STOP / TRAIL / TP = your exit rules, YOU, MISSED), and what the difference means ("copying cost 9%", "selling early saved 25%", "about the same as them"). At the top, one line says whether a loss came mostly from the traders' picks or from the bot's side (buying after them, and your exit rules).
- If your stop-loss (or you) sold a coin before the trader did, the bot keeps watching that trader and **messages you when they sell it too**, with whether selling early helped or hurt.
- **Report card:** warns when *most of the profit came from one coin* (without their best trade they'd be down), shows the *typical coin* next to the average, and such a trader can't get better than a C.
- **Rename a wallet:** Wallets → *rename* next to *change* and *report card*. Or `/rename wallet3 sneaky` in Telegram, or just ask the AI. Results, size and pause stay.
- Coins bought before v4.7 get a rough comparison (marked ≈), because their earlier trader sells weren't recorded.

## New in v4.6: 9 upgrades, black-and-gold look

**Always on (information and safety):**
- **Wallet report card:** in **Wallets → Check a trader before copying**, or `/check ADDRESS` in Telegram, or paste an address and tap **🔍 Check it first**. It grades the trader A–F from their recent Solana trades: win rate, average result per coin, how long they hold, how active they are. It's rough, and past results don't promise future ones.
- **Copy cost** (in **Results**): how much worse your buy price was than the trader's, and how many seconds later, overall and per wallet.
- **🛑 Sell all** button in the top bar whenever something is open (it asks first).
- **🔔 Sounds and Windows pop-ups** when a trade is copied or sold. Click the bell to turn them on or off. Windows asks once if pop-ups are allowed.
- **Mini price charts:** the last hour of each open coin, in Positions and on the Overview. Click a coin to open its chart.

**Off until you turn them on in Settings** (so your practice results stay comparable):
- **Pause a wallet after N losses in a row** (`autopause`): stops copying that wallet's buys and tells you. Its sells are still copied. Turn it back on in Wallets or with `/resume NAME`.
- **Sell half at +%** (`ladder`): take-profit ladder. Sells half once a coin is up that much, and the rest rides with the trailing stop.
- **Smart buy size** (`smartsize`): after 5 closed trades, 1.5× on wallets that win 60%+ and are up, 0.5× on weak ones.
- **Max SOL in one coin** (`maxcoin`): no single buy is bigger than this.

**v4.9.8, off until you turn them on in Settings** (the defaults do exactly what the bot did before):
- **Only pump.fun and letsbonk coins** (`onlypump`): skips coins from other launchpads (the address must end in `pump` or `bonk`).
- **Skip pool coins** (`nopool`, v4.14.0, on by default): skips a coin that already left its launch curve and trades in a pool, where the live stop-loss can't watch it.
- **Max market cap** (`maxmcap`, SOL): skips a coin worth this much or more in total, at the price the trader paid.
- **Price spike** (`maxrise5`, %): skips a coin that rose this much or more in the 5 minutes before the trader's buy. Needs Helius (one extra call per buy); if it can't be read, the coin is copied.
- **Falling price** (`dip`): skips a copy when the price is already more than this % below what the trader paid (it is falling).
- **Copy the traders' sells** (`copysells`): 0 = never; only your own exits sell (stop-loss, take-profit, ladder, trailing stop, time stop). 1 = copy them (the default).
- **Copy only sells of at least % of their bag** (`copysellmin`): small sells (a trader taking a little profit) are not copied; their last sell always is. 0 = copy every sell.
- **Wait before copying an early sell** (`copysellwait`, seconds): a trader's sell in the first seconds after the bot's buy is copied only once the coin is this old, at the price then. Your stop-loss, take-profit and crash exit still work meanwhile. 0 = copy at once.
- **Live stop-loss** (`livestop`): 1 = between the 20-second checks, the stop-loss and the crash exit also react to every trade of an open coin on its pump.fun launch curve (practice mode). Coins in a pool, and the take-profit, keep the 20-second check. 0 = off.
- **Time stop** (`timestop` minutes, `timestoppct` %): after that many minutes, sells a coin that is not up that %. 0 minutes = off.
- **Ladder: % sold** (`laddersize`): how much the take-profit ladder sells. 50 = half (the default), 100 = all of it.

**v4.6.1, from a 20-minute full-system test:** buttons you tap in Telegram while the bot is off are no longer run hours later when it starts (it tells you it skipped them). Copied sells, "Sell all" and your own sells now retry quietly up to 2 times when Jupiter is busy, and only report a real failure. The radar labels only the 3 most recent traders when it's busy.

**v4.6.5:** the version now shows in the app's top bar, on the start screen, in Telegram Status and in the black window, so you can see an update worked. The report card says "?" (can't grade yet) for 1–2 finished trades too, unless there is a real warning; having little data is no longer counted against a trader.

**v4.6.4:** the taskbar and desktop icon showed the old red logo (Windows and Edge keep a saved copy). The icon links now carry `?v=gold` and the icon file is `assets\alex-bot-gold.ico`, so both load the gold one.

**v4.6.3:** a trader with trades but none finished in the checked window (someone who holds coins for days) now gets "?" (can't grade yet) with what was seen, instead of a D that read like "don't copy".

**v4.6.2:** the report card now runs in the background and the screen checks on it every couple of seconds (with a seconds counter), so a slow check can't be cut off ("Failed to fetch").

The look is now black glass with gold, so gold means the brand and green or red always means profit or loss. Today's result is shown big on the Overview.

## Terminal dashboard (v4.5)

Alex Bot opens like a trading terminal:

- **Start-up screen:** the glowing robot shows what it switched on (live feed, phone app, scam guard, auto exit, AI).
- **Top bar:** tabs (Overview · Chat · Wallets · Settings), the live/practice light, how long it has been running, and your bot wallet. On a narrow window it wraps into rows; the ☰ button opens the menu.
- **Coin ticker:** the coins you hold and recently closed, with their profit.
- **Overview:** your profit (or equity in live mode) with a profit line (point at it for the closed profit and time of a trade; **1h / 24h / 7d / All**, or drag across it to zoom in; double-click or **Reset zoom** to see all of it), copied / win rate / best trade / max drawdown, the **wallet radar** (each wallet you copy as a blip, closer to the middle when it traded recently), the **agent cards** (Watcher, Guard, Copier, Exit checker, Watchdog), **positions**, **profit by coin** tiles and a live **copy log**.
- **Chat:** talk to the AI, see trade cards and set things up, as before.

Every number is real: it comes from your own trades (practice or live). Nothing is made up to look good.

## Your team (v4.3)

Like Grok Bot's team of agents, Alex Bot has **9 workers that run at the same time, all the time**: 👀 Watcher, ⚡ Copier, 🛡 Guard, 📉 Exit checker, 🔍 Missed-sell checker, 🐕 Watchdog, 🌙 Reporter, 📱 Phone (Telegram) and 🧠 AI assistant. See each one with a status light in the app (**🤖 Team**), or on your phone with **🤖 Team** / `/team`: 🟢 working · 🟡 needs a look · ⚪ switched off · 🔴 not working.

**Safety:** if two copies of Alex Bot ever run with the same Telegram bot (for example on your PC *and* a cloud server), both **stop buying** (so nothing is bought twice) and tell you, until one is closed.

## Scorecards, summaries, memory and more (v4.2)

- **A scorecard for every trader you copy:** closed profit and wins/losses from copying them (for example **+0.073 · 3/4**), shown next to their name in the sidebar, in **Wallets**, and in Telegram (**👛 Wallets**). Practice and live are counted separately. Remove traders who keep losing.
- **Today's summary:** every evening at 21:00 (Tbilisi time) Telegram gets a short report: buys and sells copied, closed profit, best and worst trader, and what was skipped and why. Get it any time with **/today**, the **"How was today?"** button in the app, or under **Results**. Change the hour with `DAILY_SUMMARY_HOUR` in `.env` (`-1` = off).
- **The chat remembers:** your conversation is saved in `data\ai-history.json`, so after a restart you can carry on where you left off. New AI questions it can answer: *"How was today?"*, *"Which wallet is best?"* (it compares the scorecards), *"Why did you skip that?"*.
- **Clearer Settings:** grouped into Buying, Protection and Selling, with a short explanation under each setting and an on/off switch for the scam filter.
- **Positions** now show how your price compared with the trader's, the coin's best value so far, and when the trailing stop is active.
- **A different buy size per trader:** for example 0.2 SOL on your best trader and 0.05 on a new one. In the app: **Wallets → change**. In Telegram: `/size niuniu 0.2` (`/size niuniu 0` = back to normal). Or just tell the chat.
- **Daily loss limit (Protection, off by default):** for example 0.5 = once today's closed trades have lost 0.5 SOL, no new buys until tomorrow. Sells still happen.
- **Losing traders are pointed out:** if copying a wallet lost most of its last 5+ trades, the Wallets screen and the evening summary suggest removing it.
- **Smarter "is this wallet good?":** the check now works out the trader's own results on coins they bought *and* sold recently (for example "bought for 14.3 SOL, sold for 2.3: −84%"), so you can judge them before copying.
- **Watchdog:** if the live feed is down for 3+ minutes, or the PC was asleep, you get a Telegram message. The bot then immediately checks whether a trader sold something it still holds.
- **Daily backup** of the bot's memory in `data\backups` (last 7 days).
- **The header** shows today's result at a glance (for example "· today +0.031 SOL").

**How it's tested:** 83 automatic tests, plus a 4-minute "chaos" run of the whole bot (2,400 random trades, fees, junk and network failures: no rule was ever broken). They include a replay of 100 real Fomo transactions, 5,000 random broken transactions (to make sure nothing crashes), stress tests with 40 trades arriving at once, and a speed test. Inside the bot, a copy takes about 0.16 s; the rest is the internet.

---

## Going live (real money)

**Not available in v4.8.0:** the safety lock (below) refuses live mode, so these steps don't switch to real money, and the Money panel shows **🔒 Real money is locked** instead of the button in step 3. Don't fund the bot wallet for now.

1. Watch practice mode for 1–2 weeks. Is the profit positive?
2. **Fund the bot wallet:** in the app, go to **Money** → **Copy address**, and send a small amount of SOL there from Phantom or an exchange.
3. Click **💰 Switch to real money…**, read the warning, tick the box and confirm. Or in Telegram: **ℹ️ Status → 💰 Go live…**
4. **To see the bot wallet in Phantom,** go to **Money** → **🔑 Open in Phantom…** and import the key in Phantom (Add account → Import private key). This is also your **backup**.

To stop using real money, click **🧪 Back to practice** or **⏸ Pause**.

**Safety lock (v4.8.0):** live trading is locked.
The bot does not buy or sell with real money, and live mode stays off ("Live mode stays off while the
safety lock is active. Nothing was changed."). Live coins you already hold are **watched**: when a
copied sell, the missed-sell check, your stop-loss, take-profit, trailing stop or ladder would sell one,
you get an alert ("The bot will not sell live positions while the safety lock is active. No sale was
attempted."), at most once a day per coin and reason, plus once per trader sale. You can mute those
alerts per coin. Practice works as before.

**After any restart, Alex Bot returns to practice mode.** The startup message in Telegram says what was
found: the mode before the restart, how many practice and live coins are open, and any problem (for
example if it couldn't save to disk). If the bot restarts several times before that message reaches
you, you get one message that says how many times it started.

**Wallet check:** if the bot wallet doesn't match the wallet your live coins were bought with (for
example `bot-wallet.json` went missing and a new one was created), the startup message and the
dashboard say so, and the live coins are kept exactly as saved. Put the original `bot-wallet.json` back
and restart. Never send that file to anyone.

**Damaged saved data:** if `data/state.json` can't be read, or is missing while backups or older copies
exist, Alex Bot stops safely: nothing is traded, and nothing is deleted. The damaged file is copied to
`data/preserved/` (checked byte for byte). Open the dashboard: it lists the backups and older copies
with what each holds; choose one to restore (or copy one to `data/state.json` by hand). After a
restore, **all trading stays stopped** (no buys, no automatic exits, no sales) until you review the
restored positions on the dashboard (they are shown next to the wallet's actual balances, read only)
and tap *Finish review*. If only some saved live coins are damaged, the exact original file is kept in
`data/preserved/` (and inside `state.json`), the damaged entries are set aside, and practice continues.

**One copy at a time:** Alex Bot refuses to start if another copy already uses the same data folder,
or (on the same computer) the same bot wallet; it says why on the dashboard and changes nothing. If
saving to disk fails, it tells you, stops copying new buys (sells and exits continue) and keeps
trying; when saving works again, buys resume. If another program changes `data/state.json` while the
bot runs, it doesn't overwrite it and stops all trading until you restart. These checks don't cover
other computers or v4.7.0: **never run two copies with the same wallet or Telegram bot.**

---

## How fast is it?

These are rough estimates; every alert shows the real time.

- The free Helius plan notices a trade within about 0.5–1.5 seconds, and the bot's own trade usually lands 1–2 seconds later. So you're about **1.5–3 seconds behind the trader**.
- The safety checks (price, scam filter, sell-back quote) run **at the same time** as the bot gets its price, so they add almost no delay.
- **Faster option:** the Helius Developer plan supports `transactionSubscribe`. Set `USE_TRANSACTION_SUBSCRIBE=true` in `.env` and restart.

**Fees:** Jupiter charges about 0.1% per trade (0.5% on tokens under 24 hours old), plus tiny Solana network fees. The free Helius plan is enough for a handful of wallets.

---

## Troubleshooting

| Problem | Fix |
|---|---|
| A black window says "The zip file is not extracted yet" | Right-click the zip → **Extract All**, then use **Start Alex Bot** from the extracted folder. |
| "Alex Bot needs Node.js" | Install the **LTS** version from nodejs.org, then start Alex Bot again. |
| Your antivirus blocks or deletes files | Restore the files from your antivirus's quarantine, or download and extract again. This version uses no hidden scripts; it just runs `node src\app.js` in a normal window. |
| The black window shows an error and closes | Run **Start Alex Bot** again and send a screenshot of the black window before pressing a key. |
| A trade wasn't copied | Check whether it's paused, at max positions or at the daily limit, and whether the trader's buy was smaller than the minimum. Or ask the chat: *"why didn't you copy that?"* |
| `Conflict: terminated by other getUpdates request` | The bot is running twice. Close one of the black windows. |

## Where your files are

Everything is in the `alex-bot` folder you extracted:

```
Start Alex Bot.bat   double-click to start
.env                 your keys and settings (secret)
bot-wallet.json      the bot's wallet (secret!)
data/                memory: wallets, positions, results
data/ti/             Trader Intelligence: its trade record, weekly reports, alerts, Excel copies
src/                 the code (app.js starts everything; ui/ is the app screen; ai.js is the chat brain)
```

## Running it 24/7 in the cloud (works while your PC is off)

On your PC, Alex Bot (all its workers) stops when the PC is off, asleep or the lid is closed. To keep it running all the time, move it to a small rented **cloud server** (a computer in a data centre that never switches off). A DigitalOcean "Basic Droplet" with 1 GB of memory is about **$6 a month**. After the move, **Telegram on your phone is your main control** (it has all the buttons, the AI chat, `/team` and `/today`).

**1. Rent the server** (on digitalocean.com, with a bank card)
- Create a **Droplet**: image **Ubuntu 24.04**, region **Frankfurt**, plan **Basic → Regular → $6/mo (1 GB)**.
- Authentication: **Password**. Choose a long password and write it down. It protects your bot's wallet.
- When it's ready, copy its **IP address** (for example `164.92.1.2`).

**2. Close Alex Bot on your PC** with the ⏻ button. Only one copy may run. If two ever run at the same time, both stop buying and tell you on Telegram.

**3. Copy the bot to the server.** On the PC, press the Windows key, type `cmd`, press Enter, and paste this (use your IP):
```
scp -r "C:\Users\aleqs\Downloads\alex-bot\alex-bot" root@YOUR_IP:/root/
```
Type `yes` if asked, then the server password (nothing shows while you type; that's normal). This copies everything, including your settings, the bot's wallet and its memory.

**4. Start it on the server.** In the same window:
```
ssh root@YOUR_IP
```
Then the password, then:
```
bash /root/alex-bot/deploy/install.sh
```
It installs what's needed and starts Alex Bot as a service. The app screen is only reachable from inside the server, never from the internet. The service restarts by itself if anything crashes, and starts again after a server reboot.

**5. Check on your phone:** send `/team` to your Telegram bot. All workers should be 🟢.

**Seeing the app screen while it runs in the cloud (optional):** in `cmd` run
`ssh -N -L 3777:localhost:3777 root@YOUR_IP` (enter the password, keep the window open), then open **http://localhost:3777** in Edge. Close the window when you're done.

**Useful server commands:** `journalctl -u alex-bot -f` (live log), `systemctl restart alex-bot`, `systemctl stop alex-bot`.

**To move back to the PC:** run `systemctl stop alex-bot` and `systemctl disable alex-bot` on the server, copy the folder back the same way (`scp -r root@YOUR_IP:/root/alex-bot ...`), and start it on the PC.

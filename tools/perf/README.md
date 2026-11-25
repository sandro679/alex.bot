# tools/perf: measuring Alex Bot on your own computer

Nothing in this folder is part of the bot, and `npm test` only runs a short version of it.

## How long do state saves take on this PC?

Since Stage E the bot forces every save of `data/state.json` onto the disk, so a power cut can't
leave a broken file. This measures what that costs on your computer, next to the v4.7.0 way.

**On Windows:** double-click `Measure disk saves.bat` in this folder. It takes about a minute.

**Anywhere:** from the Alex Bot folder, run `node tools/perf/save-cost.mjs`.

It only writes made-up test data into a new temporary folder and deletes that folder at the end.
It never reads `state.json`, `bot-wallet.json` or `.env`, doesn't use the network, and prints no
file paths or user names. The results are printed and saved to `save-cost-results.txt` here
(listed in `.gitignore`).

What the numbers mean:
- **each save:** how long one save takes (median, slow = 95th percentile, worst).
- **how long other work had to wait:** while the bot saves, nothing else runs. This is how late a
  timer fired during a burst of saves at the bot's highest rate (one every 150 ms).

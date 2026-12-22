// "Bot vs trader": for each coin the bot finished, our result next to the trader's own result on
// the same coin, so a loss can be put down to the trader's pick or to the bot (buying after
// them, and your exit rules).

/** Why a coin was sold, as a short tag. */
export function exitTag(reason = '') {
  if (/stop-loss/.test(reason)) return 'STOP';
  if (/take-profit/.test(reason)) return 'TP';
  if (/trailing/.test(reason)) return 'TRAIL';
  if (/^time stop/.test(reason)) return 'TIME'; // v4.9.8
  if (/no longer holds/.test(reason)) return 'MISSED';
  if (/^you /i.test(reason)) return 'YOU';
  return 'COPIED';
}

/** The trader's own result on a coin (share, e.g. -0.3 = −30%) from what they paid and got back; null if unknown. */
export function traderPct(t) {
  if (!t || !(t.buyPrice > 0) || t.unpriced) return null;
  const sold = Number(t.soldAmount ?? 0);
  if (!(sold > 0) || !Number.isFinite(t.soldSol)) return null;
  return t.soldSol / sold / t.buyPrice - 1;
}

const whole = (x) => `${Math.round(Math.abs(x) * 100)}%`;

/** One finished coin, ready to show: our %, theirs, and what the difference says. */
export function tripView(trip, name = null) {
  const botPct = trip.boughtSol > 0 ? trip.pnlSol / trip.boughtSol : null;
  const them = traderPct(trip.trader);
  const out = !!trip.trader?.out;
  const tag = exitTag(trip.reason);
  const soldAny = Number(trip.trader?.soldAmount ?? 0) > 0;
  let verdict;
  let verdictKind;
  if (botPct == null || them == null) {
    verdictKind = 'wait';
    verdict = tag === 'MISSED' || trip.trader?.missed ? "the bot missed their sell, so their price isn't known" : !trip.trader || trip.trader.buyPrice == null ? "their price isn't known" : !soldAny ? 'they still hold it' : "their price isn't known";
  } else {
    const d = botPct - them; // + = we did better
    const early = trip.kind !== 'copied' && tag !== 'MISSED';
    const soFar = early && !out ? 'so far, ' : '';
    if (Math.abs(d) < 0.03) {
      verdictKind = 'same';
      verdict = `${soFar}about the same as them`;
    } else if (early) {
      verdictKind = d > 0 ? 'good' : 'bad';
      const what = trip.kind === 'you' ? 'selling when you did' : 'selling early';
      verdict = `${soFar}${what} ${d > 0 ? 'saved' : 'cost'} ${whole(d)}`;
    } else if (d < 0) {
      verdictKind = 'bad';
      const gap = trip.entryGapPct;
      verdict = `copying cost ${whole(d)}${gap != null && gap >= 1 ? ` (you bought ${Math.round(gap)}% above their price)` : ''}`;
    } else {
      verdictKind = 'good';
      verdict = `you did ${whole(d)} better than them`;
    }
  }
  return {
    mint: trip.mint,
    symbol: trip.symbol ?? null,
    source: trip.source,
    name,
    closedAt: trip.closedAt,
    kind: trip.kind,
    tag,
    reason: trip.reason,
    boughtSol: trip.boughtSol,
    pnlSol: trip.pnlSol,
    botPct,
    traderPct: them,
    traderOut: out,
    traderSoldAny: soldAny,
    approx: !!trip.trader?.late,
    entryGapPct: trip.entryGapPct ?? null,
    verdict,
    verdictKind,
  };
}

/**
 * All finished coins where the trader's result is known: what the bot made, what it would have
 * made with exactly the traders' own results, and which side most of a loss came from.
 */
export function vsSummary(trips) {
  let n = 0;
  let botSol = 0;
  let themSol = 0;
  let waiting = 0;
  for (const trip of trips) {
    const them = traderPct(trip.trader);
    if (them == null || !(trip.boughtSol > 0)) {
      waiting++;
      continue;
    }
    n++;
    botSol += trip.pnlSol;
    themSol += trip.boughtSol * them;
  }
  const r4 = (x) => Math.round(x * 1e4) / 1e4;
  const diff = botSol - themSol;
  let mostly = null;
  if (n) {
    if (botSol >= 0) mostly = diff >= 0 ? 'up, and the bot did at least as well as the traders' : "up, though the traders' own results were better";
    else if (themSol >= 0) mostly = "the traders' picks made money; the loss came from the bot's side (buying after them, and your exit rules)";
    else if (diff >= 0) mostly = "the loss came from the traders' picks; the bot's side made it smaller";
    else mostly = -themSol >= -diff ? "most of the loss came from the traders' picks" : "most of the loss came from the bot's side (buying after them, and your exit rules), not the picks";
  }
  return { coins: n, waiting, botSol: r4(botSol), traderSol: r4(themSol), botPartSol: r4(diff), mostly };
}

/** One sentence for Telegram and the AI. */
export function vsSentence(sum, fmt = (x) => `${x >= 0 ? '+' : ''}${x.toFixed(4)}`) {
  if (!sum.coins) return sum.waiting ? `Bot vs trader: waiting for the traders to sell ${sum.waiting} coin${sum.waiting === 1 ? '' : 's'} the bot already finished.` : 'Bot vs trader: no finished coins yet.';
  return `Bot vs trader on ${sum.coins} finished coin${sum.coins === 1 ? '' : 's'}: you ${fmt(sum.botSol)} SOL; with exactly the traders' own results ${fmt(sum.traderSol)} SOL. So ${sum.mostly}.`;
}

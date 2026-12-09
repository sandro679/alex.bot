// Step 2 (approved 9 Dec): the scam filter fails closed. A coin is copied only when every check
// PASSED. A known danger is BLOCKED; anything the filter can't establish (unreadable, missing, not a
// token, an unknown Token-2022 extension, a service that stays unavailable after one retry, a sale
// value it can't work out) NEEDS REVIEW and is refused too. Nothing missing, stale, unavailable or
// inconclusive ever counts as a pass. Each verdict carries its reason and the result of every check.

export const TOKEN_PROGRAMS = new Set(['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']);

/** Token-2022 extensions that are dangerous for a holder (BLOCKED), with the reason. */
export const RISKY_EXTENSIONS = {
  permanentDelegate: 'its creator can take the tokens out of any wallet',
  transferHook: 'it runs custom code on every transfer, which can block selling',
  nonTransferable: "it can't be sold or moved",
  pausableConfig: 'its creator can pause all transfers',
  defaultAccountState: 'new holders start out frozen',
};

/**
 * Extensions known to be harmless for a holder: metadata and groups (labels only), the interest
 * display (changes only how the amount is shown), the mint close authority (only an empty mint can be
 * closed) and the transfer fee (checked on its own below). Any other extension NEEDS REVIEW.
 */
export const SAFE_EXTENSIONS = new Set(['metadataPointer', 'tokenMetadata', 'groupPointer', 'groupMemberPointer', 'tokenGroup', 'tokenGroupMember', 'interestBearingConfig', 'mintCloseAuthority', 'transferFeeConfig']);

export const MAX_TRANSFER_FEE_BPS = 500; // more than 5% on every move is a trap
export const MAX_ROUND_TRIP_LOSS = 0.2; // selling right back after buying may cost at most 20%
export const SAFE_CACHE_MS = 60_000; // a PASSED token check is reused for at most 60 s (a fee can be raised later)
export const BLOCKED_CACHE_MS = 10 * 60_000; // reusing a BLOCKED result is always safe
export const RETRY_WAIT_MS = 300;

const blocked = (reason, checks) => ({ verdict: 'blocked', reason, checks });
const review = (reason, checks) => ({ verdict: 'review', reason, checks });

/**
 * The token checks, from the mint account (rpc.getMintInfo). `info` null or undefined = not found.
 * Returns { verdict: 'passed' | 'blocked' | 'review', reason?, checks }.
 */
export function judgeMint(info) {
  const checks = {};
  if (!info) return review("the token's account wasn't found", { account: 'not found' });
  if (info.isMint !== true) return review("the account isn't a token", { account: 'not a token' });
  if (!TOKEN_PROGRAMS.has(info.program)) return review(`it belongs to an unknown token program (${String(info.program).slice(0, 12)})`, { program: 'unknown' });
  checks.program = info.program === 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' ? 'Token' : 'Token-2022';
  if (info.freezeAuthority) return blocked("its creator can freeze your tokens so you can't sell them", { ...checks, freeze: 'yes' });
  checks.freeze = 'none';
  if (info.mintAuthority) return blocked('its creator can still print more of it', { ...checks, mint: 'yes' });
  checks.mint = 'none';
  const exts = Array.isArray(info.extensions) ? info.extensions : null;
  if (!exts) return review("its extensions couldn't be read", { ...checks, extensions: 'unreadable' });
  const risky = exts.find((e) => RISKY_EXTENSIONS[e]);
  if (risky) return blocked(RISKY_EXTENSIONS[risky], { ...checks, extensions: risky });
  const unknown = exts.find((e) => !SAFE_EXTENSIONS.has(e));
  if (unknown) return review(`it has a token feature the filter doesn't know (${String(unknown).slice(0, 40)})`, { ...checks, extensions: `unknown: ${unknown}` });
  checks.extensions = exts.length ? exts.join(', ') : 'none';
  const fee = info.transferFeeBps;
  if (!Number.isInteger(fee) || fee < 0) return review("its transfer fee couldn't be read", { ...checks, fee: 'unreadable' });
  if (fee > MAX_TRANSFER_FEE_BPS) return blocked(`it takes a ${fee / 100}% fee every time it moves`, { ...checks, fee: `${fee / 100}%` });
  checks.fee = `${fee / 100}%`;
  return { verdict: 'passed', checks };
}

/**
 * The sell-back check: { ok: true, tokens, out } / { ok: false, why } (no way out) / { ok: null, why }
 * (couldn't check), and what the tokens cost us in lamports. Returns a verdict.
 */
export function judgeSellBack(back, costLamports) {
  if (!back || back.ok === null || back.ok === undefined) return review(`no sell-back price could be checked (${back?.why ?? 'unavailable'})`, { sellBack: 'unavailable' });
  if (back.ok === false) return blocked(`there's no way to sell it back (${back.why})`, { sellBack: 'no route' });
  const out = Number(back.out);
  if (!(costLamports > 0) || !Number.isFinite(out) || out < 0) return review("the sell-back value couldn't be worked out", { sellBack: 'inconclusive' });
  const loss = 1 - out / costLamports;
  const label = `${loss > 0 ? '−' : '+'}${Math.round(Math.abs(loss) * 100)}%`;
  if (loss > MAX_ROUND_TRIP_LOSS) return blocked(`selling right back would lose ${Math.round(loss * 100)}% (hidden tax or almost no buyers)`, { sellBack: label });
  return { verdict: 'passed', checks: { sellBack: label } };
}

/** One line for the records and messages: "PASSED (freeze: none · mint: none · …)". */
export function describeChecks(checks) {
  return Object.entries(checks ?? {})
    .map(([k, v]) => `${k === 'sellBack' ? 'sell-back' : k}: ${v}`)
    .join(' · ');
}

export const VERDICT_LABEL = { passed: 'PASSED', blocked: 'BLOCKED', review: 'NEEDS REVIEW' };

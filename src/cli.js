// Helper commands:
//   npm run check     — tests your .env keys (Telegram, Helius, Jupiter) without trading
//   npm run show-key  — prints the bot wallet's private key so you can import it into Phantom

import fs from 'node:fs';
import { loadConfig, validateConfig } from './config.js';
import { loadOrCreateKeypair, secretToBase58 } from './wallet.js';
import { Rpc } from './rpc.js';
import { Jupiter } from './jupiter.js';
import { Telegram } from './telegram.js';
import { SOL_MINT, USDC_MINT } from './parse.js';

const ok = (m) => console.log(`  ✅ ${m}`);
const bad = (m) => console.log(`  ❌ ${m}`);

async function check() {
  const config = loadConfig();
  console.log('\nChecking your setup…\n');
  const problems = validateConfig(config);
  for (const p of problems) bad(p);

  if (config.telegramToken) {
    try {
      const me = await new Telegram({ token: config.telegramToken, ownerId: config.telegramOwnerId, apiBase: config.telegramApiBase }).api('getMe');
      ok(`Telegram bot: @${me.username}`);
      if (!config.telegramOwnerId) bad('TELEGRAM_OWNER_ID is empty: start the bot, send it any message in Telegram, and it will tell you your ID.');
    } catch (e) {
      bad(`Telegram: ${e.message}`);
    }
  }

  if (config.rpcUrl) {
    try {
      await new Rpc(config.rpcUrl).getHealth();
      ok('Helius RPC is reachable');
    } catch (e) {
      bad(`Helius RPC: ${e.message}`);
    }
  }

  try {
    const out = await new Jupiter({ apiKey: config.jupiterApiKey, baseUrl: config.jupiterBaseUrl }).quoteOut(SOL_MINT, USDC_MINT, 1_000_000_000n);
    ok(`Jupiter works (1 SOL ≈ $${(Number(out) / 1e6).toFixed(2)})${config.jupiterApiKey ? '' : ' — without an API key; add JUPITER_API_KEY for higher limits'}`);
  } catch (e) {
    bad(`Jupiter: ${e.message}${config.jupiterApiKey ? '' : ' (try adding a free JUPITER_API_KEY)'}`);
  }

  const existed = fs.existsSync(config.walletFile);
  const { keypair } = loadOrCreateKeypair(config.walletFile);
  ok(`Bot wallet${existed ? '' : ' (just created)'}: ${keypair.address}`);
  if (config.rpcUrl) {
    try {
      const bal = Number(await new Rpc(config.rpcUrl).getBalanceLamports(keypair.address)) / 1e9;
      ok(`Bot wallet balance: ${bal} SOL${bal === 0 ? ' (fine for practice mode)' : ''}`);
    } catch {}
  }
  console.log('');
}

function showKey() {
  const config = loadConfig();
  if (!fs.existsSync(config.walletFile)) {
    console.log('No bot wallet yet. Start the bot once (npm start) or run npm run check to create it.');
    return;
  }
  const { keypair } = loadOrCreateKeypair(config.walletFile);
  console.log(`
Bot wallet address: ${keypair.address}

PRIVATE KEY (import into Phantom: Add account → Import private key → Solana):
${secretToBase58(keypair)}

🔒 Anyone with this key can take the money in this wallet.
   Don't screenshot it, don't send it to anyone, and close this window when you're done.
`);
}

const cmd = process.argv[2];
if (cmd === 'check') await check();
else if (cmd === 'show-key') showKey();
else console.log('Usage: node src/cli.js check | show-key');

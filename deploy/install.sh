#!/usr/bin/env bash
# Alex Bot: one-command setup on a fresh Ubuntu or Debian server, so it runs 24/7.
#
#   1. Copy your whole alex-bot folder from the PC to the server (it contains .env,
#      bot-wallet.json and data/, so the bot keeps its settings, wallet and positions).
#   2. On the server run:   bash /root/alex-bot/deploy/install.sh
#
# Installs Node.js 22 if needed, registers Alex Bot as a service (it restarts by itself if it
# crashes and starts again after a reboot), and starts it.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
echo "==> Alex Bot folder: $DIR"

if [ "$(id -u)" -ne 0 ]; then
  echo "!! Please run this as root (the default user on a new server), e.g.:  sudo bash $0"
  exit 1
fi
if [ ! -f "$DIR/src/app.js" ]; then
  echo "!! $DIR doesn't look like the Alex Bot folder (src/app.js is missing)."
  exit 1
fi
if [ ! -f "$DIR/.env" ]; then
  echo "!! $DIR/.env is missing. Copy your WHOLE alex-bot folder from the PC: it has .env, bot-wallet.json and data."
  exit 1
fi

# The bot's own wallet. Without it, a NEW empty wallet would be made here, and the money and
# positions of the PC's wallet would be "missing". Ask before going on.
WALLET="$( { grep -E '^WALLET_FILE=' "$DIR/.env" || true; } | tail -n1 | cut -d= -f2- | sed 's/[[:space:]]*#.*$//; s/\r$//')"
WALLET="${WALLET:-bot-wallet.json}"
case "$WALLET" in /*) ;; *) WALLET="$DIR/$WALLET" ;; esac
if [ ! -f "$WALLET" ] && [ "${ALEXBOT_NEW_WALLET:-}" != "yes" ]; then
  echo "!! The bot's wallet file is missing: $WALLET"
  echo "   Copy bot-wallet.json from your PC's alex-bot folder too, then run this again."
  echo "   (Only if you really want a brand-new, empty bot wallet:  ALEXBOT_NEW_WALLET=yes bash $0)"
  exit 1
fi

node_ok() { command -v node >/dev/null 2>&1 && [ "$(node -p 'Number(process.versions.node.split(".")[0])')" -ge 22 ]; }
if ! node_ok; then
  echo "==> Installing Node.js 22 (official NodeSource package)…"
  apt-get update -y
  apt-get install -y ca-certificates curl gnupg
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
NODE="$(command -v node)"
echo "==> Node.js $("$NODE" -v)"

# Files copied from Windows can have Windows line endings; the bot handles that, nothing to do.
cd "$DIR"
echo "==> Checking your keys…"
"$NODE" src/cli.js check || echo "   (the check reported a problem above; starting anyway, see the logs)"

echo "==> Registering the service…"
sed "s#/root/alex-bot#$DIR#g; s#/usr/bin/node#$NODE#g" "$DIR/deploy/alex-bot.service" > /etc/systemd/system/alex-bot.service
systemctl daemon-reload
systemctl enable alex-bot >/dev/null
systemctl restart alex-bot
sleep 4
if systemctl is-active --quiet alex-bot; then
  echo
  echo "✅ Alex Bot is running 24/7 on this server. It starts by itself after a reboot."
  echo "   Check it from your phone: send /team to your Telegram bot."
  echo "   Logs:   journalctl -u alex-bot -f        Stop: systemctl stop alex-bot"
  echo "   IMPORTANT: don't start Alex Bot on your PC at the same time. If both run, they stop buying"
  echo "   (so nothing is bought twice) until you close one."
else
  echo "!! Alex Bot didn't start. The last lines of its log:"
  journalctl -u alex-bot --no-pager -n 30 || true
  exit 1
fi

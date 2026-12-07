// Keeps an eye on the bot itself, so a silent problem never goes unnoticed:
//  - the live feed (Helius WebSocket) has been down for a few minutes → tell the owner, and again
//    when it's back;
//  - the PC was asleep (the clock jumped) → tell the owner how long, because trades in that time
//    were missed.
// After either, it runs the "did the trader sell while I wasn't looking?" check right away.

export class Watchdog {
  constructor({ stream, notify, reconcile = async () => {}, log = console, now = () => Date.now(), downAlertMs = 3 * 60_000, tickMs = 30_000, sleepGapMs = 90_000 }) {
    this.stream = stream;
    this.notify = notify;
    this.reconcile = reconcile;
    this.log = log;
    this.now = now;
    this.downAlertMs = downAlertMs;
    this.tickMs = tickMs;
    this.sleepGapMs = sleepGapMs;
    this.downSince = null;
    this.warned = false;
    this.lastTick = now();
    this.onOpen = () => this.feedUp().catch((e) => log.error(`watchdog: ${e.message}`));
    this.onClose = () => {
      if (this.downSince == null) this.downSince = this.now();
    };
  }

  start() {
    this.stream.on('open', this.onOpen);
    this.stream.on('close', this.onClose);
    if (!this.stream.isOpen()) this.downSince = this.now();
    this.timer = setInterval(() => this.tick().catch((e) => this.log.error(`watchdog: ${e.message}`)), this.tickMs);
  }

  stop() {
    clearInterval(this.timer);
    this.stream.off('open', this.onOpen);
    this.stream.off('close', this.onClose);
  }

  async tick() {
    const now = this.now();
    const gap = now - this.lastTick;
    this.lastTick = now;
    this.lastTickAt = now;
    if (gap > this.sleepGapMs) {
      const mins = Math.round(gap / 60_000);
      await this.notify(`💤 <b>The PC was asleep or frozen for about ${mins} minute${mins === 1 ? '' : 's'}.</b> I couldn't see trades in that time, so any buys then were missed. I'm checking now whether your traders sold anything I still hold.\nTip: Windows Settings → Power → set sleep to "Never" when plugged in.`);
      await this.reconcile();
      return;
    }
    if (!this.stream.isOpen() && this.downSince != null && !this.warned && now - this.downSince >= this.downAlertMs) {
      this.warned = true;
      const mins = Math.round((now - this.downSince) / 60_000);
      await this.notify(`⚠️ <b>I've lost the live feed for ${mins} minutes</b> (no internet, or Helius is down?). I can't see trades until it's back. I keep trying to reconnect, and I'll tell you when it works again.`);
    }
  }

  async feedUp() {
    const since = this.downSince;
    this.downSince = null;
    if (!this.warned) return;
    this.warned = false;
    const mins = Math.max(1, Math.round((this.now() - since) / 60_000));
    await this.notify(`✅ <b>The live feed is back</b> after about ${mins} minute${mins === 1 ? '' : 's'}. Checking for sells I missed now.`);
    await this.reconcile();
  }
}

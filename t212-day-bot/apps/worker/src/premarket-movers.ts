import type { BotRpcApi, TradingEnvironment } from "@t212/core";
import {
  getSupportedUsTickerSnapshot,
  type Trading212Client,
} from "@t212/t212";
import { isFreshMover, type MarketMovers } from "./market-movers.js";
import type { EmailNotifier } from "./notifier.js";
import type { PackBridge } from "./pack-bridge.js";
import { formatNewYorkTime } from "./scheduler.js";

export class PremarketMovers {
  #running = false;
  #lastMinute: string | undefined;
  #emailSentDate: string | undefined;

  constructor(
    readonly source: Pick<MarketMovers, "gainers">,
    readonly broker: Pick<Trading212Client, "getInstruments">,
    readonly rpc: Pick<BotRpcApi, "logEvent" | "getAuditLog">,
    readonly pack: Pick<PackBridge, "marketClock">,
    readonly email: Pick<EmailNotifier, "sendMoverReport">,
    readonly environment: TradingEnvironment,
  ) {}

  async tick(now = new Date(), startup = false): Promise<void> {
    const nowNy = formatNewYorkTime(now);
    const date = nowNy.slice(0, 10);
    const time = nowNy.slice(11, 16);
    if (
      this.#running ||
      this.#lastMinute === nowNy ||
      time < "04:00" ||
      time >= "09:30" ||
      (!startup &&
        Number(time.slice(3)) % 15 !== 0 &&
        !(time >= "09:15" && this.#emailSentDate !== date))
    ) {
      return;
    }
    this.#running = true;
    this.#lastMinute = nowNy;
    try {
      const startedAt = performance.now();
      const clock = await this.pack.marketClock(nowNy, process.cwd());
      if (!clock.calendar_known || clock.reason !== "before the open") {
        return;
      }
      const [movers, instruments] = await Promise.all([
        this.source.gainers(),
        this.broker.getInstruments(),
      ]);
      const completedAt = new Date(
        now.getTime() + Math.floor(performance.now() - startedAt),
      );
      if (formatNewYorkTime(completedAt).slice(11, 16) >= "09:30") {
        return;
      }
      const supported = new Set(
        getSupportedUsTickerSnapshot(instruments).map((item) => item.symbol),
      );
      const fresh = movers.filter(
        (mover) =>
          supported.has(mover.ticker) &&
          isFreshMover(mover, completedAt.getTime()),
      );
      const details = {
        as_of: completedAt.toISOString(),
        session: "pre-market",
        movers: fresh.map((mover) => ({
          ticker: mover.ticker,
          price: mover.price,
          change_pct: mover.changePct,
          volume: mover.volume,
          updated_at: new Date(mover.updatedAt).toISOString(),
        })),
        excluded_count: movers.length - fresh.length,
      };
      await this.rpc.logEvent(
        "market_movers.premarket",
        this.environment,
        null,
        details,
      );

      if (time >= "09:15") {
        const events = await this.rpc.getAuditLog(500, null, this.environment);
        const sentToday = events.some(
          (event) =>
            event.event_type === "market_movers.premarket_email_sent" &&
            formatNewYorkTime(new Date(event.occurred_at)).slice(0, 10) ===
              clock.date,
        );
        if (sentToday) {
          this.#emailSentDate = clock.date;
        }
        if (!sentToday) {
          const lines = fresh.map(
            (mover) =>
              `${mover.ticker}: $${mover.price.toFixed(2)}, ${mover.changePct.toFixed(2)}%, volume ${mover.volume.toLocaleString("en-US")}`,
          );
          await this.email.sendMoverReport(
            this.environment,
            `Pre-market movers as of ${nowNy} New York time\n${lines.join("\n") || "No fresh supported movers were returned."}\n\nDiscovery only; these are not approval cards. Data may be delayed or incomplete.`,
          );
          this.#emailSentDate = clock.date;
          await this.rpc.logEvent(
            "market_movers.premarket_email_sent",
            this.environment,
            null,
            { date: clock.date },
          );
        }
      }
    } finally {
      this.#running = false;
    }
  }
}

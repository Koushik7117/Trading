import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { datesEndingOn, PnlChart } from "./PnlPage.js";

describe("P&L tracker", () => {
  it("uses inclusive calendar-day windows across year and leap-day boundaries", () => {
    expect(datesEndingOn("2027-01-02", 7)).toEqual([
      "2026-12-27",
      "2026-12-28",
      "2026-12-29",
      "2026-12-30",
      "2026-12-31",
      "2027-01-01",
      "2027-01-02",
    ]);
    expect(datesEndingOn("2024-03-01", 30)).toContain("2024-02-29");
    const ninetyDays = datesEndingOn("2027-01-02", 90);
    expect(ninetyDays).toHaveLength(90);
    expect(ninetyDays[0]).toBe("2026-10-05");
  });

  it("plots gains and losses around zero and distinguishes zero from missing data", () => {
    const markup = renderToStaticMarkup(
      createElement(PnlChart, {
        endDate: "2026-12-24",
        period: 7,
        rows: [
          { trade_date: "2026-12-21", daily_pnl_gbp: 10 },
          { trade_date: "2026-12-22", daily_pnl_gbp: -5 },
          { trade_date: "2026-12-23", daily_pnl_gbp: 0 },
          { trade_date: "2026-09-01", daily_pnl_gbp: 999 },
        ],
      }),
    );
    expect(markup).toContain(
      'class="pnl-bar pnl-profit" style="height:50%;bottom:50%"',
    );
    expect(markup).toContain(
      'class="pnl-bar pnl-loss" style="height:25%;top:50%"',
    );
    expect(markup).toContain('aria-label="2026-12-23: £0.00"');
    expect(markup).toContain('aria-label="2026-12-24: No record"');
    expect(markup).toContain('class="pnl-zero-marker"');
    expect(markup).toContain('class="pnl-value">£10.00</span>');
    expect(markup).toContain('class="pnl-value">-£5.00</span>');
    expect(markup).toContain('class="pnl-value">£0.00</span>');
    expect(markup.match(/class="pnl-value"/g)).toHaveLength(3);
    expect(markup).not.toContain("999");
  });
});

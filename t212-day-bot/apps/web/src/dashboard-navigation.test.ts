import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DashboardNavigation } from "./Dashboard.js";

describe("dashboard navigation", () => {
  it("renders the requested tab order and preserves the active hash", () => {
    const markup = renderToStaticMarkup(
      createElement(DashboardNavigation, {
        page: "config",
        now: Date.parse("2026-12-29T16:02:02Z"),
      }),
    );
    const links = [...markup.matchAll(/href="(#[^"]+)"[^>]*>([^<]+)<\/a>/g)];
    expect(links.map((match) => [match[1], match[2]])).toEqual([
      ["#config", "Control Centre"],
      ["#approvals", "Approvals"],
      ["#today", "Today"],
      ["#audit", "Audit Log"],
      ["#watchlist", "Watchlist"],
      ["#pnl", "P&amp;L tracker"],
    ]);
    expect(markup).toContain('aria-current="page" class="active" href="#config"');
    expect(markup).toContain("New York (ET) 11:02:02");
  });

  it("uses New York daylight saving time", () => {
    const markup = renderToStaticMarkup(
      createElement(DashboardNavigation, {
        page: "today",
        now: Date.parse("2026-07-01T16:02:02Z"),
      }),
    );
    expect(markup).toContain("New York (ET) 12:02:02");
  });
});

import { describe, expect, it } from "vitest";
import { calculateSteppedStop, hasStopBidBuffer } from "./dynamic-stop.js";

const base = {
  fillPrice: 100,
  currentTradePrice: 104,
  currentStopPrice: 96,
  targetPrice: 120,
  stepPercent: 2,
};

describe("dynamic stop proposal", () => {
  it("uses the highest reached step, beginning at twice the configured step", () => {
    expect(calculateSteppedStop(base)).toEqual({
      stopPrice: 102,
      triggerLevel: 2,
    });
    expect(calculateSteppedStop({ ...base, currentTradePrice: 106 })).toEqual({
      stopPrice: 104,
      triggerLevel: 3,
    });
    expect(calculateSteppedStop({ ...base, currentTradePrice: 109 })).toEqual({
      stopPrice: 106,
      triggerLevel: 4,
    });
  });

  it("does not trigger just below a boundary or when the target is reached", () => {
    expect(
      calculateSteppedStop({ ...base, currentTradePrice: 103.99999999 }),
    ).toBeNull();
    expect(
      calculateSteppedStop({ ...base, currentTradePrice: 103.9999999999 }),
    ).toBeNull();
    expect(
      calculateSteppedStop({ ...base, currentTradePrice: 120 }),
    ).toBeNull();
    expect(calculateSteppedStop({ ...base, currentStopPrice: 102 })).toBeNull();
  });

  it("handles fractional prices without missing exact boundaries", () => {
    expect(
      calculateSteppedStop({
        ...base,
        fillPrice: 0.1,
        currentTradePrice: 0.104,
        currentStopPrice: 0.09,
        targetPrice: 0.12,
      }),
    ).toEqual({ stopPrice: 0.102, triggerLevel: 2 });
  });

  it("rejects invalid prices and step values", () => {
    expect(() => calculateSteppedStop({ ...base, fillPrice: 0 })).toThrow();
    expect(() => calculateSteppedStop({ ...base, stepPercent: 0 })).toThrow();
    expect(() =>
      calculateSteppedStop({ ...base, stepPercent: 0.00001 }),
    ).toThrow();
  });
});

describe("stop bid buffer", () => {
  it("requires the bid to be at least 0.5% above the stop", () => {
    expect(hasStopBidBuffer(102.51, 102)).toBe(true);
    expect(hasStopBidBuffer(102.50999999, 102)).toBe(false);
    expect(() => hasStopBidBuffer(0, 102)).toThrow();
  });
});

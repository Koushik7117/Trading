import {
  loadBotConfig,
  type StopReplacementRow,
  type StopReplacementState,
} from "@t212/core";
import { T212ApiError, T212NetworkError, type T212Order } from "@t212/t212";
import { describe, expect, it, vi } from "vitest";
import { fingerprintStopChange } from "./card-service.js";
import { StopReplacementService } from "./stop-replacement-service.js";

const now = new Date("2026-12-16T18:00:00.000Z");
const parentCardId = "00000000-0000-4000-8000-000000000001";

const fingerprint = fingerprintStopChange({
  ticker: "TSLA",
  quantity: 2,
  newStopPrice: 102,
  oldStopPrice: 96,
  oldBrokerOrderId: "43",
  parentCardId,
  targetPrice: 120,
});

function order(overrides: Partial<T212Order> = {}): T212Order {
  return {
    createdAt: now.toISOString(),
    filledQuantity: 0,
    filledValue: 0,
    id: 43,
    quantity: -2,
    side: "SELL",
    status: "NEW",
    stopPrice: 96,
    ticker: "TSLA_US_EQ",
    type: "STOP",
    ...overrides,
  } as T212Order;
}

function setup(state: StopReplacementState) {
  let row: StopReplacementRow = {
    id: "00000000-0000-4000-8000-00000000000a",
    card_id: "00000000-0000-4000-8000-000000000002",
    parent_card_id: parentCardId,
    environment: "demo",
    ticker: "TSLA",
    quantity: 2,
    old_stop_price: 96,
    new_stop_price: 102,
    old_broker_order_id: "43",
    new_broker_order_id: null,
    restore_broker_order_id: null,
    state,
    error_message: null,
    followup_done: false,
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    card_status: "approved",
    card_expires_at: new Date(now.getTime() + 60_000).toISOString(),
    card_fingerprint: fingerprint,
    target_price: 120,
  };
  const states: StopReplacementState[] = [];
  const move = (next: StopReplacementState, message?: string | null) => {
    row = { ...row, state: next, error_message: message ?? row.error_message };
    states.push(next);
    return [row];
  };
  const rpc = {
    getStopReplacements: vi.fn(async () => [row]),
    getStopCoverage: vi.fn(async () => []),
    createStopChangeCard: vi.fn(async () => ["card"]),
    claimStopReplacement: vi.fn(async () => move("claimed")),
    advanceStopReplacement: vi.fn(
      async (
        _id: string,
        _from: StopReplacementState,
        to: StopReplacementState,
        message?: string | null,
      ) => move(to, message),
    ),
    finishStopReplacement: vi.fn(
      async (
        _id: string,
        _from: StopReplacementState,
        outcome: StopReplacementState,
        _brokerId?: string | null,
        message?: string | null,
      ) => move(outcome, message),
    ),
    completeStopFollowup: vi.fn(async () => true),
    getExecutionCards: vi.fn(async () => []),
    getExecutionIntents: vi.fn(async () => []),
    getKillSwitch: vi.fn(async () => false),
    haltDay: vi.fn(async () => true),
    logEvent: vi.fn(async () => "audit"),
    recordOrder: vi.fn(async () => "order"),
  };
  const broker = {
    cancelOrder: vi.fn(async () => undefined),
    getInstruments: vi.fn(async () => []),
    getOrderById: vi.fn(async () => order({ status: "CANCELLED" })),
    getOrderHistory: vi.fn(async () => []),
    getPendingOrders: vi.fn(async (): Promise<T212Order[]> => []),
    getPositions: vi.fn(async () => [
      {
        instrument: { ticker: "TSLA_US_EQ" },
        quantity: 2,
        quantityAvailableForTrading: 2,
        currentPrice: 108,
        averagePricePaid: 100,
      },
    ]),
    placeStopOrder: vi.fn(async (request: { stopPrice: number }) =>
      order({ id: 99, stopPrice: request.stopPrice }),
    ),
    toT212Ticker: () => "TSLA_US_EQ",
  };
  const quote = { bid: 108, ask: 108.1, tradePrice: 108 };
  const market = {
    latest: vi.fn(async () => quote),
    latestQuote: vi.fn(async () => quote),
  };
  const cards = {
    createExitCard: vi.fn(async () => "exit"),
    notifyAlert: vi.fn(async () => undefined),
    notifyApproval: vi.fn(async () => undefined),
  };
  const service = new StopReplacementService(
    rpc as never,
    broker as never,
    market as never,
    {
      marketClock: async () => ({ calendar_known: true, open: true }),
    } as never,
    cards,
    loadBotConfig(),
    "demo",
  );
  return { service, rpc, broker, market, cards, states, quote };
}

const rejection = new T212ApiError("rejected", "demo", "/orders/stop", 400);

describe("stop replacement", () => {
  it("cancels the old stop, waits for confirmation, then places the new one", async () => {
    const { service, broker, states } = setup("proposed");
    broker.getPendingOrders.mockResolvedValueOnce([order()]);

    const locked = await service.tick(now);
    await service.tick(now);

    expect(locked.tickers).toEqual(new Set(["TSLA"]));
    expect(broker.cancelOrder).toHaveBeenCalledWith(43);
    expect(states).toEqual([
      "claimed",
      "cancelling",
      "cancelled",
      "submitting_new",
      "completed",
    ]);
    expect(broker.placeStopOrder).toHaveBeenCalledExactlyOnceWith({
      ticker: "TSLA_US_EQ",
      quantity: -2,
      stopPrice: 102,
      timeValidity: "DAY",
    });
  });

  it("places nothing while cancellation is unconfirmed", async () => {
    const { service, broker, states } = setup("cancelling");
    broker.getPendingOrders.mockResolvedValue([
      order({ status: "CANCELLING" }),
    ]);

    await service.tick(now);

    expect(states).toEqual([]);
    expect(broker.placeStopOrder).not.toHaveBeenCalled();
  });

  it("leaves the old stop alone when the bid is too close to the new one", async () => {
    const { service, broker, states, quote } = setup("claimed");
    broker.getPendingOrders.mockResolvedValue([order()]);
    quote.bid = 102.1;

    await service.tick(now);

    expect(states).toEqual(["aborted"]);
    expect(broker.cancelOrder).not.toHaveBeenCalled();
  });

  it("restores the old stop when the new one is rejected", async () => {
    const { service, broker, states } = setup("cancelled");
    broker.placeStopOrder.mockRejectedValueOnce(rejection);

    await service.tick(now);

    expect(states).toEqual([
      "submitting_new",
      "submitting_restore",
      "restored",
    ]);
    expect(broker.placeStopOrder).toHaveBeenLastCalledWith(
      expect.objectContaining({ stopPrice: 96 }),
    );
  });

  it("offers an emergency sell card when restoration also fails", async () => {
    const { service, rpc, broker, cards, states } = setup("cancelled");
    broker.placeStopOrder.mockRejectedValue(rejection);

    await service.tick(now);

    expect(states.at(-1)).toBe("unprotected");
    expect(rpc.haltDay).toHaveBeenCalled();
    expect(cards.createExitCard).toHaveBeenCalledWith(
      expect.objectContaining({
        ticker: "TSLA",
        quantity: 2,
        setupName: "emergency-exit-00000000",
      }),
    );
    expect(rpc.completeStopFollowup).toHaveBeenCalled();
    expect(broker.cancelOrder).not.toHaveBeenCalled();
  });

  it("reconciles an uncertain submission instead of resending it", async () => {
    const { service, broker, states } = setup("cancelled");
    broker.placeStopOrder.mockRejectedValueOnce(
      new T212NetworkError("timeout", "demo", "/orders/stop"),
    );

    await service.tick(now);
    broker.getPendingOrders.mockResolvedValue([
      order({ id: 99, stopPrice: 102 }),
    ]);
    await service.tick(now);

    expect(broker.placeStopOrder).toHaveBeenCalledTimes(1);
    expect(states).toEqual(["submitting_new", "submitting_new", "completed"]);
  });

  it("does not place a stop after the old one partly filled", async () => {
    const { service, rpc, broker, states } = setup("cancelling");
    broker.getOrderById.mockResolvedValue(
      order({ status: "CANCELLED", filledQuantity: -1, filledValue: -96 }),
    );

    await service.tick(now);

    expect(rpc.recordOrder).toHaveBeenCalledWith(
      expect.objectContaining({ p_quantity: 1, p_fill_price: 96 }),
    );
    expect(states).toEqual(["unprotected"]);
    expect(broker.placeStopOrder).not.toHaveBeenCalled();
  });
});

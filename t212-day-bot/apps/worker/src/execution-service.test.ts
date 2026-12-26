import { loadBotConfig } from "@t212/core";
import type {
  BotRpcApi,
  DayStateRow,
  ExecutionIntentRow,
  OrderRow,
  TradeCardRow,
} from "@t212/core";
import type { T212HistoricalOrder, T212Order, T212Position } from "@t212/t212";
import { T212ApiError } from "@t212/t212";
import { describe, expect, it, vi } from "vitest";
import { CandidateCardService, fingerprintOrder } from "./card-service.js";
import { ExecutionService } from "./execution-service.js";

const config = loadBotConfig();
const now = new Date("2026-12-16T18:00:00.000Z");
const cardId = "00000000-0000-4000-8000-000000000001";

const dayState: DayStateRow = {
  trade_date: "2026-12-16",
  environment: "demo",
  starting_equity_gbp: 1_000,
  realised_pnl_gbp: 0,
  unrealised_pnl_gbp: 0,
  daily_pnl_gbp: 0,
  committed_risk_gbp: 0,
  halted: false,
  updated_at: now.toISOString(),
};

function makeCard(status: string): TradeCardRow {
  const fields = {
    ticker: "TSLA",
    side: "buy" as const,
    quantity: 1,
    entryType: "limit" as const,
    limitPrice: 100,
    stopPrice: 90,
    targetPrice: 120,
  };
  return {
    id: cardId,
    ticker: fields.ticker,
    side: fields.side,
    quantity: fields.quantity,
    reference_price: 100,
    entry_type: fields.entryType,
    limit_price: fields.limitPrice,
    stop_price: fields.stopPrice,
    target_price: fields.targetPrice,
    max_loss_gbp: 10,
    setup_name: "orb",
    candidate_source: "watchlist",
    mover_data: null,
    time_machine_odds: 50,
    headlines: [],
    environment: "demo",
    expires_at: new Date(now.getTime() + 60_000).toISOString(),
    fingerprint: fingerprintOrder(fields),
    status,
    candidate_date: "2026-12-16",
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
  };
}

function makeIntent(
  orderType: string,
  id: string,
  fields: {
    ticker: string;
    side: string;
    quantity: number;
    orderKind: string;
    limitPrice: number | null;
    stopPrice: number | null;
  },
): ExecutionIntentRow {
  return {
    id,
    card_id: cardId,
    order_type: orderType,
    ticker: fields.ticker,
    side: fields.side,
    quantity: fields.quantity,
    order_kind: fields.orderKind,
    limit_price: fields.limitPrice,
    stop_price: fields.stopPrice,
    status: "submitting",
    broker_order_id: null,
    error_message: null,
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
  };
}

const position: T212Position = {
  averagePricePaid: 100,
  createdAt: now.toISOString(),
  currentPrice: 100,
  instrument: {
    currency: "USD",
    ticker: "TSLA_US_EQ",
  },
  quantity: 1,
  quantityAvailableForTrading: 1,
  quantityInPies: 0,
  walletImpact: {
    currency: "USD",
    currentValue: 100,
    fxImpact: 0,
    totalCost: 100,
    unrealizedProfitLoss: 0,
  },
};

const entryOrder: T212Order = {
  createdAt: now.toISOString(),
  currency: "USD",
  filledQuantity: 1,
  filledValue: 100,
  id: 42,
  limitPrice: 100,
  quantity: 1,
  side: "BUY",
  status: "FILLED",
  stopPrice: null,
  ticker: "TSLA_US_EQ",
  type: "LIMIT",
  value: 100,
};

const stopOrder: T212Order = {
  ...entryOrder,
  filledQuantity: 0,
  filledValue: 0,
  id: 43,
  limitPrice: null,
  quantity: -1,
  side: "SELL",
  status: "NEW",
  stopPrice: 90,
  type: "STOP",
};

const filledEntry: OrderRow = {
  id: "order-id",
  card_id: cardId,
  broker_order_id: "42",
  order_type: "entry",
  status: "filled",
  side: "buy",
  quantity: 1,
  fill_price: 100,
  created_at: now.toISOString(),
  updated_at: now.toISOString(),
  filled_at: now.toISOString(),
};

function makeRpc(overrides: Partial<BotRpcApi> = {}): BotRpcApi {
  const defaults: BotRpcApi = {
    configureOwnerEmail: async () => true,
    getWatchlist: async () => [],
    setWatchlistTicker: async () => ({
      ticker: "TSLA",
      enabled: true,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    }),
    createTradeCard: async () => cardId,
    markTradeCardNotified: async () => [],
    expireCards: async () => 0,
    getCardForApproval: async () => [],
    decideCard: async () => [],
    claimApprovedCard: async () => [],
    getExecutionCards: async () => [],
    getDashboardCards: async () => [],
    getDashboardPositions: async () => [],
    syncDashboardPositions: async () => true,
    isSupportedTicker: async () => true,
    syncSupportedTickers: async () => true,
    beginExecutionIntent: async () => [],
    updateExecutionIntent: async () => [],
    getExecutionIntents: async () => [],
    failTradeCard: async () => true,
    recordOrder: async () => "order-id",
    updateDayState: async () => [],
    initializeDayState: async () => [dayState],
    updateDailyRisk: async () => [dayState],
    haltDay: async () => true,
    getDayState: async () => [dayState],
    setKillSwitch: async () => true,
    getKillSwitch: async () => false,
    setSafetyChecks: async () => true,
    getSafetyChecks: async () => true,
    logEvent: async () => "audit-id",
    getOrders: async () => [],
    getAuditLog: async () => [],
    purgeExpiredRecords: async () => ({}),
  };
  return { ...defaults, ...overrides };
}

function makeBroker() {
  return {
    cancelOrder: vi.fn(async () => undefined),
    getInstruments: vi.fn(async () => []),
    getOrderById: vi.fn(async () => entryOrder),
    getOrderHistory: vi.fn(async () => []),
    getPendingOrders: vi.fn(async () => []),
    getPositions: vi.fn(async () => [position]),
    placeLimitOrder: vi.fn(async () => entryOrder),
    placeMarketOrder: vi.fn(async () => entryOrder),
    placeStopOrder: vi.fn(async () => stopOrder),
    toT212Ticker: vi.fn(() => "TSLA_US_EQ"),
  };
}

function makePack() {
  return {
    marketClock: async (nowNewYork: string) => ({
      now_new_york: nowNewYork,
      date: nowNewYork.slice(0, 10),
      calendar_known: true,
      open: true,
      reason: "market open",
      closes: "16:00",
    }),
    quote: async (symbols: readonly string[]) => ({
      quotes: Object.fromEntries(
        symbols.map((symbol) => [
          symbol,
          {
            symbol,
            price: symbol === "GBPUSD=X" ? 1.3 : 100,
            time: now.toISOString(),
            source: "test",
          },
        ]),
      ),
      errors: [],
    }),
  };
}

const cardActions = {
  createExitCard: async () => null,
  notifyAlert: async () => undefined,
} satisfies Pick<CandidateCardService, "createExitCard" | "notifyAlert">;

function makeExitScenario(safetyChecks: boolean, includeBroken = false) {
  const parent = { ...makeCard("protected"), ticker: "AVGO" };
  const exitFields = {
    ticker: "AVGO",
    side: "sell" as const,
    quantity: 1,
    entryType: "market" as const,
    limitPrice: null,
    stopPrice: null,
    targetPrice: null,
  };
  const exit = {
    ...makeCard("approved"),
    id: "00000000-0000-4000-8000-000000000002",
    ticker: "AVGO",
    side: "sell",
    entry_type: "market",
    limit_price: null,
    stop_price: null,
    target_price: null,
    fingerprint: fingerprintOrder(exitFields),
  };
  const stop = { ...stopOrder, ticker: "AVGO_US_EQ" };
  const ledger = {
    ...filledEntry,
    broker_order_id: "43",
    order_type: "stop",
    status: "pending",
    side: "sell",
    fill_price: null,
    filled_at: null,
  };
  const stopIntent = {
    ...makeIntent("stop", "intent-stop", {
      ticker: "AVGO_US_EQ",
      side: "sell",
      quantity: 1,
      orderKind: "stop",
      limitPrice: null,
      stopPrice: 90,
    }),
    status: "submitted",
    broker_order_id: "43",
  };
  const broken = {
    ...makeCard("executing"),
    id: "00000000-0000-4000-8000-000000000003",
    ticker: "SMCI",
    side: "sell",
  };
  const brokenIntent = {
    ...makeIntent("exit", "broken-exit", {
      ticker: "SMCI_US_EQ",
      side: "sell",
      quantity: 1,
      orderKind: "market",
      limitPrice: null,
      stopPrice: null,
    }),
    card_id: broken.id,
    status: "submitted",
    broker_order_id: "99",
  };
  const intents: ExecutionIntentRow[] = includeBroken
    ? [brokenIntent, stopIntent]
    : [stopIntent];
  let pending: T212Order[] = [stop];
  let history: T212HistoricalOrder[] = [];
  let available = 0;
  const notifyAlert = vi.fn(async () => undefined);
  const rpc = makeRpc({
    getSafetyChecks: async () => safetyChecks,
    getExecutionCards: async () =>
      [broken, parent, exit].filter(
        (card) =>
          (card.id !== broken.id || includeBroken) &&
          ["protected", "approved", "executing"].includes(card.status),
      ),
    getExecutionIntents: async (id = null) =>
      intents.filter((intent) => id === null || intent.card_id === id),
    getOrders: async (id = null) =>
      id === null || id === parent.id ? [ledger] : [],
    claimApprovedCard: async () => {
      exit.status = "executing";
      return [exit];
    },
    beginExecutionIntent: async (args) => {
      const intent = {
        ...makeIntent("exit", "intent-exit", {
          ticker: args.p_ticker,
          side: args.p_side,
          quantity: args.p_quantity,
          orderKind: args.p_order_kind,
          limitPrice: args.p_limit_price,
          stopPrice: args.p_stop_price,
        }),
        card_id: exit.id,
      };
      intents.push(intent);
      return [intent];
    },
    updateExecutionIntent: async (args) => {
      const intent = intents.find((item) => item.id === args.p_intent_id);
      if (intent === undefined) throw new Error("Missing test intent.");
      intent.status = args.p_status;
      intent.broker_order_id = args.p_broker_order_id;
      return [intent];
    },
    recordOrder: async (args) => {
      if (args.p_order_type === "stop") {
        ledger.status = args.p_status;
        parent.status = args.p_status === "filled" ? "closed" : "failed";
      }
      return "order-id";
    },
    failTradeCard: async (id) => {
      if (id === exit.id) exit.status = "failed";
      return true;
    },
  });
  const broker = {
    ...makeBroker(),
    toT212Ticker: vi.fn((ticker: string) =>
      ticker.endsWith("_US_EQ") ? ticker : `${ticker}_US_EQ`,
    ),
    getPendingOrders: vi.fn(async () => pending),
    getPositions: vi.fn(async () => [
      {
        ...position,
        instrument: { ...position.instrument, ticker: "AVGO_US_EQ" },
        quantityAvailableForTrading: available,
      },
    ]),
    getOrderById: vi.fn(async (id: number) => {
      if (id === 99) throw new Error("SMCI history unavailable");
      if (pending.length > 0) return stop;
      throw new T212ApiError("Not found", "demo", "/equity/orders/43", 404);
    }),
    getOrderHistory: vi.fn(async () => history),
    placeMarketOrder: vi.fn(async () => ({
      ...stop,
      id: 44,
      type: "MARKET",
      status: "NEW",
    })),
  };
  return {
    parent,
    exit,
    ledger,
    broker,
    notifyAlert,
    setPending: (orders: T212Order[]) => (pending = orders),
    setHistory: (orders: T212HistoricalOrder[]) => (history = orders),
    setAvailable: (quantity: number) => (available = quantity),
    service: () =>
      new ExecutionService(
        rpc,
        broker,
        makePack(),
        { ...cardActions, notifyAlert },
        config,
        "demo",
      ),
  };
}

describe("execution service", () => {
  it.each([true, false])(
    "applies entry safety after another card fails (safety checks %s)",
    async (safetyChecks) => {
      const broken = makeCard("executing");
      const next = {
        ...makeCard("approved"),
        id: "00000000-0000-4000-8000-000000000002",
      };
      const brokenIntent = {
        ...makeIntent("entry", "broken", {
          ticker: "TSLA_US_EQ",
          side: "buy",
          quantity: 1,
          orderKind: "limit",
          limitPrice: 100,
          stopPrice: null,
        }),
        status: "submitted",
        broker_order_id: "42",
      };
      const nextIntent = {
        ...brokenIntent,
        id: "next",
        card_id: next.id,
        status: "submitting",
        broker_order_id: null,
      };
      const broker = {
        ...makeBroker(),
        getOrderById: vi.fn(async (): Promise<T212Order> => {
          throw new Error("unavailable order history");
        }),
        placeLimitOrder: vi.fn(async () => ({
          ...entryOrder,
          status: "NEW",
          filledQuantity: 0,
        })),
      };
      const service = new ExecutionService(
        makeRpc({
          getSafetyChecks: async () => safetyChecks,
          getExecutionCards: async () => [broken, next],
          getExecutionIntents: async () => [brokenIntent],
          claimApprovedCard: async () => [{ ...next, status: "executing" }],
          beginExecutionIntent: async () => [nextIntent],
          updateExecutionIntent: async () => [
            { ...nextIntent, status: "submitted", broker_order_id: "44" },
          ],
        }),
        broker,
        makePack(),
        cardActions,
        config,
        "demo",
      );

      await expect(service.tick(now)).rejects.toThrow(
        "unavailable order history",
      );
      expect(broker.getInstruments).toHaveBeenCalledOnce();
      expect(broker.placeLimitOrder).toHaveBeenCalledTimes(
        safetyChecks ? 0 : 1,
      );
    },
  );

  it.each([true, false])(
    "reconciles delayed stop history across a restart before selling (safety checks %s)",
    async (safetyChecks) => {
      const scenario = makeExitScenario(safetyChecks);
      const first = scenario.service();
      await first.tick(now);
      expect(scenario.exit.status).toBe("executing");
      expect(scenario.broker.cancelOrder).toHaveBeenCalledExactlyOnceWith(43);
      expect(scenario.broker.placeMarketOrder).not.toHaveBeenCalled();

      scenario.setPending([]);
      const restarted = scenario.service();
      await restarted.tick(new Date(now.getTime() + 1_000));
      await restarted.tick(new Date(now.getTime() + 17_000));
      expect(scenario.ledger.status).toBe("pending");
      expect(scenario.exit.status).toBe("executing");
      expect(scenario.notifyAlert).toHaveBeenCalledWith(
        "Execution worker error",
        expect.stringContaining("not yet visible"),
      );

      expect(scenario.broker.placeMarketOrder).not.toHaveBeenCalled();

      scenario.setHistory([
        {
          order: { ...stopOrder, ticker: "AVGO_US_EQ", status: "CANCELLED" },
          fill: null,
        },
      ]);
      await restarted.tick(new Date(now.getTime() + 18_000));
      expect(scenario.ledger.status).toBe("cancelled");
      expect(scenario.broker.placeMarketOrder).not.toHaveBeenCalled();
      scenario.setAvailable(1);
      await restarted.tick(new Date(now.getTime() + 19_000));
      expect(scenario.broker.placeMarketOrder).toHaveBeenCalledExactlyOnceWith({
        ticker: "AVGO_US_EQ",
        quantity: -1,
      });
    },
  );

  it.each([true, false])(
    "prepares the AVGO exit when another card fails (safety checks %s)",
    async (safetyChecks) => {
      const scenario = makeExitScenario(safetyChecks, true);
      await expect(scenario.service().tick(now)).rejects.toThrow(
        "SMCI history unavailable",
      );
      expect(scenario.broker.cancelOrder).toHaveBeenCalledExactlyOnceWith(43);
      expect(scenario.broker.placeMarketOrder).not.toHaveBeenCalled();
    },
  );

  it("waits for a stop intent to be reconciled to its ledger order", async () => {
    const scenario = makeExitScenario(false);
    scenario.exit.status = "executing";
    scenario.ledger.broker_order_id = "99";
    await scenario.service().tick(now);
    expect(scenario.broker.cancelOrder).not.toHaveBeenCalled();
    expect(scenario.broker.placeMarketOrder).not.toHaveBeenCalled();
    expect(scenario.exit.status).toBe("executing");
  });

  it("does not sell after an exit expires while cancellation is unconfirmed", async () => {
    const scenario = makeExitScenario(false);
    const service = scenario.service();
    await service.tick(now);
    scenario.setPending([]);
    await service.tick(new Date(now.getTime() + 60_000));
    expect(scenario.exit.status).toBe("failed");
    expect(scenario.broker.placeMarketOrder).not.toHaveBeenCalled();
    expect(scenario.notifyAlert).toHaveBeenCalledWith(
      "Approved order blocked",
      expect.stringContaining("Review the position and protective stop"),
    );
  });

  it("does not sell the original quantity when the stop partially fills during cancellation", async () => {
    const scenario = makeExitScenario(false);
    const service = scenario.service();
    await service.tick(now);
    scenario.setPending([]);
    scenario.setHistory([
      {
        order: {
          ...stopOrder,
          ticker: "AVGO_US_EQ",
          status: "CANCELLED",
          filledQuantity: -0.5,
          filledValue: -50,
        },
        fill: null,
      },
    ]);

    await expect(service.tick(new Date(now.getTime() + 1_000))).rejects.toThrow(
      "filled while preparing an approved exit",
    );
    expect(scenario.ledger.status).toBe("filled");
    expect(scenario.exit.status).toBe("failed");
    expect(scenario.broker.placeMarketOrder).not.toHaveBeenCalled();
  });

  it("does not cancel an unrecognized stop even with safety checks off", async () => {
    const scenario = makeExitScenario(false);
    scenario.setPending([{ ...stopOrder, id: 99, ticker: "AVGO_US_EQ" }]);
    await expect(scenario.service().tick(now)).rejects.toThrow(
      "not associated with an active card",
    );
    expect(scenario.broker.cancelOrder).not.toHaveBeenCalled();
    expect(scenario.broker.placeMarketOrder).not.toHaveBeenCalled();
  });

  it("does not submit an exit if instrument refresh fails", async () => {
    const scenario = makeExitScenario(false);
    scenario.broker.getInstruments.mockRejectedValue(
      new Error("refresh failed"),
    );
    await expect(scenario.service().tick(now)).rejects.toThrow(
      "refresh failed",
    );
    expect(scenario.broker.cancelOrder).not.toHaveBeenCalled();
    expect(scenario.broker.placeMarketOrder).not.toHaveBeenCalled();
  });
  it("halts and does not submit orders when the safety-check RPC is unavailable", async () => {
    const haltDay = vi.fn(async () => true);
    const getExecutionCards = vi.fn(async () => [makeCard("approved")]);
    const notifyAlert = vi.fn(async () => undefined);
    const broker = makeBroker();
    const service = new ExecutionService(
      makeRpc({
        getSafetyChecks: async () => {
          throw new Error("Supabase connection unavailable");
        },
        getExecutionCards,
        haltDay,
      }),
      broker,
      makePack(),
      { ...cardActions, notifyAlert },
      config,
      "demo",
    );

    await expect(service.tick(now)).rejects.toThrow(
      "Supabase connection unavailable",
    );
    expect(haltDay).toHaveBeenCalledWith(
      "2026-12-16",
      "demo",
      "Supabase connection unavailable",
    );
    expect(notifyAlert).toHaveBeenCalledWith(
      "Execution worker error",
      "Supabase connection unavailable",
    );
    expect(getExecutionCards).not.toHaveBeenCalled();
    expect(broker.placeLimitOrder).not.toHaveBeenCalled();
    expect(broker.placeMarketOrder).not.toHaveBeenCalled();
    expect(broker.placeStopOrder).not.toHaveBeenCalled();
  });

  it("holds sells and leaves the parent stop alone while a replacement is locked", async () => {
    const sell = {
      ...makeCard("approved"),
      id: "00000000-0000-4000-8000-000000000002",
      side: "sell",
    };
    const rpc = makeRpc({
      getExecutionCards: async () => [makeCard("protected"), sell],
    });
    const claim = vi.spyOn(rpc, "claimApprovedCard");
    const broker = makeBroker();
    const notifyAlert = vi.fn(async () => undefined);
    const service = new ExecutionService(
      rpc,
      broker,
      makePack(),
      { ...cardActions, notifyAlert },
      config,
      "demo",
      {
        tick: async () => ({
          parentCardIds: new Set([cardId]),
          tickers: new Set(["TSLA"]),
        }),
      },
    );

    await service.tick(now);
    await service.tick(now);

    expect(claim).not.toHaveBeenCalled();
    expect(broker.cancelOrder).not.toHaveBeenCalled();
    expect(broker.placeMarketOrder).not.toHaveBeenCalled();
    expect(broker.placeStopOrder).not.toHaveBeenCalled();
    expect(notifyAlert).toHaveBeenCalledTimes(1);
  });

  it("does not submit orders for a card that has not been approved", async () => {
    const broker = makeBroker();
    const service = new ExecutionService(
      makeRpc({ getExecutionCards: async () => [makeCard("notified")] }),
      broker,
      makePack(),
      cardActions,
      config,
      "demo",
    );

    await service.tick(now);

    expect(broker.placeLimitOrder).not.toHaveBeenCalled();
    expect(broker.placeMarketOrder).not.toHaveBeenCalled();
    expect(broker.placeStopOrder).not.toHaveBeenCalled();
  });

  it("reconciles an exit from real fill quantities and ignores zero fills", async () => {
    const card = {
      ...makeCard("executing"),
      side: "sell",
      entry_type: "market",
    };
    const intent = {
      ...makeIntent("exit", "intent-exit", {
        ticker: "TSLA_US_EQ",
        side: "sell",
        quantity: 1,
        orderKind: "market",
        limitPrice: null,
        stopPrice: null,
      }),
      status: "submitted",
      broker_order_id: "44",
    };
    const exitOrder: T212Order = {
      ...entryOrder,
      id: 44,
      side: "SELL",
      quantity: -1,
      filledQuantity: -1,
      filledValue: null,
      type: "MARKET",
    };
    const history: T212HistoricalOrder[] = [
      {
        order: exitOrder,
        fill: { id: 1, filledAt: now.toISOString(), price: 110, quantity: 0.4 },
      },
      {
        order: exitOrder,
        fill: { id: 2, filledAt: now.toISOString(), price: 120, quantity: 0.6 },
      },
      {
        order: exitOrder,
        fill: { id: 3, filledAt: now.toISOString(), price: 130, quantity: 0 },
      },
    ];
    const recordOrder = vi.fn(async () => "order-id");
    const logEvent = vi.fn<BotRpcApi["logEvent"]>(async () => "audit-id");
    const broker = {
      ...makeBroker(),
      getOrderById: vi.fn(async () => exitOrder),
      getOrderHistory: vi.fn(async () => history),
    };
    const service = new ExecutionService(
      makeRpc({
        getExecutionCards: async () => [card],
        getExecutionIntents: async () => [intent],
        recordOrder,
        logEvent,
      }),
      broker,
      makePack(),
      cardActions,
      config,
      "demo",
    );

    await service.tick(now);

    expect(recordOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        p_order_type: "exit",
        p_status: "filled",
        p_quantity: 1,
        p_fill_price: 116,
      }),
    );
    const fillEvents = logEvent.mock.calls.filter(
      ([event]) => event === "order.fill",
    );
    expect(fillEvents).toHaveLength(2);
    expect(fillEvents.map(([, , , details]) => details)).toEqual([
      expect.objectContaining({ fill_id: 1, quantity: 0.4 }),
      expect.objectContaining({ fill_id: 2, quantity: 0.6 }),
    ]);
    expect(broker.placeMarketOrder).not.toHaveBeenCalled();
  });

  it("does not record an exit fill when history has only zero-quantity fills", async () => {
    const card = {
      ...makeCard("executing"),
      side: "sell",
      entry_type: "market",
    };
    const intent = {
      ...makeIntent("exit", "intent-exit", {
        ticker: "TSLA_US_EQ",
        side: "sell",
        quantity: 1,
        orderKind: "market",
        limitPrice: null,
        stopPrice: null,
      }),
      status: "submitted",
      broker_order_id: "44",
    };
    const exitOrder: T212Order = {
      ...entryOrder,
      id: 44,
      side: "SELL",
      quantity: -1,
      filledQuantity: -1,
      filledValue: null,
      type: "MARKET",
    };
    const history: T212HistoricalOrder[] = [
      {
        order: exitOrder,
        fill: { id: 1, filledAt: now.toISOString(), price: 110, quantity: 0 },
      },
    ];
    const recordOrder = vi.fn(async () => "order-id");
    const haltDay = vi.fn(async () => true);
    const broker = {
      ...makeBroker(),
      getOrderById: vi.fn(async () => exitOrder),
      getOrderHistory: vi.fn(async () => history),
    };
    const service = new ExecutionService(
      makeRpc({
        getExecutionCards: async () => [card],
        getExecutionIntents: async () => [intent],
        recordOrder,
        haltDay,
      }),
      broker,
      makePack(),
      cardActions,
      config,
      "demo",
    );

    await expect(service.tick(now)).rejects.toThrow(
      "did not provide a confirmed fill price",
    );
    expect(recordOrder).not.toHaveBeenCalled();
    expect(haltDay).toHaveBeenCalled();
    expect(broker.placeMarketOrder).not.toHaveBeenCalled();
  });

  it("blocks live entries above the configured first-week share cap", async () => {
    const fields = {
      ticker: "TSLA",
      side: "buy" as const,
      quantity: 3,
      entryType: "limit" as const,
      limitPrice: 100,
      stopPrice: 90,
      targetPrice: 120,
    };
    const card = {
      ...makeCard("approved"),
      quantity: fields.quantity,
      environment: "live",
      fingerprint: fingerprintOrder(fields),
    };
    const failTradeCard = vi.fn(async () => true);
    const broker = makeBroker();
    const service = new ExecutionService(
      makeRpc({
        getExecutionCards: async () => [card],
        failTradeCard,
      }),
      broker,
      makePack(),
      cardActions,
      { ...config, risk: { ...config.risk, maxSharesPerTrade: 2 } },
      "live",
    );

    await service.tick(now);

    expect(failTradeCard).toHaveBeenCalledWith(
      card.id,
      expect.stringContaining("share cap is 2"),
    );
    expect(broker.placeLimitOrder).not.toHaveBeenCalled();
    expect(broker.placeMarketOrder).not.toHaveBeenCalled();
  });

  it("submits a claimed approved entry once and protects its confirmed fill", async () => {
    const card = makeCard("approved");
    const intents: ExecutionIntentRow[] = [];
    const recordOrder = vi.fn(async () => "order-id");
    const placeLimitOrder = vi.fn(async () => entryOrder);
    const placeStopOrder = vi.fn(async () => stopOrder);
    const beginExecutionIntent = vi.fn(async (args) => {
      const intent = makeIntent(
        args.p_order_type,
        `intent-${args.p_order_type}`,
        {
          ticker: args.p_ticker,
          side: args.p_side,
          quantity: args.p_quantity,
          orderKind: args.p_order_kind,
          limitPrice: args.p_limit_price,
          stopPrice: args.p_stop_price,
        },
      );
      intents.push(intent);
      return [intent];
    });
    const rpc = makeRpc({
      getExecutionCards: async () => [card],
      claimApprovedCard: async () => [{ ...card, status: "executing" }],
      getExecutionIntents: async (id = null) =>
        intents.filter((intent) => id === null || intent.card_id === id),
      beginExecutionIntent,
      updateExecutionIntent: async (args) => {
        const index = intents.findIndex(
          (intent) => intent.id === args.p_intent_id,
        );
        const current = intents[index];
        if (index < 0 || current === undefined) {
          throw new Error("Missing test intent.");
        }
        const updated = {
          ...current,
          status: args.p_status,
          broker_order_id: args.p_broker_order_id,
          error_message: args.p_error_message,
        };
        intents[index] = updated;
        return [updated];
      },
      recordOrder,
      getOrders: async (id) => (id === card.id ? [filledEntry] : []),
    });
    const broker = {
      ...makeBroker(),
      placeLimitOrder,
      placeStopOrder,
    };
    const service = new ExecutionService(
      rpc,
      broker,
      makePack(),
      cardActions,
      config,
      "demo",
    );

    await service.tick(now);

    expect(beginExecutionIntent).toHaveBeenCalledWith(
      expect.objectContaining({
        p_ticker: "TSLA_US_EQ",
        p_quantity: 1,
      }),
    );
    expect(placeLimitOrder).toHaveBeenCalledWith({
      ticker: "TSLA_US_EQ",
      quantity: 1,
      limitPrice: 100,
      timeValidity: "DAY",
    });
    expect(placeStopOrder).toHaveBeenCalledWith({
      ticker: "TSLA_US_EQ",
      quantity: -1,
      stopPrice: 90,
      timeValidity: "DAY",
    });
    expect(recordOrder).toHaveBeenCalledTimes(2);
    expect(recordOrder).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        p_order_type: "entry",
        p_status: "filled",
        p_quantity: 1,
        p_fill_price: 100,
      }),
    );
    expect(recordOrder).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        p_order_type: "stop",
        p_status: "pending",
        p_quantity: 1,
      }),
    );
  });

  it("retries unavailable stop preparation after 30 seconds for the confirmed fill quantity", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      const card = { ...makeCard("entry_filled"), quantity: 6 };
      let available = 3;
      const broker = {
        ...makeBroker(),
        getPositions: vi.fn(async () => [
          { ...position, quantity: 4, quantityAvailableForTrading: available },
        ]),
        placeStopOrder: vi.fn(async () => ({ ...stopOrder, quantity: -4 })),
      };
      const beginExecutionIntent = vi.fn(async (args) => [
        makeIntent("stop", "intent-stop", {
          ticker: args.p_ticker,
          side: args.p_side,
          quantity: args.p_quantity,
          orderKind: args.p_order_kind,
          limitPrice: args.p_limit_price,
          stopPrice: args.p_stop_price,
        }),
      ]);
      const notifyAlert = vi.fn(async () => undefined);
      const service = new ExecutionService(
        makeRpc({
          getExecutionCards: async () => [card],
          getOrders: async () => [{ ...filledEntry, quantity: 4 }],
          beginExecutionIntent,
          updateExecutionIntent: async (args) => [
            {
              ...makeIntent("stop", "intent-stop", {
                ticker: "TSLA_US_EQ",
                side: "sell",
                quantity: 4,
                orderKind: "stop",
                limitPrice: null,
                stopPrice: 90,
              }),
              status: args.p_status,
              broker_order_id: args.p_broker_order_id,
            },
          ],
        }),
        broker,
        makePack(),
        { ...cardActions, notifyAlert },
        config,
        "demo",
      );

      await service.tick(now);
      expect(notifyAlert).toHaveBeenCalledWith(
        "Execution safety failure",
        expect.stringContaining("fully available position"),
      );
      expect(beginExecutionIntent).not.toHaveBeenCalled();
      expect(broker.placeStopOrder).not.toHaveBeenCalled();

      available = 4;
      vi.setSystemTime(now.getTime() + 29_999);
      await service.tick(new Date(Date.now()));
      expect(beginExecutionIntent).not.toHaveBeenCalled();

      vi.setSystemTime(now.getTime() + 30_000);
      await service.tick(new Date(Date.now()));
      expect(beginExecutionIntent).toHaveBeenCalledOnce();
      expect(broker.placeStopOrder).toHaveBeenCalledExactlyOnceWith({
        ticker: "TSLA_US_EQ",
        quantity: -4,
        stopPrice: 90,
        timeValidity: "DAY",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not submit a stop without a confirmed entry in the order ledger", async () => {
    const broker = makeBroker();
    const notifyAlert = vi.fn(async () => undefined);
    const service = new ExecutionService(
      makeRpc({ getExecutionCards: async () => [makeCard("entry_filled")] }),
      broker,
      makePack(),
      { ...cardActions, notifyAlert },
      config,
      "demo",
    );

    await service.tick(now);

    expect(broker.placeStopOrder).not.toHaveBeenCalled();
    expect(notifyAlert).toHaveBeenCalledWith(
      "Execution safety failure",
      expect.stringContaining(
        "confirmed entry quantity could not be reconciled",
      ),
    );
  });

  it.each(["entry", "stop"] as const)(
    "applies the execution timeout appropriately to a pending %s order",
    async (orderType) => {
      const isStop = orderType === "stop";
      const card = makeCard(isStop ? "protected" : "executing");
      const intent = {
        ...makeIntent(orderType, `intent-${orderType}`, {
          ticker: "TSLA_US_EQ",
          side: isStop ? "sell" : "buy",
          quantity: 1,
          orderKind: isStop ? "stop" : "limit",
          limitPrice: isStop ? null : 100,
          stopPrice: isStop ? 90 : null,
        }),
        created_at: new Date(now.getTime() - 3_600_000).toISOString(),
        status: "submitted",
        broker_order_id: isStop ? "43" : "42",
      };
      const broker = {
        ...makeBroker(),
        getOrderById: vi.fn(async () =>
          isStop
            ? stopOrder
            : { ...entryOrder, status: "NEW", filledQuantity: 0 },
        ),
      };
      const service = new ExecutionService(
        makeRpc({
          getExecutionCards: async () => [card],
          getExecutionIntents: async () => [intent],
        }),
        broker,
        makePack(),
        cardActions,
        config,
        "demo",
      );

      await service.tick(now);

      expect(broker.cancelOrder).toHaveBeenCalledTimes(isStop ? 0 : 1);
    },
  );

  it("does not halt the day when canceled stops are intentionally canceled with safety checks bypassed", async () => {
    const card = makeCard("protected");
    const stopIntent = {
      ...makeIntent("stop", "intent-stop", {
        ticker: "TSLA_US_EQ",
        side: "sell",
        quantity: 1,
        orderKind: "stop",
        limitPrice: null,
        stopPrice: 90,
      }),
      status: "submitted",
      broker_order_id: "43",
    };
    const canceledStop = {
      ...stopOrder,
      status: "CANCELLED",
    };
    const haltDay = vi.fn(async () => true);
    const rpc = makeRpc({
      getExecutionCards: async () => [card],
      getExecutionIntents: async () => [stopIntent],
      getSafetyChecks: async () => false,
      getOrders: async () => [],
      haltDay,
      recordOrder: async () => "order-id",
    });
    const broker = {
      ...makeBroker(),
      getOrderById: vi.fn(async () => canceledStop),
    };
    const service = new ExecutionService(
      rpc,
      broker,
      makePack(),
      cardActions,
      config,
      "demo",
    );

    await service.tick(now);

    expect(haltDay).not.toHaveBeenCalled();
    expect(broker.placeStopOrder).not.toHaveBeenCalled();
  });

  it("reconciles an unknown submission without resending the non-idempotent order", async () => {
    const card = makeCard("executing");
    const unknownIntent = {
      ...makeIntent("entry", "intent-entry", {
        ticker: "TSLA_US_EQ",
        side: "buy",
        quantity: 1,
        orderKind: "limit",
        limitPrice: 100,
        stopPrice: null,
      }),
      status: "unknown",
    };
    const activeOrder: T212Order = {
      ...entryOrder,
      filledQuantity: 0,
      filledValue: 0,
      status: "NEW",
    };
    const placeLimitOrder = vi.fn(async () => entryOrder);
    const updateExecutionIntent = vi.fn(async (args) => [
      {
        ...unknownIntent,
        status: args.p_status,
        broker_order_id: args.p_broker_order_id,
        error_message: args.p_error_message,
      },
    ]);
    const recordOrder = vi.fn(async () => "order-id");
    const rpc = makeRpc({
      getExecutionCards: async () => [card],
      getExecutionIntents: async () => [unknownIntent],
      updateExecutionIntent,
      getOrders: async () => [],
      recordOrder,
    });
    const broker = {
      ...makeBroker(),
      getPendingOrders: vi.fn(async () => [activeOrder]),
      getOrderById: vi.fn(async () => activeOrder),
      placeLimitOrder,
    };
    const service = new ExecutionService(
      rpc,
      broker,
      makePack(),
      cardActions,
      config,
      "demo",
    );

    await service.tick(now);

    expect(updateExecutionIntent).toHaveBeenCalledWith(
      expect.objectContaining({
        p_intent_id: "intent-entry",
        p_status: "submitted",
        p_broker_order_id: "42",
      }),
    );
    expect(recordOrder).toHaveBeenCalledOnce();
    expect(placeLimitOrder).not.toHaveBeenCalled();
  });
});

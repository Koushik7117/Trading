import { z } from "zod";

const unknownRecordSchema = z.record(z.string(), z.unknown());

export const scannerHitSchema = z
  .object({
    symbol: z.string().min(1),
    setups: z.array(z.string().min(1)),
    price: z.number().positive().optional(),
    at: z.string().optional(),
    bar_start: z.string().optional(),
    bar_index: z.number().int().optional(),
    or_high: z.number().positive().optional(),
    or_low: z.number().positive().optional(),
    level: z.number().positive().optional(),
  })
  .passthrough();

export const scannerResultSchema = z
  .object({
    created_by: z.literal("trader-scanner"),
    created_at: z.string(),
    mode: z.enum(["orb", "daily"]),
    as_of: z.string().nullable().optional(),
    universe: z.number().int().nonnegative(),
    scanned: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    hits: z.array(scannerHitSchema),
    counts: unknownRecordSchema.optional(),
    seconds: z.number().nonnegative().optional(),
  })
  .passthrough();

export const marketClockSchema = z
  .object({
    now_new_york: z.string(),
    date: z.string(),
    calendar_known: z.boolean(),
    open: z.boolean(),
    closes: z.string().optional(),
    early_close: z.string().nullable().optional(),
    reason: z.string(),
  })
  .passthrough();

export const newsItemSchema = z
  .object({
    id: z.string(),
    source: z.string(),
    kind: z.string(),
    ticker: z.string(),
    title: z.string(),
    summary: z.string().nullable().optional(),
    link: z.string(),
    time: z.string().nullable(),
    touches: z.array(z.string()).optional(),
    tags: z.array(z.string()).optional(),
    important: z.boolean().optional(),
    new: z.boolean(),
  })
  .passthrough();

export const newsResultSchema = z
  .object({
    checked: z.string(),
    moves: z.array(unknownRecordSchema),
    items: z.array(newsItemSchema),
    notes: z.array(z.string()),
  })
  .passthrough();

export const quoteSchema = z
  .object({
    symbol: z.string(),
    price: z.number().positive(),
    time: z.string().nullable().optional(),
    currency: z.string().optional(),
    source: z.string(),
  })
  .passthrough();

export const quoteResultSchema = z
  .object({
    quotes: z.record(z.string(), quoteSchema),
    errors: z.array(z.string()),
  })
  .passthrough();

export const entryResultSchema = z
  .object({
    symbol: z.string(),
    setup: z.string(),
    status: z.string(),
    phase: z.string().optional(),
    date: z.string(),
    reason: z.string().optional(),
    level: z.number().nullable().optional(),
    opening_range: z
      .object({
        high: z.number(),
        low: z.number(),
        minutes: z.number().int(),
      })
      .passthrough()
      .nullable()
      .optional(),
    trigger: z
      .object({
        time: z.string(),
        price: z.number().positive(),
        bar_index: z.number().int().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();

export const entryFileSchema = z
  .object({
    created_by: z.literal("trader-entry"),
    symbol: z.string(),
    setup: z.string(),
    side: z.literal("buy"),
    date: z.string(),
    status: z.string(),
    time: z.string().nullable(),
    price: z.number().nullable(),
    level: z.number().nullable(),
    opening_range: z
      .object({
        high: z.number(),
        low: z.number(),
        minutes: z.number().int(),
      })
      .passthrough()
      .nullable(),
  })
  .passthrough();

export const exitPlanSchema = z
  .object({
    created_by: z.literal("trader-exit"),
    symbol: z.string(),
    side: z.literal("buy"),
    date: z.string(),
    setup: z.string(),
    entry: z.number().positive(),
    entry_time: z.string().optional(),
    stop: z.number().positive(),
    target: z.number().positive(),
    risk_per_share: z.number().positive(),
    reward_risk: z.number().positive(),
    flat_by: z.string(),
    opening_range: z
      .object({
        high: z.number(),
        low: z.number(),
        minutes: z.number().int(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export const timeMachineResultSchema = z
  .object({
    created_by: z.literal("trader-timemachine"),
    plan: unknownRecordSchema,
    mc: z
      .object({
        p_target: z.number().min(0).max(1),
        p_stop: z.number().min(0).max(1),
        p_neither: z.number().min(0).max(1),
        p_green: z.number().min(0).max(1),
        replays: z.number().int().positive(),
        seed: z.number().int(),
      })
      .passthrough(),
    history: z.unknown(),
    verdict: z.string(),
    verdict_notes: z.array(z.string()),
  })
  .passthrough();

export const budgetResultSchema = z
  .object({
    sizing: z
      .object({
        symbol: z.string(),
        qty: z.number().int().nonnegative(),
        entry: z.number().positive(),
        stop: z.number().positive(),
        target: z.number().positive(),
        risk_per_share: z.number().positive(),
        max_loss: z.number().nonnegative(),
        refusal: z.string().nullable(),
      })
      .passthrough(),
    orders: z.array(unknownRecordSchema),
    notes: z.array(z.string()),
  })
  .passthrough();

export const budgetOrdersFileSchema = z
  .object({
    created_by: z.literal("trader-budget"),
    status: z.string(),
    orders: z.array(
      z
        .object({
          symbol: z.string(),
          side: z.literal("buy"),
          qty: z.string(),
          type: z.enum(["market", "limit"]),
          order_class: z.literal("bracket"),
          plan: unknownRecordSchema,
        })
        .passthrough(),
    ),
  })
  .passthrough();

export const riskResultSchema = z
  .object({
    pass: z.number().int().nonnegative(),
    block: z.number().int().nonnegative(),
    results: z.array(
      z
        .object({
          symbol: z.string(),
          verdict: z.enum(["PASS", "BLOCK"]),
          reasons: z.array(z.string()),
        })
        .passthrough(),
    ),
    warnings: z.array(z.string()),
  })
  .passthrough();

export const riskStateSchema = z
  .object({
    orders: z.array(unknownRecordSchema),
  })
  .passthrough();

export const offlineStateSchema = z
  .object({
    nowNewYork: z.string(),
    watchlist: z.array(z.string().min(1)),
    killSwitch: z.boolean(),
    entryOrdersToday: z.number().int().nonnegative().optional(),
    dayState: z
      .object({
        halted: z.boolean(),
        realised_pnl_gbp: z.number(),
        unrealised_pnl_gbp: z.number(),
      })
      .passthrough()
      .nullable(),
    account: z
      .object({
        currency: z.literal("GBP"),
        cashAvailableToTradeGbp: z.number().nonnegative(),
        positions: z.array(unknownRecordSchema),
      })
      .passthrough(),
    instrumentTickers: z.array(z.string()),
    gbpUsdRate: z.number().positive(),
    rateSource: z.string(),
  })
  .passthrough();

export const candidateSchema = z
  .object({
    ticker: z.string(),
    setup: z.string(),
    date: z.string(),
    entryPrice: z.number().positive(),
    stopPrice: z.number().positive(),
    targetPrice: z.number().positive(),
    quantity: z.number().int().positive(),
    riskPerShareUsd: z.number().positive(),
    maxLossUsd: z.number().positive(),
    maxLossGbp: z.number().positive(),
    gbpUsdRate: z.number().positive(),
    timeMachineOdds: z.number().min(0).max(1),
    news: z.array(newsItemSchema),
    environment: z.enum(["demo", "live"]),
    dataSource: z.enum(["offline-fixture", "live-yahoo"]),
    candidateSource: z.enum(["watchlist", "market_mover"]).optional(),
    moverData: z
      .object({
        price: z.number().positive(),
        changePct: z.number().finite(),
        volume: z.number().nonnegative(),
        updatedAt: z.number().positive(),
        quoteUpdatedAt: z.number().positive(),
      })
      .optional(),
  })
  .strict();

export type ScannerHit = z.infer<typeof scannerHitSchema>;
export type ScannerResult = z.infer<typeof scannerResultSchema>;
export type MarketClock = z.infer<typeof marketClockSchema>;
export type NewsItem = z.infer<typeof newsItemSchema>;
export type NewsResult = z.infer<typeof newsResultSchema>;
export type QuoteResult = z.infer<typeof quoteResultSchema>;
export type EntryResult = z.infer<typeof entryResultSchema>;
export type EntryFile = z.infer<typeof entryFileSchema>;
export type ExitPlan = z.infer<typeof exitPlanSchema>;
export type TimeMachineResult = z.infer<typeof timeMachineResultSchema>;
export type BudgetResult = z.infer<typeof budgetResultSchema>;
export type BudgetOrdersFile = z.infer<typeof budgetOrdersFileSchema>;
export type RiskResult = z.infer<typeof riskResultSchema>;
export type RiskState = z.infer<typeof riskStateSchema>;
export type OfflineState = z.infer<typeof offlineStateSchema>;
export type Candidate = z.infer<typeof candidateSchema>;

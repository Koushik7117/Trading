import { z } from "zod";

const nullableNumber = z.number().nullable().optional();

export const instrumentSchema = z
  .object({
    addedOn: z.string().nullable().optional(),
    currencyCode: z.string().nullable().optional(),
    extendedHours: z.boolean().nullable().optional(),
    isin: z.string().nullable().optional(),
    maxOpenQuantity: nullableNumber,
    name: z.string().nullable().optional(),
    shortName: z.string().nullable().optional(),
    ticker: z.string().min(1),
    type: z.string().nullable().optional(),
    workingScheduleId: z.number().int().nullable().optional(),
  })
  .passthrough();

export const accountSummarySchema = z
  .object({
    cash: z
      .object({
        availableToTrade: z.number(),
        inPies: z.number(),
        reservedForOrders: z.number(),
      })
      .passthrough(),
    currency: z.string().min(1),
    id: z.number().int(),
    investments: z
      .object({
        currentValue: z.number(),
        realizedProfitLoss: z.number(),
        totalCost: z.number(),
        unrealizedProfitLoss: z.number(),
      })
      .passthrough(),
    totalValue: z.number(),
  })
  .passthrough();

const instrumentSummarySchema = z
  .object({
    currency: z.string().nullable().optional(),
    isin: z.string().nullable().optional(),
    name: z.string().nullable().optional(),
    ticker: z.string().min(1),
  })
  .passthrough();

export const positionSchema = z
  .object({
    averagePricePaid: z.number(),
    createdAt: z.string(),
    currentPrice: z.number(),
    instrument: instrumentSummarySchema,
    quantity: z.number(),
    quantityAvailableForTrading: z.number(),
    quantityInPies: z.number(),
    walletImpact: z
      .object({
        currency: z.string().nullable().optional(),
        currentValue: z.number(),
        fxImpact: z.number().nullable(),
        totalCost: z.number(),
        unrealizedProfitLoss: z.number(),
      })
      .passthrough(),
  })
  .passthrough();

export const orderSchema = z
  .object({
    createdAt: z.string().optional(),
    currency: z.string().nullable().optional(),
    extendedHours: z.boolean().nullable().optional(),
    filledQuantity: nullableNumber,
    filledValue: nullableNumber,
    id: z.number().int(),
    initiatedFrom: z.string().nullable().optional(),
    instrument: instrumentSummarySchema.optional(),
    limitPrice: nullableNumber,
    quantity: z.number(),
    side: z.enum(["BUY", "SELL"]),
    status: z.string().min(1),
    stopPrice: nullableNumber,
    strategy: z.string().nullable().optional(),
    ticker: z.string().min(1),
    timeInForce: z.string().nullable().optional(),
    type: z.string().min(1),
    value: nullableNumber,
  })
  .passthrough();

export const historicalOrderSchema = z
  .object({
    fill: z
      .object({
        filledAt: z.string(),
        id: z.number().int(),
        price: z.number().positive(),
        quantity: z.number(),
        walletImpact: z
          .object({
            currency: z.string().nullable().optional(),
            realisedProfitLoss: nullableNumber,
          })
          .passthrough()
          .nullable()
          .optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    order: orderSchema,
  })
  .passthrough()
  .superRefine((item, context) => {
    if (item.fill && item.fill.quantity < 0 && item.order.side !== "SELL") {
      context.addIssue({
        code: "custom",
        path: ["fill", "quantity"],
        message: "A negative fill quantity requires a sell order.",
      });
    }
  })
  .transform((item) =>
    item.fill && item.fill.quantity < 0
      ? { ...item, fill: { ...item.fill, quantity: -item.fill.quantity } }
      : item,
  );

export const marketOrderRequestSchema = z
  .object({
    ticker: z.string().regex(/^[A-Z0-9.]+_US_EQ$/),
    quantity: z
      .number()
      .finite()
      .refine((value) => value !== 0),
    extendedHours: z.boolean().optional(),
  })
  .strict();

export const limitOrderRequestSchema = z
  .object({
    ticker: z.string().regex(/^[A-Z0-9.]+_US_EQ$/),
    quantity: z
      .number()
      .finite()
      .refine((value) => value !== 0),
    limitPrice: z.number().positive(),
    timeValidity: z.enum(["DAY", "GOOD_TILL_CANCEL"]),
  })
  .strict();

export const stopOrderRequestSchema = z
  .object({
    ticker: z.string().regex(/^[A-Z0-9.]+_US_EQ$/),
    quantity: z
      .number()
      .finite()
      .refine((value) => value !== 0),
    stopPrice: z.number().positive(),
    timeValidity: z.enum(["DAY", "GOOD_TILL_CANCEL"]),
  })
  .strict();

export const instrumentsResponseSchema = z.array(instrumentSchema);
export const positionsResponseSchema = z.array(positionSchema);
export const pendingOrdersResponseSchema = z.array(orderSchema);

export type T212AccountSummary = z.infer<typeof accountSummarySchema>;
export type T212Instrument = z.infer<typeof instrumentSchema>;
export type T212Position = z.infer<typeof positionSchema>;
export type T212Order = z.infer<typeof orderSchema>;
export type T212MarketOrderRequest = z.infer<typeof marketOrderRequestSchema>;
export type T212LimitOrderRequest = z.infer<typeof limitOrderRequestSchema>;
export type T212StopOrderRequest = z.infer<typeof stopOrderRequestSchema>;
export type T212HistoricalOrder = z.infer<typeof historicalOrderSchema>;

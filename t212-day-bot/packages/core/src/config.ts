import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const clockTimeSchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, {
  message: "Expected a 24-hour time in HH:mm format",
});

const purgeRuleSchema = z
  .object({
    enabled: z.boolean(),
    retentionDays: z.number().int().min(1).max(365),
  })
  .strict();

const disabledPurgeRule = () => ({ enabled: false, retentionDays: 1 });

export const botConfigSchema = z
  .object({
    scan: z
      .object({
        intervalMinutes: z.number().int().min(1).max(1440),
        tradingWindow: z
          .object({
            start: clockTimeSchema,
            end: clockTimeSchema,
            timeZone: z.literal("America/New_York"),
          })
          .strict(),
        setups: z.array(z.string().min(1)).min(1),
      })
      .strict(),
    watchlist: z
      .object({
        source: z.enum(["supabase", "file"]),
      })
      .strict(),
    marketMovers: z
      .object({ enabled: z.boolean() })
      .strict()
      .default(() => ({ enabled: false })),
    dynamicStop: z
      .object({
        enabled: z.boolean(),
        stepPercent: z
          .number()
          .positive()
          .max(50)
          .refine(
            (value) => Math.abs(value * 1e4 - Math.round(value * 1e4)) < 1e-8,
            "Use at most four decimal places.",
          ),
        marketDataMaxAgeSeconds: z.number().int().min(1).max(900).default(120),
      })
      .strict()
      .default(() => ({
        enabled: false,
        stepPercent: 2,
        marketDataMaxAgeSeconds: 120,
      })),
    card: z
      .object({
        expiryMinutes: z.number().int().min(1).max(1440),
        maxPriceDriftPct: z.number().min(0).max(100),
      })
      .strict(),
    risk: z
      .object({
        dailyLossLimitGbp: z.number().positive(),
        softLimitPct: z.number().positive().max(100),
        maxLossPerTradeGbp: z.number().positive(),
        maxTradesPerDay: z.number().int().positive(),
        maxPositionGbp: z.number().positive(),
        maxSharesPerTrade: z.number().int().positive(),
        minRewardRisk: z.number().positive(),
      })
      .strict(),
    order: z
      .object({
        entryType: z.enum(["limit", "market"]),
        flatByNy: clockTimeSchema,
        executionTimeoutSeconds: z.number().int().min(5).max(900),
      })
      .strict(),
    notify: z
      .object({
        channels: z.array(z.enum(["email", "telegram"])).min(1),
      })
      .strict(),
    killSwitch: z
      .object({
        default: z.boolean(),
      })
      .strict(),
    purge: z
      .object({
        auditLog: purgeRuleSchema,
        approvals: purgeRuleSchema,
        executionIntents: purgeRuleSchema,
        expiredTradeCards: purgeRuleSchema,
      })
      .strict()
      .default(() => ({
        auditLog: disabledPurgeRule(),
        approvals: disabledPurgeRule(),
        executionIntents: disabledPurgeRule(),
        expiredTradeCards: disabledPurgeRule(),
      })),
  })
  .strict();

export type BotConfig = z.infer<typeof botConfigSchema>;

const defaultConfigPath = fileURLToPath(
  new URL("../../../config/bot.config.json", import.meta.url),
);

export function loadBotConfig(configPath = defaultConfigPath): BotConfig {
  const fileContents = readFileSync(configPath, "utf8");
  const parsedContents: unknown = JSON.parse(fileContents);
  return botConfigSchema.parse(parsedContents);
}

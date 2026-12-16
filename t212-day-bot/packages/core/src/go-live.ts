import { z } from "zod";
import type { BotConfig } from "./config.js";

export const goLiveChecklistSchema = z
  .object({
    demoRunStartedAt: z.string().datetime({ offset: true }),
    demoRunCompletedAt: z.string().datetime({ offset: true }),
    liveTradingStartedAt: z.string().datetime({ offset: true }).nullable(),
    apiKeyRestrictedToMyIp: z.literal(true),
    liveSwitchDeliberatelyEnabled: z.literal(true),
  })
  .strict();

export type GoLiveChecklist = z.infer<typeof goLiveChecklistSchema>;

export function validateGoLiveChecklist(
  input: unknown,
  config: BotConfig,
  now = new Date(),
): GoLiveChecklist {
  const checklist = goLiveChecklistSchema.parse(input);
  const startedAt = Date.parse(checklist.demoRunStartedAt);
  const completedAt = Date.parse(checklist.demoRunCompletedAt);
  const elapsedDays = (completedAt - startedAt) / 86_400_000;
  const liveTradingStartedAt =
    checklist.liveTradingStartedAt === null
      ? Number.NaN
      : Date.parse(checklist.liveTradingStartedAt);

  if (startedAt > completedAt || completedAt > now.getTime()) {
    throw new Error(
      "Demo validation dates must be chronological and completed.",
    );
  }
  if (
    checklist.liveTradingStartedAt !== null &&
    (liveTradingStartedAt < completedAt || liveTradingStartedAt > now.getTime())
  ) {
    throw new Error(
      "The recorded live start must follow completed demo validation and cannot be in the future.",
    );
  }
  if (elapsedDays < 14) {
    throw new Error("The demo validation period must span at least 14 days.");
  }
  if (
    !Number.isFinite(config.risk.dailyLossLimitGbp) ||
    config.risk.dailyLossLimitGbp <= 0 ||
    !Number.isFinite(config.risk.maxPositionGbp) ||
    config.risk.maxPositionGbp <= 0
  ) {
    throw new Error(
      "Set positive daily-loss and position limits before go-live.",
    );
  }
  if (
    config.risk.maxSharesPerTrade > 2 &&
    (!Number.isFinite(liveTradingStartedAt) ||
      liveTradingStartedAt > now.getTime() ||
      now.getTime() - liveTradingStartedAt < 7 * 86_400_000)
  ) {
    throw new Error(
      "Keep maxSharesPerTrade at 1 or 2 until seven days after live trading starts.",
    );
  }

  return checklist;
}

import type {
  BotConfig,
  BotRpcApi,
  Json,
  TradingEnvironment,
} from "@t212/core";

export async function purgeExpiredRecords(
  rpc: Pick<BotRpcApi, "purgeExpiredRecords">,
  config: BotConfig,
  environment: TradingEnvironment,
): Promise<Json | null> {
  const { auditLog, approvals, executionIntents, expiredTradeCards } =
    config.purge;
  const rules = [auditLog, approvals, executionIntents, expiredTradeCards];
  if (!rules.some((rule) => rule.enabled)) {
    return null;
  }
  const days = (rule: (typeof rules)[number]): number | null =>
    rule.enabled ? rule.retentionDays : null;
  return rpc.purgeExpiredRecords({
    p_environment: environment,
    p_audit_log_days: days(auditLog),
    p_approvals_days: days(approvals),
    p_execution_intents_days: days(executionIntents),
    p_expired_cards_days: days(expiredTradeCards),
  });
}

export type TradingEnvironment = "demo" | "live";

export function getTradingEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): TradingEnvironment {
  const selectedEnvironment = environment.T212_ENV ?? "demo";

  if (selectedEnvironment !== "demo" && selectedEnvironment !== "live") {
    throw new Error('T212_ENV must be either "demo" or "live".');
  }

  if (
    selectedEnvironment === "live" &&
    environment.T212_ALLOW_LIVE !== "true"
  ) {
    throw new Error(
      "Live mode is disabled. Set T212_ENV=live and T212_ALLOW_LIVE=true deliberately.",
    );
  }

  return selectedEnvironment;
}

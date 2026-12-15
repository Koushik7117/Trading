import type { TradingEnvironment } from "@t212/core";

export class T212ApiError extends Error {
  constructor(
    message: string,
    readonly environment: TradingEnvironment,
    readonly endpoint: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "T212ApiError";
  }
}

export class T212AuthenticationError extends T212ApiError {
  constructor(environment: TradingEnvironment, endpoint: string) {
    super(
      `Trading 212 rejected the API credentials for the ${environment} environment (401: Bad API key). Verify the key and secret, and that the key is for an Invest or Stocks ISA; other API users have reported ISA-key authorization issues.`,
      environment,
      endpoint,
      401,
    );
    this.name = "T212AuthenticationError";
  }
}

export class T212ResponseError extends Error {
  constructor(
    message: string,
    readonly endpoint: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "T212ResponseError";
  }
}

export class T212NetworkError extends Error {
  constructor(
    message: string,
    readonly environment: TradingEnvironment,
    readonly endpoint: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "T212NetworkError";
  }
}

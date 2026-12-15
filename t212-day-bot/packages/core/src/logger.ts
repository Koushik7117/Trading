import pino, { type DestinationStream, type Logger } from "pino";

const sensitiveFieldNames = [
  "apiKey",
  "api_key",
  "key",
  "apiSecret",
  "api_secret",
  "secret",
  "token",
  "accessToken",
  "access_token",
  "refreshToken",
  "refresh_token",
  "password",
  "authorization",
  "credential",
  "credentials",
];

const redactPaths = sensitiveFieldNames.flatMap((fieldName) => [
  fieldName,
  ...Array.from({ length: 5 }, (_, depth) =>
    [...Array.from({ length: depth + 1 }, () => "*"), fieldName].join("."),
  ),
]);

export function createLogger(destination?: DestinationStream): Logger {
  return pino(
    {
      level: process.env.LOG_LEVEL ?? "info",
      redact: {
        paths: redactPaths,
        censor: "[REDACTED]",
      },
    },
    destination,
  );
}

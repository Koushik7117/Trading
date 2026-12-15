import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger } from "./logger.js";

describe("logger", () => {
  it("redacts API keys and nested secrets from structured log fields", async () => {
    const output = new PassThrough();
    let logLine = "";
    output.on("data", (chunk: Buffer) => {
      logLine += chunk.toString();
    });

    const logger = createLogger(output);
    logger.info(
      {
        apiKey: "fake-api-key-123",
        credentials: { nested: { secret: "fake-secret-456" } },
        auth: { accessToken: "fake-token-789" },
      },
      "startup",
    );
    logger.flush();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(logLine).not.toContain("fake-api-key-123");
    expect(logLine).not.toContain("fake-secret-456");
    expect(logLine).not.toContain("fake-token-789");
    expect(logLine).toContain("[REDACTED]");
    output.destroy();
  });
});

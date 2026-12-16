import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { PythonToolError, PythonToolRunner } from "./python-runner.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function pythonFile(source: string): { directory: string; path: string } {
  const directory = mkdtempSync(join(tmpdir(), "t212-python-runner-test-"));
  temporaryDirectories.push(directory);
  const path = join(directory, "tool.py");
  writeFileSync(path, source, "utf8");
  return { directory, path };
}

describe("PythonToolRunner", () => {
  it("passes arguments as isolated argv values and validates JSON", async () => {
    const script = pythonFile(
      "import json, sys\nprint(json.dumps({'arg': sys.argv[1]}))\n",
    );
    const input = "two words; not a shell command";
    const result = await new PythonToolRunner().executeJson(
      script.path,
      [input],
      script.directory,
      z.object({ arg: z.string() }),
    );

    expect(result.data).toEqual({ arg: input });
    expect(result.execution.exitCode).toBe(0);
  });

  it("does not pass broker credentials to child processes", async () => {
    const secretName = "T212_API_KEY_DEMO";
    const previousValue = process.env[secretName];
    process.env[secretName] = "test-only-placeholder";
    const script = pythonFile(
      `import json, os\nprint(json.dumps({'present': bool(os.environ.get('${secretName}'))}))\n`,
    );
    try {
      const result = await new PythonToolRunner().executeJson(
        script.path,
        [],
        script.directory,
        z.object({ present: z.boolean() }),
      );
      expect(result.data.present).toBe(false);
    } finally {
      if (previousValue === undefined) {
        delete process.env[secretName];
      } else {
        process.env[secretName] = previousValue;
      }
    }
  });

  it("kills a subprocess that exceeds its timeout", async () => {
    const script = pythonFile("import time\ntime.sleep(3)\nprint('{}')\n");
    const runner = new PythonToolRunner();

    const error = await runner
      .execute(script.path, [], script.directory, { timeoutMs: 100 })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(PythonToolError);
    expect(error).toMatchObject({
      timedOut: true,
      outputLimitExceeded: false,
    });
  });
});

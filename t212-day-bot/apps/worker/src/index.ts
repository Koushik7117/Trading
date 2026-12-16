import {
  createOfflinePipeline,
  createLivePipeline,
} from "./candidate-pipeline.js";
import { CycleScheduler } from "./scheduler.js";
import { validateStartup } from "./startup.js";

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== "--offline")) {
  throw new Error("Usage: worker [--offline]");
}
const offline = args[0] === "--offline";
const startup = validateStartup(
  offline ? { ...process.env, T212_ENV: "demo" } : process.env,
);

if (offline) {
  const pipeline = createOfflinePipeline(startup.config, "demo");
  const result = await pipeline.runCycle();
  console.log(JSON.stringify(result, null, 2));
} else {
  const pipeline = createLivePipeline(startup.config, startup.environment);
  new CycleScheduler(pipeline, startup.config).start();
}

import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => {
  const env = loadEnv(
    mode,
    fileURLToPath(new URL("../..", import.meta.url)),
    "CONTROL_",
  );
  const proxy = {
    "/api": `http://127.0.0.1:${env.CONTROL_PORT || 8787}`,
  };
  return {
    envDir: "../..",
    plugins: [react()],
    server: { proxy },
    preview: { proxy },
  };
});

import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

// No host or port is written here: the development and preview servers read them from the environment or from frontend/.env
// (see .env.example). Only VITE_* names reach the built application.
function port(env, name) {
  if (!env[name]) return undefined; // Vite picks its own
  const value = Number(env[name]);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`${name} must be a port number`);
  return value;
}

export default defineConfig(({ command, mode, isPreview }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const target = env.PEGA_UI_PROXY_TARGET;
  const serving = command === "serve" || isPreview;
  if (serving && !target && !env.VITE_API_BASE) {
    throw new Error("Set PEGA_UI_PROXY_TARGET to the address of the API service (see frontend/.env.example).");
  }
  const proxy = target ? { "/v1": { target, changeOrigin: true }, "/health": { target, changeOrigin: true } } : undefined;
  return {
    plugins: [react()],
    base: "./", // relative asset addresses, so the build also works below a reverse proxy's path
    build: { outDir: "dist", sourcemap: false, assetsInlineLimit: 0 }, // no data: addresses, which the content policy refuses
    server: { port: port(env, "PEGA_UI_DEV_PORT"), strictPort: Boolean(env.PEGA_UI_DEV_PORT), proxy },
    preview: { port: port(env, "PEGA_UI_PREVIEW_PORT"), strictPort: Boolean(env.PEGA_UI_PREVIEW_PORT), proxy },
  };
});

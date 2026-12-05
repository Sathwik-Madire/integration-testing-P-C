// Build-time settings. Every one has a default; see frontend/.env.example.
const env = import.meta.env;

function positive(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

/** Empty means "the origin that served this page", reached with relative addresses. */
export const API_BASE = String(env.VITE_API_BASE ?? "").trim().replace(/\/+$/, "");
export const POLL_MS = positive(env.VITE_POLL_INTERVAL_MS, 1500);
export const POLL_MAX_MS = Math.max(POLL_MS, 30000);
export const PAGE_SIZE = Math.min(positive(env.VITE_PAGE_SIZE, 100), 500); // the API accepts at most 500
export const LIST_STEP = 100; // entries of a long list drawn before "Show more"

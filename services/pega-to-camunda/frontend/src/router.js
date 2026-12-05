import { useEffect, useState } from "react";

// The place in the application is kept in the URL fragment: the server needs no catch-all route, and links can be shared.
export const TABS = [
  ["run", "Run"],
  ["design", "Case design"],
  ["data", "Data model"],
  ["activities", "Activities"],
  ["connectors", "Connectors"],
  ["migration", "Migration"],
];

function decode(part) {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

export function parseHash(hash) {
  const [root, slug, tab, ...rest] = hash.replace(/^#\/?/, "").split("/").filter(Boolean).map(decode);
  if (root !== "projects" || !slug) return { page: "projects" };
  return { page: "project", slug, tab: TABS.some(([id]) => id === tab) ? tab : "run", rest };
}

export const href = (...parts) => `#/${parts.map((p) => encodeURIComponent(p)).join("/")}`;

export const go = (...parts) => {
  window.location.hash = href(...parts);
};

export function useRoute() {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const changed = () => setHash(window.location.hash);
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  return parseHash(hash);
}

// Plain functions (no React), so they can be tested with `node --test`.

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "";
  const units = ["bytes", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit ? value.toFixed(1) : value} ${units[unit]}`;
}

export function formatTime(seconds) {
  return seconds ? new Date(seconds * 1000).toLocaleString() : "";
}

/** An ISO-8601 duration (`P1DT2H30M`) in words; anything else is returned as it is. */
export function formatDuration(value) {
  if (!value) return "";
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value);
  if (!match) return String(value);
  const parts = [["day", match[1]], ["hour", match[2]], ["minute", match[3]], ["second", match[4]]]
    .filter(([, n]) => Number(n))
    .map(([unit, n]) => `${Number(n)} ${unit}${Number(n) === 1 ? "" : "s"}`);
  return parts.join(" ") || "no time";
}

/** A project name suggested from an export's file name (`MyApp_010101_..._GMT.zip` -> `myapp`). */
export function suggestSlug(fileName) {
  return String(fileName)
    .replace(/\.zip$/i, "")
    .split("_")[0]
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

/** Any value of a rule's settings as one line of text. */
export function asText(value) {
  if (value === null || value === undefined) return "";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

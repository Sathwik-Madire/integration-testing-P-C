/**
 * An engine's name with its version, as a project is labelled ("Camunda 8.9"). A name that already ends with its major number ("Camunda 8") takes
 * a major.minor version in place of that number ("Camunda 8.9"); a longer version ("7.24.0") is left off so the 7 is not repeated ("Camunda 7").
 * No version means just the name.
 */
export function withVersion(name: string, version: string | null | undefined): string {
  if (!version) return name;
  const parts = version.split('.');
  const major = parts[0];
  if (name === major) return name;
  if (name.endsWith(` ${major}`)) return parts.length === 2 ? `${name.slice(0, -major.length)}${version}` : name;
  return `${name} ${version}`;
}

/**
 * How a warning about one file inside a zip of a BRD folder is acknowledged ("Use anyway"): the zip's file name, `!`, then the
 * file's path in the zip. One definition for the server (which checks the names it is sent) and the web app (which sends them).
 */
export const bundleEntryKey = (zipName: string, entryPath: string): string => `${zipName}!${entryPath}`;

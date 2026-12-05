/**
 * The Camunda Hub credentials the Connectors section saves, by the NAME of the Windows user environment variable that holds each.
 * Only these names (and the model key names) may be written by Studio. The values are never kept by Studio.
 */
export const HUB_CREDENTIALS = [
  { name: 'ORKEST_HUB_CLIENT_ID', label: 'Client ID' },
  { name: 'ORKEST_HUB_CLIENT_SECRET', label: 'Client secret' },
] as const;

export const HUB_CREDENTIAL_NAMES: readonly string[] = HUB_CREDENTIALS.map((c) => c.name);

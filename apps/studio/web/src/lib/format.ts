/** A file size in plain units. */
export const formatSize = (bytes: number): string =>
  bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** "Checked today at 9:30 AM", with the date when it is not from today; null when there is no usable time. */
export function checkedText(iso: string | null): string | null {
  if (iso === null) return null;
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  const time = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return at.toDateString() === new Date().toDateString() ? `Checked today at ${time}` : `Checked on ${at.toLocaleDateString([], { month: 'short', day: 'numeric' })} at ${time}`;
}

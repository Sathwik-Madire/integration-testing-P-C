/** What a refused request says when the server gave no message of its own: the one place that turns a status into words for the person. */
export const ADMIN_ONLY_ANSWER = 'Only an administrator can do this. Ask an administrator, or sign in with an administrator account.';

export function failureMessage(status: number, error: unknown): string {
  if (typeof error === 'string' && error !== '') return error;
  if (status === 403) return ADMIN_ONLY_ANSWER;
  // A 404 or 405 with no message of our own means the page is newer than the Studio server that answered it.
  if (status === 404 || status === 405) return 'This part of Studio is not in the version that is running. Restart Studio, reload this page, and try again.';
  return 'Something went wrong. Try again.';
}

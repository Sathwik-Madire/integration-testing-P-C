/** True when version a is older than b (numeric x.y.z comparison; anything after the third number is ignored). */
export function olderThan(a: string, b: string): boolean {
  const parts = (v: string) => v.split(/[-+]/)[0].split('.').map((n) => Number(n) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  }
  return false;
}

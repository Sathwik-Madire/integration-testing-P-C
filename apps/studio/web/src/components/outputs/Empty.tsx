/** An empty tab says what will appear here and what makes it appear. */
export function Empty({ title, children }: { title: string; children: string }) {
  return (
    <div className="max-w-prose py-10">
      <p className="m-0 text-section font-semibold text-plate-ink">{title}</p>
      <p className="m-0 mt-1 text-plate-haze">{children}</p>
    </div>
  );
}

export function Skeleton() {
  return (
    <div role="status" aria-label="Loading" className="space-y-3 py-6">
      {[78, 92, 64, 85].map((width) => (
        <div key={width} className="h-4 rounded-[6px] bg-plate-rule" style={{ width: `${width}%` }} />
      ))}
    </div>
  );
}

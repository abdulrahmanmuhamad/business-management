/** Grey placeholder shown while a list or card loads, next to a text status that screen readers announce. */
export function Skeleton({ lines = 3, block = false }: { readonly lines?: number; readonly block?: boolean }) {
  return (
    <div className="skeleton-group" aria-hidden="true">
      {block ? <span className="skeleton skeleton--block" /> : Array.from({ length: lines }, (_, index) => <span key={index} className="skeleton skeleton--line" style={{ width: `${index === lines - 1 ? 60 : 100}%` }} />)}
    </div>
  );
}

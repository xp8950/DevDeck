interface TableSkeletonProps {
  rows?: number;
  cols?: number;
  className?: string;
}

export function TableSkeleton({ rows = 6, cols = 5, className = '' }: TableSkeletonProps) {
  return (
    <div className={`divide-y divide-line ${className}`} aria-busy="true" aria-label="加载中">
      {Array.from({ length: rows }).map((_, r) => (
        <div key={r} className="flex h-10 items-center gap-4 px-4">
          {Array.from({ length: cols }).map((__, c) => (
            <div
              key={c}
              className={`dv-shimmer h-3 rounded-sm ${
                c === 0 ? 'w-36' : c === cols - 1 ? 'ml-auto w-16' : 'w-24'
              }`}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

export function CardSkeleton({ count = 4 }: { count?: number }) {
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4" aria-busy="true" aria-label="加载中">
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className="dv-card p-4">
          <div className="dv-shimmer h-3 w-20 rounded-sm" />
          <div className="dv-shimmer mt-3 h-7 w-24 rounded-sm" />
          <div className="dv-shimmer mt-3 h-1.5 w-full rounded-full" />
        </div>
      ))}
    </div>
  );
}

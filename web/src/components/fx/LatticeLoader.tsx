/** 紧凑 3×3 纯 CSS GPU 呼吸加载指示器。 */
export default function LatticeLoader({ className = '' }: { className?: string }) {
  const delays = [0, 70, 140, 70, 140, 210, 140, 210, 280];
  return (
    <span
      aria-hidden="true"
      className={`inline-grid h-4 w-4 shrink-0 grid-cols-3 gap-0.5 ${className}`}
    >
      {delays.map((delay, idx) => (
        <span
          key={idx}
          style={{ animationDelay: `${delay}ms` }}
          className="dv-lattice-dot rounded-full bg-accent"
        />
      ))}
    </span>
  );
}

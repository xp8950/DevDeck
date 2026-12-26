/**
 * Adapted from React Bits — Folder
 * Source: https://reactbits.dev/components/folder
 * Tactile mini folder illustration that gently opens on hover for empty directories.
 */
import { useFxLevel } from './useFxLevel';

export default function FolderIcon({ className = '' }: { className?: string }) {
  const { enabled } = useFxLevel();
  return (
    <div
      className={`group/folder relative flex h-11 w-14 items-end justify-center select-none ${className}`}
      aria-hidden="true"
    >
      {/* Back tab */}
      <div className="absolute bottom-0 left-0 right-0 h-9 rounded-md border border-accent-border bg-accent-soft">
        <div className="absolute -top-2 left-1.5 h-2.5 w-5 rounded-t-sm border-x border-t border-accent-border bg-accent-soft" />
      </div>
      {/* Inner sheet */}
      <div
        className={`absolute bottom-1.5 left-2 right-2 h-7 rounded-sm border border-line bg-surface shadow-xs ${
          enabled
            ? 'transition-transform duration-300 ease-[var(--ease-spring)] group-hover/folder:-translate-y-2.5'
            : ''
        }`}
      />
      {/* Front flap */}
      <div
        style={{ transformOrigin: 'bottom center' }}
        className={`relative z-10 h-7 w-full rounded-md border border-accent-border bg-accent/15 backdrop-blur-[1px] shadow-xs ${
          enabled
            ? 'transition-transform duration-300 ease-[var(--ease-out)] group-hover/folder:[transform:perspective(180px)_rotateX(-24deg)]'
            : ''
        }`}
      />
    </div>
  );
}

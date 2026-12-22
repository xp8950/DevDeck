import { useId } from 'react';

interface Props {
  size?: number;
  className?: string;
  decorative?: boolean;
}

/** DevDeck 发光层叠 D 形玻璃徽标（亮蔚蓝/天蓝与白色）。 */
export default function DevDeckLogo({ size = 34, className = '', decorative = false }: Props) {
  const uid = useId().replace(/:/g, '');
  const bgId = `dv-bg-${uid}`;
  const sheenId = `dv-sheen-${uid}`;
  const frontId = `dv-front-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 128 128"
      fill="none"
      className={className}
      aria-hidden={decorative || undefined}
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : 'DevDeck'}
    >
      <defs>
        <linearGradient id={bgId} x1="10" y1="8" x2="118" y2="120" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1D63FF" />
          <stop offset="55%" stopColor="#2563EB" />
          <stop offset="100%" stopColor="#38BDF8" />
        </linearGradient>
        <radialGradient id={sheenId} cx="28%" cy="18%" r="72%">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.34" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={frontId} x1="26" y1="30" x2="90" y2="98" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#E0F2FE" />
        </linearGradient>
      </defs>
      <rect x="6" y="6" width="116" height="116" rx="28" fill={`url(#${bgId})`} />
      <rect x="6" y="6" width="116" height="116" rx="28" fill={`url(#${sheenId})`} />
      <rect x="7" y="7" width="114" height="114" rx="27" stroke="#FFFFFF" strokeOpacity="0.36" strokeWidth="2" />
      {/* 后层磨砂玻璃底座轮廓 */}
      <path
        d="M38 22H68C86.778 22 102 37.222 102 56C102 74.778 86.778 90 68 90H38C35.791 90 34 88.209 34 86V26C34 23.791 35.791 22 38 22Z"
        fill="#FFFFFF"
        fillOpacity="0.36"
      />
      {/* 前层纯白立体 D 形主体（镂空蔚蓝内芯） */}
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M31 32H61C79.778 32 95 47.222 95 66C95 84.778 79.778 100 61 100H31C27.686 100 25 97.314 25 94V38C25 34.686 27.686 32 31 32ZM46 50V82H62C70.837 82 78 74.837 78 66C78 57.163 70.837 50 62 50H46Z"
        fill={`url(#${frontId})`}
      />
    </svg>
  );
}

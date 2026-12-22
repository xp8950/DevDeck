interface Props {
  checked: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
  disabled?: boolean;
}

/** 借鉴 React Bits SquishSwitch：拨动与按压时带轻微弹性拉伸，零布局抖动。 */
export default function ToggleSwitch({ checked, onChange, ariaLabel, disabled = false }: Props) {
  return (
    <button
      type="button"
      role="switch"
      disabled={disabled}
      aria-checked={checked}
      aria-label={ariaLabel}
      onClick={() => onChange(!checked)}
      className={`group relative h-5 w-9 shrink-0 rounded-full transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#2563EB] focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-50 ${
        checked ? 'bg-[#2563EB]' : 'bg-slate-300'
      }`}
    >
      <span
        aria-hidden="true"
        className={`absolute left-0 top-0.5 h-4 w-4 rounded-full bg-white shadow transition-transform duration-200 ease-[cubic-bezier(0.34,1.35,0.64,1)] motion-reduce:transition-none ${
          checked
            ? 'translate-x-[18px] group-active:scale-x-125 group-active:scale-y-90'
            : 'translate-x-0.5 group-active:scale-x-125 group-active:scale-y-90'
        }`}
      />
    </button>
  );
}

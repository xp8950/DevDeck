import { RefreshCw } from 'lucide-react';

interface Props {
  loading: boolean;
  disabled?: boolean;
  label: string;
  onClick: () => void;
}

export default function RefreshIconButton({ loading, disabled = false, label, onClick }: Props) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-label={label}
      title={label}
      onClick={onClick}
      className="dv-btn-secondary h-8 w-8 px-0"
    >
      <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
    </button>
  );
}

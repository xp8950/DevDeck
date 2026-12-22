import { Plus, Sparkles } from 'lucide-react';
import claudeIcon from '../assets/providers/claude.svg';
import deepseekIcon from '../assets/providers/deepseek.svg';
import doubaoIcon from '../assets/providers/doubao.svg';
import geminiIcon from '../assets/providers/gemini.svg';
import kimiIcon from '../assets/providers/kimi.svg';
import minimaxIcon from '../assets/providers/minimax.svg';
import openaiIcon from '../assets/providers/openai.svg';
import openrouterIcon from '../assets/providers/openrouter.svg';
import qwenIcon from '../assets/providers/qwen.svg';
import zhipuIcon from '../assets/providers/zhipu.svg';

interface Props {
  presetKey: string;
  size?: 'sm' | 'md';
}

const ICON_MAP: Record<string, { src: string; surface: string }> = {
  openai: { src: openaiIcon, surface: 'bg-white ring-1 ring-inset ring-[#DCE5F2]' },
  claude: { src: claudeIcon, surface: 'bg-white ring-1 ring-inset ring-[#DCE5F2]' },
  gemini: { src: geminiIcon, surface: 'bg-white ring-1 ring-inset ring-[#DCE5F2]' },
  openrouter: { src: openrouterIcon, surface: 'bg-slate-900' },
  deepseek: { src: deepseekIcon, surface: 'bg-white ring-1 ring-inset ring-[#DCE5F2]' },
  qwen: { src: qwenIcon, surface: 'bg-white ring-1 ring-inset ring-[#DCE5F2]' },
  zhipu: { src: zhipuIcon, surface: 'bg-white ring-1 ring-inset ring-[#DCE5F2]' },
  kimi: { src: kimiIcon, surface: 'bg-slate-900' },
  doubao: { src: doubaoIcon, surface: 'bg-white ring-1 ring-inset ring-[#DCE5F2]' },
  minimax: { src: minimaxIcon, surface: 'bg-white ring-1 ring-inset ring-[#DCE5F2]' },
};

/** 简洁统一的 AI 供应商矢量品牌图标（内嵌自 MIT 开源库 @lobehub/icons-static-svg）。 */
export default function ProviderIcon({ presetKey, size = 'md' }: Props) {
  const box = size === 'sm' ? 'h-6 w-6 rounded-[6px]' : 'h-8 w-8 rounded-[6px]';
  const imgSize = size === 'sm' ? 'h-4 w-4' : 'h-5 w-5';

  if (presetKey === 'custom') {
    return (
      <span
        aria-hidden="true"
        className={`inline-flex shrink-0 items-center justify-center border border-dashed border-blue-300 bg-blue-50/70 text-[#2563EB] ${box}`}
      >
        <Plus className={size === 'sm' ? 'h-3.5 w-3.5' : 'h-4 w-4'} />
      </span>
    );
  }
  const entry = ICON_MAP[presetKey];
  if (!entry) {
    return (
      <span
        aria-hidden="true"
        className={`inline-flex shrink-0 items-center justify-center bg-blue-50 text-[#2563EB] ring-1 ring-inset ring-blue-200 ${box}`}
      >
        <Sparkles className={size === 'sm' ? 'h-3 w-3' : 'h-3.5 w-3.5'} />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 select-none items-center justify-center ${entry.surface} ${box}`}
    >
      <img src={entry.src} alt="" draggable={false} className={`${imgSize} object-contain`} />
    </span>
  );
}

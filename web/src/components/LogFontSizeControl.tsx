import { LOG_FONT_SIZES } from '../hooks/useLogFontSize';
import type { LogFontSize } from '../types';
import WakeSlider from './fx/WakeSlider';

interface Props {
  value: LogFontSize;
  onChange: (next: LogFontSize) => void;
}

/** 紧凑型日志字号 Wake Slider 控件（12 / 13 / 14px，支持拖拽尾浪与键盘微调）。 */
export default function LogFontSizeControl({ value, onChange }: Props) {
  return (
    <WakeSlider<LogFontSize>
      options={LOG_FONT_SIZES}
      value={value}
      onChange={onChange}
      ariaLabel="调整日志字号"
      barCount={7}
      unit="px"
    />
  );
}

import { useEffect, useState, type RefObject } from 'react';
import { useFxLevel } from './useFxLevel';

interface Props {
  /** 被观测的滚动容器 ref */
  scrollRef: RefObject<HTMLElement | null>;
  /** 显示边缘方向 */
  position?: 'top' | 'bottom' | 'both';
  /** 渐进模糊高度（px，默认 28） */
  size?: number;
  /** 模糊强度乘数（默认 1） */
  strength?: number;
  /** 边缘底色变量（默认 var(--bg) 或传入 var(--surface)） */
  fadeColor?: string;
  className?: string;
}

const LAYERS = [
  { blur: 1, start: 0, end: 42 },
  { blur: 2.5, start: 18, end: 64 },
  { blur: 5, start: 38, end: 82 },
  { blur: 8, start: 58, end: 100 },
];

/**
 * React Bits Gradual Blur（滚动容器边缘渐进模糊）：
 * - 分层 backdrop-filter blur 掩膜，消除滚动裁切生硬感
 * - 到达顶部/底部边界时自动淡出隐藏（passive scroll + ResizeObserver）
 * - off 模式下仅渲染极轻微纯底色过渡，无模糊开销
 */
export default function GradualBlur({
  scrollRef,
  position = 'both',
  size = 28,
  strength = 1,
  fadeColor = 'var(--surface)',
  className = '',
}: Props) {
  const { enabled } = useFxLevel();
  const [edges, setEdges] = useState({ top: false, bottom: false });

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const update = () => {
      const canTop = el.scrollTop > 3;
      const canBottom = el.scrollHeight - el.scrollTop - el.clientHeight > 3;
      setEdges((prev) =>
        prev.top === canTop && prev.bottom === canBottom ? prev : { top: canTop, bottom: canBottom },
      );
    };

    update();
    el.addEventListener('scroll', update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    if (el.firstElementChild) {
      ro.observe(el.firstElementChild);
    }
    return () => {
      el.removeEventListener('scroll', update);
      ro.disconnect();
    };
  }, [scrollRef]);

  const showTop = (position === 'top' || position === 'both') && edges.top;
  const showBottom = (position === 'bottom' || position === 'both') && edges.bottom;

  const renderEdge = (edge: 'top' | 'bottom', visible: boolean) => {
    const dir = edge === 'top' ? 'to top' : 'to bottom';
    return (
      <div
        key={edge}
        aria-hidden="true"
        className={`pointer-events-none absolute inset-x-0 z-10 transition-opacity duration-200 ${
          edge === 'top' ? 'top-0' : 'bottom-0'
        } ${visible ? 'opacity-100' : 'opacity-0'} ${className}`}
        style={{ height: `${size}px` }}
      >
        {enabled &&
          LAYERS.map((layer, idx) => {
            const mask = `linear-gradient(${dir}, transparent ${layer.start}%, #000 ${layer.end}%)`;
            return (
              <div
                key={idx}
                className="absolute inset-0"
                style={{
                  backdropFilter: `blur(${(layer.blur * strength).toFixed(1)}px)`,
                  WebkitBackdropFilter: `blur(${(layer.blur * strength).toFixed(1)}px)`,
                  maskImage: mask,
                  WebkitMaskImage: mask,
                }}
              />
            );
          })}
        <div
          className="absolute inset-0"
          style={{
            background: `linear-gradient(${dir}, transparent 0%, ${fadeColor} 100%)`,
            opacity: enabled ? 0.55 : 0.72,
          }}
        />
      </div>
    );
  };

  return (
    <>
      {(position === 'top' || position === 'both') && renderEdge('top', showTop)}
      {(position === 'bottom' || position === 'both') && renderEdge('bottom', showBottom)}
    </>
  );
}

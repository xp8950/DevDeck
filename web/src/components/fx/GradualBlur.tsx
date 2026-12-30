import { useEffect, useState, type RefObject } from 'react';
import { useFxLevel } from './useFxLevel';

interface Props {
  /** 被观测的滚动容器引用 */
  scrollRef: RefObject<HTMLElement | null>;
  /** 显示边缘方向 */
  position?: 'top' | 'bottom' | 'both';
  /** 渐进模糊高度（像素，默认 28） */
  size?: number;
  /** 模糊强度乘数（默认 1） */
  strength?: number;
  /** 边缘底色变量（默认 var(--surface)） */
  fadeColor?: string;
  className?: string;
}

/** 灵动档精简双层毛玻璃配置，兼顾层次感与合成器纹理开销。 */
const VIVID_BLUR_LAYERS = [
  { blur: 2.5, start: 0, end: 58 },
  { blur: 7, start: 42, end: 100 },
];

/** 滚动容器边缘渐进模糊掩膜：克制档采用轻量渐变遮罩，隐藏边缘自动释放合成器表面。 */
export default function GradualBlur({
  scrollRef,
  position = 'both',
  size = 28,
  strength = 1,
  fadeColor = 'var(--surface)',
  className = '',
}: Props) {
  const { enabled, isVivid } = useFxLevel();
  const [edges, setEdges] = useState({ top: false, bottom: false });

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    let rafId = 0;
    const update = () => {
      const canTop = el.scrollTop > 3;
      const canBottom = el.scrollHeight - el.scrollTop - el.clientHeight > 3;
      setEdges((prev) =>
        prev.top === canTop && prev.bottom === canBottom ? prev : { top: canTop, bottom: canBottom },
      );
    };

    const scheduleUpdate = () => {
      if (rafId !== 0) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        update();
      });
    };

    update();
    el.addEventListener('scroll', scheduleUpdate, { passive: true });

    const ro = new ResizeObserver(scheduleUpdate);
    ro.observe(el);

    let observedChild: Element | null = el.firstElementChild;
    if (observedChild) {
      ro.observe(observedChild);
    }

    // 动态跟踪当前首子节点，防止列表内容替换后观察器钉死已卸载的旧占位节点
    const mo = new MutationObserver(() => {
      const nextChild = el.firstElementChild;
      if (nextChild !== observedChild) {
        if (observedChild) {
          ro.unobserve(observedChild);
        }
        observedChild = nextChild;
        if (observedChild) {
          ro.observe(observedChild);
        }
      }
      scheduleUpdate();
    });
    mo.observe(el, { childList: true });

    return () => {
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
      }
      el.removeEventListener('scroll', scheduleUpdate);
      mo.disconnect();
      ro.disconnect();
    };
  }, [scrollRef]);

  const showTop = (position === 'top' || position === 'both') && edges.top;
  const showBottom = (position === 'bottom' || position === 'both') && edges.bottom;

  const renderEdge = (edge: 'top' | 'bottom', visible: boolean) => {
    const dir = edge === 'top' ? 'to top' : 'to bottom';
    const useBackdropBlur = enabled && isVivid && visible;

    return (
      <div
        key={edge}
        hidden={!visible}
        aria-hidden="true"
        className={`pointer-events-none absolute inset-x-0 z-10 transition-opacity duration-200 ${
          edge === 'top' ? 'top-0' : 'bottom-0'
        } ${visible ? 'opacity-100' : 'opacity-0'} ${className}`}
        style={{ height: `${size}px` }}
      >
        {useBackdropBlur &&
          VIVID_BLUR_LAYERS.map((layer, idx) => {
            const mask = `linear-gradient(${dir}, transparent ${layer.start}%, #000 ${layer.end}%)`;
            const blurCss = `blur(${(layer.blur * strength).toFixed(1)}px)`;
            return (
              <div
                key={idx}
                className="absolute inset-0"
                style={{
                  backdropFilter: blurCss,
                  WebkitBackdropFilter: blurCss,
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
            opacity: useBackdropBlur ? 0.55 : enabled ? 0.82 : 0.72,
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

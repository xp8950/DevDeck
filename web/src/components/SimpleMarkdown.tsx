import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, Copy } from 'lucide-react';
import { copyToClipboard } from '../utils';

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copyState, setCopyState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const timerRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    const ok = await copyToClipboard(code);
    setCopyState(ok ? 'ok' : 'fail');
    if (timerRef.current) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopyState('idle'), ok ? 1200 : 1800);
  };

  return (
    <div className="group relative my-2 overflow-hidden rounded-md border border-line bg-bg">
      {(lang || code) && (
        <div className="flex items-center justify-between border-b border-line bg-sunken px-2.5 py-1 text-xs text-fg-3">
          <span className="font-mono-code">{lang || 'text'}</span>
          <button
            type="button"
            title="复制代码"
            onClick={() => void handleCopy()}
            className={`inline-flex h-6 items-center gap-1 rounded-sm px-2 text-xs font-medium transition ${
              copyState === 'ok'
                ? 'bg-success-soft text-success-fg'
                : copyState === 'fail'
                  ? 'bg-danger-soft text-danger-fg'
                  : 'text-fg-2 hover:bg-surface hover:text-accent-fg'
            }`}
          >
            {copyState === 'ok' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            {copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制'}
          </button>
        </div>
      )}
      <pre className="font-mono-code overflow-x-auto p-3 text-xs leading-relaxed text-fg">
        {code}
      </pre>
    </div>
  );
}

function renderInline(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  // 避免把乘号/通配符（如 a * b、2*3*4、foo*bar*baz）误解析为斜体。
  const re = /(`[^`]+`|\*\*[^*\n]+\*\*|(?<![\w*])\*(?=\S)[^*\n]+(?<=\S)\*(?![\w*]))/g;
  let last = 0;
  let key = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      parts.push(text.slice(last, m.index));
    }
    const tok = m[0];
    if (tok.startsWith('`') && tok.endsWith('`')) {
      parts.push(
        <code key={key++} className="font-mono-code rounded bg-sunken px-1 py-0.5 text-xs text-accent-fg">
          {tok.slice(1, -1)}
        </code>,
      );
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      parts.push(
        <strong key={key++} className="font-semibold text-fg">
          {renderInline(tok.slice(2, -2))}
        </strong>,
      );
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      parts.push(
        <em key={key++} className="italic text-fg-3">
          {renderInline(tok.slice(1, -1))}
        </em>,
      );
    }
    last = m.index + tok.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/** 轻量级无 XSS Markdown 子集渲染器（支持标题、引用、分隔线、嵌套强调与带复制按钮的代码块）。 */
export default function SimpleMarkdown({ content }: { content: string }) {
  const lines = content.split(/\r?\n/);
  const nodes: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      i++;
      const codeText = codeLines.join('\n');
      nodes.push(<CodeBlock key={key++} lang={lang} code={codeText} />);
      continue;
    }

    if (!trimmed) {
      i++;
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      nodes.push(<hr key={key++} className="my-3 border-line" />);
      i++;
      continue;
    }

    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = heading[1].length;
      const cls =
        level <= 2
          ? 'mt-3.5 mb-1.5 text-sm font-semibold text-fg first:mt-0'
          : 'mt-2.5 mb-1 text-xs font-semibold text-fg first:mt-0';
      nodes.push(
        <h4 key={key++} className={cls}>
          {renderInline(heading[2])}
        </h4>,
      );
      i++;
      continue;
    }

    if (trimmed.startsWith('>')) {
      const qLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      nodes.push(
        <blockquote
          key={key++}
          className="my-2 border-l-2 border-accent-border bg-bg px-3 py-1.5 text-xs leading-6 text-fg-2"
        >
          {qLines.map((ql, idx) => (
            <p key={idx}>{renderInline(ql)}</p>
          ))}
        </blockquote>,
      );
      continue;
    }

    const orderedMatch = trimmed.match(/^(\d+)\.\s+/);
    if (orderedMatch || /^[-*]\s+/.test(trimmed)) {
      const items: string[] = [];
      const ordered = Boolean(orderedMatch);
      const startNum = orderedMatch ? Number(orderedMatch[1]) : 1;
      const itemRe = ordered ? /^\d+\.\s+/ : /^[-*]\s+/;
      while (i < lines.length && itemRe.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(itemRe, ''));
        i++;
      }
      if (ordered) {
        nodes.push(
          <ol key={key++} start={startNum} className="my-1.5 list-decimal space-y-1 pl-5 text-xs leading-6 text-fg-2">
            {items.map((it, idx) => (
              <li key={idx}>{renderInline(it)}</li>
            ))}
          </ol>,
        );
      } else {
        nodes.push(
          <ul key={key++} className="my-1.5 list-disc space-y-1 pl-5 text-xs leading-6 text-fg-2">
            {items.map((it, idx) => (
              <li key={idx}>{renderInline(it)}</li>
            ))}
          </ul>,
        );
      }
      continue;
    }

    nodes.push(
      <p key={key++} className="my-1.5 text-xs leading-6 text-fg-2">
        {renderInline(trimmed)}
      </p>,
    );
    i++;
  }

  return <div className="min-w-0 break-words">{nodes}</div>;
}

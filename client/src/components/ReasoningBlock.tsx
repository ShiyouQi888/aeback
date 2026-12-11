import { useEffect, useRef, useState } from 'react';
import { useT } from '../i18n';

interface ReasoningBlockProps {
  reasoning: string;
  isStreaming: boolean;
}

/**
 * Qwen3 思考过程折叠块（紫色左边条，与整体设计语言一致）。
 * 流式期间展开并跟随滚动，生成结束后自动收起，之后可手动点开回看。
 */
export function ReasoningBlock({ reasoning, isStreaming }: ReasoningBlockProps) {
  const t = useT();
  const [open, setOpen] = useState(isStreaming);
  const bodyRef = useRef<HTMLDivElement>(null);

  // 生成结束自动折叠
  useEffect(() => {
    if (!isStreaming) setOpen(false);
  }, [isStreaming]);

  // 流式期间跟随滚动到底部
  useEffect(() => {
    if (isStreaming && open && bodyRef.current) {
      bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    }
  }, [reasoning, isStreaming, open]);

  if (!reasoning) return null;

  return (
    <div className={`reasoning ${isStreaming ? 'streaming' : ''}`}>
      <button className="reasoning-head" onClick={() => setOpen((v) => !v)}>
        <span className={`caret ${open ? 'open' : ''}`} />
        <span className="rlabel">{isStreaming ? t('reason.thinking') : t('reason.title')}</span>
        <span className="meta">{t('reason.chars', { count: reasoning.length })}</span>
      </button>
      {open && (
        <div className="rtext" ref={bodyRef}>
          {reasoning}
          {isStreaming && <span className="caret-blink" />}
        </div>
      )}
    </div>
  );
}

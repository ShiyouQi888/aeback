import { useState } from 'react';
import { parseMarkdown, type Block, type Inline } from '../lib/markdown';
import { openExternal } from '../lib/openExternal';
import { useT } from '../i18n';

/** 行内元素渲染：全部走 React 元素，不用 dangerouslySetInnerHTML */
function Inlines({ items }: { items: Inline[] }) {
  return (
    <>
      {items.map((item, i) => {
        switch (item.type) {
          case 'text':
            return <span key={i}>{item.text}</span>;
          case 'code':
            return <code key={i}>{item.text}</code>;
          case 'strong':
            return <strong key={i}>{item.text}</strong>;
          case 'em':
            return <em key={i}>{item.text}</em>;
          case 'link':
            return (
              <a
                key={i}
                href={item.href}
                target="_blank"
                rel="noreferrer noopener"
                onClick={(e) => {
                  // Tauri webview 不认 target=_blank，统一走系统浏览器
                  e.preventDefault();
                  openExternal(item.href);
                }}
              >
                {item.text}
              </a>
            );
          default:
            return null;
        }
      })}
    </>
  );
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    await navigator.clipboard.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="code-block">
      <div className="code-head">
        <span>{lang || t('md.defaultLang')}</span>
        <button className="msg-tool copy" onClick={copy}>
          {copied ? t('md.copied') : t('md.copy')}
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

function BlockView({ block }: { block: Block }) {
  switch (block.type) {
    case 'paragraph':
      return (
        <p>
          <Inlines items={block.inlines} />
        </p>
      );
    case 'heading': {
      const level = block.level;
      const Tag = (level === 1 ? 'h1' : level === 2 ? 'h2' : 'h3') as 'h1' | 'h2' | 'h3';
      return (
        <Tag>
          <Inlines items={block.inlines} />
        </Tag>
      );
    }
    case 'code':
      return <CodeBlock lang={block.lang} code={block.code} />;
    case 'list': {
      const items = block.items.map((inlines, i) => (
        <li key={i}>
          <Inlines items={inlines} />
        </li>
      ));
      return block.ordered ? <ol>{items}</ol> : <ul>{items}</ul>;
    }
    case 'quote':
      return (
        <blockquote>
          <Inlines items={block.inlines} />
        </blockquote>
      );
    case 'hr':
      return <hr />;
    default:
      return null;
  }
}

/** 模型输出的 Markdown 渲染（安全：只产出 React 元素） */
export function MarkdownView({ source }: { source: string }) {
  const blocks = parseMarkdown(source);
  if (blocks.length === 0) return null;
  return (
    <div className="md">
      {blocks.map((block, i) => (
        <BlockView key={i} block={block} />
      ))}
    </div>
  );
}

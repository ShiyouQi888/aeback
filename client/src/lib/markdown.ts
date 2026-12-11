/**
 * 零依赖 Markdown 解析器：把模型输出解析成纯数据结构，交给 React 渲染成元素。
 *
 * 安全性：解析结果里只有数据，没有任何 HTML 字符串，UI 不需要（也不应该）使用
 * dangerouslySetInnerHTML；`<script>`、`<img onerror=...>` 之类的内容只会变成普通
 * 文本节点。行内链接只放行 http://、https://、mailto:，其它（javascript:、data:、
 * 相对路径……）整体降级为纯文本 text，不会产生可点击的 href。
 *
 * 块级语法：围栏代码块（含未闭合）、#/##/### 标题、无序/有序列表、引用、水平线、
 * 段落（软换行合并为一个空格）。
 * 行内语法（按优先级）：行内代码、加粗（星号/下划线双写）、斜体（星号/下划线单写）、
 * [text](url) 链接。
 */

export type Inline =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'strong'; text: string }
  | { type: 'em'; text: string }
  | { type: 'link'; text: string; href: string };

export type Block =
  | { type: 'paragraph'; inlines: Inline[] }
  | { type: 'heading'; level: 1 | 2 | 3; inlines: Inline[] }
  | { type: 'code'; lang: string; code: string }
  | { type: 'list'; ordered: boolean; items: Inline[][] }
  | { type: 'quote'; inlines: Inline[] }
  | { type: 'hr' };

/** 行内链接允许的协议前缀（大小写不敏感） */
const SAFE_HREF_PREFIXES = ['http://', 'https://', 'mailto:'] as const;

const FENCE_OPEN = /^(`{3,})(.*)$/;
const FENCE_CLOSE = /^`{3,}$/;
const HEADING = /^(#{1,3})[ \t]+(.*)$/;
const UNORDERED_ITEM = /^[-*+][ \t]+(.*)$/;
const ORDERED_ITEM = /^\d+\.[ \t]+(.*)$/;
const QUOTE_LINE = /^>[ \t]?(.*)$/;
const HR = /^(?:-{3,}|\*{3,})$/;

interface DelimitedMatch {
  text: string;
  end: number;
}

interface LinkMatch {
  text: string;
  /** 通过安全校验的 href；null 表示需整体降级为纯文本 */
  href: string | null;
  raw: string;
  end: number;
}

export function parseMarkdown(source: string): Block[] {
  if (source.trim() === '') return [];

  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();

    if (trimmed === '') {
      index += 1;
      continue;
    }

    // 1. 围栏代码块：内容原样保留，不解析内联；未闭合时一直延续到文末。
    const fence = FENCE_OPEN.exec(trimmed);
    if (fence) {
      const lang = fence[2].trim().split(/\s+/)[0] ?? '';
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length && !FENCE_CLOSE.test(lines[index].trim())) {
        codeLines.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1; // 跳过闭合围栏
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    // 2. 标题：#### 及更多 # 不匹配，落到普通段落。
    const heading = HEADING.exec(trimmed);
    if (heading) {
      blocks.push({
        type: 'heading',
        level: heading[1].length as 1 | 2 | 3,
        inlines: parseInline(heading[2].trim()),
      });
      index += 1;
      continue;
    }

    // 3. 无序列表：连续的 - / * / + 行合成一个 list。
    if (UNORDERED_ITEM.test(trimmed)) {
      const items: Inline[][] = [];
      while (index < lines.length) {
        const item = UNORDERED_ITEM.exec(lines[index].trim());
        if (!item) break;
        items.push(parseInline(item[1].trim()));
        index += 1;
      }
      blocks.push({ type: 'list', ordered: false, items });
      continue;
    }

    // 4. 有序列表：连续的 "数字. " 行合成一个 list。
    if (ORDERED_ITEM.test(trimmed)) {
      const items: Inline[][] = [];
      while (index < lines.length) {
        const item = ORDERED_ITEM.exec(lines[index].trim());
        if (!item) break;
        items.push(parseInline(item[1].trim()));
        index += 1;
      }
      blocks.push({ type: 'list', ordered: true, items });
      continue;
    }

    // 5. 引用：连续 "> " 行合并成一个 block，行间用空格连接。
    if (trimmed.startsWith('>')) {
      const parts: string[] = [];
      while (index < lines.length) {
        const quote = QUOTE_LINE.exec(lines[index].trim());
        if (!quote) break;
        parts.push(quote[1]);
        index += 1;
      }
      blocks.push({ type: 'quote', inlines: parseInline(parts.join(' ').trim()) });
      continue;
    }

    // 6. 水平线：独占一行的 --- 或 ***。
    if (HR.test(trimmed)) {
      blocks.push({ type: 'hr' });
      index += 1;
      continue;
    }

    // 7. 段落：连续非空、非块起始行合并（软换行用空格连接，不插 <br>）。
    const parts: string[] = [trimmed];
    index += 1;
    while (index < lines.length) {
      const current = lines[index].trim();
      if (current === '' || isBlockStart(current)) break;
      parts.push(current);
      index += 1;
    }
    blocks.push({ type: 'paragraph', inlines: parseInline(parts.join(' ')) });
  }

  return blocks;
}

/** 该行（已 trim）是否开启一个新块，用于结束段落收集。 */
function isBlockStart(trimmed: string): boolean {
  return (
    FENCE_OPEN.test(trimmed) ||
    HEADING.test(trimmed) ||
    UNORDERED_ITEM.test(trimmed) ||
    ORDERED_ITEM.test(trimmed) ||
    QUOTE_LINE.test(trimmed) ||
    HR.test(trimmed)
  );
}

function isWordChar(char: string): boolean {
  return /[A-Za-z0-9_]/.test(char);
}

/**
 * 行内解析：从左到右扫描，每一步按 行内代码 → 链接 → 加粗 → 斜体 的顺序尝试匹配；
 * 匹配不到就把当前字符当普通文本，保证任何输入都不抛异常、不丢字符。
 */
function parseInline(input: string): Inline[] {
  const inlines: Inline[] = [];
  let buffer = '';
  let index = 0;

  const flush = (): void => {
    if (buffer !== '') {
      inlines.push({ type: 'text', text: buffer });
      buffer = '';
    }
  };
  const push = (inline: Inline): void => {
    flush();
    inlines.push(inline);
  };
  const addText = (text: string): void => {
    buffer += text;
  };

  while (index < input.length) {
    const char = input[index];

    // 1) 行内代码优先级最高：code 里的 * / _ / [ 都不能再当标记解析。
    if (char === '`') {
      const end = input.indexOf('`', index + 1);
      if (end > index + 1) {
        push({ type: 'code', text: input.slice(index + 1, end) });
        index = end + 1;
        continue;
      }
      addText(char);
      index += 1;
      continue;
    }

    // 2) 链接：[text](url)，url 必须通过协议白名单，否则整体降级为 text。
    if (char === '[') {
      const link = matchLink(input, index);
      if (link !== null) {
        if (link.href !== null) {
          push({ type: 'link', text: link.text, href: link.href });
        } else {
          addText(link.raw);
        }
        index = link.end;
        continue;
      }
      addText(char);
      index += 1;
      continue;
    }

    // 3) 加粗：**text** / __text__
    if ((char === '*' || char === '_') && input.charAt(index + 1) === char) {
      const strong = matchStrong(input, index, char);
      if (strong !== null) {
        push({ type: 'strong', text: strong.text });
        index = strong.end;
        continue;
      }
    }

    // 4) 斜体：*text* / _text_
    if (char === '*' || char === '_') {
      const em = matchEm(input, index, char);
      if (em !== null) {
        push({ type: 'em', text: em.text });
        index = em.end;
        continue;
      }
    }

    addText(char);
    index += 1;
  }

  flush();
  return inlines;
}

function matchStrong(input: string, index: number, marker: string): DelimitedMatch | null {
  // __x__ 不参与单词内部（如 snake__case__name），避免把标识符吃掉。
  if (marker === '_' && isWordChar(input.charAt(index - 1))) return null;

  const contentStart = index + 2;
  const first = input.charAt(contentStart);
  if (first === '' || first === marker || /\s/.test(first)) return null;

  let close = input.indexOf(marker, contentStart + 1);
  while (close !== -1) {
    const prev = input.charAt(close - 1);
    const after = input.charAt(close + 2);
    const closesIntraword = marker === '_' && isWordChar(after);
    if (!/\s/.test(prev) && !closesIntraword) {
      return { text: input.slice(contentStart, close), end: close + 2 };
    }
    close = input.indexOf(marker, close + 1);
  }
  return null;
}

function matchEm(input: string, index: number, marker: string): DelimitedMatch | null {
  // _x_ 同样不参与单词内部（snake_case 保持原样）。
  if (marker === '_' && isWordChar(input.charAt(index - 1))) return null;

  const contentStart = index + 1;
  const first = input.charAt(contentStart);
  if (first === '' || first === marker || /\s/.test(first)) return null;

  let close = input.indexOf(marker, contentStart + 1);
  while (close !== -1) {
    const prev = input.charAt(close - 1);
    const after = input.charAt(close + 1);
    const closesIntraword = marker === '_' && isWordChar(after);
    if (!/\s/.test(prev) && !closesIntraword) {
      return { text: input.slice(contentStart, close), end: close + 1 };
    }
    close = input.indexOf(marker, close + 1);
  }
  return null;
}

function matchLink(input: string, index: number): LinkMatch | null {
  const labelEnd = findClosingBracket(input, index);
  if (labelEnd === -1 || input.charAt(labelEnd + 1) !== '(') return null;

  let depth = 1;
  let cursor = labelEnd + 2;
  let urlEnd = -1;
  while (cursor < input.length) {
    const char = input[cursor];
    if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth === 0) {
        urlEnd = cursor;
        break;
      }
    }
    cursor += 1;
  }
  if (urlEnd === -1) return null;

  return {
    text: input.slice(index + 1, labelEnd),
    href: sanitizeHref(input.slice(labelEnd + 2, urlEnd)),
    raw: input.slice(index, urlEnd + 1),
    end: urlEnd + 1,
  };
}

function findClosingBracket(input: string, start: number): number {
  let depth = 0;
  for (let i = start; i < input.length; i += 1) {
    if (input[i] === '[') {
      depth += 1;
    } else if (input[i] === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 只放行 http://、https://、mailto:；含空白/控制字符或其它协议一律返回 null。 */
function sanitizeHref(raw: string): string | null {
  const href = raw.trim();
  if (href === '') return null;
  if (/[\u0000-\u0020\u007f]/.test(href)) return null;
  const lower = href.toLowerCase();
  return SAFE_HREF_PREFIXES.some((prefix) => lower.startsWith(prefix)) ? href : null;
}

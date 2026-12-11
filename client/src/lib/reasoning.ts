/**
 * 把不同推理后端的流式增量统一成 { content, reasoning }。
 *
 * - Ollama 的 OpenAI 兼容层：delta.reasoning
 * - llama.cpp server / DeepSeek 风格：delta.reasoning_content
 * - 兜底：思考内容以 <think>…</think> 内联在 content 里（标签可能被分块切断）
 */

export interface RawDelta {
  content?: string | null;
  reasoning?: string | null;
  reasoning_content?: string | null;
}

export interface StreamDelta {
  content: string;
  reasoning: string;
}

const OPEN_TAG = '<think>';
const CLOSE_TAG = '</think>';

/** text 末尾有多少个字符是 tag 的（不完整）前缀 */
function partialTagLength(text: string, tag: string): number {
  const max = Math.min(text.length, tag.length - 1);
  for (let n = max; n > 0; n--) {
    if (text.endsWith(tag.slice(0, n))) return n;
  }
  return 0;
}

export class DeltaParser {
  private inThink = false;
  private pending = '';

  push(delta: RawDelta): StreamDelta {
    const out: StreamDelta = { content: '', reasoning: '' };

    if (delta.reasoning) out.reasoning += delta.reasoning;
    if (delta.reasoning_content) out.reasoning += delta.reasoning_content;

    let text = this.pending + (delta.content ?? '');
    this.pending = '';

    while (text.length > 0) {
      if (this.inThink) {
        const end = text.indexOf(CLOSE_TAG);
        if (end === -1) {
          const hold = partialTagLength(text, CLOSE_TAG);
          const cut = text.length - hold;
          out.reasoning += text.slice(0, cut);
          this.pending = text.slice(cut);
          break;
        }
        out.reasoning += text.slice(0, end);
        text = text.slice(end + CLOSE_TAG.length);
        this.inThink = false;
      } else {
        const start = text.indexOf(OPEN_TAG);
        if (start === -1) {
          const hold = partialTagLength(text, OPEN_TAG);
          const cut = text.length - hold;
          out.content += text.slice(0, cut);
          this.pending = text.slice(cut);
          break;
        }
        out.content += text.slice(0, start);
        text = text.slice(start + OPEN_TAG.length);
        this.inThink = true;
      }
    }

    return out;
  }

  /** 流结束时调用：把因疑似残缺标签而扣留的尾巴按原样放出 */
  flush(): StreamDelta {
    const text = this.pending;
    this.pending = '';
    return this.inThink
      ? { content: '', reasoning: text }
      : { content: text, reasoning: '' };
  }
}

#!/usr/bin/env node
/**
 * markdown.ts 的测试（ESM，node 直接运行）：
 *   1. 用 client 自带的 tsc 把「真实实现」src/lib/markdown.ts 编译到 .tmp-md/
 *   2. 在 Node 里 import 编译产物并跑断言
 *   3. 结束后删除 .tmp-md（失败也会删除）
 *
 * 运行：cd client && node scripts/markdown-test.mjs
 * 零依赖：只用 node 内置模块 + client 已有的 typescript。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const clientDir = path.resolve(scriptsDir, '..');
const tmpDir = path.join(clientDir, '.tmp-md');
const tscBin = path.join(clientDir, 'node_modules', 'typescript', 'bin', 'tsc');

let passed = 0;
const failures = [];

/** 等价于 React 侧会消费的结构构造器，让期望值可读 */
const text = (value) => ({ type: 'text', text: value });
const strong = (value) => ({ type: 'strong', text: value });
const em = (value) => ({ type: 'em', text: value });
const code = (value) => ({ type: 'code', text: value });
const link = (value, href) => ({ type: 'link', text: value, href });
const para = (...inlines) => ({ type: 'paragraph', inlines });
const heading = (level, ...inlines) => ({ type: 'heading', level, inlines });
const codeBlock = (lang, value) => ({ type: 'code', lang, code: value });
const listBlock = (ordered, items) => ({
  type: 'list',
  ordered,
  items: items.map((item) => (Array.isArray(item) ? item : [text(item)])),
});
const quoteBlock = (...inlines) => ({ type: 'quote', inlines });
const hr = () => ({ type: 'hr' });

function assertEqual(actual, expected, label = '值不相等') {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${label}\n  期望: ${e}\n  实际: ${a}`);
}

function assertTrue(condition, message) {
  if (!condition) throw new Error(message);
}

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  ok ${passed} - ${name}`);
  } catch (error) {
    failures.push({ name, error });
    console.log(`  not ok - ${name}`);
    console.log(
      String(error instanceof Error ? error.message : error)
        .split('\n')
        .map((line) => `    ${line}`)
        .join('\n'),
    );
  }
}

/** 递归查找编译产物（不同 tsc 版本对 rootDir 的推断可能不同） */
function findFile(dir, name) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = findFile(full, name);
      if (nested !== null) return nested;
    } else if (entry.name === name) {
      return full;
    }
  }
  return null;
}

function compileParser() {
  if (!existsSync(tscBin)) throw new Error(`找不到 TypeScript 编译器: ${tscBin}`);
  rmSync(tmpDir, { recursive: true, force: true });
  const result = spawnSync(
    process.execPath,
    [
      tscBin,
      path.join('src', 'lib', 'markdown.ts'),
      '--outDir',
      '.tmp-md',
      '--module',
      'esnext',
      '--target',
      'es2022',
      '--strict',
      '--skipLibCheck',
    ],
    { cwd: clientDir, stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`tsc 编译失败（exit ${result.status}）`);
  const output = findFile(tmpDir, 'markdown.js');
  if (output === null) throw new Error('.tmp-md 里没有找到 markdown.js');
  return output;
}

function runTests(parseMarkdown) {
  console.log('\n[markdown.ts]');

  test('1. 纯文本 → paragraph', () => {
    assertEqual(parseMarkdown('hello world'), [para(text('hello world'))]);
  });

  test('2. 连续段落行用空格连接（软换行不插 <br>）', () => {
    assertEqual(parseMarkdown('第一行\n第二行'), [para(text('第一行 第二行'))]);
  });

  test('3. 空行分隔的多个段落', () => {
    assertEqual(parseMarkdown('a\n\nb'), [para(text('a')), para(text('b'))]);
  });

  test('4. 围栏代码块（带 lang）', () => {
    assertEqual(parseMarkdown('```ts\nconst a = 1;\n```'), [codeBlock('ts', 'const a = 1;')]);
  });

  test('5. 围栏代码块（不带 lang → lang 为 ""）', () => {
    assertEqual(parseMarkdown('```\nplain\n```'), [codeBlock('', 'plain')]);
  });

  test('6. 未闭合围栏延续到文末', () => {
    assertEqual(parseMarkdown('```js\nconsole.log(1)'), [codeBlock('js', 'console.log(1)')]);
  });

  test('7. 代码块内容原样保留，不解析内联', () => {
    assertEqual(parseMarkdown('```md\n**x** `y`\n```'), [codeBlock('md', '**x** `y`')]);
  });

  test('8. 行内代码优先级最高：`a**b**c` 里的 ** 不算加粗', () => {
    assertEqual(parseMarkdown('`a**b**c`'), [para(code('a**b**c'))]);
  });

  test('9. 加粗 / 斜体 / 下划线变体', () => {
    assertEqual(parseMarkdown('**bold** and *italic* and __strong__'), [
      para(strong('bold'), text(' and '), em('italic'), text(' and '), strong('strong')),
    ]);
  });

  test('10. 标题 1/2/3，#### 降级为段落', () => {
    assertEqual(parseMarkdown('# One\n## Two\n### Three\n#### Four'), [
      heading(1, text('One')),
      heading(2, text('Two')),
      heading(3, text('Three')),
      para(text('#### Four')),
    ]);
  });

  test('11. 无序列表多行（混合 - * + 合成一个 list）', () => {
    assertEqual(parseMarkdown('- a\n* b\n+ c'), [listBlock(false, ['a', 'b', 'c'])]);
  });

  test('12. 有序列表', () => {
    assertEqual(parseMarkdown('1. one\n2. two\n10. ten'), [listBlock(true, ['one', 'two', 'ten'])]);
  });

  test('13. 引用多行合并为一个 block（行间空格连接）', () => {
    assertEqual(parseMarkdown('> line one\n> line two'), [quoteBlock(text('line one line two'))]);
  });

  test('14. 水平线 --- / ***', () => {
    assertEqual(parseMarkdown('---\n\n***'), [hr(), hr()]);
  });

  test('15. 安全链接：https:// 与 http://', () => {
    assertEqual(parseMarkdown('[x](https://a.com)'), [para(link('x', 'https://a.com'))]);
    assertEqual(parseMarkdown('[y](http://b.com/path)'), [para(link('y', 'http://b.com/path'))]);
  });

  test('16. 安全链接：mailto:，且与上下文文本共存', () => {
    assertEqual(parseMarkdown('see [mail me](mailto:a@b.com) now'), [
      para(text('see '), link('mail me', 'mailto:a@b.com'), text(' now')),
    ]);
  });

  test('17. javascript: 链接必须降级为纯文本，不能有 href', () => {
    const blocks = parseMarkdown('[x](javascript:alert(1))');
    const serialized = JSON.stringify(blocks);
    assertTrue(!serialized.includes('"href"'), `不应出现 href 字段: ${serialized}`);
    assertEqual(blocks, [para(text('[x](javascript:alert(1))'))], '应整体降级为 text');
    console.log(`    ✅ 断言通过: ${serialized}（无 href，危险 URL 已降级为 text）`);
  });

  test('18. data: / 相对路径 / ftp: 等一律降级为纯文本', () => {
    const source = '[a](data:text/html;base64,PHNjcmlwdD4=) [b](/etc/passwd) [c](ftp://x)';
    const blocks = parseMarkdown(source);
    const serialized = JSON.stringify(blocks);
    assertTrue(!serialized.includes('"href"'), `不应出现 href 字段: ${serialized}`);
    assertEqual(blocks, [para(text(source))], '应整体降级为 text');
  });

  test('19. 空输入 / 只有空白 → []', () => {
    assertEqual(parseMarkdown(''), []);
    assertEqual(parseMarkdown('   \n\n\t  \n'), []);
  });

  test('20. 未闭合 ** 不吞内容', () => {
    assertEqual(parseMarkdown('**oops'), [para(text('**oops'))]);
    assertEqual(parseMarkdown('prefix **oops'), [para(text('prefix **oops'))]);
  });

  test('21. HTML 标签/事件属性只作为纯文本返回（XSS 安全的数据结构）', () => {
    const raw = '<script>alert(1)</script> <img src=x onerror=alert(1)>';
    assertEqual(parseMarkdown(raw), [para(text(raw))]);
  });

  test('22. _em_ 生效但 snake_case_name 不被误判', () => {
    assertEqual(parseMarkdown('_em_ and snake_case_name'), [
      para(em('em'), text(' and snake_case_name')),
    ]);
  });

  test('23. 加粗里包行内代码：不抛异常、字符不丢', () => {
    assertEqual(parseMarkdown('**a `b` c**'), [para(strong('a `b` c'))]);
  });

  test('24. 混合场景：标题/段落/列表/引用/hr/代码块/链接', () => {
    const source = [
      '# 标题',
      '',
      '段落 **加粗** 和 [链接](https://a.com)。',
      '',
      '- 项一',
      '- 项二',
      '',
      '> 引用',
      '',
      '---',
      '',
      '```ts',
      'let x = 1;',
      '```',
      '',
      '结束',
    ].join('\n');
    assertEqual(parseMarkdown(source), [
      heading(1, text('标题')),
      para(text('段落 '), strong('加粗'), text(' 和 '), link('链接', 'https://a.com'), text('。')),
      listBlock(false, ['项一', '项二']),
      quoteBlock(text('引用')),
      hr(),
      codeBlock('ts', 'let x = 1;'),
      para(text('结束')),
    ]);
  });

  test('25. 500 组随机畸形输入不抛异常，且只产生合法节点', () => {
    const alphabet = ['*', '_', '`', '[', ']', '(', ')', '#', '-', '>', '+', '1', '.', ' ', 'a', '中', '\n', '!'];
    const blockTypes = new Set(['paragraph', 'heading', 'code', 'list', 'quote', 'hr']);
    const inlineTypes = new Set(['text', 'code', 'strong', 'em', 'link']);
    let seed = 20261211;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const checkInlines = (inlines, label) => {
      for (const inline of inlines) {
        assertTrue(inlineTypes.has(inline.type), `${label}: 未知 inline 类型 ${inline.type}`);
        if (inline.type === 'link') {
          const lower = inline.href.toLowerCase();
          assertTrue(
            ['http://', 'https://', 'mailto:'].some((prefix) => lower.startsWith(prefix)),
            `${label}: 出现非白名单 href ${inline.href}`,
          );
        }
      }
    };
    for (let round = 0; round < 500; round += 1) {
      const length = 1 + Math.floor(random() * 60);
      let source = '';
      for (let i = 0; i < length; i += 1) {
        source += alphabet[Math.floor(random() * alphabet.length)];
      }
      const blocks = parseMarkdown(source);
      assertTrue(Array.isArray(blocks), 'parseMarkdown 必须返回数组');
      for (const block of blocks) {
        assertTrue(blockTypes.has(block.type), `未知 block 类型 ${block.type}`);
        if (block.type === 'paragraph' || block.type === 'quote') checkInlines(block.inlines, block.type);
        if (block.type === 'heading') {
          assertTrue([1, 2, 3].includes(block.level), `非法 heading level ${block.level}`);
          checkInlines(block.inlines, 'heading');
        }
        if (block.type === 'list') {
          assertTrue(typeof block.ordered === 'boolean', 'ordered 必须是 boolean');
          for (const item of block.items) checkInlines(item, 'list item');
        }
        if (block.type === 'code') {
          assertTrue(typeof block.lang === 'string' && typeof block.code === 'string', 'code 字段类型错误');
        }
      }
    }
  });
}

try {
  const output = compileParser();
  const { parseMarkdown } = await import(pathToFileURL(output).href);
  runTests(parseMarkdown);
} catch (error) {
  console.error('测试基础设施失败:', error);
  process.exitCode = 1;
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\n结果: ${passed} 通过, ${failures.length} 失败`);
if (failures.length > 0) {
  console.log('失败用例:');
  for (const { name, error } of failures) {
    console.log(`  - ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.exitCode = 1;
} else {
  console.log('✅ 全部通过');
}

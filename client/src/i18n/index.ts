import { useCallback } from 'react';
import { useUiStore, type Lang } from '../store/ui';

export type { Lang };
export type Dict = Record<string, string>;
export type Vars = Record<string, string | number>;

/**
 * 按区域拆分的词典文件：
 *   src/i18n/zh.<area>.ts  导出 `export const zh: Dict`
 *   src/i18n/en.<area>.ts  导出 `export const en: Dict`
 * 用 import.meta.glob 自动合并，新增语言/区域不需要改这里。
 */
const zhModules = import.meta.glob('./zh.*.ts', { eager: true }) as Record<
  string,
  { zh?: Dict }
>;
const enModules = import.meta.glob('./en.*.ts', { eager: true }) as Record<
  string,
  { en?: Dict }
>;

function mergeModules(modules: Record<string, Record<string, unknown>>, field: Lang): Dict {
  const out: Dict = {};
  for (const mod of Object.values(modules)) {
    const dict = mod?.[field];
    if (dict && typeof dict === 'object') Object.assign(out, dict as Dict);
  }
  return out;
}

const DICTS: Record<Lang, Dict> = {
  zh: mergeModules(zhModules as Record<string, Record<string, unknown>>, 'zh'),
  en: mergeModules(enModules as Record<string, Record<string, unknown>>, 'en'),
};

/** 取词：缺英文回退中文，再缺回退 key 本身 */
export function translate(lang: Lang, key: string, vars?: Vars): string {
  const raw = DICTS[lang][key] ?? DICTS.zh[key] ?? key;
  if (!vars) return raw;
  return raw.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? `{${k}}`));
}

/**
 * 组件里用：const t = useT(); t('nav.chat')
 *
 * 注意：返回的函数**必须**用 useCallback 保持引用稳定。
 * 早期版本直接 return 一个箭头函数，导致任何把 `t` 放进 deps 的
 * useCallback/useEffect 每次渲染都会重跑（Agent 页因此陷入「拉数据 → 渲染 → 再拉数据」
 * 的无限循环，点进去就卡死）。
 */
export function useT() {
  const lang = useUiStore((s) => s.lang);
  return useCallback((key: string, vars?: Vars) => translate(lang, key, vars), [lang]);
}

/** 非组件环境（如 store 内）需要时用 */
export function currentLang(): Lang {
  return useUiStore.getState().lang;
}

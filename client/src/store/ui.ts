import { create } from 'zustand';

export type ThemeMode = 'light' | 'dark' | 'system';
export type Lang = 'zh' | 'en';

const LS_THEME = 'ui-theme';
const LS_LANG = 'ui-lang';

function systemPrefersDark(): boolean {
  return typeof window !== 'undefined' && window.matchMedia
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : true;
}

function resolve(theme: ThemeMode): 'light' | 'dark' {
  return theme === 'system' ? (systemPrefersDark() ? 'dark' : 'light') : theme;
}

function applyTheme(theme: ThemeMode): 'light' | 'dark' {
  const resolved = resolve(theme);
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.style.colorScheme = resolved;
  return resolved;
}

function readTheme(): ThemeMode {
  try {
    // ?theme=light|dark 便于预览与截图
    const fromUrl = new URL(window.location.href).searchParams.get('theme');
    if (fromUrl === 'light' || fromUrl === 'dark') return fromUrl;
    const v = localStorage.getItem(LS_THEME);
    return v === 'light' || v === 'dark' || v === 'system' ? v : 'system';
  } catch {
    return 'system';
  }
}

function readLang(): Lang {
  try {
    const fromUrl = new URL(window.location.href).searchParams.get('lang');
    if (fromUrl === 'zh' || fromUrl === 'en') return fromUrl;
    const v = localStorage.getItem(LS_LANG);
    if (v === 'zh' || v === 'en') return v;
    // 首次启动跟随浏览器语言
    return navigator.language?.toLowerCase().startsWith('zh') ? 'zh' : 'en';
  } catch {
    return 'zh';
  }
}

interface UiState {
  theme: ThemeMode;
  lang: Lang;
  /** 实际生效的主题（system 已解析） */
  resolved: 'light' | 'dark';
  setTheme: (theme: ThemeMode) => void;
  setLang: (lang: Lang) => void;
  /** 在 深色/浅色 之间快速切换 */
  toggleTheme: () => void;
}

const initialTheme = readTheme();
const initialLang = readLang();

export const useUiStore = create<UiState>((set, get) => ({
  theme: initialTheme,
  lang: initialLang,
  resolved: resolve(initialTheme),

  setTheme: (theme) => {
    const resolved = applyTheme(theme);
    set({ theme, resolved });
    try {
      localStorage.setItem(LS_THEME, theme);
    } catch {
      /* ignore */
    }
  },

  setLang: (lang) => {
    set({ lang });
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    try {
      localStorage.setItem(LS_LANG, lang);
    } catch {
      /* ignore */
    }
  },

  toggleTheme: () => {
    const next: ThemeMode = get().resolved === 'dark' ? 'light' : 'dark';
    get().setTheme(next);
  },
}));

/** 应用启动时同步一次（避免首帧用错主题） */
export function initUi() {
  applyTheme(useUiStore.getState().theme);
  document.documentElement.lang = useUiStore.getState().lang === 'zh' ? 'zh-CN' : 'en';

  // 跟随系统时，系统切换要实时生效
  if (typeof window !== 'undefined' && window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => {
      if (useUiStore.getState().theme === 'system') {
        useUiStore.setState({ resolved: applyTheme('system') });
      }
    };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else mq.addListener(onChange);
  }
}

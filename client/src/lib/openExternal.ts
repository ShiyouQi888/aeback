import { inTauri, native } from '../api/tauri';

/**
 * 打开外部链接。
 *
 * Tauri 的 webview 会拦截 window.open / target=_blank（点了没反应），
 * 必须交给系统默认浏览器；浏览器预览时退回 window.open。
 */
export function openExternal(url: string): void {
  if (!url) return;
  if (inTauri) {
    native.openUrl(url).catch((err) => {
      console.error('打开链接失败', err);
    });
    return;
  }
  window.open(url, '_blank', 'noopener');
}

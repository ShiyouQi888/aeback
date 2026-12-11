//! 右栏内嵌浏览器：用 Tauri 的多 webview 在主窗口里挂一个真实浏览器视图。
//!
//! 依赖 `unstable` 特性（`tauri = { features = ["unstable"] }`）。
//! 子 webview 是**原生覆盖层**，绘制在 DOM 之上，所以：
//! - 前端只负责量出「内容区」的矩形并传进来，地址栏等 DOM 控件必须留在覆盖层之外；
//! - 离开智能体页时必须关闭，否则它会浮在别的页面上。

use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Url, WebviewBuilder, WebviewUrl};

const LABEL: &str = "aeback-browser-pane";

/// 把用户输入规范化成 URL：没写协议就补 https://
fn normalize_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("地址为空".into());
    }
    let with_scheme = if trimmed.contains("://") {
        trimmed.to_string()
    } else if trimmed.starts_with("localhost") || trimmed.starts_with("127.0.0.1") {
        format!("http://{trimmed}")
    } else {
        format!("https://{trimmed}")
    };
    let parsed = Url::parse(&with_scheme).map_err(|e| format!("地址无效：{e}"))?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed),
        other => Err(format!("只允许 http/https，收到 {other}")),
    }
}

fn apply_bounds(app: &AppHandle, x: f64, y: f64, w: f64, h: f64) -> Result<(), String> {
    if let Some(wv) = app.get_webview(LABEL) {
        wv.set_position(LogicalPosition::new(x, y))
            .map_err(|e| format!("设置位置失败：{e}"))?;
        wv.set_size(LogicalSize::new(w.max(1.0), h.max(1.0)))
            .map_err(|e| format!("设置尺寸失败：{e}"))?;
    }
    Ok(())
}

/// 打开（或复用）内嵌浏览器，并摆到指定矩形
#[tauri::command]
pub fn browser_show(
    app: AppHandle,
    url: String,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
) -> Result<(), String> {
    let parsed = normalize_url(&url)?;

    if let Some(wv) = app.get_webview(LABEL) {
        apply_bounds(&app, x, y, w, h)?;
        wv.navigate(parsed).map_err(|e| format!("导航失败：{e}"))?;
        let _ = wv.show();
        return Ok(());
    }

    let window = app
        .get_window("main")
        .ok_or_else(|| "找不到主窗口".to_string())?;

    let builder = WebviewBuilder::new(LABEL, WebviewUrl::External(parsed));
    window
        .add_child(
            builder,
            LogicalPosition::new(x, y),
            LogicalSize::new(w.max(1.0), h.max(1.0)),
        )
        .map_err(|e| format!("创建内嵌浏览器失败：{e}"))?;
    Ok(())
}

/// 只更新位置尺寸（窗口缩放 / 分割条拖动时高频调用，不做导航）
#[tauri::command]
pub fn browser_bounds(app: AppHandle, x: f64, y: f64, w: f64, h: f64) -> Result<(), String> {
    apply_bounds(&app, x, y, w, h)
}

/// 导航到新地址
#[tauri::command]
pub fn browser_navigate(app: AppHandle, url: String) -> Result<(), String> {
    let parsed = normalize_url(&url)?;
    let wv = app.get_webview(LABEL).ok_or("内嵌浏览器尚未创建")?;
    wv.navigate(parsed).map_err(|e| format!("导航失败：{e}"))?;
    Ok(())
}

/// 后退 / 前进 / 刷新 / 回到首页
#[tauri::command]
pub fn browser_action(app: AppHandle, action: String) -> Result<(), String> {
    let wv = app.get_webview(LABEL).ok_or("内嵌浏览器尚未创建")?;
    let js = match action.as_str() {
        "back" => "history.back()",
        "forward" => "history.forward()",
        "reload" => "location.reload()",
        other => return Err(format!("未知操作：{other}")),
    };
    wv.eval(js).map_err(|e| format!("执行失败：{e}"))?;
    Ok(())
}


/// 打开内嵌浏览器的 DevTools（release 构建需要 tauri 的 devtools 特性）
#[tauri::command]
pub fn browser_devtools(app: AppHandle) -> Result<(), String> {
    let wv = app.get_webview(LABEL).ok_or("内嵌浏览器尚未创建")?;
    wv.open_devtools();
    Ok(())
}
/// 只隐藏不销毁（例如临时折叠右栏）
#[tauri::command]
pub fn browser_hide(app: AppHandle) -> Result<(), String> {
    if let Some(wv) = app.get_webview(LABEL) {
        wv.hide().map_err(|e| format!("隐藏失败：{e}"))?;
    }
    Ok(())
}

/// 销毁内嵌浏览器：离开智能体页或点关闭时必须调用
#[tauri::command]
pub fn browser_close(app: AppHandle) -> Result<(), String> {
    if let Some(wv) = app.get_webview(LABEL) {
        wv.close().map_err(|e| format!("关闭失败：{e}"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_url_adds_scheme_and_rejects_non_http() {
        assert_eq!(
            normalize_url("example.com").unwrap().as_str(),
            "https://example.com/"
        );
        // Url 解析会把裸主机补成带尾斜杠的形式
        assert_eq!(
            normalize_url("http://127.0.0.1:8088").unwrap().as_str(),
            "http://127.0.0.1:8088/"
        );
        // 本地地址默认走 http
        assert_eq!(
            normalize_url("localhost:5173").unwrap().as_str(),
            "http://localhost:5173/"
        );
        assert!(normalize_url("").is_err());
        assert!(normalize_url("file:///C:/Windows").is_err());
        assert!(normalize_url("javascript:alert(1)").is_err());
    }
}

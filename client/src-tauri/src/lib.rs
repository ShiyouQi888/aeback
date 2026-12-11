use std::env;
use std::fs;
use std::net::{TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};

mod agent;
mod browser;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// 不弹黑窗口
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 只管理由本应用启动的子进程，不误杀外部实例
static BACKEND_CHILD: Mutex<Option<Child>> = Mutex::new(None);
static GATEWAY_CHILD: Mutex<Option<Child>> = Mutex::new(None);

/* ============================ 数据结构 ============================ */

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// 项目根目录（含 gateway/ 与 data/）
    pub root: String,
    /// GGUF 文件目录，用于「模型」页展示本地文件
    pub models_dir: String,
    /// Ollama 的模型仓库目录，启动后端时作为 OLLAMA_MODELS
    pub ollama_models_dir: String,
    /// ollama.exe 路径（留空则自动探测）
    pub ollama_path: String,
    /// 网关端口
    pub gateway_port: u16,
    /// 推理后端端口
    pub backend_port: u16,

    /* ---- 内置推理引擎（llama.cpp）---- */
    /// "llama" = 应用自带 llama-server；"ollama" = 外部 Ollama
    pub engine: String,
    /// llama-server.exe 所在目录
    pub engine_dir: String,
    /// 当前加载的 GGUF 绝对路径
    pub model_file: String,
    /// 对外暴露的模型 ID（第三方调用时填这个）
    pub model_alias: String,
    /// 上下文长度
    pub ctx_size: u32,
    /// 并发数（llama-server 的 slot 数）；上下文会平均分给每个 slot
    #[serde(default = "default_parallel")]
    pub parallel: u32,
    /// KV 缓存精度：f16 / q8_0 / q4_0；上下文越长越该用 q8_0 省显存
    #[serde(default = "default_kv_type")]
    pub kv_type: String,
    /// 是否开启 Flash Attention（省显存、通常更快）
    #[serde(default = "default_true")]
    pub flash_attn: bool,
    /// 卸载到 GPU 的层数（-ngl）
    pub gpu_layers: i32,
}

fn default_parallel() -> u32 {
    4
}

fn default_kv_type() -> String {
    "q8_0".to_string()
}

fn default_true() -> bool {
    true
}

impl Default for Settings {
    fn default() -> Self {
        let root = detect_root();
        let models_dir = root.join("models");
        let ollama_models_dir = detect_ollama_models(&root);
        let engine_dir = root.join("engine").join("llama-bin");
        let model_file = first_gguf(&models_dir);
        let model_alias = alias_from_path(&model_file);
        Self {
            root: root.to_string_lossy().to_string(),
            models_dir: models_dir.to_string_lossy().to_string(),
            ollama_models_dir: ollama_models_dir.to_string_lossy().to_string(),
            ollama_path: detect_ollama_path(),
            gateway_port: 8088,
            backend_port: 11434,
            engine: "llama".to_string(),
            engine_dir: engine_dir.to_string_lossy().to_string(),
            model_file,
            model_alias,
            ctx_size: 8192,
            parallel: default_parallel(),
            kv_type: default_kv_type(),
            flash_attn: true,
            gpu_layers: 999,
        }
    }
}

/// 判断是不是量化后缀片段：q4_k_m / iq4_xs / f16 / bf16 …
fn is_quant_segment(seg: &str) -> bool {
    let s = seg.to_ascii_lowercase();
    if matches!(s.as_str(), "f16" | "bf16" | "f32" | "fp16") {
        return true;
    }
    let body = if let Some(rest) = s.strip_prefix("iq") {
        rest
    } else if let Some(rest) = s.strip_prefix('q') {
        rest
    } else {
        return false;
    };
    body.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false)
}

/// 模型文件 → 对外模型 ID：去后缀、去量化标记、全小写
/// 例：Qwen3-14B-Q4_K_M.gguf → qwen3-14b
fn alias_from_path(path: &str) -> String {
    let stem = Path::new(path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("local-model");
    let lower = stem.to_lowercase();
    let kept: Vec<&str> = lower
        .split(['-', '_'])
        .take_while(|seg| !is_quant_segment(seg))
        .collect();
    let trimmed = kept.join("-");
    if trimmed.is_empty() {
        lower
    } else {
        trimmed
    }
}

fn first_gguf(dir: &Path) -> String {
    let Ok(entries) = fs::read_dir(dir) else {
        return String::new();
    };
    let mut best: Option<(u64, PathBuf)> = None;
    for entry in entries.flatten() {
        let p = entry.path();
        let is_gguf = p
            .extension()
            .and_then(|x| x.to_str())
            .map(|x| x.eq_ignore_ascii_case("gguf"))
            .unwrap_or(false);
        if !is_gguf {
            continue;
        }
        let size = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
        if best.as_ref().map(|(s, _)| size > *s).unwrap_or(true) {
            best = Some((size, p));
        }
    }
    best.map(|(_, p)| p.to_string_lossy().to_string())
        .unwrap_or_default()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bootstrap {
    pub settings: Settings,
    /// 自动读取到的管理令牌（data/admin.token）
    pub admin_token: String,
    pub lan_ip: String,
    pub gateway_running: bool,
    pub backend_running: bool,
    pub gateway_managed: bool,
    pub backend_managed: bool,
    /// 网关启动方式：dist / tsx / missing
    pub gateway_mode: String,
    pub gateway_url: String,
    pub upstream_url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ports {
    pub gateway: bool,
    pub backend: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalModel {
    /// 文件名去掉 .gguf
    pub name: String,
    pub file_name: String,
    pub size_gb: f64,
    pub path: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OllamaModel {
    /// 形如 qwen3-14b:latest
    pub name: String,
    pub size_gb: f64,
    /// 该模型在磁盘上的 blobs 目录
    pub digest: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuInfo {
    pub name: String,
    pub memory_total_mb: u64,
    pub memory_used_mb: u64,
    pub utilization: u32,
    pub driver: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineStatus {
    /// llama | ollama
    pub kind: String,
    /// llama-server.exe 是否就位
    pub installed: bool,
    pub exe_path: String,
    pub version: String,
    pub model_file: String,
    pub model_alias: String,
    /// ggml-cuda.dll 是否存在（决定是否真的用上 GPU 后端）
    pub cuda_backend: bool,
    /// 引擎目录占用（GB）
    pub size_gb: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionReport {
    pub ok: bool,
    pub message: String,
}

/* ============================ 路径探测 ============================ */

fn settings_file() -> PathBuf {
    let base = env::var("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|_| env::temp_dir());
    let dir = base.join("lan-llm-client");
    let _ = fs::create_dir_all(&dir);
    dir.join("settings.json")
}

/// 依次尝试：环境变量 → exe 所在目录向上找含 gateway/ 的目录 → 常见位置 → 当前目录
fn detect_root() -> PathBuf {
    if let Ok(p) = env::var("LOCAL_LLM_ROOT") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }

    if let Ok(exe) = env::current_exe() {
        let mut cur = exe.parent().map(Path::to_path_buf);
        for _ in 0..6 {
            match cur {
                Some(dir) => {
                    if dir.join("gateway").is_dir() && dir.join("data").is_dir() {
                        return dir;
                    }
                    cur = dir.parent().map(Path::to_path_buf);
                }
                None => break,
            }
        }
    }

    for candidate in [r"E:\本地AI模型", r"D:\本地AI模型"] {
        let p = PathBuf::from(candidate);
        if p.join("gateway").is_dir() {
            return p;
        }
    }

    env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

/// Ollama 模型仓库：root/models 若是标准 Ollama 结构就用它，否则找常见位置
fn detect_ollama_models(root: &Path) -> PathBuf {
    let candidates = [
        root.join("models"),
        PathBuf::from(r"E:\AI-Models"),
        PathBuf::from(r"D:\AI-Models"),
        PathBuf::from(r"E:\ollama-models"),
    ];
    for c in candidates {
        if c.join("blobs").is_dir() || c.join("manifests").is_dir() {
            return c;
        }
    }
    // 退回用户目录下的默认位置
    if let Ok(home) = env::var("USERPROFILE") {
        let p = PathBuf::from(home).join(".ollama").join("models");
        if p.is_dir() {
            return p;
        }
    }
    root.join("models")
}

fn detect_ollama_path() -> String {
    if let Some(found) = which("ollama.exe") {
        return found;
    }
    if let Ok(local) = env::var("LOCALAPPDATA") {
        let p = PathBuf::from(local)
            .join("Programs")
            .join("Ollama")
            .join("ollama.exe");
        if p.exists() {
            return p.to_string_lossy().to_string();
        }
    }
    "ollama".to_string()
}

fn which(exe: &str) -> Option<String> {
    let path = env::var("PATH").ok()?;
    for dir in env::split_paths(&path) {
        let p = dir.join(exe);
        if p.exists() {
            return Some(p.to_string_lossy().to_string());
        }
    }
    None
}

fn lan_ip() -> String {
    // UDP connect 不实际发包，只让系统选出出口网卡
    match UdpSocket::bind("0.0.0.0:0") {
        Ok(sock) => match sock.connect("223.5.5.5:80") {
            Ok(_) => sock
                .local_addr()
                .map(|a| a.ip().to_string())
                .unwrap_or_else(|_| "127.0.0.1".into()),
            Err(_) => "127.0.0.1".into(),
        },
        Err(_) => "127.0.0.1".into(),
    }
}

/* ============================ 进程工具 ============================ */

fn probe(port: u16) -> bool {
    let addr = format!("127.0.0.1:{}", port);
    match addr.parse() {
        Ok(sip) => TcpStream::connect_timeout(&sip, Duration::from_millis(400)).is_ok(),
        Err(_) => false,
    }
}

fn no_window(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

/// 通过 netstat 找出监听指定端口的进程号
fn pids_on_port(port: u16) -> Vec<u32> {
    let mut out = Vec::new();
    let mut cmd = Command::new("netstat");
    cmd.args(["-ano", "-p", "TCP"]);
    no_window(&mut cmd);
    let Ok(res) = cmd.output() else {
        return out;
    };

    let text = String::from_utf8_lossy(&res.stdout);
    let needle = format!(":{}", port);
    for line in text.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 5 {
            continue;
        }
        if !cols[1].ends_with(&needle) || !cols[3].eq_ignore_ascii_case("LISTENING") {
            continue;
        }
        if let Ok(pid) = cols[4].parse::<u32>() {
            if pid > 0 && !out.contains(&pid) {
                out.push(pid);
            }
        }
    }
    out
}

fn kill_port(port: u16) -> Result<usize, String> {
    let pids = pids_on_port(port);
    let mut killed = 0;
    for pid in pids {
        let mut cmd = Command::new("taskkill");
        cmd.args(["/PID", &pid.to_string(), "/T", "/F"]);
        no_window(&mut cmd);
        if let Ok(res) = cmd.output() {
            if res.status.success() {
                killed += 1;
            }
        }
    }
    Ok(killed)
}

/// 结束 Ollama 桌面版的托盘进程。
/// 它会在后端被杀掉后自动重启一个（不带我们的 OLLAMA_MODELS），
/// 所以「接管后端」必须把它一起关掉，否则会出现两个实例抢 11434。
fn kill_ollama_tray() {
    let mut cmd = Command::new("taskkill");
    cmd.args(["/IM", "ollama app.exe", "/T", "/F"]);
    no_window(&mut cmd);
    let _ = cmd.output();
}

fn is_managed(slot: &Mutex<Option<Child>>) -> bool {
    slot.lock()
        .map(|mut g| {
            g.as_mut()
                .map(|c| c.try_wait().ok().flatten().is_none())
                .unwrap_or(false)
        })
        .unwrap_or(false)
}

fn spawn_child(slot: &Mutex<Option<Child>>, mut cmd: Command) -> Result<u32, String> {
    cmd.stdin(Stdio::null());
    no_window(&mut cmd);
    let child = cmd.spawn().map_err(|e| format!("启动失败: {}", e))?;
    let pid = child.id();
    *slot.lock().map_err(|e| e.to_string())? = Some(child);
    Ok(pid)
}

/// 把子进程的输出写到 data/<name>.log，方便排查模型加载失败
fn redirect_to_log(cmd: &mut Command, root: &str, name: &str) {
    let dir = PathBuf::from(root).join("data");
    let _ = fs::create_dir_all(&dir);
    let path = dir.join(format!("{}.log", name));
    if let Ok(file) = fs::File::create(&path) {
        if let Ok(err) = file.try_clone() {
            cmd.stdout(Stdio::from(file)).stderr(Stdio::from(err));
            return;
        }
    }
    cmd.stdout(Stdio::null()).stderr(Stdio::null());
}

fn stop_child(slot: &Mutex<Option<Child>>) -> bool {
    let Ok(mut guard) = slot.lock() else {
        return false;
    };
    if let Some(mut child) = guard.take() {
        let _ = child.kill();
        let _ = child.wait();
        return true;
    }
    false
}

/* ============================ 命令 ============================ */

#[tauri::command]
fn load_settings() -> Settings {
    match fs::read_to_string(settings_file()) {
        Ok(text) => serde_json::from_str::<Settings>(&text).unwrap_or_default(),
        Err(_) => Settings::default(),
    }
}

#[tauri::command]
fn save_settings(settings: Settings) -> Result<Settings, String> {
    let text = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    fs::write(settings_file(), text).map_err(|e| format!("写入设置失败: {}", e))?;
    Ok(settings)
}

/// 读 data/admin.token —— 「一键自动读取」的实现
#[tauri::command]
fn read_admin_token(root: String) -> Result<String, String> {
    let path = PathBuf::from(root).join("data").join("admin.token");
    if !path.exists() {
        return Err(format!("找不到 {}", path.display()));
    }
    fs::read_to_string(&path)
        .map(|s| s.trim().to_string())
        .map_err(|e| format!("读取令牌失败: {}", e))
}

/// 启动时一次性拿齐所需信息，减少前端往返
#[tauri::command]
fn bootstrap() -> Bootstrap {
    let settings = load_settings();
    let admin_token = read_admin_token(settings.root.clone()).unwrap_or_default();
    let gateway_running = probe(settings.gateway_port);
    let backend_running = probe(settings.backend_port);

    let gateway_dir = PathBuf::from(&settings.root).join("gateway");
    let gateway_mode = if gateway_dir.join("dist").join("index.js").exists() {
        "dist".to_string()
    } else if gateway_dir
        .join("node_modules")
        .join("tsx")
        .join("dist")
        .join("cli.mjs")
        .exists()
    {
        "tsx".to_string()
    } else {
        "missing".to_string()
    };

    Bootstrap {
        gateway_url: format!("http://127.0.0.1:{}", settings.gateway_port),
        upstream_url: format!("http://127.0.0.1:{}", settings.backend_port),
        lan_ip: lan_ip(),
        gateway_managed: is_managed(&GATEWAY_CHILD),
        backend_managed: is_managed(&BACKEND_CHILD),
        gateway_running,
        backend_running,
        gateway_mode,
        admin_token,
        settings,
    }
}

#[tauri::command]
fn probe_ports(settings: Settings) -> Ports {
    Ports {
        gateway: probe(settings.gateway_port),
        backend: probe(settings.backend_port),
    }
}

#[tauri::command]
fn list_local_models(models_dir: String) -> Result<Vec<LocalModel>, String> {
    let dir = PathBuf::from(models_dir);
    if !dir.is_dir() {
        return Ok(vec![]);
    }
    let mut out = Vec::new();
    for entry in fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let Ok(entry) = entry else { continue };
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let is_gguf = p
            .extension()
            .and_then(|x| x.to_str())
            .map(|x| x.eq_ignore_ascii_case("gguf"))
            .unwrap_or(false);
        if !is_gguf {
            continue;
        }
        let Ok(meta) = fs::metadata(&p) else { continue };
        let file_name = p
            .file_name()
            .and_then(|x| x.to_str())
            .unwrap_or("")
            .to_string();
        let name = file_name
            .strip_suffix(".gguf")
            .or_else(|| file_name.strip_suffix(".GGUF"))
            .unwrap_or(&file_name)
            .to_string();
        out.push(LocalModel {
            name,
            size_gb: (meta.len() as f64 / 1024.0 / 1024.0 / 1024.0 * 100.0).round() / 100.0,
            file_name,
            path: p.to_string_lossy().to_string(),
        });
    }
    out.sort_by(|a, b| b.size_gb.partial_cmp(&a.size_gb).unwrap_or(std::cmp::Ordering::Equal));
    Ok(out)
}

/// 读 Ollama 的 manifests，列出可被调用的模型及其体积
#[tauri::command]
fn list_ollama_models(ollama_models_dir: String) -> Vec<OllamaModel> {
    let base = PathBuf::from(ollama_models_dir);
    let mut out: Vec<OllamaModel> = Vec::new();

    for sub in ["manifests", "manifests-v2"] {
        let dir = base.join(sub);
        if !dir.is_dir() {
            continue;
        }
        collect_manifests(&dir, &dir, &mut out);
    }

    out.sort_by(|a, b| b.size_gb.partial_cmp(&a.size_gb).unwrap_or(std::cmp::Ordering::Equal));
    out.dedup_by(|a, b| a.name == b.name);
    out
}

fn collect_manifests(root: &Path, dir: &Path, out: &mut Vec<OllamaModel>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            collect_manifests(root, &p, out);
            continue;
        }
        // manifests/<registry>/<namespace>/<model>/<tag>
        let rel = p.strip_prefix(root).unwrap_or(&p);
        let parts: Vec<String> = rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_string())
            .collect();
        let is_manifest_file = parts.len() >= 4
            && !parts
                .last()
                .map(|n| n.ends_with(".json"))
                .unwrap_or(false);
        if !is_manifest_file {
            continue;
        }
        let model = parts[parts.len() - 2].clone();
        let tag = parts[parts.len() - 1].clone();
        let name = format!("{}:{}", model, tag);

        // manifest 里的 layers[].size 之和即模型体积
        let size_bytes = fs::read_to_string(&p)
            .ok()
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
            .and_then(|v| v.get("layers").and_then(|l| l.as_array()).cloned())
            .map(|layers| {
                layers
                    .iter()
                    .filter_map(|l| l.get("size").and_then(|s| s.as_u64()))
                    .sum::<u64>()
            })
            .unwrap_or(0);

        out.push(OllamaModel {
            size_gb: (size_bytes as f64 / 1024.0 / 1024.0 / 1024.0 * 100.0).round() / 100.0,
            digest: name.clone(),
            name,
        });
    }
}

#[tauri::command]
fn gpu_info() -> Result<GpuInfo, String> {
    let mut cmd = Command::new("nvidia-smi");
    cmd.args([
        "--query-gpu=name,memory.total,memory.used,utilization.gpu,driver_version",
        "--format=csv,noheader,nounits",
    ]);
    no_window(&mut cmd);
    let out = cmd.output().map_err(|e| format!("nvidia-smi 不可用: {}", e))?;
    if !out.status.success() {
        return Err("nvidia-smi 执行失败".into());
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let first = text.lines().next().unwrap_or("").trim();
    let cols: Vec<&str> = first.split(',').map(|s| s.trim()).collect();
    if cols.len() < 5 {
        return Err(format!("nvidia-smi 返回格式异常: {}", first));
    }
    Ok(GpuInfo {
        name: cols[0].to_string(),
        memory_total_mb: cols[1].parse().unwrap_or(0),
        memory_used_mb: cols[2].parse().unwrap_or(0),
        utilization: cols[3].parse().unwrap_or(0),
        driver: cols[4].to_string(),
    })
}

/* ---------------- 模型广场：Hugging Face 检索与下载 ---------------- */

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubResult {
    pub repo: String,
    pub downloads: u64,
    pub likes: u64,
    pub file: String,
    pub size_gb: f64,
    pub quant: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub active: bool,
    pub file_name: String,
    pub received_bytes: u64,
    pub total_bytes: u64,
    pub error: String,
    /// 当前第几次尝试（从 1 开始）
    pub attempt: u32,
    pub max_attempts: u32,
    /// running | retrying | done | error | cancelled
    pub status: String,
}

/// 下载任务状态：后台线程推进，前端轮询读取
struct DlState {
    file_name: String,
    part_path: PathBuf,
    final_path: PathBuf,
    total: u64,
    active: bool,
    attempt: u32,
    max_attempts: u32,
    status: String,
    error: String,
    /// 当前 curl 进程 pid，取消时用它结束进程
    pid: u32,
}

static DOWNLOAD: Mutex<Option<DlState>> = Mutex::new(None);
static DOWNLOAD_CANCEL: AtomicBool = AtomicBool::new(false);

/// 单个任务最多重试次数（每次都用 `-C -` 从已下载处续传）
const DL_MAX_ATTEMPTS: u32 = 8;

fn dl_update<F: FnOnce(&mut DlState)>(f: F) {
    if let Ok(mut guard) = DOWNLOAD.lock() {
        if let Some(state) = guard.as_mut() {
            f(state);
        }
    }
}

/// 收尾：keep_part=true 时保留 .part 以便下次续传
fn dl_finish(status: &str, error: &str, keep_part: bool) {
    if let Ok(mut guard) = DOWNLOAD.lock() {
        if let Some(state) = guard.as_mut() {
            state.active = false;
            state.status = status.to_string();
            state.error = error.to_string();
            state.pid = 0;
            if !keep_part {
                let _ = fs::remove_file(&state.part_path);
            }
        }
    }
}

/// 极简 percent-encoding（只用于查询串）
fn url_encode(input: &str) -> String {
    let mut out = String::new();
    for byte in input.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char)
            }
            b' ' => out.push_str("%20"),
            _ => out.push_str(&format!("%{:02X}", byte)),
        }
    }
    out
}

fn safe_file_stem(input: &str) -> String {
    input
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect()
}

/// 量化优先级：先取常见的 4bit，再退化到体积最大的
const QUANT_PREF: [&str; 6] = ["q4_k_m", "q4_k", "iq4_xs", "q4_0", "q5_k_m", "q6_k"];

fn pick_gguf(files: &[serde_json::Value]) -> Option<(String, u64, String)> {
    let mut candidates: Vec<(String, u64)> = Vec::new();
    for f in files {
        if f.get("type").and_then(|v| v.as_str()) != Some("file") {
            continue;
        }
        let Some(path) = f.get("path").and_then(|v| v.as_str()) else {
            continue;
        };
        let lower = path.to_lowercase();
        if !lower.ends_with(".gguf") {
            continue;
        }
        // mmproj 是多模态投影、mtp 是多 token 预测，都不是标准的对话权重
        if lower.contains("mmproj") || lower.contains("mtp-") || lower.contains("-mtp") {
            continue;
        }
        let size = f
            .get("size")
            .and_then(|v| v.as_u64())
            .or_else(|| f.get("lfs").and_then(|l| l.get("size")).and_then(|v| v.as_u64()))
            .unwrap_or(0);
        if size == 0 {
            continue;
        }
        candidates.push((path.to_string(), size));
    }
    if candidates.is_empty() {
        return None;
    }

    for pref in QUANT_PREF {
        if let Some((path, size)) = candidates
            .iter()
            .find(|(p, _)| p.to_lowercase().contains(pref))
        {
            return Some((path.clone(), *size, pref.to_uppercase()));
        }
    }
    // 没有常见量化：取体积最大的
    let (path, size) = candidates
        .iter()
        .max_by_key(|(_, s)| *s)
        .map(|(p, s)| (p.clone(), *s))?;
    let quant = path
        .to_lowercase()
        .split(['-', '.', '_'])
        .find(|seg| seg.starts_with('q') && seg.chars().any(|c| c.is_ascii_digit()))
        .unwrap_or("gguf")
        .to_uppercase();
    Some((path, size, quant))
}

fn hub_search_blocking(tmp: &Path, query: &str, limit: u32) -> Result<Vec<HubResult>, String> {
    let tmp = tmp.join("hub");
    let _ = fs::create_dir_all(&tmp);

    let list_url = format!(
        "https://huggingface.co/api/models?filter=gguf&pipeline_tag=text-generation&sort=downloads&direction=-1&limit={}&search={}",
        (limit * 2).clamp(2, 40),
        url_encode(query)
    );
    let list_path = tmp.join("search.json");
    curl_download(&list_url, &list_path)?;

    let text = fs::read_to_string(&list_path).map_err(|e| format!("读取搜索结果失败: {}", e))?;
    let parsed: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("解析搜索结果失败: {}", e))?;
    let list = parsed.as_array().ok_or("Hugging Face 返回格式异常")?;

    let mut out: Vec<HubResult> = Vec::new();
    let mut last_error = String::new();

    for item in list {
        if out.len() >= limit as usize {
            break;
        }
        let Some(repo) = item.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let downloads = item.get("downloads").and_then(|v| v.as_u64()).unwrap_or(0);
        let likes = item.get("likes").and_then(|v| v.as_u64()).unwrap_or(0);

        let tree_url = format!("https://huggingface.co/api/models/{}/tree/main", repo);
        let tree_path = tmp.join(format!("tree-{}.json", safe_file_stem(repo)));
        if let Err(e) = curl_download(&tree_url, &tree_path) {
            last_error = e;
            continue;
        }
        let Ok(tree_text) = fs::read_to_string(&tree_path) else {
            continue;
        };
        let Ok(tree) = serde_json::from_str::<serde_json::Value>(&tree_text) else {
            continue;
        };
        let Some(files) = tree.as_array() else {
            continue;
        };
        let Some((file, size_bytes, quant)) = pick_gguf(files) else {
            continue;
        };

        out.push(HubResult {
            repo: repo.to_string(),
            downloads,
            likes,
            url: format!("https://huggingface.co/{}/resolve/main/{}", repo, file),
            size_gb: (size_bytes as f64 / 1024.0 / 1024.0 / 1024.0 * 100.0).round() / 100.0,
            file,
            quant,
        });
    }

    if out.is_empty() && !last_error.is_empty() {
        return Err(format!("没有取到结果：{}", last_error));
    }
    Ok(out)
}

#[tauri::command]
async fn hub_search(
    app: tauri::AppHandle,
    query: String,
    limit: Option<u32>,
) -> Result<Vec<HubResult>, String> {
    let limit = limit.unwrap_or(8).clamp(1, 20);
    let tmp = app_cache_dir(&app);
    tauri::async_runtime::spawn_blocking(move || hub_search_blocking(&tmp, &query, limit))
        .await
        .map_err(|e| format!("检索线程异常: {}", e))?
}

/// 应用缓存目录：打包后一定可写（系统 temp 在受限环境可能被拒绝）
fn app_cache_dir(app: &tauri::AppHandle) -> PathBuf {
    use tauri::Manager;
    app.path()
        .app_cache_dir()
        .unwrap_or_else(|_| env::temp_dir().join("aeback"))
}

/// 按「钉死的仓库 + 期望量化」取精确文件（精选目录一键下载用）
#[tauri::command]
async fn hub_repo_file(app: tauri::AppHandle, repo: String, quant: String) -> Result<HubResult, String> {
    let tmp = app_cache_dir(&app);
    tauri::async_runtime::spawn_blocking(move || hub_repo_file_blocking(&tmp, &repo, &quant))
        .await
        .map_err(|e| format!("取文件线程异常: {}", e))?
}

fn hub_repo_file_blocking(tmp: &Path, repo: &str, quant: &str) -> Result<HubResult, String> {
    let tmp = tmp.join("hub");
    let _ = fs::create_dir_all(&tmp);

    let tree_url = format!("https://huggingface.co/api/models/{}/tree/main", repo);
    let tree_path = tmp.join(format!("tree-{}.json", safe_file_stem(repo)));
    curl_download(&tree_url, &tree_path)?;

    let text = fs::read_to_string(&tree_path).map_err(|e| format!("读取仓库文件列表失败: {}", e))?;
    let tree: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("解析仓库文件列表失败: {}", e))?;
    let files = tree.as_array().ok_or("仓库文件列表格式异常")?;

    // 指定量化优先；找不到就按默认优先级挑
    let wanted = quant.to_lowercase();
    let picked = if wanted.is_empty() {
        pick_gguf(files)
    } else {
        let filtered: Vec<serde_json::Value> = files
            .iter()
            .filter(|f| {
                f.get("path")
                    .and_then(|p| p.as_str())
                    .map(|p| p.to_lowercase().contains(&wanted))
                    .unwrap_or(false)
            })
            .cloned()
            .collect();
        pick_gguf(&filtered).or_else(|| pick_gguf(files))
    };
    let (file, size_bytes, picked_quant) = picked.ok_or_else(|| format!("{} 里没有可用的 GGUF 文件", repo))?;

    Ok(HubResult {
        repo: repo.to_string(),
        downloads: 0,
        likes: 0,
        url: format!("https://huggingface.co/{}/resolve/main/{}", repo, file),
        size_gb: (size_bytes as f64 / 1024.0 / 1024.0 / 1024.0 * 100.0).round() / 100.0,
        file,
        quant: picked_quant,
    })
}

/// 读推理后端当前实际提供的模型 ID（/v1/models）；
/// 未就绪时返回 Err，前端据此判断「还在加载」。
#[tauri::command]
async fn backend_models(app: tauri::AppHandle, port: u16) -> Result<Vec<String>, String> {
    let tmp = app_cache_dir(&app);
    tauri::async_runtime::spawn_blocking(move || backend_models_blocking(&tmp, port))
        .await
        .map_err(|e| format!("探测后端失败: {}", e))?
}

fn backend_models_blocking(cache: &Path, port: u16) -> Result<Vec<String>, String> {
    let dir = cache.join("backend");
    let _ = fs::create_dir_all(&dir);
    let path = dir.join(format!("models-{}.json", port));
    let _ = fs::remove_file(&path);

    curl_download(&format!("http://127.0.0.1:{}/v1/models", port), &path)
        .map_err(|e| format!("后端未就绪: {}", e))?;

    let text = fs::read_to_string(&path).map_err(|e| format!("读取后端模型列表失败: {}", e))?;
    let json: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("解析后端模型列表失败: {}", e))?;

    let ids: Vec<String> = json
        .get("data")
        .and_then(|d| d.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m.get("id").and_then(|i| i.as_str()).map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    if ids.is_empty() {
        return Err("后端暂无可用模型".into());
    }
    Ok(ids)
}

/// 从 nvidia-smi 读 (已用, 总量) MB
fn parse_smi_memory(text: &str) -> Option<(u64, u64)> {
    let line = text.lines().find(|l| l.contains(','))?;
    let mut parts = line.split(',');
    let used = parts.next()?.trim().parse::<u64>().ok()?;
    let total = parts.next()?.trim().parse::<u64>().ok()?;
    Some((used, total))
}

/// 当前可用显存（MB）；没有 NVIDIA 卡时返回 None
fn free_vram_mb() -> Option<u64> {
    let mut cmd = Command::new("nvidia-smi");
    cmd.args(["--query-gpu=memory.used,memory.total", "--format=csv,noheader,nounits"]);
    no_window(&mut cmd);
    let out = cmd.output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let (used, total) = parse_smi_memory(&text)?;
    Some(total.saturating_sub(used))
}

/// 估算加载模型需要的显存（MB）：权重 + KV + 计算缓冲
/// 系数按实测校准（Qwen3-14B Q4 @32768 q8_0 实测约 11.1GB），略偏保守。
fn estimate_load_mb(model_gb: f64, ctx: u32, kv_type: &str) -> u64 {
    let weights = model_gb * 1024.0 * 1.05;
    // 32768 上下文时 KV 约 2.7GB(q8_0) / 5.4GB(f16)，含计算缓冲
    let kv_factor = if kv_type.eq_ignore_ascii_case("f16") { 2.0 } else { 1.0 };
    let kv = (ctx as f64 / 32768.0) * 2700.0 * kv_factor;
    let base = 500.0; // CUDA context / 计算图固定开销
    (weights + kv + base) as u64
}

/// 启动前做显存体检。返回 Err 时调用方直接把建议给用户，不要硬起。
fn preflight_vram(settings: &Settings) -> Result<(), String> {
    if settings.engine != "llama" {
        return Ok(());
    }
    let Some(free) = free_vram_mb() else {
        return Ok(()); // 无 NVIDIA 卡或 nvidia-smi 不可用，交给后端自己报错
    };
    let model_gb = fs::metadata(&settings.model_file)
        .map(|m| m.len() as f64 / 1024.0 / 1024.0 / 1024.0)
        .unwrap_or(0.0);
    let need = estimate_load_mb(model_gb, settings.ctx_size, &settings.kv_type);
    // 给桌面/浏览器留的余量：少于 1GB 时 Windows 会开始把显存往内存里倒，整机明显卡顿
    let reserve = 1000;

    if free < need + reserve {
        let budget = free.saturating_sub(reserve) as f64;
        let kv_factor = if settings.kv_type.eq_ignore_ascii_case("f16") { 2.0 } else { 1.0 };
        let room_for_kv = (budget - model_gb * 1024.0 * 1.05 - 500.0).max(256.0);
        let max_ctx = (room_for_kv / (2700.0 * kv_factor) * 32768.0).max(1024.0) as u64;
        return Err(format!(
            "显存不足，已取消启动。当前可用 {} MB，本次配置预计需要 {} MB（权重 {:.1}GB + 上下文 {} + 预留 {} MB）。\n\
             建议二选一：① 把「推理引擎 → 上下文长度」降到 {} 或更低、并发设为 1；② 关闭浏览器/游戏/剪辑软件等占用显存的程序后重试。",
            free,
            need + reserve,
            model_gb,
            settings.ctx_size,
            reserve,
            (max_ctx / 1024).max(1) * 1024
        ));
    }
    Ok(())
}
fn effective_parallel(settings: &Settings) -> u32 {
    let wanted = settings.parallel.clamp(1, 16) as u32;
    let ctx = settings.ctx_size;
    if ctx / wanted < 512 {
        (ctx / 512).clamp(1, 16) as u32
    } else {
        wanted
    }
}

/// llama-server 启动参数（抽出来便于单测：并发开关必须真的传下去）
fn llama_args(settings: &Settings, parallel: u32) -> Vec<String> {
    let alias = if settings.model_alias.trim().is_empty() {
        alias_from_path(&settings.model_file)
    } else {
        settings.model_alias.trim().to_string()
    };
    vec![
        "-m".to_string(),
        settings.model_file.clone(),
        "--host".to_string(),
        "127.0.0.1".to_string(),
        "--port".to_string(),
        settings.backend_port.to_string(),
        "-ngl".to_string(),
        settings.gpu_layers.to_string(),
        "-c".to_string(),
        settings.ctx_size.to_string(),
        "--parallel".to_string(),
        parallel.to_string(),
        "--cont-batching".to_string(),
        "-fa".to_string(),
        if settings.flash_attn { "on" } else { "off" }.to_string(),
        "--alias".to_string(),
        alias,
        "--jinja".to_string(),
    ]
    .into_iter()
    .chain(kv_type_args(&settings.kv_type))
    .collect()
}

/// KV 缓存量化参数：f16 是默认值，不需要显式传
fn kv_type_args(kv_type: &str) -> Vec<String> {
    let normalized = kv_type.trim().to_lowercase();
    if normalized.is_empty() || normalized == "f16" {
        return Vec::new();
    }
    allowed_kv_types()
        .contains(&normalized.as_str())
        .then(|| {
            vec![
                "-ctk".to_string(),
                normalized.clone(),
                "-ctv".to_string(),
                normalized,
            ]
        })
        .unwrap_or_default()
}

fn allowed_kv_types() -> Vec<&'static str> {
    vec![
        "f32", "f16", "bf16", "q8_0", "q4_0", "q4_1", "iq4_nl", "q5_0", "q5_1",
    ]
}

/// 开始下载到模型目录：后台线程 + `curl -C -` 断点续传 + 断线自动重试
#[tauri::command]
fn download_model(
    settings: Settings,
    url: String,
    file_name: String,
    total_bytes: u64,
) -> Result<ActionReport, String> {
    if let Ok(guard) = DOWNLOAD.lock() {
        if let Some(state) = guard.as_ref() {
            if state.active {
                return Err(format!("已有下载任务在进行：{}", state.file_name));
            }
        }
    }

    let dir = PathBuf::from(&settings.models_dir);
    fs::create_dir_all(&dir).map_err(|e| format!("创建模型目录失败: {}", e))?;

    let final_path = dir.join(&file_name);
    let part_path = dir.join(format!("{}.part", file_name));

    // 残留的 .part 若已不小于总量，多半是坏包，删掉重来
    if total_bytes > 0 {
        if let Ok(meta) = fs::metadata(&part_path) {
            if meta.len() >= total_bytes {
                let _ = fs::remove_file(&part_path);
            }
        }
    }
    if final_path.exists() {
        if let Ok(meta) = fs::metadata(&final_path) {
            if total_bytes == 0 || meta.len() == total_bytes {
                return Ok(ActionReport {
                    ok: true,
                    message: format!("{} 已存在，无需重复下载", file_name),
                });
            }
        }
    }

    let resume_from = fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);

    DOWNLOAD_CANCEL.store(false, Ordering::Relaxed);
    *DOWNLOAD.lock().map_err(|e| e.to_string())? = Some(DlState {
        file_name: file_name.clone(),
        part_path: part_path.clone(),
        final_path: final_path.clone(),
        total: total_bytes,
        active: true,
        attempt: 0,
        max_attempts: DL_MAX_ATTEMPTS,
        status: "running".into(),
        error: String::new(),
        pid: 0,
    });

    std::thread::spawn(move || download_worker(url, part_path, final_path, total_bytes));

    Ok(ActionReport {
        ok: true,
        message: if resume_from > 0 {
            format!(
                "继续下载 {}（从 {:.1} MB 处续传）",
                file_name,
                resume_from as f64 / 1024.0 / 1024.0
            )
        } else {
            format!("开始下载 {}", file_name)
        },
    })
}

/// 真正的下载循环：失败就用 `-C -` 续传重试，指数退避
fn download_worker(url: String, part: PathBuf, final_path: PathBuf, total: u64) {
    let mut attempt = 0u32;

    loop {
        if DOWNLOAD_CANCEL.load(Ordering::Relaxed) {
            dl_finish("cancelled", "", true);
            return;
        }

        attempt += 1;
        dl_update(|s| {
            s.attempt = attempt;
            s.status = "running".into();
            s.error.clear();
        });

        let mut cmd = Command::new("curl.exe");
        cmd.args([
            "-L",
            "--fail",
            "--silent",
            "--show-error",
            "--connect-timeout",
            "20",
            "--max-time",
            "3600",
            "--retry",
            "3",
            "--retry-delay",
            "2",
            "--retry-connrefused",
            // 关键：存在 .part 时从末尾续传
            "-C",
            "-",
            "-o",
        ])
        .arg(&part)
        .arg(&url)
        .stdout(Stdio::null())
        .stderr(Stdio::null());
        no_window(&mut cmd);

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                dl_finish("error", &format!("启动下载失败: {}", e), true);
                return;
            }
        };
        let pid = child.id();
        dl_update(|s| s.pid = pid);
        let waited = child.wait();
        dl_update(|s| s.pid = 0);

        if DOWNLOAD_CANCEL.load(Ordering::Relaxed) {
            dl_finish("cancelled", "", true);
            return;
        }

        let (success, code) = match &waited {
            Ok(st) => (st.success(), st.code().unwrap_or(-1)),
            Err(_) => (false, -1),
        };

        if success {
            let got = fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
            // 前端传下来的总大小是「GB 保留两位小数」换算来的，存在几 MB 误差，
            // 所以这里用容差校验（取 16MB 与 0.5% 的较大者），不能要求精确相等。
            if total > 0 {
                let tolerance = std::cmp::max(16 * 1024 * 1024, total / 200);
                if got.abs_diff(total) > tolerance {
                    let _ = fs::remove_file(&part);
                    if attempt >= DL_MAX_ATTEMPTS {
                        dl_finish(
                            "error",
                            &format!(
                                "文件大小与预期不符（实际 {:.1} MB / 预期 {:.1} MB）",
                                got as f64 / 1048576.0,
                                total as f64 / 1048576.0
                            ),
                            false,
                        );
                        return;
                    }
                    continue;
                }
            }
            match fs::rename(&part, &final_path) {
                Ok(_) => {
                    dl_finish("done", "", false);
                    return;
                }
                Err(e) => {
                    dl_finish("error", &format!("下载完成但重命名失败: {}", e), true);
                    return;
                }
            }
        }

        // exit code 33 = 服务器不支持断点续传，删掉残留从头下
        if code == 33 {
            let _ = fs::remove_file(&part);
        }
        if total > 0 {
            if let Ok(meta) = fs::metadata(&part) {
                if meta.len() > total {
                    let _ = fs::remove_file(&part);
                }
            }
        }

        if attempt >= DL_MAX_ATTEMPTS {
            dl_finish(
                "error",
                &format!(
                    "网络中断，已重试 {} 次仍失败（已下载部分已保留，再次点击「下载」可续传）",
                    attempt
                ),
                true,
            );
            return;
        }

        // 退避：2s → 4s → 8s → 16s → 30s
        let backoff = std::cmp::min(30u64, 1u64 << attempt.min(4));
        dl_update(|s| {
            s.status = "retrying".into();
            s.error = format!(
                "连接中断，{}s 后自动重试（第 {}/{} 次）",
                backoff,
                attempt + 1,
                DL_MAX_ATTEMPTS
            );
        });

        let mut waited_ms = 0u64;
        while waited_ms < backoff * 1000 {
            if DOWNLOAD_CANCEL.load(Ordering::Relaxed) {
                dl_finish("cancelled", "", true);
                return;
            }
            std::thread::sleep(Duration::from_millis(200));
            waited_ms += 200;
        }
    }
}

#[tauri::command]
fn download_progress() -> DownloadProgress {
    let empty = DownloadProgress {
        active: false,
        file_name: String::new(),
        received_bytes: 0,
        total_bytes: 0,
        error: String::new(),
        attempt: 0,
        max_attempts: 0,
        status: "idle".into(),
    };

    let Ok(guard) = DOWNLOAD.lock() else {
        return empty;
    };
    let Some(state) = guard.as_ref() else {
        return empty;
    };

    let done = state.status == "done";
    let received = if done {
        fs::metadata(&state.final_path)
            .map(|m| m.len())
            .unwrap_or(state.total)
    } else {
        fs::metadata(&state.part_path).map(|m| m.len()).unwrap_or(0)
    };

    DownloadProgress {
        active: state.active,
        file_name: state.file_name.clone(),
        received_bytes: received,
        total_bytes: state.total,
        error: state.error.clone(),
        attempt: state.attempt,
        max_attempts: state.max_attempts,
        status: state.status.clone(),
    }
}

#[tauri::command]
fn cancel_download() -> Result<ActionReport, String> {
    DOWNLOAD_CANCEL.store(true, Ordering::Relaxed);

    let pid = DOWNLOAD
        .lock()
        .ok()
        .and_then(|g| g.as_ref().map(|s| s.pid))
        .unwrap_or(0);

    if pid > 0 {
        let mut cmd = Command::new("taskkill");
        cmd.args(["/PID", &pid.to_string(), "/T", "/F"]);
        no_window(&mut cmd);
        let _ = cmd.output();
    }

    Ok(ActionReport {
        ok: true,
        message: "已取消下载，已下载部分已保留，可再次点击「下载」继续".into(),
    })
}

/* ---------------- 更新检查（GitHub Releases） ---------------- */

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub current: String,
    pub latest: String,
    pub has_update: bool,
    pub name: String,
    pub notes: String,
    pub published_at: String,
    pub html_url: String,
    pub download_url: String,
}

/// 把 "v0.3.0" 解析成 (0,3,0)；解析不出来返回 None
fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let s = raw.trim().trim_start_matches(['v', 'V']);
    let core = s.split(['-', '+']).next()?;
    let mut it = core.split('.');
    let major = it.next()?.parse().ok()?;
    let minor = it.next()?.parse().ok()?;
    let patch = it.next()?.parse().ok()?;
    Some((major, minor, patch))
}

#[tauri::command]
async fn check_update(app: tauri::AppHandle, current: String) -> Result<UpdateInfo, String> {
    let tmp = app_cache_dir(&app);
    tauri::async_runtime::spawn_blocking(move || check_update_blocking(&tmp, &current))
        .await
        .map_err(|e| format!("更新检查线程异常: {}", e))?
}

fn check_update_blocking(cache: &Path, current: &str) -> Result<UpdateInfo, String> {
    let dir = cache.join("update");
    let _ = fs::create_dir_all(&dir);
    let json_path = dir.join("latest.json");

    curl_download(
        "https://api.github.com/repos/ShiyouQi888/aeback/releases/latest",
        &json_path,
    )
    .map_err(|e| format!("检查更新失败（可能是网络或 GitHub 限流）：{}", e))?;

    let text = fs::read_to_string(&json_path).map_err(|e| format!("读取版本信息失败: {}", e))?;
    let json: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("解析版本信息失败: {}", e))?;

    if let Some(msg) = json.get("message").and_then(|m| m.as_str()) {
        return Err(format!("GitHub 返回：{}", msg));
    }

    let tag = json
        .get("tag_name")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let latest = tag.trim_start_matches(['v', 'V']).to_string();
    if latest.is_empty() {
        return Err("没有解析到版本号".into());
    }

    let has_update = match (parse_semver(current), parse_semver(&latest)) {
        (Some(cur), Some(new)) => new > cur,
        _ => latest != current,
    };

    // 优先给安装包，其次 MSI，最后免安装
    let mut download_url = String::new();
    if let Some(assets) = json.get("assets").and_then(|a| a.as_array()) {
        let pick = |needle: &str| -> Option<String> {
            assets.iter().find_map(|a| {
                let name = a.get("name")?.as_str()?;
                if !name.to_lowercase().contains(needle) {
                    return None;
                }
                a.get("browser_download_url")?.as_str().map(|s| s.to_string())
            })
        };
        download_url = pick("-setup.exe")
            .or_else(|| pick(".msi"))
            .or_else(|| pick("portable"))
            .unwrap_or_default();
    }

    Ok(UpdateInfo {
        current: current.to_string(),
        latest,
        has_update,
        name: json
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("新版本")
            .to_string(),
        notes: json
            .get("body")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        published_at: json
            .get("published_at")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        html_url: json
            .get("html_url")
            .and_then(|v| v.as_str())
            .unwrap_or("https://github.com/ShiyouQi888/aeback/releases")
            .to_string(),
        download_url,
    })
}

/* ---------------- 内置推理引擎（llama.cpp）---------------- */

fn llama_exe(settings: &Settings) -> PathBuf {
    PathBuf::from(&settings.engine_dir).join("llama-server.exe")
}

/// 用系统自带 curl 下载（Windows 10 1803+ 都有），避免引入 HTTP 依赖。
/// 注意：这里不用 `Command::output()`（它会用管道捕获 stdout），
/// 在受限进程里管道写回会失败并让 curl 报 `(23) client returned ERROR on write`；
/// 改为 stdout 丢弃、stderr 写临时文件，失败时读回来给用户看。
fn curl_download(url: &str, dest: &Path) -> Result<(), String> {
    let err_path = dest.with_extension("curl-err.log");
    let err_file = fs::File::create(&err_path).map_err(|e| format!("创建日志失败: {}", e))?;

    let mut cmd = Command::new("curl.exe");
    cmd.args([
        "-L",
        "--fail",
        "--silent",
        "--show-error",
        "--connect-timeout",
        "20",
        "--max-time",
        "3600",
        "-o",
    ])
    .arg(dest)
    .arg(url)
    .stdout(Stdio::null())
    .stderr(Stdio::from(err_file));
    no_window(&mut cmd);

    let status = cmd.status().map_err(|e| format!("调用 curl 失败: {}", e))?;
    if !status.success() {
        let detail = fs::read_to_string(&err_path).unwrap_or_default();
        let _ = fs::remove_file(&err_path);
        return Err(format!("下载失败 {}: {}", url, detail.trim()));
    }
    let _ = fs::remove_file(&err_path);
    Ok(())
}

/// 用系统自带 tar（bsdtar 支持 zip）解压
fn extract_zip(zip: &Path, dest: &Path) -> Result<(), String> {
    fs::create_dir_all(dest).map_err(|e| format!("创建目录失败: {}", e))?;
    let mut cmd = Command::new("tar.exe");
    cmd.args(["-xf"]).arg(zip).arg("-C").arg(dest);
    no_window(&mut cmd);
    let out = cmd.output().map_err(|e| format!("调用 tar 失败: {}", e))?;
    if !out.status.success() {
        return Err(format!(
            "解压失败 {}: {}",
            zip.display(),
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(())
}

#[tauri::command]
fn engine_status(settings: Settings) -> EngineStatus {
    let exe = llama_exe(&settings);
    let installed = exe.exists();
    let mut version = String::new();
    if installed {
        let mut cmd = Command::new(&exe);
        cmd.arg("--version");
        no_window(&mut cmd);
        if let Ok(out) = cmd.output() {
            // 不同版本输出格式不同，取第一行非空内容即可
            version = String::from_utf8_lossy(&out.stdout)
                .lines()
                .chain(String::from_utf8_lossy(&out.stderr).lines())
                .map(|l| l.trim().to_string())
                .find(|l| !l.is_empty())
                .unwrap_or_default();
        }
    }
    EngineStatus {
        kind: settings.engine.clone(),
        installed,
        exe_path: exe.to_string_lossy().to_string(),
        version,
        model_file: settings.model_file.clone(),
        model_alias: if settings.model_alias.trim().is_empty() {
            alias_from_path(&settings.model_file)
        } else {
            settings.model_alias.clone()
        },
        cuda_backend: PathBuf::from(&settings.engine_dir)
            .join("ggml-cuda.dll")
            .exists(),
        size_gb: dir_size_gb(Path::new(&settings.engine_dir)),
    }
}

/// 目录占用（只看一层，引擎目录是平铺的）
fn dir_size_gb(dir: &Path) -> f64 {
    let Ok(entries) = fs::read_dir(dir) else {
        return 0.0;
    };
    let mut total: u64 = 0;
    for entry in entries.flatten() {
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                total += meta.len();
            }
        }
    }
    (total as f64 / 1024.0 / 1024.0 / 1024.0 * 100.0).round() / 100.0
}

/// 下载 + 解压内置推理引擎（约 630MB，首次安装需要几分钟）
/// variant: auto / cuda13 / cuda12 / vulkan / cpu
#[tauri::command]
async fn install_engine(app: tauri::AppHandle, settings: Settings, variant: String) -> Result<ActionReport, String> {
    let tmp = app_cache_dir(&app);
    tauri::async_runtime::spawn_blocking(move || install_engine_blocking(&tmp, settings, variant))
        .await
        .map_err(|e| format!("安装线程异常: {}", e))?
}

fn install_engine_blocking(cache: &Path, settings: Settings, variant: String) -> Result<ActionReport, String> {
    let engine_dir = PathBuf::from(&settings.engine_dir);
    let exe = engine_dir.join("llama-server.exe");
    let auto = variant.is_empty() || variant == "auto";
    if exe.exists() && auto {
        return Ok(ActionReport {
            ok: true,
            message: format!("引擎已存在：{}", exe.display()),
        });
    }
    fs::create_dir_all(&engine_dir).map_err(|e| format!("创建引擎目录失败: {}", e))?;

    let tmp = cache.join("engine");
    let _ = fs::create_dir_all(&tmp);

    // 1) 查最新版本
    let meta_path = tmp.join("release.json");
    curl_download(
        "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=20",
        &meta_path,
    )?;
    let meta_text = fs::read_to_string(&meta_path).map_err(|e| format!("读取版本信息失败: {}", e))?;
    let meta: serde_json::Value =
        serde_json::from_str(&meta_text).map_err(|e| format!("解析版本信息失败: {}", e))?;
    // /releases/latest 现在指向只有 nightly-tag.txt 的稳定标签，
    // 带 CUDA 二进制的是 pre-release，所以遍历列表并把所有 assets 摊平
    let releases = meta.as_array().ok_or("版本信息格式异常")?;
    let assets: Vec<serde_json::Value> = releases
        .iter()
        .filter_map(|r| r.get("assets").and_then(|a| a.as_array()).cloned())
        .flatten()
        .collect();

    let find_asset = |contains: &str, prefix: &str| -> Option<(String, String)> {
        assets.iter().find_map(|a| {
            let name = a.get("name")?.as_str()?;
            if !name.ends_with(".zip") || !name.starts_with(prefix) || !name.contains(contains) {
                return None;
            }
            let url = a.get("browser_download_url")?.as_str()?.to_string();
            Some((name.to_string(), url))
        })
    };

    // 优先 CUDA 13.5（Blackwell 原生支持），退 12.4，再退 Vulkan / CPU
    let wanted: Vec<&str> = match variant.as_str() {
        "cuda13" => vec!["win-cuda-13.5-x64"],
        "cuda12" => vec!["win-cuda-12.4-x64"],
        "vulkan" => vec!["win-vulkan-x64"],
        "cpu" => vec!["win-cpu-x64"],
        _ => vec![
            "win-cuda-13.5-x64",
            "win-cuda-12.4-x64",
            "win-vulkan-x64",
            "win-cpu-x64",
        ],
    };
    let (main_name, main_url) = wanted
        .iter()
        .find_map(|c| find_asset(c, "llama-"))
        .ok_or("没有找到适配 Windows 的 llama.cpp 构建包")?;
    let is_cuda = main_name.contains("cuda");

    let cudart = if is_cuda {
        find_asset("cuda", "cudart-")
    } else {
        None
    };

    // 2) 下载
    let main_zip = tmp.join(&main_name);
    curl_download(&main_url, &main_zip)?;

    let mut cudart_zip: Option<PathBuf> = None;
    if let Some((cudart_name, cudart_url)) = cudart {
        let p = tmp.join(&cudart_name);
        curl_download(&cudart_url, &p)?;
        cudart_zip = Some(p);
    }

    // 3) 解压到引擎目录（两个包内容平铺在一起）
    extract_zip(&main_zip, &engine_dir)?;
    if let Some(zip) = &cudart_zip {
        extract_zip(zip, &engine_dir)?;
    }

    // 4) 校验
    if !exe.exists() {
        return Err(format!(
            "解压完成但没找到 llama-server.exe，请检查 {}",
            engine_dir.display()
        ));
    }

    Ok(ActionReport {
        ok: true,
        message: format!(
            "引擎安装完成（{}）→ {}",
            main_name,
            engine_dir.display()
        ),
    })
}


#[tauri::command]
fn start_backend(settings: Settings) -> Result<ActionReport, String> {
    // 接管语义：端口被占用时先清干净（含 Ollama 桌面版托盘），再由本应用拉起
    let mut took_over = false;
    if probe(settings.backend_port) {
        let _ = stop_child(&BACKEND_CHILD);
        let killed = kill_port(settings.backend_port).unwrap_or(0);
        kill_ollama_tray();
        took_over = killed > 0;
        std::thread::sleep(Duration::from_millis(900));
    }

    if settings.engine == "llama" {
        // 先做显存体检：宁可明确报错，也不要把机器拖到卡死
        preflight_vram(&settings)?;
        let exe = llama_exe(&settings);
        if !exe.exists() {
            return Err(format!(
                "内置推理引擎未安装（{}）。请到「设置」页点「安装引擎」，或切换为外部 Ollama。",
                exe.display()
            ));
        }
        if settings.model_file.trim().is_empty() || !Path::new(&settings.model_file).exists() {
            return Err(format!(
                "没有可加载的模型文件：{}。请在「设置」里选择模型。",
                if settings.model_file.is_empty() {
                    "（未选择）".to_string()
                } else {
                    settings.model_file.clone()
                }
            ));
        }

        let alias = if settings.model_alias.trim().is_empty() {
            alias_from_path(&settings.model_file)
        } else {
            settings.model_alias.trim().to_string()
        };

        // 并发 slot 数：至少 1；上下文按 slot 均分，每槽不低于 512 才合理
        let parallel = effective_parallel(&settings);

        let mut cmd = Command::new(&exe);
        cmd.args(llama_args(&settings, parallel));

        redirect_to_log(&mut cmd, &settings.root, "llama-server");
        let pid = spawn_child(&BACKEND_CHILD, cmd)?;
        return Ok(ActionReport {
            ok: true,
            message: format!(
                "{}已启动内置引擎 pid={}，模型 {}，对外 ID {}，并发 {}（每槽上下文 {}）",
                if took_over { "已接管端口，" } else { "" },
                pid,
                Path::new(&settings.model_file)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("?"),
                alias,
                parallel,
                settings.ctx_size / parallel.max(1)
            ),
        });
    }

    /* ---- 外部 Ollama ---- */
    let exe = if settings.ollama_path.trim().is_empty() {
        detect_ollama_path()
    } else {
        settings.ollama_path.clone()
    };

    let mut cmd = Command::new(&exe);
    cmd.arg("serve")
        .env("OLLAMA_MODELS", &settings.ollama_models_dir)
        .env("OLLAMA_HOST", format!("127.0.0.1:{}", settings.backend_port));
    redirect_to_log(&mut cmd, &settings.root, "ollama");

    let pid = spawn_child(&BACKEND_CHILD, cmd).map_err(|e| format!("{}（ollama 路径: {}）", e, exe))?;
    Ok(ActionReport {
        ok: true,
        message: if took_over {
            format!("已接管端口 {}，新后端 pid={}", settings.backend_port, pid)
        } else {
            format!("已启动推理后端 pid={}", pid)
        },
    })
}

#[tauri::command]
fn stop_backend(settings: Settings) -> Result<ActionReport, String> {
    let managed = stop_child(&BACKEND_CHILD);
    let killed = kill_port(settings.backend_port).unwrap_or(0);
    // 托盘程序会把后端拉回来，一起关掉
    kill_ollama_tray();
    if managed || killed > 0 {
        Ok(ActionReport {
            ok: true,
            message: if managed {
                "已停止由本应用启动的推理后端".into()
            } else {
                format!("已停止占用端口 {} 的进程 {} 个（含 Ollama 托盘）", settings.backend_port, killed)
            },
        })
    } else {
        Err("没有找到正在运行的后端进程".into())
    }
}

/* ---------------- 网关启停 ---------------- */

#[tauri::command]
fn start_gateway(settings: Settings) -> Result<ActionReport, String> {
    // 接管语义：端口被外部实例占用时先结束它，再由本应用启动
    let mut took_over = false;
    if probe(settings.gateway_port) {
        let _ = stop_child(&GATEWAY_CHILD);
        let killed = kill_port(settings.gateway_port).unwrap_or(0);
        took_over = killed > 0;
        std::thread::sleep(Duration::from_millis(600));
    }

    let gateway_dir = PathBuf::from(&settings.root).join("gateway");
    if !gateway_dir.is_dir() {
        return Err(format!("找不到网关目录 {}", gateway_dir.display()));
    }

    let dist = gateway_dir.join("dist").join("index.js");
    let tsx = gateway_dir
        .join("node_modules")
        .join("tsx")
        .join("dist")
        .join("cli.mjs");

    let mut cmd = Command::new("node");
    if dist.exists() {
        cmd.arg(&dist);
    } else if tsx.exists() {
        cmd.arg(&tsx).arg(gateway_dir.join("src").join("index.ts"));
    } else {
        return Err("网关既没有 dist/index.js 也没有安装 tsx，请先在 gateway 目录执行 npm install 与 npm run build".into());
    }

    cmd.current_dir(&gateway_dir)
        .env("GATEWAY_PORT", settings.gateway_port.to_string())
        .env("UPSTREAM_URL", format!("http://127.0.0.1:{}", settings.backend_port));

    redirect_to_log(&mut cmd, &settings.root, "gateway");

    let pid = spawn_child(&GATEWAY_CHILD, cmd)?;
    Ok(ActionReport {
        ok: true,
        message: if took_over {
            format!("已接管端口 {}，新网关 pid={}", settings.gateway_port, pid)
        } else {
            format!("已启动网关 pid={}", pid)
        },
    })
}

#[tauri::command]
fn stop_gateway(settings: Settings) -> Result<ActionReport, String> {
    let managed = stop_child(&GATEWAY_CHILD);
    let killed = kill_port(settings.gateway_port).unwrap_or(0);
    if managed || killed > 0 {
        Ok(ActionReport {
            ok: true,
            message: if managed {
                "已停止由本应用启动的网关".into()
            } else {
                format!("已停止占用端口 {} 的进程 {} 个", settings.gateway_port, killed)
            },
        })
    } else {
        Err("没有找到正在运行的网关进程".into())
    }
}

#[tauri::command]
fn open_path(path: String) -> Result<(), String> {
    let mut cmd = Command::new("explorer.exe");
    cmd.arg(&path);
    no_window(&mut cmd);
    cmd.spawn().map_err(|e| format!("打开目录失败: {}", e))?;
    Ok(())
}

/// 只允许 http/https，避免被拿来启动本地程序（例如 file:// 或 .exe 路径）
fn is_allowed_url(url: &str) -> bool {
    let lower = url.trim().to_lowercase();
    (lower.starts_with("http://") || lower.starts_with("https://")) && lower.len() > 8
}

/// 用系统默认浏览器打开链接。
/// Tauri 的 webview 会拦截 window.open / target=_blank，必须走系统调用。
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    let target = url.trim().to_string();
    if !is_allowed_url(&target) {
        return Err(format!("只允许打开 http/https 链接：{}", target));
    }
    // 用 rundll32 调 FileProtocolHandler：不经过 cmd，避免 URL 里的 & 被当成命令分隔符
    let mut cmd = Command::new("rundll32.exe");
    cmd.arg("url.dll,FileProtocolHandler").arg(&target);
    no_window(&mut cmd);
    cmd.spawn().map_err(|e| format!("打开链接失败: {}", e))?;
    Ok(())
}

/// 用户下载目录（更新安装包放这里）
fn downloads_dir() -> PathBuf {
    match env::var("USERPROFILE") {
        Ok(home) if !home.is_empty() => PathBuf::from(home).join("Downloads"),
        _ => env::temp_dir(),
    }
}

/// 应用内下载更新安装包到「下载」目录，返回本地路径。
/// 不依赖浏览器打开 —— window.open 在 webview 里是空操作，这是更可靠的通路。
#[tauri::command]
async fn download_update(app: tauri::AppHandle, url: String, file_name: String) -> Result<String, String> {
    if !is_allowed_url(&url) {
        return Err(format!("更新地址非法：{}", url));
    }
    let lower = file_name.to_lowercase();
    if !(lower.ends_with(".exe") || lower.ends_with(".msi")) {
        return Err(format!("只支持下载 exe/msi 安装包，收到：{}", file_name));
    }
    let tmp = app_cache_dir(&app);
    tauri::async_runtime::spawn_blocking(move || download_update_blocking(&tmp, &url, &file_name))
        .await
        .map_err(|e| format!("下载线程异常: {}", e))?
}

fn download_update_blocking(cache: &Path, url: &str, file_name: &str) -> Result<String, String> {
    // 优先放用户「下载」目录（用户能直接找到），不可写时退回应用缓存
    let candidates = [downloads_dir(), cache.join("updates")];

    let mut errors: Vec<String> = Vec::new();
    for dir in candidates {
        if let Err(e) = fs::create_dir_all(&dir) {
            errors.push(format!("{}: 无法创建目录 ({})", dir.display(), e));
            continue;
        }
        let dest = dir.join(file_name);
        let part = dir.join(format!("{}.part", file_name));
        // 更新包不大，每次都重下，避免上一次失败的残留影响
        let _ = fs::remove_file(&part);

        let mut cmd = Command::new("curl.exe");
        cmd.args([
            "-L",
            "--fail",
            "--silent",
            "--show-error",
            "--retry",
            "3",
            "--connect-timeout",
            "20",
            "-o",
        ])
        .arg(&part)
        .arg(url)
        .stdout(Stdio::null())
        .stderr(Stdio::null());
        no_window(&mut cmd);

        let status = match cmd.status() {
            Ok(s) => s,
            Err(e) => {
                errors.push(format!("{}: 启动 curl 失败 ({})", dir.display(), e));
                continue;
            }
        };
        if !status.success() {
            errors.push(format!(
                "{}: curl 退出码 {:?}",
                dir.display(),
                status.code()
            ));
            let _ = fs::remove_file(&part);
            continue;
        }
        if let Err(e) = fs::rename(&part, &dest) {
            errors.push(format!("{}: 重命名失败 ({})", dir.display(), e));
            continue;
        }
        return Ok(dest.to_string_lossy().to_string());
    }

    Err(format!("下载更新包失败：{}", errors.join("；")))
}

/// 启动刚下载好的安装包（只允许「下载」目录或应用缓存里的 exe/msi）
#[tauri::command]
fn launch_installer(path: String) -> Result<(), String> {
    let target = PathBuf::from(&path);
    let canon = target
        .canonicalize()
        .map_err(|e| format!("安装包不存在: {}", e))?;

    let ext = canon
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    if ext != "exe" && ext != "msi" {
        return Err("只允许运行 exe/msi 安装包".into());
    }

    // 允许的位置：用户「下载」目录，或我们的应用缓存（Downloads 不可写时的退路）
    let mut allowed = vec![downloads_dir()];
    if let Ok(cache) = std::env::var("LOCALAPPDATA") {
        allowed.push(PathBuf::from(cache).join("com.lan-llm.client"));
    }
    let ok = allowed
        .iter()
        .filter_map(|d| d.canonicalize().ok())
        .any(|d| canon.starts_with(&d));
    if !ok {
        return Err(format!("拒绝运行该路径的安装包：{}", canon.display()));
    }

    let mut cmd = Command::new(&canon);
    no_window(&mut cmd);
    cmd.spawn().map_err(|e| format!("启动安装包失败: {}", e))?;
    Ok(())
}

#[tauri::command]
fn path_exists(path: String) -> bool {
    PathBuf::from(path).exists()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pick_prefers_q4_k_m_and_skips_mmproj() {
        let files = vec![
            serde_json::json!({"type":"file","path":"m-Q8_0.gguf","size":900}),
            serde_json::json!({"type":"file","path":"m-Q4_K_M.gguf","size":500}),
            serde_json::json!({"type":"file","path":"mmproj-f16.gguf","size":100}),
            serde_json::json!({"type":"directory","path":"sub"}),
        ];
        let (file, size, quant) = pick_gguf(&files).expect("应该挑出一个 gguf");
        assert_eq!(file, "m-Q4_K_M.gguf");
        assert_eq!(size, 500);
        assert_eq!(quant, "Q4_K_M");
    }

    #[test]
    fn url_encode_handles_cjk_and_space() {
        assert_eq!(url_encode("Qwen3 8B"), "Qwen3%208B");
        assert_eq!(url_encode("中文"), "%E4%B8%AD%E6%96%87");
    }

    /// 走真实 Hugging Face API，验证「搜索 → 选量化 → 拼下载链接」整条链路
    #[test]
    fn hub_search_returns_usable_entries() {
        let tmp = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("hub-test");
        let results = hub_search_blocking(&tmp, "Qwen3-8B", 3).expect("检索失败");
        assert!(!results.is_empty(), "应该有结果");
        for e in &results {
            assert!(e.file.to_lowercase().ends_with(".gguf"), "file={}", e.file);
            assert!(e.size_gb > 0.1, "size={}", e.size_gb);
            assert!(e.url.starts_with("https://huggingface.co/"), "url={}", e.url);
            assert!(!e.quant.is_empty());
        }
    }

    /// 精选目录钉死的仓库 → 精确文件（真实网络）
    #[test]
    fn hub_repo_file_resolves_pinned_repos() {
        let tmp = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("hub-test");
        let cases = [
            ("Qwen/Qwen3-14B-GGUF", "Q4_K_M", "q4_k_m"),
            ("unsloth/gemma-3-12b-it-qat-GGUF", "Q4_K_M", "q4_k_m"),
            ("unsloth/DeepSeek-R1-Distill-Qwen-7B-GGUF", "Q4_K_M", "q4_k_m"),
            ("microsoft/phi-4-gguf", "Q4_K_M", ""),
        ];
        for (repo, quant, expect) in cases {
            let r = hub_repo_file_blocking(&tmp, repo, quant)
                .unwrap_or_else(|e| panic!("{} 解析失败: {}", repo, e));
            assert!(r.file.to_lowercase().ends_with(".gguf"), "{} -> {}", repo, r.file);
            assert!(r.size_gb > 0.1, "{} 体积异常: {}", repo, r.size_gb);
            assert!(r.url.contains("/resolve/main/"), "url={}", r.url);
            if !expect.is_empty() {
                assert!(
                    r.file.to_lowercase().contains(expect),
                    "{} 选错量化: {}",
                    repo,
                    r.file
                );
            }
        }
    }

    #[test]
    fn semver_parsing() {
        assert_eq!(parse_semver("v0.3.0"), Some((0, 3, 0)));
        assert_eq!(parse_semver("1.2.3-rc1"), Some((1, 2, 3)));
        assert_eq!(parse_semver("0.2.10"), Some((0, 2, 10)));
        assert!(parse_semver("garbage").is_none());
        // 语义版本比较：0.2.10 > 0.2.9
        assert!(parse_semver("0.2.10").unwrap() > parse_semver("0.2.9").unwrap());
    }

    /// 真实调用 GitHub Releases：拿一个很旧的版本号，应该报告有更新并带回更新内容
    #[test]
    fn check_update_reports_newer_release() {
        let tmp = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("update-test");
        let info = check_update_blocking(&tmp, "0.1.0").expect("检查更新失败");
        assert!(info.has_update, "0.1.0 应该检测到更新");
        assert!(!info.latest.is_empty());
        assert!(info.html_url.starts_with("https://github.com/"));
        assert!(
            info.download_url.contains("-setup.exe") || info.download_url.contains(".msi"),
            "应带回安装包下载链接，实际: {}",
            info.download_url
        );
        assert!(!info.notes.is_empty(), "应带回更新内容");
    }

    /// 应用内更新下载：真实拉取 GitHub Release 的安装包，校验落地文件是 Windows 可执行文件
    #[test]
    fn download_update_writes_installer_to_downloads() {
        let url = "https://github.com/ShiyouQi888/aeback/releases/download/v0.6.1/Aeback_0.6.1_x64-setup.exe";
        let name = "Aeback_0.6.1_x64-setup.exe";
        let cache = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target");

        let path = download_update_blocking(&cache, url, name).expect("下载更新包失败");
        let meta = fs::metadata(&path).expect("安装包没落地");
        assert!(meta.len() > 1_000_000, "安装包体积异常: {}", meta.len());

        let head = fs::read(&path).expect("读取安装包失败");
        assert_eq!(&head[..2], b"MZ", "不是 Windows 可执行文件");

        let _ = fs::remove_file(&path);
    }

    /// 外链白名单：拒绝 file:// 与本地路径，防止被当成启动器
    #[test]
    fn url_allow_list_rejects_non_http() {
        assert!(is_allowed_url("https://github.com/ShiyouQi888/aeback/releases"));
        assert!(is_allowed_url("http://127.0.0.1:8088/v1"));
        assert!(!is_allowed_url("file:///C:/Windows/System32/cmd.exe"));
        assert!(!is_allowed_url("C:/Windows/notepad.exe"));
        assert!(!is_allowed_url("javascript:alert(1)"));
        assert!(!is_allowed_url("ms-settings:"));
        assert!(!is_allowed_url("https://"));
    }

    /// 显存体检：估算必须保守，且要在剩余显存不足时明确算出可行的上下文上限
    #[test]
    fn vram_estimate_and_smi_parse() {
        // nvidia-smi 输出解析
        assert_eq!(parse_smi_memory("4113, 16311\n"), Some((4113, 16311)));
        assert_eq!(parse_smi_memory("no gpu"), None);

        // 14B Q4 + 32768 q8：约 9GB 权重 + 2.7GB KV
        let need = estimate_load_mb(8.4, 32768, "q8_0");
        assert!((11_000..13_000).contains(&(need as i32)), "need={need}");

        // 上下文减半 → 需求明显下降
        assert!(estimate_load_mb(8.4, 16384, "q8_0") < need);

        // f16 KV ≈ q8 的两倍
        let f16 = estimate_load_mb(8.4, 32768, "f16");
        assert!(f16 > need + 2_000, "f16={f16} q8={need}");

        // 3GB 小模型 + 8192 上下文，在 8GB 空闲卡上应该放得下（不会误拦）
        let small = estimate_load_mb(3.0, 8192, "q8_0");
        assert!(small < 8 * 1024);
    }

    /// 并发参数：默认 4 个 slot，并真正传给 llama-server
    #[test]
    fn llama_args_carry_parallel_flag() {
        let mut s = Settings::default();
        s.model_file = "E:/models/Qwen3-14B-Q4_K_M.gguf".to_string();
        s.model_alias = "qwen3-14b".to_string();
        s.ctx_size = 16384;
        assert_eq!(s.parallel, 4, "默认并发应为 4");
        assert_eq!(effective_parallel(&s), 4);

        let args = llama_args(&s, effective_parallel(&s));
        let has = |flag: &str, val: &str| {
            args.windows(2).any(|w| w[0] == flag && w[1] == val)
        };
        assert!(has("--parallel", "4"), "args={args:?}");
        assert!(has("--cont-batching", "--alias") || args.iter().any(|a| a == "--cont-batching"));
        assert!(has("--alias", "qwen3-14b"));
        assert!(has("-c", "16384"));
        // 每槽上下文 = 16384 / 4 = 4096
        assert_eq!(s.ctx_size / effective_parallel(&s), 4096);

        // 上下文太小的时候要自动收缩并发，避免每槽 < 512
        s.ctx_size = 1024;
        s.parallel = 8;
        assert_eq!(effective_parallel(&s), 2, "1024 / 8 < 512，应收缩到 2");

        // 并发填 0 时至少 1
        s.parallel = 0;
        s.ctx_size = 8192;
        assert_eq!(effective_parallel(&s), 1);
    }

    /// KV 量化与 Flash Attention 参数
    #[test]
    fn llama_args_carry_kv_quant_and_flash_attn() {
        let mut s = Settings::default();
        s.model_file = "E:/models/Qwen3-14B-Q4_K_M.gguf".to_string();
        s.model_alias = "qwen3-14b".to_string();
        s.ctx_size = 65536;
        s.parallel = 1;
        assert_eq!(s.kv_type, "q8_0", "默认应开启 KV q8_0");
        assert!(s.flash_attn, "默认应开启 Flash Attention");

        let args = llama_args(&s, effective_parallel(&s));
        let has = |flag: &str, val: &str| args.windows(2).any(|w| w[0] == flag && w[1] == val);
        assert!(has("-fa", "on"), "args={args:?}");
        assert!(has("-ctk", "q8_0"));
        assert!(has("-ctv", "q8_0"));
        assert!(has("-c", "65536"));

        // f16 不需要显式传 KV 量化参数
        s.kv_type = "f16".to_string();
        s.flash_attn = false;
        let args = llama_args(&s, effective_parallel(&s));
        assert!(!args.iter().any(|a| a == "-ctk"), "f16 不该传 -ctk");
        assert!(args.windows(2).any(|w| w[0] == "-fa" && w[1] == "off"));

        // 非法值忽略，不污染命令行
        s.kv_type = "bogus".to_string();
        assert!(kv_type_args(&s.kv_type).is_empty());
    }

    /// 下载任务用了全局状态，测试里串行执行
    static DL_TEST_LOCK: Mutex<()> = Mutex::new(());

    /// 上一条测试 panic 会毒化锁，测试里忽略毒化继续
    fn dl_test_guard() -> std::sync::MutexGuard<'static, ()> {
        DL_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 走真实网络验证下载管线：启动 curl → 轮询进度 → .part 改名为正式文件
    #[test]
    fn download_pipeline_writes_file() {
        let _guard = dl_test_guard();
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("dl-test");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("创建测试目录失败");

        let mut settings = Settings::default();
        settings.models_dir = dir.to_string_lossy().to_string();

        // 一个很小的公开文件，够验证管线；先取真实大小作为 total
        let url = "https://huggingface.co/Qwen/Qwen3-8B-GGUF/resolve/main/.gitattributes".to_string();
        let probe = dir.join("probe.bin");
        curl_download(&url, &probe).expect("探测下载失败");
        let real_total = fs::metadata(&probe).expect("探测文件缺失").len();
        let _ = fs::remove_file(&probe);
        download_model(settings, url, "test-download.txt".to_string(), real_total)
            .expect("启动下载失败");

        let mut finished = false;
        for _ in 0..120 {
            let p = download_progress();
            if !p.active {
                assert!(p.error.is_empty(), "下载出错: {}", p.error);
                assert_eq!(p.file_name, "test-download.txt");
                finished = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(500));
        }
        assert!(finished, "下载超时");

        let final_path = dir.join("test-download.txt");
        let len = fs::metadata(&final_path).expect("成品文件不存在").len();
        assert!(len > 0, "文件为空");
        assert!(
            !dir.join("test-download.txt.part").exists(),
            ".part 应该已被改名"
        );
    }

    /// 断点续传：先造一个只下了一部分的 .part，再走 download_model 续传，最终大小必须与远端一致
    #[test]
    fn download_resumes_from_partial_part() {
        let _guard = dl_test_guard();

        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("resume-test");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("创建测试目录失败");

        let url = "https://huggingface.co/Qwen/Qwen3-8B-GGUF/resolve/main/.gitattributes".to_string();

        // 1) 先完整下一次拿到权威大小
        let ref_path = dir.join("ref.bin");
        curl_download(&url, &ref_path).expect("参考下载失败");
        let total = fs::metadata(&ref_path).expect("参考文件缺失").len();
        let _ = fs::remove_file(&ref_path);
        assert!(total > 800, "文件太小，测试无意义: {}", total);

        // 2) 只下前 500 字节，模拟断线留下的 .part
        let part = dir.join("resume-test.bin.part");
        let mut cmd = Command::new("curl.exe");
        cmd.args(["-L", "--fail", "--silent", "-r", "0-499", "-o"])
            .arg(&part)
            .arg(&url)
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        no_window(&mut cmd);
        assert!(cmd.status().expect("curl 执行失败").success(), "取前 500 字节失败");
        assert_eq!(fs::metadata(&part).unwrap().len(), 500);

        // 3) 走正式下载流程，应从这里续传
        let mut settings = Settings::default();
        settings.models_dir = dir.to_string_lossy().to_string();
        download_model(
            settings,
            url,
            "resume-test.bin".to_string(),
            total,
        )
        .expect("启动续传失败");

        let mut finished = false;
        for _ in 0..120 {
            let p = download_progress();
            if !p.active {
                assert_eq!(p.status, "done", "续传失败: {}", p.error);
                finished = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(500));
        }
        assert!(finished, "续传超时");

        let final_size = fs::metadata(dir.join("resume-test.bin")).expect("成品不存在").len();
        assert_eq!(final_size, total, "续传后大小应与远端一致");
        assert!(!part.exists(), ".part 应该已被改名");
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            load_settings,
            save_settings,
            read_admin_token,
            bootstrap,
            probe_ports,
            list_local_models,
            list_ollama_models,
            gpu_info,
            engine_status,
            install_engine,
            hub_search,
            hub_repo_file,
            check_update,
            backend_models,
            download_model,
            download_progress,
            cancel_download,
            start_backend,
            stop_backend,
            start_gateway,
            stop_gateway,
            open_path,
            open_url,
            agent::agent_artifacts_list,
            browser::browser_show,
            browser::browser_bounds,
            browser::browser_navigate,
            browser::browser_action,
            browser::browser_devtools,
            browser::browser_hide,
            browser::browser_close,
            download_update,
            launch_installer,
            path_exists,
            agent::agent_projects_list,
            agent::agent_project_add,
            agent::agent_project_remove,
            agent::agent_convs_list,
            agent::agent_conv_create,
            agent::agent_conv_rename,
            agent::agent_conv_delete,
            agent::agent_messages_list,
            agent::agent_message_append,
            agent::tool_list_dir,
            agent::tool_read_file,
            agent::tool_search,
            agent::agent_preview_write,
            agent::agent_apply_write,
            agent::agent_preview_edit,
            agent::agent_apply_edit,
            agent::agent_check_command,
            agent::agent_run_command,
            agent::agent_rollback,
            agent::agent_snapshots_list,
        ])
        .build(tauri::generate_context!())
        .expect("Tauri 应用启动失败")
        .run(|_app, event| {
            // 退出时收掉自己拉起的子进程，避免留下孤儿进程
            if let tauri::RunEvent::Exit = event {
                stop_child(&BACKEND_CHILD);
                stop_child(&GATEWAY_CHILD);
            }
        });
}

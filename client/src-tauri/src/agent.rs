//! 智能体工作台 M1：本地存储（SQLite）+ 只读工具（带工作区沙箱）。
//!
//! 设计要点：
//! - 会话/消息都落在 `app_data_dir()/agent.db`，WAL 模式，不经过网关；
//! - 所有文件访问都必须落在用户选定的项目根目录内（canonicalize + 前缀校验）；
//! - 工具输出统一截断到 32KB，避免把上下文撑爆。

use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use tauri::Manager;

/// 单次读取文件上限，超过要求改用 search 缩小范围
const MAX_READ_BYTES: u64 = 2 * 1024 * 1024;
/// 工具输出统一截断长度
const MAX_TOOL_OUTPUT: usize = 32 * 1024;
/// 搜索时单文件超过这个大小跳过
const MAX_SEARCH_FILE_BYTES: u64 = 1024 * 1024;
/// 搜索最多扫描的文件数量（防止大仓库卡死）
const MAX_SEARCH_FILES: usize = 20_000;
/// 判断二进制时探测的字节数
const BINARY_PROBE: usize = 8192;
/// diff 最多输出的行数
const MAX_DIFF_LINES: usize = 400;
/// 命令默认超时 / 上限
const DEFAULT_CMD_TIMEOUT_MS: u64 = 120_000;
const MAX_CMD_TIMEOUT_MS: u64 = 600_000;
/// 命令输出上限（stdout / stderr 各一份）
const MAX_CMD_OUTPUT: usize = 32 * 1024;

/// 目录遍历时跳过的目录名
const SKIP_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    "target",
    "dist",
    "build",
    ".next",
    ".nuxt",
    "__pycache__",
    ".venv",
    "venv",
    ".idea",
    ".vs",
    "coverage",
    ".turbo",
];

/* ============================ 通用小工具 ============================ */

static ID_COUNTER: AtomicU64 = AtomicU64::new(0);

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 时间戳 + 随机后缀，不引入 uuid 依赖
fn new_id(prefix: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let seq = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    let mix = nanos ^ (seq.wrapping_mul(0x9E37_79B9_7F4A_7C15)) ^ (std::process::id() as u64);
    format!("{}_{:x}{:08x}", prefix, nanos, mix as u32)
}

/// 统一截断工具输出
fn truncate_output(mut out: String) -> String {
    if out.len() <= MAX_TOOL_OUTPUT {
        return out;
    }
    let mut cut = MAX_TOOL_OUTPUT;
    while cut > 0 && !out.is_char_boundary(cut) {
        cut -= 1;
    }
    out.truncate(cut);
    out.push_str(&format!(
        "\n…（输出超过 {} KB，已截断。请缩小范围，例如用 search 定位后再 read_file）",
        MAX_TOOL_OUTPUT / 1024
    ));
    out
}

fn is_hidden(name: &str) -> bool {
    name.starts_with('.')
}

fn human_size(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    let b = bytes as f64;
    if b < KB {
        format!("{} B", bytes)
    } else if b < KB * KB {
        format!("{:.1} KB", b / KB)
    } else {
        format!("{:.1} MB", b / KB / KB)
    }
}

/* ============================ 本地存储 ============================ */

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentProject {
    pub id: String,
    pub name: String,
    pub root_path: String,
    pub created_at: i64,
    pub last_opened: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConversation {
    pub id: String,
    pub project_id: Option<String>,
    pub title: String,
    pub model: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub archived: bool,
    pub total_tokens: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentMessage {
    pub id: String,
    pub conv_id: String,
    pub role: String,
    pub content: String,
    pub reasoning: Option<String>,
    pub tool_calls: Option<String>,
    pub tool_call_id: Option<String>,
    pub tokens: i64,
    pub created_at: i64,
    pub seq: i64,
}

fn db_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("定位应用数据目录失败: {}", e))?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建应用数据目录失败: {}", e))?;
    Ok(dir.join("agent.db"))
}

fn open_db(app: &tauri::AppHandle) -> Result<Connection, String> {
    let path = db_path(app)?;
    open_db_at(&path)
}

fn open_db_at(path: &Path) -> Result<Connection, String> {
    let conn = Connection::open(path).map_err(|e| format!("打开本地数据库失败: {}", e))?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;",
    )
    .map_err(|e| format!("初始化数据库参数失败: {}", e))?;
    ensure_schema(&conn)?;
    Ok(conn)
}

fn ensure_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS projects (
            id          TEXT PRIMARY KEY,
            name        TEXT NOT NULL,
            root_path   TEXT NOT NULL UNIQUE,
            created_at  INTEGER NOT NULL,
            last_opened INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS conversations (
            id           TEXT PRIMARY KEY,
            project_id   TEXT REFERENCES projects(id) ON DELETE CASCADE,
            title        TEXT NOT NULL,
            model        TEXT,
            created_at   INTEGER NOT NULL,
            updated_at   INTEGER NOT NULL,
            archived     INTEGER NOT NULL DEFAULT 0,
            total_tokens INTEGER NOT NULL DEFAULT 0
         );
         CREATE TABLE IF NOT EXISTS messages (
            id           TEXT PRIMARY KEY,
            conv_id      TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
            role         TEXT NOT NULL,
            content      TEXT NOT NULL,
            reasoning    TEXT,
            tool_calls   TEXT,
            tool_call_id TEXT,
            tokens       INTEGER NOT NULL DEFAULT 0,
            created_at   INTEGER NOT NULL,
            seq          INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conv_id, seq);",
    )
    .map_err(|e| format!("创建数据表失败: {}", e))?;

    // M2：写入/命令的快照（用于回滚）
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS artifacts (
            id         TEXT PRIMARY KEY,
            conv_id    TEXT NOT NULL,
            path       TEXT NOT NULL,
            kind       TEXT NOT NULL,
            bytes      INTEGER NOT NULL,
            created_at INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_artifacts_conv ON artifacts(conv_id, created_at);
         CREATE TABLE IF NOT EXISTS snapshots (
            id          TEXT PRIMARY KEY,
            conv_id     TEXT NOT NULL,
            tool_run_id TEXT,
            rel_path    TEXT NOT NULL,
            abs_path    TEXT NOT NULL,
            before_hash TEXT,
            backup_path TEXT,
            created_at  INTEGER NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_snapshots_conv ON snapshots(conv_id, created_at);",
    )
    .map_err(|e| format!("创建快照表失败: {}", e))
}

/* ---- 项目 ---- */

fn project_list(conn: &Connection) -> Result<Vec<AgentProject>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, name, root_path, created_at, last_opened
             FROM projects ORDER BY last_opened DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(AgentProject {
                id: row.get(0)?,
                name: row.get(1)?,
                root_path: row.get(2)?,
                created_at: row.get(3)?,
                last_opened: row.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

fn project_add(conn: &Connection, name: &str, root: &str) -> Result<AgentProject, String> {
    let root_path = Path::new(root)
        .canonicalize()
        .map_err(|e| format!("项目目录不可用（{}）: {}", root, e))?;
    if !root_path.is_dir() {
        return Err(format!("不是文件夹: {}", root_path.display()));
    }
    let root_str = root_path.to_string_lossy().to_string();
    let trimmed = name.trim();
    let name = if trimmed.is_empty() {
        root_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("未命名项目")
            .to_string()
    } else {
        trimmed.to_string()
    };

    let now = now_millis();
    // 同一目录重复添加时只更新名字与打开时间
    if let Some(existing) = conn
        .query_row(
            "SELECT id, name, root_path, created_at, last_opened FROM projects WHERE root_path = ?1",
            params![root_str],
            |row| {
                Ok(AgentProject {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    root_path: row.get(2)?,
                    created_at: row.get(3)?,
                    last_opened: row.get(4)?,
                })
            },
        )
        .optional()
        .map_err(|e| e.to_string())?
    {
        conn.execute(
            "UPDATE projects SET name = ?1, last_opened = ?2 WHERE id = ?3",
            params![name, now, existing.id],
        )
        .map_err(|e| e.to_string())?;
        return Ok(AgentProject {
            name,
            last_opened: now,
            ..existing
        });
    }

    let project = AgentProject {
        id: new_id("prj"),
        name,
        root_path: root_str,
        created_at: now,
        last_opened: now,
    };
    conn.execute(
        "INSERT INTO projects (id, name, root_path, created_at, last_opened)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            project.id,
            project.name,
            project.root_path,
            project.created_at,
            project.last_opened
        ],
    )
    .map_err(|e| format!("保存项目失败: {}", e))?;
    Ok(project)
}

fn project_remove(conn: &Connection, id: &str) -> Result<(), String> {
    // 外键开启时数据库会级联删除该项目的会话与消息
    conn.execute("DELETE FROM projects WHERE id = ?1", params![id])
        .map_err(|e| format!("删除项目失败: {}", e))?;
    Ok(())
}

/* ---- 会话 ---- */

fn map_conversation(row: &rusqlite::Row<'_>) -> Result<AgentConversation, rusqlite::Error> {
    Ok(AgentConversation {
        id: row.get(0)?,
        project_id: row.get(1)?,
        title: row.get(2)?,
        model: row.get(3)?,
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
        archived: row.get::<_, i64>(6)? != 0,
        total_tokens: row.get(7)?,
    })
}

const CONV_COLUMNS: &str = "id, project_id, title, model, created_at, updated_at, archived, total_tokens";

fn conv_list(conn: &Connection, project_id: Option<&str>) -> Result<Vec<AgentConversation>, String> {
    let sql = format!(
        "SELECT {} FROM conversations WHERE archived = 0 AND (?1 IS NULL OR project_id = ?1)
         ORDER BY updated_at DESC",
        CONV_COLUMNS
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![project_id], |row| map_conversation(row))
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

fn conv_create(
    conn: &Connection,
    project_id: Option<&str>,
    title: &str,
    model: Option<&str>,
) -> Result<AgentConversation, String> {
    let now = now_millis();
    let conv = AgentConversation {
        id: new_id("conv"),
        project_id: project_id.map(|s| s.to_string()),
        title: if title.trim().is_empty() {
            "新会话".to_string()
        } else {
            title.trim().to_string()
        },
        model: model.map(|s| s.to_string()),
        created_at: now,
        updated_at: now,
        archived: false,
        total_tokens: 0,
    };
    conn.execute(
        "INSERT INTO conversations (id, project_id, title, model, created_at, updated_at, archived, total_tokens)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, 0)",
        params![
            conv.id,
            conv.project_id,
            conv.title,
            conv.model,
            conv.created_at,
            conv.updated_at
        ],
    )
    .map_err(|e| format!("创建会话失败: {}", e))?;
    Ok(conv)
}

fn conv_rename(conn: &Connection, id: &str, title: &str) -> Result<(), String> {
    conn.execute(
        "UPDATE conversations SET title = ?1, updated_at = ?2 WHERE id = ?3",
        params![title.trim(), now_millis(), id],
    )
    .map_err(|e| format!("重命名会话失败: {}", e))?;
    Ok(())
}

fn conv_delete(conn: &Connection, id: &str) -> Result<(), String> {
    conn.execute("DELETE FROM conversations WHERE id = ?1", params![id])
        .map_err(|e| format!("删除会话失败: {}", e))?;
    Ok(())
}

/* ---- 消息 ---- */

fn messages_list(conn: &Connection, conv_id: &str) -> Result<Vec<AgentMessage>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, conv_id, role, content, reasoning, tool_calls, tool_call_id, tokens, created_at, seq
             FROM messages WHERE conv_id = ?1 ORDER BY seq ASC, created_at ASC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![conv_id], |row| {
            Ok(AgentMessage {
                id: row.get(0)?,
                conv_id: row.get(1)?,
                role: row.get(2)?,
                content: row.get(3)?,
                reasoning: row.get(4)?,
                tool_calls: row.get(5)?,
                tool_call_id: row.get(6)?,
                tokens: row.get(7)?,
                created_at: row.get(8)?,
                seq: row.get(9)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

#[allow(clippy::too_many_arguments)]
fn message_append(
    conn: &mut Connection,
    conv_id: &str,
    role: &str,
    content: &str,
    reasoning: Option<&str>,
    tool_calls: Option<&str>,
    tool_call_id: Option<&str>,
    tokens: i64,
) -> Result<AgentMessage, String> {
    let now = now_millis();
    let msg = AgentMessage {
        id: new_id("msg"),
        conv_id: conv_id.to_string(),
        role: role.to_string(),
        content: content.to_string(),
        reasoning: reasoning.map(|s| s.to_string()),
        tool_calls: tool_calls.map(|s| s.to_string()),
        tool_call_id: tool_call_id.map(|s| s.to_string()),
        tokens,
        created_at: now,
        seq: 0,
    };

    let tx = conn
        .transaction()
        .map_err(|e| format!("开启写入事务失败: {}", e))?;
    let next_seq: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(seq), 0) + 1 FROM messages WHERE conv_id = ?1",
            params![conv_id],
            |row| row.get(0),
        )
        .map_err(|e| format!("读取消息序号失败: {}", e))?;
    tx.execute(
        "INSERT INTO messages (id, conv_id, role, content, reasoning, tool_calls, tool_call_id, tokens, created_at, seq)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            msg.id,
            msg.conv_id,
            msg.role,
            msg.content,
            msg.reasoning,
            msg.tool_calls,
            msg.tool_call_id,
            msg.tokens,
            msg.created_at,
            next_seq
        ],
    )
    .map_err(|e| format!("写入消息失败: {}", e))?;
    tx.execute(
        "UPDATE conversations SET updated_at = ?1, total_tokens = total_tokens + ?2 WHERE id = ?3",
        params![now, tokens, conv_id],
    )
    .map_err(|e| format!("更新会话时间失败: {}", e))?;
    tx.commit().map_err(|e| format!("提交事务失败: {}", e))?;

    Ok(AgentMessage { seq: next_seq, ..msg })
}

/* ============================ 工作区沙箱 ============================ */

fn sandbox_root(root: &str) -> Result<PathBuf, String> {
    let dir = Path::new(root)
        .canonicalize()
        .map_err(|e| format!("项目目录不可用（{}）: {}", root, e))?;
    if !dir.is_dir() {
        return Err(format!("项目根目录不是文件夹: {}", dir.display()));
    }
    Ok(dir)
}

/// 把用户/模型给的相对路径解析成项目内的绝对路径。
/// 拒绝 `..` 逃逸，并校验 canonicalize 后仍在项目根之内（可挡住符号链接）。
fn resolve_in_project(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let rel = rel.trim();
    if rel.split(['/', '\\']).any(|seg| seg == "..") {
        return Err(format!("拒绝访问项目目录之外的路径: {}", rel));
    }
    let candidate = if rel.is_empty() {
        root.to_path_buf()
    } else if Path::new(rel).is_absolute() {
        PathBuf::from(rel)
    } else {
        root.join(rel)
    };
    let canon = candidate
        .canonicalize()
        .map_err(|e| format!("路径不存在或无法访问（{}）: {}", rel, e))?;
    if !canon.starts_with(root) {
        return Err(format!("拒绝访问项目目录之外的路径: {}", rel));
    }
    Ok(canon)
}

fn relative_display(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| path.to_string_lossy().to_string())
}

fn looks_binary(path: &Path) -> bool {
    let Ok(mut file) = fs::File::open(path) else {
        return true;
    };
    let mut buf = [0u8; BINARY_PROBE];
    let n = file.read(&mut buf).unwrap_or(0);
    buf[..n].contains(&0u8)
}

/* ============================ 只读工具 ============================ */

fn tool_list_dir_impl(root: &Path, path: &str, depth: Option<u32>) -> Result<String, String> {
    let target = resolve_in_project(root, path)?;
    if !target.is_dir() {
        return Err(format!("不是文件夹: {}", relative_display(root, &target)));
    }
    let depth = depth.unwrap_or(2).clamp(1, 4);
    let mut out = String::new();
    let mut count = 0usize;

    fn walk(
        root: &Path,
        dir: &Path,
        depth_left: u32,
        indent: usize,
        out: &mut String,
        count: &mut usize,
    ) {
        if *count > 800 {
            return;
        }
        let mut entries: Vec<_> = match fs::read_dir(dir) {
            Ok(rd) => rd.filter_map(|e| e.ok()).collect(),
            Err(_) => return,
        };
        entries.sort_by_key(|e| {
            let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
            (!is_dir, e.file_name().to_string_lossy().to_lowercase())
        });

        for entry in entries {
            if *count > 800 {
                return;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            if is_dir && SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            let pad = "  ".repeat(indent);
            if is_dir {
                let rel = relative_display(root, &entry.path());
                out.push_str(&format!("{}{}/\n", pad, rel.rsplit('/').next().unwrap_or(&name)));
                *count += 1;
                if depth_left > 1 {
                    walk(root, &entry.path(), depth_left - 1, indent + 1, out, count);
                }
            } else {
                let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                out.push_str(&format!("{}{}  ({})\n", pad, name, human_size(size)));
                *count += 1;
            }
        }
    }

    walk(root, &target, depth, 0, &mut out, &mut count);
    if out.is_empty() {
        out.push_str("（空目录）\n");
    }
    if count > 800 {
        out.push_str("…（条目过多，已截断，请指定更深的子目录）\n");
    }
    Ok(truncate_output(out))
}

fn tool_read_file_impl(
    root: &Path,
    path: &str,
    offset: Option<u32>,
    limit: Option<u32>,
) -> Result<String, String> {
    let target = resolve_in_project(root, path)?;
    if !target.is_file() {
        return Err(format!("不是文件: {}", relative_display(root, &target)));
    }
    let size = fs::metadata(&target)
        .map_err(|e| format!("读取文件信息失败: {}", e))?
        .len();
    if size > MAX_READ_BYTES {
        return Err(format!(
            "文件过大（{}），请改用 search 定位后分段读取",
            human_size(size)
        ));
    }
    if looks_binary(&target) {
        return Err(format!(
            "疑似二进制文件，无法按文本读取: {}",
            relative_display(root, &target)
        ));
    }

    let offset = offset.unwrap_or(1).max(1) as usize;
    let limit = limit.unwrap_or(400).clamp(1, 2000) as usize;

    let file = fs::File::open(&target).map_err(|e| format!("打开文件失败: {}", e))?;
    let reader = BufReader::new(file);
    let mut out = String::new();
    let mut shown = 0usize;
    let mut total_lines = 0usize;

    for line in reader.lines() {
        let line = match line {
            Ok(l) => l,
            Err(_) => break, // 非法 UTF-8：到此处为止
        };
        total_lines += 1;
        if total_lines < offset {
            continue;
        }
        if shown >= limit {
            continue;
        }
        out.push_str(&format!("{}: {}\n", total_lines, line));
        shown += 1;
    }

    if out.is_empty() {
        return Ok(format!(
            "（文件共 {} 行，offset={} 超出范围）",
            total_lines, offset
        ));
    }
    if total_lines > offset + shown - 1 {
        out.push_str(&format!(
            "…（共 {} 行，已显示 {}-{}，可用 offset 继续）\n",
            total_lines,
            offset,
            offset + shown - 1
        ));
    }
    Ok(truncate_output(out))
}

fn tool_search_impl(root: &Path, pattern: &str, max_results: Option<u32>) -> Result<String, String> {
    let needle = pattern.trim();
    if needle.is_empty() {
        return Err("搜索关键词为空".into());
    }
    let needle_lower = needle.to_lowercase();
    let limit = max_results.unwrap_or(80).clamp(1, 500) as usize;

    let mut hits: Vec<String> = Vec::new();
    let mut scanned = 0usize;
    let mut stack: Vec<PathBuf> = vec![root.to_path_buf()];

    while let Some(dir) = stack.pop() {
        if hits.len() >= limit || scanned >= MAX_SEARCH_FILES {
            break;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.filter_map(|e| e.ok()) {
            if hits.len() >= limit || scanned >= MAX_SEARCH_FILES {
                break;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            let path = entry.path();
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_dir() {
                if SKIP_DIRS.contains(&name.as_str()) || is_hidden(&name) {
                    continue;
                }
                stack.push(path);
                continue;
            }
            if !ft.is_file() || is_hidden(&name) {
                continue;
            }
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            if size > MAX_SEARCH_FILE_BYTES {
                continue;
            }
            scanned += 1;
            if looks_binary(&path) {
                continue;
            }
            let Ok(file) = fs::File::open(&path) else {
                continue;
            };
            let rel = relative_display(root, &path);
            for (idx, line) in BufReader::new(file).lines().enumerate() {
                let Ok(line) = line else { break };
                if line.to_lowercase().contains(&needle_lower) {
                    let trimmed: String = line.trim().chars().take(240).collect();
                    hits.push(format!("{}:{}: {}", rel, idx + 1, trimmed));
                    if hits.len() >= limit {
                        break;
                    }
                }
            }
        }
    }

    if hits.is_empty() {
        return Ok(format!(
            "未找到匹配「{}」的内容（已扫描 {} 个文件）",
            needle, scanned
        ));
    }
    let mut out = format!("匹配 {} 处（已扫描 {} 个文件）：\n", hits.len(), scanned);
    for hit in hits {
        out.push_str(&hit);
        out.push('\n');
    }
    Ok(truncate_output(out))
}

/* ============================ IPC 命令 ============================ */

#[tauri::command]
pub fn agent_projects_list(app: tauri::AppHandle) -> Result<Vec<AgentProject>, String> {
    let conn = open_db(&app)?;
    project_list(&conn)
}

#[tauri::command]
pub fn agent_project_add(
    app: tauri::AppHandle,
    name: String,
    root: String,
) -> Result<AgentProject, String> {
    let conn = open_db(&app)?;
    project_add(&conn, &name, &root)
}

#[tauri::command]
pub fn agent_project_remove(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let conn = open_db(&app)?;
    project_remove(&conn, &id)
}

#[tauri::command]
pub fn agent_convs_list(
    app: tauri::AppHandle,
    project_id: Option<String>,
) -> Result<Vec<AgentConversation>, String> {
    let conn = open_db(&app)?;
    conv_list(&conn, project_id.as_deref())
}

#[tauri::command]
pub fn agent_conv_create(
    app: tauri::AppHandle,
    project_id: Option<String>,
    title: String,
    model: Option<String>,
) -> Result<AgentConversation, String> {
    let conn = open_db(&app)?;
    conv_create(&conn, project_id.as_deref(), &title, model.as_deref())
}

#[tauri::command]
pub fn agent_conv_rename(app: tauri::AppHandle, id: String, title: String) -> Result<(), String> {
    let conn = open_db(&app)?;
    conv_rename(&conn, &id, &title)
}

#[tauri::command]
pub fn agent_conv_delete(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let conn = open_db(&app)?;
    conv_delete(&conn, &id)
}

#[tauri::command]
pub fn agent_messages_list(
    app: tauri::AppHandle,
    conv_id: String,
) -> Result<Vec<AgentMessage>, String> {
    let conn = open_db(&app)?;
    messages_list(&conn, &conv_id)
}

#[tauri::command]
pub fn agent_message_append(
    app: tauri::AppHandle,
    conv_id: String,
    role: String,
    content: String,
    reasoning: Option<String>,
    tool_calls: Option<String>,
    tool_call_id: Option<String>,
    tokens: Option<i64>,
) -> Result<AgentMessage, String> {
    let mut conn = open_db(&app)?;
    message_append(
        &mut conn,
        &conv_id,
        &role,
        &content,
        reasoning.as_deref(),
        tool_calls.as_deref(),
        tool_call_id.as_deref(),
        tokens.unwrap_or(0),
    )
}

#[tauri::command]
pub fn tool_list_dir(
    project_root: String,
    path: String,
    depth: Option<u32>,
) -> Result<String, String> {
    let root = sandbox_root(&project_root)?;
    tool_list_dir_impl(&root, &path, depth)
}

#[tauri::command]
pub fn tool_read_file(
    project_root: String,
    path: String,
    offset: Option<u32>,
    limit: Option<u32>,
) -> Result<String, String> {
    let root = sandbox_root(&project_root)?;
    tool_read_file_impl(&root, &path, offset, limit)
}

#[tauri::command]
pub fn tool_search(
    project_root: String,
    pattern: String,
    max_results: Option<u32>,
) -> Result<String, String> {
    let root = sandbox_root(&project_root)?;
    tool_search_impl(&root, &pattern, max_results)
}

/* ============================ M2：写入 / 命令 / 快照回滚 ============================ */

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewResult {
    pub rel_path: String,
    pub exists: bool,
    pub before_bytes: u64,
    pub added: u32,
    pub removed: u32,
    pub diff: Vec<String>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyResult {
    pub snapshot_id: String,
    pub rel_path: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandCheck {
    pub dangerous: bool,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandResult {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
    pub duration_ms: u64,
    pub timed_out: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotInfo {
    pub id: String,
    pub conv_id: String,
    pub rel_path: String,
    pub before_hash: Option<String>,
    pub created_at: i64,
}

/// 写文件前的前置校验：允许文件（乃至父目录）尚不存在，
/// 但最近一层已存在的祖先必须在项目内，且最终路径不能跑出项目根。
fn resolve_for_write(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let rel = rel.trim();
    if rel.is_empty() {
        return Err("文件路径不能为空".into());
    }
    if rel.split(['/', '\\']).any(|seg| seg == "..") {
        return Err(format!("拒绝写入项目目录之外的路径: {}", rel));
    }
    let candidate = if Path::new(rel).is_absolute() {
        PathBuf::from(rel)
    } else {
        root.join(rel)
    };

    // 向上找最近的已存在祖先（用于 canonicalize 校验）
    let mut missing: Vec<std::ffi::OsString> = Vec::new();
    let mut anchor = candidate.as_path();
    while !anchor.exists() {
        let name = anchor
            .file_name()
            .ok_or_else(|| format!("非法路径: {}", rel))?
            .to_os_string();
        missing.push(name);
        anchor = anchor
            .parent()
            .ok_or_else(|| format!("非法路径: {}", rel))?;
    }
    let base = anchor
        .canonicalize()
        .map_err(|e| format!("目录不可用（{}）: {}", anchor.display(), e))?;
    if !base.starts_with(root) {
        return Err(format!("拒绝写入项目目录之外的路径: {}", rel));
    }

    let mut out = base;
    for name in missing.iter().rev() {
        out.push(name);
    }
    if !out.starts_with(root) {
        return Err(format!("拒绝写入项目目录之外的路径: {}", rel));
    }
    if out.is_dir() {
        return Err(format!("目标是目录而非文件: {}", rel));
    }
    Ok(out)
}

fn hash_hex(bytes: &[u8]) -> String {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    bytes.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

/// 读取文本并识别 BOM 与换行风格
fn read_text_meta(path: &Path) -> Result<(String, bool, &'static str), String> {
    let bytes = fs::read(path).map_err(|e| format!("读取文件失败（{}）: {}", path.display(), e))?;
    let (bom, body) = if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        (true, &bytes[3..])
    } else {
        (false, &bytes[..])
    };
    let text = String::from_utf8_lossy(body).to_string();
    let eol = if text.contains("\r\n") { "\r\n" } else { "\n" };
    Ok((text, bom, eol))
}

fn write_text_preserve(path: &Path, content: &str, bom: bool, eol: &str) -> Result<u64, String> {
    let unified = content.replace("\r\n", "\n");
    let text = if eol == "\r\n" {
        unified.replace('\n', "\r\n")
    } else {
        unified
    };
    let mut data: Vec<u8> = Vec::with_capacity(text.len() + 3);
    if bom {
        data.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    }
    data.extend_from_slice(text.as_bytes());
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {}", e))?;
    }
    fs::write(path, &data).map_err(|e| format!("写入文件失败（{}）: {}", path.display(), e))?;
    Ok(data.len() as u64)
}

/// 逐行 diff：公共前后缀 + 中间 LCS（规模过大时退化为整段替换）
fn line_diff(before: &str, after: &str) -> (Vec<String>, u32, u32, bool) {
    let a: Vec<&str> = before.lines().collect();
    let b: Vec<&str> = after.lines().collect();

    let mut start = 0usize;
    while start < a.len() && start < b.len() && a[start] == b[start] {
        start += 1;
    }
    let mut end_a = a.len();
    let mut end_b = b.len();
    while end_a > start && end_b > start && a[end_a - 1] == b[end_b - 1] {
        end_a -= 1;
        end_b -= 1;
    }

    let mut ops: Vec<(char, String)> = Vec::new();
    for line in &a[start.saturating_sub(2)..start] {
        ops.push((' ', (*line).to_string()));
    }

    let ma = &a[start..end_a];
    let mb = &b[start..end_b];
    if ma.len().saturating_mul(mb.len()) <= 1_000_000 {
        let n = ma.len();
        let m = mb.len();
        let mut dp = vec![vec![0u32; m + 1]; n + 1];
        for i in (0..n).rev() {
            for j in (0..m).rev() {
                dp[i][j] = if ma[i] == mb[j] {
                    dp[i + 1][j + 1] + 1
                } else {
                    dp[i + 1][j].max(dp[i][j + 1])
                };
            }
        }
        let (mut i, mut j) = (0usize, 0usize);
        while i < n && j < m {
            if ma[i] == mb[j] {
                ops.push((' ', ma[i].to_string()));
                i += 1;
                j += 1;
            } else if dp[i + 1][j] >= dp[i][j + 1] {
                ops.push(('-', ma[i].to_string()));
                i += 1;
            } else {
                ops.push(('+', mb[j].to_string()));
                j += 1;
            }
        }
        while i < n {
            ops.push(('-', ma[i].to_string()));
            i += 1;
        }
        while j < m {
            ops.push(('+', mb[j].to_string()));
            j += 1;
        }
    } else {
        for line in ma {
            ops.push(('-', (*line).to_string()));
        }
        for line in mb {
            ops.push(('+', (*line).to_string()));
        }
    }

    for line in a.get(end_a..(end_a + 2).min(a.len())).unwrap_or(&[]) {
        ops.push((' ', (*line).to_string()));
    }

    let added = ops.iter().filter(|(c, _)| *c == '+').count() as u32;
    let removed = ops.iter().filter(|(c, _)| *c == '-').count() as u32;
    let mut lines: Vec<String> = ops
        .into_iter()
        .map(|(sign, line)| match sign {
            ' ' => format!("  {}", line),
            '-' => format!("- {}", line),
            _ => format!("+ {}", line),
        })
        .collect();

    let truncated = lines.len() > MAX_DIFF_LINES;
    if truncated {
        lines.truncate(MAX_DIFF_LINES);
        lines.push(format!("…（diff 已截断，共 {} 行变更）", added as usize + removed as usize));
    }
    (lines, added, removed, truncated)
}

fn preview_write_impl(root: &Path, rel: &str, content: &str) -> Result<PreviewResult, String> {
    let target = resolve_for_write(root, rel)?;
    let exists = target.is_file();
    let (before, _bom, _eol) = if exists {
        read_text_meta(&target)?
    } else {
        (String::new(), false, "\n")
    };
    let (diff, added, removed, truncated) = line_diff(&before, content);
    Ok(PreviewResult {
        rel_path: relative_display(root, &target),
        exists,
        before_bytes: before.len() as u64,
        added,
        removed,
        diff,
        truncated,
    })
}

/// 把原文件备份进快照目录，返回 (snapshot_id, before_hash, backup_path)
fn backup_before_write(
    conn: &Connection,
    app_data: &Path,
    conv_id: &str,
    _root: &Path,
    target: &Path,
    rel_display: &str,
) -> Result<(String, Option<String>, Option<String>), String> {
    let snapshot_id = new_id("snap");
    let dir = app_data.join("snapshots").join(conv_id).join(&snapshot_id);
    fs::create_dir_all(&dir).map_err(|e| format!("创建快照目录失败: {}", e))?;

    let (before_hash, backup_path) = if target.is_file() {
        let bytes = fs::read(target).map_err(|e| format!("读取原文件失败: {}", e))?;
        let hash = hash_hex(&bytes);
        let file_name = target
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "file".to_string());
        let backup = dir.join(&file_name);
        fs::write(&backup, &bytes).map_err(|e| format!("保存快照失败: {}", e))?;
        (
            Some(hash),
            Some(backup.to_string_lossy().to_string()),
        )
    } else {
        (None, None)
    };

    conn.execute(
        "INSERT INTO snapshots (id, conv_id, tool_run_id, rel_path, abs_path, before_hash, backup_path, created_at)
         VALUES (?1, ?2, NULL, ?3, ?4, ?5, ?6, ?7)",
        params![
            snapshot_id,
            conv_id,
            rel_display,
            target.to_string_lossy().to_string(),
            before_hash,
            backup_path,
            now_millis()
        ],
    )
    .map_err(|e| format!("记录快照失败: {}", e))?;

    Ok((snapshot_id, before_hash, backup_path))
}

fn apply_write_impl(
    conn: &Connection,
    app_data: &Path,
    conv_id: &str,
    root: &Path,
    rel: &str,
    content: &str,
) -> Result<ApplyResult, String> {
    let target = resolve_for_write(root, rel)?;
    let rel_display = relative_display(root, &target);
    let (before_text, before_bom, before_eol) = if target.is_file() {
        read_text_meta(&target)?
    } else {
        (String::new(), false, "\n")
    };
    let _ = before_text;
    let keep_bom = before_bom && target.is_file();
    let eol = if target.is_file() { before_eol } else { "\n" };

    let (snapshot_id, _hash, _backup) =
        backup_before_write(conn, app_data, conv_id, root, &target, &rel_display)?;
    let bytes = write_text_preserve(&target, content, keep_bom, eol)?;
    record_artifact(conn, conv_id, &rel_display, bytes)?;

    Ok(ApplyResult {
        snapshot_id,
        rel_path: rel_display,
        bytes,
    })
}

/// 产物类型：按扩展名归类，便于界面筛选
fn artifact_kind(path: &str) -> &'static str {
    let lower = path.to_lowercase();
    let ext = lower.rsplit('.').next().unwrap_or("");
    match ext {
        "md" | "markdown" | "mdx" => "md",
        "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "py" | "rs" | "go" | "java" | "c" | "cc"
        | "cpp" | "h" | "hpp" | "cs" | "php" | "rb" | "sh" | "ps1" | "sql" | "html" | "css"
        | "scss" | "vue" | "svelte" | "json" | "yaml" | "yml" | "toml" => "code",
        _ => "other",
    }
}

/// 记录一次文件产物（代码/MD 等），供界面「产物」列表使用
fn record_artifact(conn: &Connection, conv_id: &str, rel_path: &str, bytes: u64) -> Result<(), String> {
    let id = format!("art-{}", now_millis());
    conn.execute(
        "INSERT INTO artifacts (id, conv_id, path, kind, bytes, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![id, conv_id, rel_path, artifact_kind(rel_path), bytes as i64, now_millis()],
    )
    .map_err(|e| format!("记录产物失败: {}", e))?;
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactRow {
    pub id: String,
    pub conv_id: String,
    pub path: String,
    pub kind: String,
    pub bytes: i64,
    pub created_at: i64,
}

/// 列出某会话产生的文件产物（代码 / Markdown / 其它）
#[tauri::command]
pub fn agent_artifacts_list(app: tauri::AppHandle, conv_id: String) -> Result<Vec<ArtifactRow>, String> {
    let conn = open_db(&app)?;
    let mut stmt = conn
        .prepare(
            "SELECT id, conv_id, path, kind, bytes, created_at FROM artifacts
             WHERE conv_id = ?1 ORDER BY created_at DESC LIMIT 100",
        )
        .map_err(|e| format!("查询产物失败: {}", e))?;
    let rows = stmt
        .query_map(params![conv_id], |r| {
            Ok(ArtifactRow {
                id: r.get(0)?,
                conv_id: r.get(1)?,
                path: r.get(2)?,
                kind: r.get(3)?,
                bytes: r.get(4)?,
                created_at: r.get(5)?,
            })
        })
        .map_err(|e| format!("读取产物失败: {}", e))?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(|e| format!("读取产物失败: {}", e))?);
    }
    Ok(out)
}

fn preview_edit_impl(
    root: &Path,
    rel: &str,
    old_string: &str,
    new_string: &str,
    replace_all: bool,
) -> Result<PreviewResult, String> {
    let target = resolve_in_project(root, rel)?;
    let (before, _bom, _eol) = read_text_meta(&target)?;
    if old_string.is_empty() {
        return Err("old_string 不能为空".into());
    }
    let count = before.matches(old_string).count();
    if count == 0 {
        return Err("未找到要替换的内容".into());
    }
    if count > 1 && !replace_all {
        return Err(format!(
            "「{}」在文件中出现 {} 次，请提供更多上下文或设置 replace_all",
            old_string, count
        ));
    }
    let after = if replace_all {
        before.replace(old_string, new_string)
    } else {
        before.replacen(old_string, new_string, 1)
    };
    let (diff, added, removed, truncated) = line_diff(&before, &after);
    Ok(PreviewResult {
        rel_path: relative_display(root, &target),
        exists: true,
        before_bytes: before.len() as u64,
        added,
        removed,
        diff,
        truncated,
    })
}

fn apply_edit_impl(
    conn: &Connection,
    app_data: &Path,
    conv_id: &str,
    root: &Path,
    rel: &str,
    old_string: &str,
    new_string: &str,
    replace_all: bool,
) -> Result<ApplyResult, String> {
    let target = resolve_in_project(root, rel)?;
    let (before, bom, eol) = read_text_meta(&target)?;
    if old_string.is_empty() {
        return Err("old_string 不能为空".into());
    }
    let count = before.matches(old_string).count();
    if count == 0 {
        return Err("未找到要替换的内容".into());
    }
    if count > 1 && !replace_all {
        return Err(format!(
            "「{}」在文件中出现 {} 次，请提供更多上下文或设置 replace_all",
            old_string, count
        ));
    }
    let after = if replace_all {
        before.replace(old_string, new_string)
    } else {
        before.replacen(old_string, new_string, 1)
    };

    let rel_display = relative_display(root, &target);
    let (snapshot_id, _hash, _backup) =
        backup_before_write(conn, app_data, conv_id, root, &target, &rel_display)?;
    let bytes = write_text_preserve(&target, &after, bom, eol)?;
    record_artifact(conn, conv_id, &rel_display, bytes)?;

    Ok(ApplyResult {
        snapshot_id,
        rel_path: rel_display,
        bytes,
    })
}

fn rollback_impl(conn: &Connection, snapshot_id: &str) -> Result<String, String> {
    let row: Option<(String, String, Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT rel_path, abs_path, before_hash, backup_path FROM snapshots WHERE id = ?1",
            params![snapshot_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(|e| format!("读取快照失败: {}", e))?;

    let (rel_path, abs_path, before_hash, backup_path) =
        row.ok_or_else(|| format!("快照不存在: {}", snapshot_id))?;
    let target = PathBuf::from(&abs_path);

    match (before_hash, backup_path) {
        (None, _) => {
            // 原本是新建文件：回滚 = 删除
            if target.is_file() {
                fs::remove_file(&target).map_err(|e| format!("删除文件失败: {}", e))?;
            }
        }
        (Some(_), Some(backup)) => {
            let backup_path = PathBuf::from(backup);
            if !backup_path.is_file() {
                return Err(format!("快照文件已丢失: {}", backup_path.display()));
            }
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {}", e))?;
            }
            fs::copy(&backup_path, &target).map_err(|e| format!("恢复文件失败: {}", e))?;
        }
        (Some(_), None) => return Err("快照缺少备份文件，无法恢复".into()),
    }

    Ok(format!("已回滚 {}", rel_path))
}

fn snapshots_list_impl(conn: &Connection, conv_id: &str) -> Result<Vec<SnapshotInfo>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, conv_id, rel_path, before_hash, created_at
             FROM snapshots WHERE conv_id = ?1 ORDER BY created_at DESC LIMIT 50",
        )
        .map_err(|e| format!("查询快照失败: {}", e))?;
    let rows = stmt
        .query_map(params![conv_id], |r| {
            Ok(SnapshotInfo {
                id: r.get(0)?,
                conv_id: r.get(1)?,
                rel_path: r.get(2)?,
                before_hash: r.get(3)?,
                created_at: r.get(4)?,
            })
        })
        .map_err(|e| format!("读取快照失败: {}", e))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("解析快照失败: {}", e))
}

/* ---- 命令安全判定 ---- */

const DANGEROUS_PROGRAMS: &[&str] = &[
    "format", "diskpart", "reg", "regedit", "shutdown", "mkfs", "cipher", "bcdedit", "taskkill",
    "restart-computer", "stop-computer",
];

fn check_command_impl(program: &str, args: &[String]) -> CommandCheck {
    let prog_raw = program.trim().to_lowercase();
    let prog = Path::new(&prog_raw)
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase())
        .unwrap_or(prog_raw.clone());
    let stem = prog.trim_end_matches(".exe").to_string();
    let lower_args: Vec<String> = args.iter().map(|a| a.to_lowercase()).collect();
    let joined = lower_args.join(" ");

    let danger = |reason: String| CommandCheck {
        dangerous: true,
        reason,
    };

    if DANGEROUS_PROGRAMS.contains(&stem.as_str()) {
        return danger(format!("「{}」属于高风险系统命令", stem));
    }
    match stem.as_str() {
        "rmdir" | "rd" if joined.contains("/s") => {
            return danger("递归删除目录（/s）可能清空大量文件".into())
        }
        "del" | "erase" if joined.contains("/s") || joined.contains("/f") => {
            return danger("强制/递归删除文件（/s 或 /f）".into())
        }
        "rm" if joined.contains("-rf") || joined.contains("-fr") || joined.contains("-r") => {
            return danger("rm 递归删除".into())
        }
        "net" if joined.contains("user") => return danger("net user 会修改本机账号".into()),
        _ => {}
    }

    if matches!(stem.as_str(), "powershell" | "pwsh" | "cmd" | "bash" | "sh") {
        for banned in ["remove-item", "rm -rf", "rd /s", "rmdir /s", "format-volume", "stop-computer"] {
            if joined.contains(banned) {
                return danger(format!("脚本里包含高风险操作：{}", banned));
            }
        }
    }

    CommandCheck {
        dangerous: false,
        reason: String::new(),
    }
}

/* ---- 命令执行 ---- */

#[cfg(windows)]
fn hide_window(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x0800_0000);
}

#[cfg(not(windows))]
fn hide_window(_cmd: &mut Command) {}

fn read_capped<R: Read + Send + 'static>(mut r: R) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buf: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            match r.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    if buf.len() < MAX_CMD_OUTPUT {
                        let take = (MAX_CMD_OUTPUT - buf.len()).min(n);
                        buf.extend_from_slice(&chunk[..take]);
                    }
                }
                Err(_) => break,
            }
        }
        buf
    })
}

fn run_command_impl(
    root: &Path,
    program: &str,
    args: &[String],
    cwd: Option<&str>,
    timeout_ms: Option<u64>,
) -> Result<CommandResult, String> {
    use std::time::{Duration, Instant};

    let program = program.trim();
    if program.is_empty() {
        return Err("命令不能为空".into());
    }

    let cwd_path = match cwd.map(|c| c.trim()).filter(|c| !c.is_empty()) {
        Some(c) => resolve_in_project(root, c)?,
        None => root.to_path_buf(),
    };
    if !cwd_path.is_dir() {
        return Err(format!("工作目录不是文件夹: {}", cwd_path.display()));
    }

    // 含路径分隔符时当作项目内路径解析；裸名字走系统 PATH
    let prog_path = if program.contains('/') || program.contains('\\') {
        let resolved = resolve_in_project(root, program)?;
        if !resolved.is_file() {
            return Err(format!("不是可执行文件: {}", program));
        }
        resolved
    } else {
        PathBuf::from(program)
    };

    let timeout = timeout_ms
        .unwrap_or(DEFAULT_CMD_TIMEOUT_MS)
        .clamp(200, MAX_CMD_TIMEOUT_MS);
    let started = Instant::now();

    let mut cmd = Command::new(&prog_path);
    cmd.args(args)
        .current_dir(&cwd_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_window(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动命令失败（{}）: {}", program, e))?;

    let out_handle = child.stdout.take().map(read_capped);
    let err_handle = child.stderr.take().map(read_capped);
    let child_id = child.id();

    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Some(s),
            Ok(None) => {
                if started.elapsed() >= Duration::from_millis(timeout) {
                    timed_out = true;
                    let _ = child.kill();
                    // 尽力清理派生进程（cmd /c 会再派生子进程）
                    let mut killer = Command::new("taskkill");
                    killer
                        .args(["/PID", &child_id.to_string(), "/T", "/F"])
                        .stdout(Stdio::null())
                        .stderr(Stdio::null());
                    hide_window(&mut killer);
                    let _ = killer.status();
                    break child.wait().ok();
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => break None,
        }
    };

    let stdout_raw = String::from_utf8_lossy(
        &out_handle.and_then(|h| h.join().ok()).unwrap_or_default(),
    )
    .to_string();
    let stderr_raw = String::from_utf8_lossy(
        &err_handle.and_then(|h| h.join().ok()).unwrap_or_default(),
    )
    .to_string();
    let stdout = truncate_output(stdout_raw.clone());
    let stderr = truncate_output(stderr_raw.clone());
    let truncated = stdout.len() < stdout_raw.len() || stderr.len() < stderr_raw.len();

    Ok(CommandResult {
        exit_code: status.and_then(|s| s.code()),
        stdout,
        stderr,
        truncated,
        duration_ms: started.elapsed().as_millis() as u64,
        timed_out,
    })
}

/* ---- Tauri 命令 ---- */

fn app_data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("定位应用数据目录失败: {}", e))?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建应用数据目录失败: {}", e))?;
    Ok(dir)
}

#[tauri::command]
pub fn agent_preview_write(
    project_root: String,
    path: String,
    content: String,
) -> Result<PreviewResult, String> {
    let root = sandbox_root(&project_root)?;
    preview_write_impl(&root, &path, &content)
}

#[tauri::command]
pub fn agent_apply_write(
    app: tauri::AppHandle,
    conv_id: String,
    project_root: String,
    path: String,
    content: String,
) -> Result<ApplyResult, String> {
    let root = sandbox_root(&project_root)?;
    let data = app_data_dir(&app)?;
    let conn = open_db(&app)?;
    apply_write_impl(&conn, &data, &conv_id, &root, &path, &content)
}

#[tauri::command]
pub fn agent_preview_edit(
    project_root: String,
    path: String,
    old_string: String,
    new_string: String,
    replace_all: Option<bool>,
) -> Result<PreviewResult, String> {
    let root = sandbox_root(&project_root)?;
    preview_edit_impl(&root, &path, &old_string, &new_string, replace_all.unwrap_or(false))
}

#[tauri::command]
pub fn agent_apply_edit(
    app: tauri::AppHandle,
    conv_id: String,
    project_root: String,
    path: String,
    old_string: String,
    new_string: String,
    replace_all: Option<bool>,
) -> Result<ApplyResult, String> {
    let root = sandbox_root(&project_root)?;
    let data = app_data_dir(&app)?;
    let conn = open_db(&app)?;
    apply_edit_impl(
        &conn,
        &data,
        &conv_id,
        &root,
        &path,
        &old_string,
        &new_string,
        replace_all.unwrap_or(false),
    )
}

#[tauri::command]
pub fn agent_check_command(program: String, args: Option<Vec<String>>) -> CommandCheck {
    check_command_impl(&program, &args.unwrap_or_default())
}

#[tauri::command]
pub fn agent_run_command(
    project_root: String,
    program: String,
    args: Option<Vec<String>>,
    cwd: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<CommandResult, String> {
    let root = sandbox_root(&project_root)?;
    run_command_impl(&root, &program, &args.unwrap_or_default(), cwd.as_deref(), timeout_ms)
}

#[tauri::command]
pub fn agent_rollback(app: tauri::AppHandle, snapshot_id: String) -> Result<String, String> {
    let conn = open_db(&app)?;
    rollback_impl(&conn, &snapshot_id)
}

#[tauri::command]
pub fn agent_snapshots_list(app: tauri::AppHandle, conv_id: String) -> Result<Vec<SnapshotInfo>, String> {
    let conn = open_db(&app)?;
    snapshots_list_impl(&conn, &conv_id)
}

/* ============================ 单元测试 ============================ */

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn test_dir(name: &str) -> PathBuf {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("agent-test")
            .join(name);
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("创建测试目录失败");
        dir
    }

    /// 快照/数据库用的「应用数据目录」
    fn test_data_dir(name: &str) -> PathBuf {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("agent-test-data")
            .join(name);
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("创建测试数据目录失败");
        dir
    }

    fn write_file(path: &Path, content: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("创建父目录失败");
        }
        let mut f = fs::File::create(path).expect("创建文件失败");
        f.write_all(content.as_bytes()).expect("写入文件失败");
    }

    #[test]
    fn sandbox_rejects_escape() {
        let root = test_dir("sandbox");
        write_file(&root.join("inside.txt"), "hello");
        let outside = root.parent().unwrap().join("outside-secret.txt");
        write_file(&outside, "secret");

        let canon = sandbox_root(root.to_str().unwrap()).expect("根目录应可用");
        // 正常路径可用
        assert!(resolve_in_project(&canon, "inside.txt").is_ok());
        assert!(resolve_in_project(&canon, "").is_ok());
        // `..` 逃逸
        assert!(resolve_in_project(&canon, "../outside-secret.txt").is_err());
        assert!(resolve_in_project(&canon, "sub/../../outside-secret.txt").is_err());
        // 绝对路径指向外部
        assert!(resolve_in_project(&canon, outside.to_str().unwrap()).is_err());
        // 反斜杠形式的逃逸
        assert!(resolve_in_project(&canon, "..\\outside-secret.txt").is_err());

        let _ = fs::remove_file(&outside);
    }

    #[test]
    fn list_read_search_on_temp_tree() {
        let root = test_dir("tools");
        write_file(&root.join("README.md"), "# demo\nhello agent\n");
        write_file(&root.join("src/main.rs"), "fn main() {\n    println!(\"hi\");\n}\n");
        write_file(&root.join("src/lib.rs"), "// needle-here\npub fn f() {}\n");
        write_file(&root.join("node_modules/pkg/index.js"), "// needle-here\n");
        fs::create_dir_all(root.join(".git")).unwrap();

        let canon = sandbox_root(root.to_str().unwrap()).unwrap();

        // list_dir：跳过 node_modules / .git
        let listing = tool_list_dir_impl(&canon, "", Some(3)).expect("列目录失败");
        assert!(listing.contains("src/"), "listing={listing}");
        assert!(listing.contains("README.md"), "listing={listing}");
        assert!(!listing.contains("node_modules"), "listing={listing}");
        assert!(!listing.contains(".git"), "listing={listing}");

        // read_file：行号前缀 + offset/limit + 截断提示
        let read = tool_read_file_impl(&canon, "src/main.rs", None, None).expect("读文件失败");
        assert!(read.contains("1: fn main() {"), "read={read}");
        let read_tail = tool_read_file_impl(&canon, "src/main.rs", Some(2), Some(1)).expect("分段读失败");
        assert!(read_tail.contains("2:     println!"), "read_tail={read_tail}");
        assert!(read_tail.contains("共 3 行"), "read_tail={read_tail}");

        // search：命中 2 处（node_modules 被跳过）
        let found = tool_search_impl(&canon, "needle-here", Some(50)).expect("搜索失败");
        assert!(found.contains("src/lib.rs:1:"), "found={found}");
        assert!(!found.contains("node_modules"), "found={found}");

        // 越界路径必须拒绝
        assert!(tool_read_file_impl(&canon, "../sandbox/inside.txt", None, None).is_err());
    }

    #[test]
    fn read_rejects_oversized_file() {
        let root = test_dir("bigfile");
        let big = root.join("big.txt");
        // 2MB + 1 字节：应被拒绝并提示用 search
        let mut f = fs::File::create(&big).unwrap();
        let chunk = vec![b'a'; 1024 * 1024];
        f.write_all(&chunk).unwrap();
        f.write_all(&chunk).unwrap();
        f.write_all(b"x").unwrap();
        drop(f);

        let canon = sandbox_root(root.to_str().unwrap()).unwrap();
        let err = tool_read_file_impl(&canon, "big.txt", None, None).expect_err("应拒绝大文件");
        assert!(err.contains("search"), "err={err}");
    }

    #[test]
    fn conversation_and_message_crud() {
        let dir = test_dir("crud");
        let db_path = dir.join("agent.db");
        let mut conn = open_db_at(&db_path).expect("打开测试数据库失败");

        let project = project_add(&conn, "演示项目", dir.to_str().unwrap()).expect("添加项目失败");
        assert_eq!(project.name, "演示项目");
        // 重复添加同一目录不应产生两条
        let again = project_add(&conn, "改名后", dir.to_str().unwrap()).expect("重复添加失败");
        assert_eq!(again.id, project.id);
        assert_eq!(project_list(&conn).unwrap().len(), 1);

        let conv = conv_create(&conn, Some(&project.id), "会话一", Some("qwen3-14b")).expect("建会话失败");
        assert_eq!(conv.title, "会话一");
        assert_eq!(conv_list(&conn, Some(&project.id)).unwrap().len(), 1);

        let m1 = message_append(&mut conn, &conv.id, "user", "你好", None, None, None, 3).expect("写消息失败");
        let m2 = message_append(&mut conn, &conv.id, "assistant", "在的", Some("思考中"), None, None, 5)
            .expect("写消息失败");
        let m3 = message_append(
            &mut conn,
            &conv.id,
            "tool",
            "输出结果",
            None,
            Some("[{\"id\":\"call_1\",\"name\":\"read_file\"}]"),
            Some("call_1"),
            2,
        )
        .expect("写工具消息失败");

        assert_eq!((m1.seq, m2.seq, m3.seq), (1, 2, 3));
        let all = messages_list(&conn, &conv.id).expect("读消息失败");
        assert_eq!(all.len(), 3);
        assert_eq!(all[1].reasoning.as_deref(), Some("思考中"));
        assert!(all[2].tool_calls.as_deref().unwrap().contains("read_file"));

        // 会话累计 token 与更新时间
        let total: i64 = conn
            .query_row("SELECT total_tokens FROM conversations WHERE id = ?1", params![conv.id], |r| r.get(0))
            .unwrap();
        assert_eq!(total, 10);

        conv_rename(&conn, &conv.id, "会话一（改名）").expect("改名失败");
        assert_eq!(conv_list(&conn, None).unwrap()[0].title, "会话一（改名）");

        // 删项目应级联删会话与消息
        project_remove(&conn, &project.id).expect("删项目失败");
        assert!(conv_list(&conn, None).unwrap().is_empty());
        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0))
            .unwrap();
        assert_eq!(left, 0, "级联删除后不应残留消息");
    }

    #[test]
    fn run_command_echo_and_timeout() {
        let root = test_dir("cmd");
        let canon = sandbox_root(root.to_str().unwrap()).unwrap();

        let res = run_command_impl(
            &canon,
            "cmd",
            &["/c".into(), "echo hi".into()],
            None,
            Some(20_000),
        )
        .unwrap();
        assert_eq!(res.exit_code, Some(0));
        assert!(
            res.stdout.to_lowercase().contains("hi"),
            "stdout={}",
            res.stdout
        );
        assert!(!res.timed_out);

        // 超时必须被杀掉
        let res2 = run_command_impl(
            &canon,
            "cmd",
            &["/c".into(), "ping -n 10 127.0.0.1".into()],
            None,
            Some(500),
        )
        .unwrap();
        assert!(res2.timed_out, "应该超时被终止");
        assert!(res2.duration_ms < 20_000, "耗时 {}", res2.duration_ms);

        // cwd 越界必须拒绝
        assert!(run_command_impl(
            &canon,
            "cmd",
            &["/c".into(), "echo hi".into()],
            Some("../"),
            None
        )
        .is_err());
    }

    #[test]
    fn write_apply_and_rollback() {
        let root = test_dir("apply");
        let data = test_data_dir("apply");
        let conn = open_db_at(&data.join("agent.db")).unwrap();
        let canon = sandbox_root(root.to_str().unwrap()).unwrap();

        // 新文件：apply 后落地，快照 before_hash 为 NULL
        let preview = preview_write_impl(&canon, "src/new.txt", "a\nb\n").unwrap();
        assert!(!preview.exists);
        assert_eq!(preview.added, 2);
        assert!(preview.diff.iter().any(|l| l == "+ a"), "diff={:?}", preview.diff);

        let applied =
            apply_write_impl(&conn, &data, "conv1", &canon, "src/new.txt", "a\nb\n").unwrap();
        assert_eq!(
            fs::read_to_string(root.join("src/new.txt")).unwrap(),
            "a\nb\n"
        );
        let list = snapshots_list_impl(&conn, "conv1").unwrap();
        assert_eq!(list.len(), 1);
        assert!(list[0].before_hash.is_none());

        // 回滚新建文件 → 文件应被删除
        rollback_impl(&conn, &applied.snapshot_id).unwrap();
        assert!(!root.join("src/new.txt").exists());

        // 覆盖已有文件：保持原 CRLF 换行，回滚后内容还原
        write_file(&root.join("keep.txt"), "old\r\nline\r\n");
        let applied2 =
            apply_write_impl(&conn, &data, "conv1", &canon, "keep.txt", "new\nline\n").unwrap();
        assert_eq!(
            fs::read_to_string(root.join("keep.txt")).unwrap(),
            "new\r\nline\r\n",
            "应保持原文件的 CRLF 换行"
        );
        rollback_impl(&conn, &applied2.snapshot_id).unwrap();
        assert_eq!(
            fs::read_to_string(root.join("keep.txt")).unwrap(),
            "old\r\nline\r\n"
        );
    }

    #[test]
    fn edit_validation_and_preview() {
        let root = test_dir("edit");
        let canon = sandbox_root(root.to_str().unwrap()).unwrap();
        write_file(&root.join("a.txt"), "one\ntwo\ntwo\n");

        // 0 次命中
        let err = preview_edit_impl(&canon, "a.txt", "three", "x", false).unwrap_err();
        assert!(err.contains("未找到"), "err={err}");
        // 多次命中且未开 replace_all
        let err = preview_edit_impl(&canon, "a.txt", "two", "TWO", false).unwrap_err();
        assert!(err.contains("出现 2 次"), "err={err}");
        // replace_all
        let p = preview_edit_impl(&canon, "a.txt", "two", "TWO", true).unwrap();
        assert_eq!((p.added, p.removed), (2, 2));
        // 单次替换的 diff 行
        let p1 = preview_edit_impl(&canon, "a.txt", "one", "ONE", false).unwrap();
        assert_eq!((p1.added, p1.removed), (1, 1));
        assert!(p1.diff.iter().any(|l| l == "- one"), "diff={:?}", p1.diff);
        assert!(p1.diff.iter().any(|l| l == "+ ONE"), "diff={:?}", p1.diff);

        // apply 后文件生效
        let data = test_data_dir("edit");
        let conn = open_db_at(&data.join("agent.db")).unwrap();
        apply_edit_impl(&conn, &data, "c1", &canon, "a.txt", "one", "ONE", false).unwrap();
        assert!(fs::read_to_string(root.join("a.txt")).unwrap().starts_with("ONE"));
    }

    #[test]
    fn dangerous_command_detection() {
        let none: Vec<String> = vec![];
        assert!(check_command_impl("format", &none).dangerous);
        assert!(check_command_impl("shutdown", &["/s".into()]).dangerous);
        assert!(check_command_impl("rm", &["-rf".into(), "x".into()]).dangerous);
        assert!(check_command_impl("rmdir", &["/s".into(), "d".into()]).dangerous);
        assert!(check_command_impl("del", &["/f".into(), "a.txt".into()]).dangerous);
        assert!(check_command_impl("net", &["user".into(), "a".into()]).dangerous);
        assert!(
            check_command_impl("powershell", &["-Command".into(), "Remove-Item x".into()]).dangerous
        );

        assert!(!check_command_impl("git", &["status".into()]).dangerous);
        assert!(!check_command_impl("npm", &["run".into(), "build".into()]).dangerous);
        assert!(!check_command_impl("cmd", &["/c".into(), "echo hi".into()]).dangerous);
    }
}

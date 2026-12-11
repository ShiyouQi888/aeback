// 关键：release 构建必须声明为 Windows GUI 子系统，否则会弹出命令行黑窗口，
// 关掉那个窗口会直接结束应用（等价于给进程发 CTRL_CLOSE_EVENT）。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    lan_llm_client_lib::run();
}

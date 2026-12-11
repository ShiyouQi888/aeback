import { invoke } from '@tauri-apps/api/core';
import { inTauri } from './tauri';

/** 智能体本地存储的数据结构（与 src-tauri/src/agent.rs 一一对应） */

export interface AgentProject {
  id: string;
  name: string;
  rootPath: string;
  createdAt: number;
  lastOpened: number;
}

export interface AgentConversation {
  id: string;
  projectId: string | null;
  title: string;
  model: string | null;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  totalTokens: number;
}

export interface AgentMessage {
  id: string;
  convId: string;
  role: string;
  content: string;
  reasoning: string | null;
  toolCalls: string | null;
  toolCallId: string | null;
  tokens: number;
  createdAt: number;
  seq: number;
}

export interface AppendMessageInput {
  convId: string;
  role: string;
  content: string;
  reasoning?: string | null;
  toolCalls?: string | null;
  toolCallId?: string | null;
  tokens?: number;
}

/** 写入/编辑前的预览结果（含逐行 diff） */
export interface AgentPreview {
  relPath: string;
  exists: boolean;
  beforeBytes: number;
  added: number;
  removed: number;
  diff: string[];
  truncated: boolean;
}

export interface AgentApplied {
  snapshotId: string;
  relPath: string;
  bytes: number;
}

export interface AgentCommandCheck {
  dangerous: boolean;
  reason: string;
}

export interface AgentCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  timedOut: boolean;
}

export interface AgentSnapshot {
  id: string;
  convId: string;
  relPath: string;
  beforeHash: string | null;
  createdAt: number;
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!inTauri) {
    throw new Error('浏览器预览模式没有本地智能体存储，请在桌面端使用');
  }
  return invoke<T>(cmd, args);
}

/** 写入过的文件产物（自动落库） */
export interface AgentArtifact {
  id: string;
  convId: string;
  path: string;
  /** md | code | other */
  kind: string;
  bytes: number;
  createdAt: number;
}

export const agentNative = {
  /* ---- 项目 ---- */
  projectsList: () => call<AgentProject[]>('agent_projects_list'),
  projectAdd: (name: string, root: string) =>
    call<AgentProject>('agent_project_add', { name, root }),
  projectRemove: (id: string) => call<void>('agent_project_remove', { id }),

  /* ---- 会话 ---- */
  convsList: (projectId?: string | null) =>
    call<AgentConversation[]>('agent_convs_list', { projectId: projectId ?? null }),
  convCreate: (projectId: string | null, title: string, model?: string | null) =>
    call<AgentConversation>('agent_conv_create', { projectId, title, model: model ?? null }),
  convRename: (id: string, title: string) => call<void>('agent_conv_rename', { id, title }),
  convDelete: (id: string) => call<void>('agent_conv_delete', { id }),

  /* ---- 消息 ---- */
  messagesList: (convId: string) => call<AgentMessage[]>('agent_messages_list', { convId }),
  messageAppend: (input: AppendMessageInput) =>
    call<AgentMessage>('agent_message_append', { ...input }),

  /* ---- 只读工具 ---- */
  listDir: (projectRoot: string, path: string, depth?: number) =>
    call<string>('tool_list_dir', { projectRoot, path, depth }),
  readFile: (projectRoot: string, path: string, offset?: number, limit?: number) =>
    call<string>('tool_read_file', { projectRoot, path, offset, limit }),
  search: (projectRoot: string, pattern: string, maxResults?: number) =>
    call<string>('tool_search', { projectRoot, pattern, maxResults }),

  /* ---- 写入 / 编辑（先预览再应用） ---- */
  previewWrite: (projectRoot: string, path: string, content: string) =>
    call<AgentPreview>('agent_preview_write', { projectRoot, path, content }),
  applyWrite: (convId: string, projectRoot: string, path: string, content: string) =>
    call<AgentApplied>('agent_apply_write', { convId, projectRoot, path, content }),
  previewEdit: (
    projectRoot: string,
    path: string,
    oldString: string,
    newString: string,
    replaceAll = false,
  ) =>
    call<AgentPreview>('agent_preview_edit', {
      projectRoot,
      path,
      oldString,
      newString,
      replaceAll,
    }),
  applyEdit: (
    convId: string,
    projectRoot: string,
    path: string,
    oldString: string,
    newString: string,
    replaceAll = false,
  ) =>
    call<AgentApplied>('agent_apply_edit', {
      convId,
      projectRoot,
      path,
      oldString,
      newString,
      replaceAll,
    }),

  /* ---- 命令 ---- */
  checkCommand: (program: string, args: string[]) =>
    call<AgentCommandCheck>('agent_check_command', { program, args }),
  runCommand: (
    projectRoot: string,
    program: string,
    args: string[],
    cwd?: string,
    timeoutMs?: number,
  ) =>
    call<AgentCommandResult>('agent_run_command', {
      projectRoot,
      program,
      args,
      cwd,
      timeoutMs,
    }),

  /* ---- 快照 ---- */
  snapshotsList: (convId: string) => call<AgentSnapshot[]>('agent_snapshots_list', { convId }),
  /* ---- 产物（写过的代码/MD 文件）---- */
  artifactsList: (convId: string) => call<AgentArtifact[]>('agent_artifacts_list', { convId }),
  rollback: (snapshotId: string) => call<string>('agent_rollback', { snapshotId }),
};

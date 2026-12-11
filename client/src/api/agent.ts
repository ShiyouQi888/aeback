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

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!inTauri) {
    throw new Error('浏览器预览模式没有本地智能体存储，请在桌面端使用');
  }
  return invoke<T>(cmd, args);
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
};

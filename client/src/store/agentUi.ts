import { create } from 'zustand';

/**
 * 智能体页与全局导航之间的轻量信号总线。
 * 用于「主菜单 → 智能体 → 新建任务」这类跨组件的动作触发：
 * 导航按钮发信号，Agent 页收到后自己执行（它才掌握项目/模型状态）。
 */
interface AgentUiState {
  /** 每次 +1 表示请求新建一个任务 */
  newTaskTick: number;
  requestNewTask: () => void;
}

export const useAgentUiStore = create<AgentUiState>((set) => ({
  newTaskTick: 0,
  requestNewTask: () => set((s) => ({ newTaskTick: s.newTaskTick + 1 })),
}));

import type { Dict } from './index';

export const zh: Dict = {
  /* 对话页 */
  'chat.title': '对话',
  'chat.msgCount': '{count} 条消息',
  'chat.newSession': '新会话',
  'chat.noModels': '无可用模型',
  'chat.switchModel': '切换模型…',
  'chat.switching': '加载中…',
  'chat.switchHint': '选择本地 GGUF 会重启后端并加载（约 1-2 分钟）',
  'chat.clear': '清空',
  'chat.emptyTitle': '开始对话',
  'chat.emptyDesc': '流式输出 · 支持思考过程折叠 · Markdown 渲染',
  'chat.me': '我',
  'chat.generating': '生成中…',
  'chat.copy': '复制',
  'chat.edit': '重新编辑',
  'chat.temperature': '温度',
  'chat.maxTokens': '最大输出（tokens）',
  'chat.placeholder': '给模型发消息…',
  'chat.thinking': '思考模式',
  'chat.thinkingTitle': '开启后模型会先输出思考过程（可在消息里折叠查看）',
  'chat.params': '参数',
  'chat.paramsTitle': '温度与最大输出',
  'chat.tokenEstimate': '~{count} tokens',
  'chat.ready': '就绪',
  'chat.notConfigured': '未配置 API Key',
  'chat.stop': '停止',
  'chat.stopTitle': '停止生成 (Esc)',
  'chat.send': '发送',
  'chat.sendTitle': '发送 (Enter)',
  'chat.kbdNewline': '换行',
  'chat.errNoApiKey': '请先在设置里填 API Key（或到「API 密钥」页创建）。',
  'chat.errNoModel': '没有可用模型，请先在「推理引擎」页启动后端。',

  /* 思考过程 */
  'reason.thinking': '思考中…',
  'reason.title': '思考过程',
  'reason.chars': '{count} 字符',

  /* 未配置提示 */
  'setup.adminToken': '管理令牌',
  'setup.apiKey': 'API Key',
  'setup.adminReason': '密钥、用量与后端状态都需要它。',
  'setup.keyReason': '模型列表与对话调用都需要它。',
  'setup.message': '还没配置{missing}，{reason}',
  'setup.goSettings': '去设置',
  'setup.currentAddress': '当前地址',
  'setup.tokenLocation': '令牌在网关的',

  /* Markdown */
  'md.copy': '复制',
  'md.copied': '已复制 ✓',
  'md.defaultLang': 'text',
};

/** 智能体工作台（M1）文案 */
export const zh: Record<string, string> = {
  'nav.agent': '智能体',
  'agent.title': '智能体',
  'agent.subtitle': '选择本地项目，让模型读代码并协助修改',

  /* 左侧 */
  'agent.projects': '项目',
  'agent.selectFolder': '选择文件夹',
  'agent.allProjects': '全部项目',
  'agent.noProject': '未选择项目',
  'agent.convs': '会话',
  'agent.newTask': '新建任务',
  'agent.needProjectFirst': '请先在左侧选择一个项目文件夹',
  'agent.newConv': '新会话',
  'agent.rename': '重命名',
  'agent.delete': '删除',
  'agent.confirmDelete': '确认删除',
  'agent.emptyConvs': '还没有会话',
  'agent.emptyConvsHint': '先选项目，再点左侧菜单「新建任务」',
  'agent.removeProject': '移除项目',

  /* 对话 */
  'agent.placeholder': '描述要做什么，或 @ 指定文件；Enter 发送，Shift+Enter 换行',
  'agent.send': '发送',
  'agent.stop': '停止',
  'agent.you': '你',
  'agent.assistant': 'AI',
  'agent.tool': '工具',
  'agent.thinking': '思考中',
  'agent.streaming': '生成中',
  'agent.step': '第 {step}/{max} 步',
  'agent.emptyTitle': '从选定项目开始',
  'agent.emptyDesc': '模型可以用只读工具浏览目录、读文件、搜索代码；写文件与执行命令在后续版本开放',
  'agent.pickProjectFirst': '请先在左侧选择项目目录',
  'agent.noMessages': '还没有消息',

  /* 工具卡片 */
  'agent.toolArgs': '参数',
  'agent.toolOutput': '输出',
  'agent.toolOk': '完成',
  'agent.toolFailed': '失败',
  'agent.toolRunning': '执行中',
  'agent.toolNoOutput': '（无输出）',

  /* 右侧浏览器 */
  'agent.browser': '浏览器',
  'agent.browserUrl': '输入网址，回车在系统浏览器打开',
  'agent.openInWindow': '打开',
  'agent.browserHint':
    '本轮先提供「在系统浏览器打开」入口；内嵌 webview 分栏在下一轮实现，届时可直接内联预览页面。',
  'agent.collapseLeft': '收起会话栏',
  'agent.collapseRight': '收起浏览器',
  'agent.expandRight': '展开浏览器',

  /* 错误 */
  'agent.errNoApiKey': '请先到「设置」填写 API Key',
  'agent.errNoModel': '没有可用模型，请先到「我的模型」加载一个',
  'agent.errNoConv': '请先新建或选择一个会话',
  'agent.errStepLimit': '已达到 {max} 步上限，可以先总结当前进展再继续',
  'agent.errLoad': '加载本地数据失败：{detail}',
  'agent.errSend': '请求失败：{detail}',
  'agent.errBrowserMode': '浏览器预览模式无法使用本地智能体',
  'agent.openFolder': '打开项目目录',

  /* M2：审批 / diff / 命令 / 回滚 */
  'agent.policy': '审批策略',
  'agent.policyHint': '决定哪些操作需要你确认',
  'agent.policyConfirmAll': '全部需确认',
  'agent.policyReadAuto': '只读自动（推荐）',
  'agent.policyAuto': '全自动（危险）',
  'agent.approvalWrite': '待确认：修改文件',
  'agent.approvalCommand': '待确认：执行命令',
  'agent.deny': '拒绝',
  'agent.allowOnce': '允许一次',
  'agent.allowSession': '本会话内允许同类',
  'agent.dangerWarning': '该命令有风险',
  'agent.diffEmpty': '（无内容变化）',
  'agent.rollback': '回滚',
  'agent.exitCode': '退出码 {code}',
  'agent.cmdTimeout': '已超时终止',
};

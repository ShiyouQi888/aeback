/** Agent workbench (M1) strings */
export const en: Record<string, string> = {
  'nav.agent': 'Agent',
  'agent.title': 'Agent',
  'agent.subtitle': 'Pick a local project and let the model read your code',

  /* Left */
  'agent.projects': 'Projects',
  'agent.selectFolder': 'Choose folder',
  'agent.allProjects': 'All projects',
  'agent.noProject': 'No project selected',
  'agent.convs': 'Conversations',
  'agent.newTask': 'New task',
  'agent.needProjectFirst': 'Pick a project folder first (left panel)',
  'agent.newConv': 'New chat',
  'agent.rename': 'Rename',
  'agent.delete': 'Delete',
  'agent.confirmDelete': 'Confirm delete',
  'agent.emptyConvs': 'No conversations yet',
  'agent.emptyConvsHint': 'Pick a folder, then choose "New task" in the sidebar',
  'agent.removeProject': 'Remove project',

  /* Conversation */
  'agent.placeholder': 'Describe the task or @ a file — Enter to send, Shift+Enter for a newline',
  'agent.send': 'Send',
  'agent.stop': 'Stop',
  'agent.you': 'You',
  'agent.assistant': 'AI',
  'agent.tool': 'Tool',
  'agent.thinking': 'Thinking',
  'agent.streaming': 'Generating',
  'agent.step': 'step {step}/{max}',
  'agent.emptyTitle': 'Start from a project',
  'agent.emptyDesc':
    'The model can list directories, read files and search code with read-only tools; writing files and running commands come next.',
  'agent.pickProjectFirst': 'Select a project folder on the left first',
  'agent.noMessages': 'No messages yet',

  /* Tool cards */
  'agent.toolArgs': 'Arguments',
  'agent.toolOutput': 'Output',
  'agent.toolOk': 'Done',
  'agent.toolFailed': 'Failed',
  'agent.toolRunning': 'Running',
  'agent.toolNoOutput': '(no output)',

  /* M2 */
  'agent.policy': 'Approval policy',
  'agent.policyHint': 'Which actions need your confirmation',
  'agent.policyConfirmAll': 'Confirm everything',
  'agent.policyReadAuto': 'Read-only auto (recommended)',
  'agent.policyAuto': 'Fully auto (risky)',
  'agent.approvalWrite': 'Confirm: file change',
  'agent.approvalCommand': 'Confirm: run command',
  'agent.deny': 'Deny',
  'agent.allowOnce': 'Allow once',
  'agent.allowSession': 'Allow this kind for session',
  'agent.dangerWarning': 'This command is risky',
  'agent.diffEmpty': '(no content change)',
  'agent.rollback': 'Roll back',
  'agent.exitCode': 'exit {code}',
  'agent.cmdTimeout': 'killed (timeout)',

  /* Right panel */
  'agent.browser': 'Browser',
  'agent.browserBack': 'Back',
  'agent.browserForward': 'Forward',
  'agent.browserReload': 'Reload',
  'agent.browserGo': 'Go',
  'agent.browserOpenSystem': 'Open in system browser',  'agent.browserUrl': 'Enter a URL — Enter opens it in your system browser',
  'agent.openInWindow': 'Open',
  'agent.browserHint':
    'This round only opens links in your system browser. The embedded webview pane lands next round, so pages can be previewed inline.',
  'agent.collapseLeft': 'Collapse conversations',
  'agent.collapseRight': 'Collapse browser',
  'agent.expandRight': 'Show browser',

  /* Errors */
  'agent.errNoApiKey': 'Set an API key in Settings first',
  'agent.errNoModel': 'No model available — load one in My Models first',
  'agent.errNoConv': 'Create or select a conversation first',
  'agent.errStepLimit': 'Reached the {max}-step limit — summarise progress before continuing',
  'agent.errLoad': 'Failed to load local data: {detail}',
  'agent.errSend': 'Request failed: {detail}',
  'agent.errBrowserMode': 'The local agent is unavailable in browser preview',
  'agent.openFolder': 'Open project folder',
};

import type { Dict } from './index';

export const en: Dict = {
  /* Chat */
  'chat.title': 'Chat',
  'chat.msgCount': '{count} messages',
  'chat.newSession': 'New session',
  'chat.noModels': 'No models available',
  'chat.switchModel': 'Switch model…',
  'chat.switching': 'Loading…',
  'chat.switchHint': 'Picking a local GGUF restarts the backend and loads it (~1-2 min)',
  'chat.clear': 'Clear',
  'chat.emptyTitle': 'Start a conversation',
  'chat.emptyDesc': 'Streaming output · Collapsible reasoning · Markdown rendering',
  'chat.me': 'Me',
  'chat.generating': 'Generating…',
  'chat.copy': 'Copy',
  'chat.edit': 'Edit again',
  'chat.temperature': 'Temperature',
  'chat.maxTokens': 'Max output (tokens)',
  'chat.placeholder': 'Message the model…',
  'chat.thinking': 'Thinking mode',
  'chat.thinkingTitle': 'When on, the model outputs its reasoning first (collapsible in messages)',
  'chat.params': 'Parameters',
  'chat.paramsTitle': 'Temperature and max output',
  'chat.tokenEstimate': '~{count} tokens',
  'chat.ready': 'Ready',
  'chat.notConfigured': 'No API key',
  'chat.stop': 'Stop',
  'chat.stopTitle': 'Stop generating (Esc)',
  'chat.send': 'Send',
  'chat.sendTitle': 'Send (Enter)',
  'chat.kbdNewline': 'newline',
  'chat.errNoApiKey': 'Add an API key in Settings (or create one on the API keys page) first.',
  'chat.errNoModel': 'No model available. Start the backend on the Engine page first.',

  /* Reasoning */
  'reason.thinking': 'Thinking…',
  'reason.title': 'Reasoning',
  'reason.chars': '{count} chars',

  /* Setup */
  'setup.adminToken': 'Admin token',
  'setup.apiKey': 'API key',
  'setup.adminReason': 'It is required for keys, usage, and backend status.',
  'setup.keyReason': 'It is required for the model list and chat calls.',
  'setup.message': '{missing} is not configured. {reason}',
  'setup.goSettings': 'Go to settings',
  'setup.currentAddress': 'Current address',
  'setup.tokenLocation': 'token lives in the gateway at',

  /* Markdown */
  'md.copy': 'Copy',
  'md.copied': 'Copied ✓',
  'md.defaultLang': 'text',
};

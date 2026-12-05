import type { EngineOption, StudioConfigInfo } from '../../shared/types';

/** A made-up registry for component tests: the page must show exactly what an engine declares, whatever the engines are called. */
const providers = [
  { id: 'openai', label: 'OpenAI', secretName: 'OPENAI_API_KEY', local: false },
  { id: 'groq', label: 'Groq', secretName: 'GROQ_API_KEY', local: false, openaiCompatible: true, baseUrl: 'https://api.groq.com/openai/v1' },
  { id: 'ollama', label: 'Ollama', secretName: 'OLLAMA_API_KEY', local: true, openaiCompatible: true, baseUrl: 'http://127.0.0.1:11434/v1' },
];
const versions = ['8.6', '8.7', '8.8', '8.9', '8.10'].map((id) => ({ id, label: id }));

export const FAKE_ENGINES: EngineOption[] = [
  { id: 'camunda', label: 'Camunda', capabilities: ['hub', 'connectors', 'c8run', 'versions'], versions, defaultVersion: '8.9', ownPage: false, startsFrom: null, agentic: { minVersion: '8.8', providers } },
  { id: 'migration', label: 'Migration', capabilities: [], versions: [], defaultVersion: null, ownPage: true, startsFrom: null, agentic: null },
];

/** The registry a Temporal-only setting serves: no Camunda feature, no migration page. */
export const TEMPORAL_ONLY: EngineOption[] = [
  { id: 'temporal', label: 'Temporal', capabilities: [], versions: [], defaultVersion: null, ownPage: false, startsFrom: null, agentic: { minVersion: null, providers } },
];

export const FAKE_CONFIG: StudioConfigInfo = {
  engines: FAKE_ENGINES,
  agents: [{ id: 'claude', label: 'Claude Code', verified: true, supportsWsl: true, findHelp: { windows: [], macos: [], linux: [] } }],
  selectedAgent: 'claude',
};

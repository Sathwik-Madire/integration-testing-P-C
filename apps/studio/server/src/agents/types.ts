import type { Resolved } from './exec.js';

/**
 * What Studio keeps from a coding agent's output. This is the privacy boundary: only assistant text, the names and
 * inputs of tool calls (used to pick a plain-language label, never shown), the session id and the ending leave a
 * parser. Reasoning, tool output and paths never do.
 */
export type StreamFact =
  | { kind: 'init'; sessionId: string }
  /** The id of the model the agent says it runs as. Only Claude Code reports it; nothing else leaves the parser. */
  | { kind: 'model'; id: string }
  | { kind: 'text'; text: string }
  /** `id` and `parentId` let a caller tell a subagent's calls from the main agent's; Claude Code is the only agent that sets them. */
  | { kind: 'tool'; name: string; input: Record<string, unknown>; id?: string; parentId?: string }
  /** A tool call of the main agent finished. Only its id leaves the parser (never what it returned); Claude Code is the only agent that reports it. */
  | { kind: 'toolDone'; id: string; /** False when the call ended in an error or a refusal (only the fact, never the output). */ ok?: boolean }
  /**
   * A command of the main agent was refused, or failed in a way a missing permission explains (no network, no write access), and it belongs to a class
   * of policy.permissionClasses. Only the class and the matched command prefix (`npm install`) leave the parser: never arguments, paths or output.
   */
  | { kind: 'denied'; classId: string; command: string }
  /** How many helpers are working in the background right now (the whole count each time, only the number). Claude Code is the only agent that reports it. */
  | { kind: 'helpers'; running: number }
  | { kind: 'result'; isError: boolean; sessionId: string | null; text: string; deniedTools: string[]; deniedDetails: string[] }
  | { kind: 'error'; message: string }
  /** The agent says its usage limit was reached (not a warning). `resetsAt` is the raw number the agent gave (its unit is not documented, so Studio checks it before use); `creditsRequired` means the account needs credits. Only numbers leave the parser. */
  | { kind: 'limit'; resetsAt: number | null; creditsRequired: boolean }
  /** The model service is overloaded (HTTP 529): not a usage limit; trying again shortly works. */
  | { kind: 'busy' };

/** What a CLI reports about its models and effort levels. */
export interface AgentCatalog {
  models: ModelChoice[];
  /** Every effort level the CLI reports, lowest first; empty when it has no such setting. */
  efforts: string[];
  /** The model the CLI says it is using right now, in its own words (for example the name it prints), when it says. */
  current?: string;
}

/** What a catalog reader may use: the person's home folder, the environment, and a way to run the CLI's own program with arguments (null when it cannot be run). */
export interface CatalogContext {
  home: string;
  env: NodeJS.ProcessEnv;
  /** `input` is written to the program's input, which is then closed, for a CLI that answers a request sent there. */
  ask: (args: string[], input?: string) => Promise<string | null>;
}

/** One model a CLI offers, with the effort levels it accepts when they differ by model. */
export interface ModelChoice {
  id: string;
  label: string;
  /** The CLI's own one-line description of the model, when it gives one. */
  description?: string;
  /** Offered at no cost by the CLI; listed first. */
  free?: boolean;
  /** The full model id the CLI says this entry stands for (an alias such as a family name stands for one), when it says. */
  resolved?: string;
  /** Effort levels this model accepts; absent means every level the CLI accepts. */
  efforts?: string[];
  defaultEffort?: string;
}

export interface AgentRunContext {
  prompt: string;
  sessionId: string | null;
  /** Folders besides the repository the run may look into. */
  extraDirs: string[];
  /** The instructions that keep the run on this project and in plain language. */
  style: string;
  /** Tool permissions the pipeline command declares, in Claude Code's syntax. */
  allowedTools: string[];
  /** The model chosen in Settings; null or absent means the agent CLI's own default. */
  model?: string | null;
  /** Pictures the agent should look at, as absolute paths. Only an agent that has to be handed images (Codex: `--image`) uses them; one that opens image files itself ignores them. */
  images?: string[];
  /** How hard the model should think (`low`, `medium`, `high`). Only an adapter whose CLI has a documented flag for it uses it; null or absent means the CLI's own default. */
  effort?: string | null;
  /** The most turns the run may take. Only an adapter whose CLI documents a flag for it uses it; the others rely on the run's time limit. */
  maxTurns?: number;
  /** The run starts in an empty temporary folder that is neither a project nor a repository, and must read and change nothing else (a one-question call). An adapter whose CLI refuses to start outside a trusted folder adds its own flag for it. */
  scratchFolder?: boolean;
  /** The permission classes the person accepted for this project (ids of policy.permissionClasses). Everything else is refused until it is decided in the chat. */
  granted?: string[];
  /** How this run is started, prepared by the adapter's own `prepareRun`; only that adapter reads it. Absent means the CLI's defaults. */
  profile?: RunProfile;
}

/** What Studio tells an adapter about the computer and the run, so it can prepare how to start it. */
export interface RunHost {
  repoRoot: string;
  /** Studio's own folder, where an adapter may keep a file it writes for the run. The agent may not edit it. */
  studioDir: string;
  env: NodeJS.ProcessEnv;
  /** The person's home folder, where a coding agent keeps their own setup; the real one when absent. */
  home?: string;
  /** The agent runs inside WSL, so its own files are not the ones of this computer's home folder. */
  wsl?: boolean;
  /** The engines this run may build on (several while the router chooses). */
  engines: string[];
  /** The model and effort chosen in Settings. */
  model?: string | null;
  effort?: string | null;
  /** Studio's own choices (config.ts); absent means the adapter's configured default. */
  autoCompactTokens?: number;
  isolation?: boolean;
}

/** Extra launch arguments and settings of one run. */
export interface RunProfile {
  args: string[];
  env: Record<string, string>;
  /** A settings file that replaces the adapter's own for this run; it holds at least everything that one does. */
  settingsFile?: string;
  /** Used when Settings names none. */
  model?: string;
  effort?: string;
  /** Project skills this run does not need, for an adapter that hides them through its configuration. */
  hiddenSkills?: string[];
}

/** Plain steps for finding where the agent is installed, shown in Settings. */
export interface FindHelp {
  windows: string[];
  macos: string[];
  linux: string[];
}

/** How to get a coding agent CLI ready: put it on the computer, then sign it in once. */
export interface SetupHelp {
  install: string[];
  signIn: string[];
}

export interface AgentAdapter {
  id: string;
  label: string;
  /** True only when a real run on this machine has proven the adapter. */
  verified: boolean;
  supportsResume: boolean;
  /** True only if the CLI expands `/commands` itself; otherwise the first prompt points at the pipeline skill in `skillsDir`. */
  slashCommands: boolean;
  /** True when the CLI enforces `allowedTools` path rules itself (Claude Code). Any other agent cannot be held to one folder by them, so a run that must stay in a folder is started inside it, with a write-confined sandbox. */
  honoursToolRules?: boolean;
  /** True when this CLI's own launch can be handed an accepted permission (Claude Code: rules; Codex: sandbox settings; OpenCode: its permission config). Otherwise only Studio records it and the card says so. */
  honoursGrants?: boolean;
  /** True if the stream always ends with a result event. Otherwise a run succeeded when it exited 0 with no error fact. */
  endsWithResultEvent: boolean;
  /** The skills folder the agent reads in the repository, a ready-made copy of `.claude/skills` (Codex, Cursor, Devin and Antigravity share `.agents/skills`); the first prompt points the agent at it. */
  skillsDir: string;
  /** False when the run passes Windows paths to the CLI, which a Linux program inside WSL cannot read. */
  supportsWsl: boolean;
  /** True when the CLI prints nothing parseable until it exits, so a quiet start is normal and no watchdog applies. */
  silentUntilExit?: boolean;
  /** Names the command goes by on a PATH, without extension, used by Settings to detect an install. */
  binaries: string[];
  /** Arguments that print the version, to test a chosen executable. */
  probeArgs: string[];
  /** The earliest version this adapter was checked with; a program reporting an older one gets a warning. Left out where nothing is documented. */
  minVersion?: string;
  findHelp: FindHelp;
  /** True when the model is chosen in the agent's own Settings card (the Custom model agent), so the generic model list is not shown for it. */
  ownModelCard?: boolean;
  /** True when the CLI's own file tools cannot write into a folder that its own sandboxed shell created (Codex on Windows). Studio then makes the project folder before the run starts. */
  needsProjectFolderMade?: boolean;
  /**
   * What this CLI says about itself: the models it offers and the effort levels it accepts, read from the CLI or from the files it keeps (never written out
   * here), so a model or level the CLI adds appears without any change to Orkest. Absent when the CLI offers nothing to read; a model can still be typed.
   */
  catalog?: (where: CatalogContext) => Promise<AgentCatalog>;
  /** One sentence naming this CLI's own tools for the jobs the instructions call Read, Write, Edit, Glob, Grep and Bash. Added to every run, so an agent that has no tool of those names does not stop. */
  toolHint?: string;
  /** Plain steps to get this CLI ready, shown in Settings next to its Select button. Only what is documented by its maker; left out where nothing is known, and Settings then says to follow the maker's own guide. */
  setup?: SetupHelp;
  /**
   * Reads what the CLI printed on its error channel and says whether a run that was asked to resume a conversation failed because that conversation
   * cannot be reopened (deleted, expired, not a session id). Studio then starts a new conversation from the project's saved state. The text is only
   * inspected here, never shown or logged. Left out where the CLI has no such failure.
   */
  resumeFailed?(stderr: string): boolean;
  buildArgs(ctx: AgentRunContext): string[];
  /** Optional text written to the process's stdin (used when a long prompt would exceed OS command-line limits). */
  buildInput?(ctx: AgentRunContext): string | undefined;
  /** Prepares how a run is started (limits, which settings are loaded). Left out where the adapter has nothing to prepare. */
  prepareRun?(host: RunHost, ctx: AgentRunContext): RunProfile;
  parseLine(line: string): StreamFact[];
  /** Extra environment variables for the run, such as an inline configuration. */
  launchEnv?(ctx: AgentRunContext): Record<string, string>;
}

/** How to start an agent: the file to spawn and the arguments that come before the agent's own (for example through WSL). */
export interface AgentLaunch {
  file: string;
  prefixArgs: string[];
  /** Set when the file is a Windows launcher that needs cmd.exe (or cannot be started); see exec.ts. */
  program?: Resolved;
}

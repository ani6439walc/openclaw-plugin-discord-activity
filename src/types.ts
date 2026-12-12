export type ChannelMeta = {
  actualChannelId: string;
  userMessageId?: string;
  senderId?: string;
  accountId?: string;
  sourceSessionKey?: string;
  runId?: string;
};

export type CodeModeDisplay = {
  kind: "exec" | "wait";
  state: "running" | "waiting" | "completed" | "failed" | "unknown";
  code?: string;
  previewCode?: string;
  previewFor?: string;
  inputKind?: "javascript" | "typescript";
  title?: string;
  error?: string;
};

export type ToolEntry = {
  toolCallId: string;
  displayId?: string;
  toolName: string;
  params: any;
  status: "pending" | "completed" | "error" | "orphan-completed";
  startedAtMs?: number;
  durationMs?: number;
  error?: string;
  result?: unknown;
  activityErrors?: string[];
  statusSequence?: number;
  codeMode?: CodeModeDisplay;
};

export type SubagentToolName = "skill-harness" | "hindsight-memory";

export type StatusBlockDisplayLevel = "expanded" | "collapsed" | "removed";

export type StatusDisplayState = Record<string, StatusBlockDisplayLevel>;

export type OrphanEntry = {
  toolCallId: string;
  toolName: string;
  params: any;
  createdAt: number;
  codeMode?: CodeModeDisplay;
  sessionKey?: string;
  runId?: string;
};

export type SessionEntry = {
  contextKey: string;
  channelId: string;
  userMessageId?: string;
  senderId?: string;
  accountId?: string;
  ownerSessionKey: string;
  generation: number;
  runId?: string;
  activeRunIds?: Set<string>;
  supersededRunIds?: Set<string>;
  steeredRunIds?: Set<string>;
  statusMessageId?: string;
  /** Bound replacements after Discord reports that a status card is missing. */
  statusCardRecovery?: "attempted" | "exhausted";
  statusCreateNonce?: string;
  lastRenderedContent?: string;
  contentDeliveryUncertain?: boolean;
  confirmedDisplayState?: StatusDisplayState;
  /** Irreversible phase changes and display degradation that may have reached Discord. */
  monotonicSafetyFloor?: StatusDisplayState;
  finalized?: boolean;
  compactionActive?: boolean;
  compactionDepth?: number;
  compactionEpoch?: number;
  overflowRecoveryPending?: boolean;
  toolHistory: ToolEntry[];
  pendingOp?: Promise<void>;
  clearTimer?: ReturnType<typeof setTimeout>;
  maxDisplayTimer?: ReturnType<typeof setTimeout>;
};

import type { PluginConfig } from "./config.js";

export type GetTokenFn = (accountId?: string) => string;

export type SessionStore = {
  readonly sessions: Map<string, SessionEntry>;
  readonly contexts: Map<string, ChannelMeta>;
  isCurrentSession(session: SessionEntry): boolean;
  hasVisibleStatusState(session: SessionEntry): boolean;
  getOrCreateSession(
    contextKey: string,
    requestSessionKey?: string,
  ): SessionEntry | undefined;
  resolveSession(
    contextKey: string,
    requestSessionKey?: string,
  ): Promise<SessionEntry | undefined>;
  clearSessionState(
    contextKey: string,
    session?: SessionEntry,
    expectedGeneration?: number,
    expectedOwner?: string,
  ): void;
  waitForPendingOp(session: SessionEntry, hookName: string): Promise<void>;
};

export type OrphanToolManager = {
  add(entry: OrphanEntry): void;
  get(toolCallId: string): OrphanEntry | undefined;
  remove(toolCallId: string): boolean;
  pruneStale(overrideTtlMs?: number): void;
};

export type HookSnapshot = {
  config: PluginConfig;
  getToken: GetTokenFn;
};

export type HookDeps = {
  store: SessionStore;
  orphans: OrphanToolManager;
  getToken: GetTokenFn;
  config: PluginConfig | (() => PluginConfig);
  readSnapshot?: () => HookSnapshot;
  isDisposed?: () => boolean;
  isRunSettled?: (runId: string) => Promise<boolean>;
};

export type StatefulStatusRenderResult = {
  content: string;
  displayState: StatusDisplayState;
  /** A non-empty progress block marks the main-agent phase independently of delivery. */
  preparationComplete?: true;
};

export type MessageReceivedEvent = {
  metadata?: Record<string, unknown>;
  messageId?: string;
  content?: string;
};

export type MessageContext = {
  sessionId?: string;
  channelId: string;
  accountId?: string;
  conversationId?: string;
  sessionKey?: string;
  runId?: string;
  messageId?: string;
  senderId?: string;
  messageProvider?: string;
  trigger?: string;
};

export type BeforeToolCallEvent = {
  toolName: string;
  params: Record<string, unknown>;
  runId?: string;
  toolCallId?: string;
  toolKind?: "code_mode_exec";
  toolInputKind?: "javascript" | "typescript";
};

export type ToolContext = {
  sessionId?: string;
  sessionKey?: string;
  runId?: string;
  toolName: string;
  toolCallId?: string;
  toolKind?: "code_mode_exec";
};

export type AfterToolCallEvent = {
  toolName: string;
  params: Record<string, unknown>;
  runId?: string;
  toolCallId?: string;
  error?: string;
  result?: unknown;
  durationMs?: number;
};

export type MessageSendingEvent = {
  to: string;
  content: string;
  metadata?: Record<string, unknown>;
};

export type BeforeAgentReplyEvent = {
  cleanedBody: string;
};

export type AgentContext = {
  sessionId?: string;
  sessionKey?: string;
  runId?: string;
  channelId?: string;
  accountId?: string;
  conversationId?: string;
  messageProvider?: string;
};

export type AgentEndEvent = {
  runId?: string;
  messages?: unknown[];
  success?: boolean;
  error?: string;
  durationMs?: number;
};

export type BeforeCompactionEvent = {
  messageCount: number;
  compactingCount?: number;
  tokenCount?: number;
  messages?: unknown[];
  sessionFile?: string;
};

export type AfterCompactionEvent = {
  messageCount: number;
  tokenCount?: number;
  compactedCount: number;
  sessionFile?: string;
  previousSessionId?: string;
};

export type AgentPipelineEvent = {
  sessionId?: string;
  runId: string;
  stream: string;
  sessionKey?: string;
  data: Record<string, unknown>;
};

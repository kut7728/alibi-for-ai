export type AppId = "orca" | "claude" | "codex" | "antigravity" | "cursor";

export type SessionSurface = "cli" | "desktop" | "ide" | "orca" | "orca-embedded" | "acp" | "cowork-vm";

export type SessionStatus =
  | "needs_decision"
  | "needs_reply_check"
  | "wait_unverifiable"
  | "running"
  | "stalled"
  | "failed"
  | "completed";

export type LinkConfidence = "confirmed" | "suspected" | "manual";

export type WaitEvidenceKind = "hook" | "title" | "prompt-text" | "file" | "db" | "none";

export type FileDiffSummary = {
  path: string;
  add?: number;
  del?: number;
};

export type OpenTarget =
  | {
      kind: "orca";
      chatId?: string;
      botName?: string;
      terminalHandle?: string;
      orcaSessionId?: string;
      worktreePath?: string;
      openScope?: "direct" | "app_only";
      label: string;
    }
  | {
      kind: "desktop";
      app: "Claude" | "ChatGPT" | "Cursor" | "Antigravity";
      cwd?: string;
      title: string;
      openScope?: "app_only";
      label: string;
    }
  | {
      kind: "terminal";
      cli: "claude" | "codex" | "cursor-agent" | "agy";
      sessionId: string;
      cwd?: string;
      resumeCmd: string;
      openScope?: "direct";
      label: string;
    };

export type SessionTurn = {
  id: string;
  timeIso: string;
  kind: "user" | "explain" | "running" | "question" | "failed" | "done";
  kindLabel: string;
  title: string;
  summary: string;
  files?: FileDiffSummary[];
  result?: string;
};

export type ProviderHandle = {
  provider: AppId;
  nativeId: string;
  transport?: string;
};

export type PrReference = {
  host?: string;
  repo?: string;
  number: string;
};

export type RawSession = {
  id: string;
  aliases?: string[];
  app: AppId;
  surface: SessionSurface;
  nativeId: string;
  orcaSessionId?: string;
  orcaDispatchId?: string;
  orcaItemUid?: string;
  orcaItemId?: string;
  orcaBotId?: string;
  orcaBotName?: string;
  orcaChatId?: string;
  orcaTerminalHandle?: string;
  parentNativeId?: string;
  parentDispatchId?: string;
  isSubagent?: boolean;
  subagentType?: string;
  providerHandles?: ProviderHandle[];
  title: string;
  role: string;
  nowWork: string;
  detailSummary: string;
  questionText?: string;
  questionOptions?: string[];
  status: SessionStatus;
  statusReason?: string;
  waitEvidence?: WaitEvidenceKind;
  cwd?: string;
  repo?: string;
  repoKey?: string;
  repoHost?: string;
  branch?: string;
  pr?: string;
  prRef?: PrReference;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
  files?: FileDiffSummary[];
  result?: string;
  evidence: string;
  turns?: SessionTurn[];
  openTarget?: OpenTarget;
  limitationNote?: string;
  isFromOrcaEntrypoint?: boolean;
};

export type OrcaItemRecord = {
  uid: string;
  id?: string;
  title: string;
  status: string;
  ownerBotId?: string;
  ownerBotName?: string;
  chatId?: string;
  pr?: string;
  prRef?: PrReference;
  repo?: string;
  branch?: string;
  updatedAt: string;
  createdAt: string;
  questionText?: string;
  waitText?: string;
  dispatchIds: string[];
  linkedSessions: string[];
};

export type OrcaDispatchEdge = {
  dispatchId: string;
  runId?: string;
  taskId?: string;
  creatorDispatchId?: string;
  creatorOrcaSessionId?: string;
  assigneeOrcaSessionId?: string;
  status: string;
  terminationReason?: string;
  depth: number;
  createdAt: string;
  updatedAt: string;
};

export type OrcaDelegationEdge = {
  sourceSessionId: string;
  targetSessionId: string;
  messageId?: string;
};

export type CollectorBundle = {
  app: AppId;
  detected: boolean;
  readMode: "ro" | "ro+hooks";
  limitationNote?: string;
  error?: string;
  warning?: string;
  sessions: RawSession[];
  orcaItems?: OrcaItemRecord[];
  orcaDispatches?: OrcaDispatchEdge[];
  orcaDelegations?: OrcaDelegationEdge[];
  durationMs: number;
};

export type CustomSubtask = {
  id: string;
  title: string;
  status?: "running" | "completed" | "failed" | "needs_decision";
  source: "user" | "confirmed";
  evidence?: string;
  createdAt: string;
};

export type ManualOverrides = {
  version: 1;
  /** Maps sessionKey -> targetRequestId */
  merges: Record<string, string>;
  /** Session keys explicitly detached into standalone requests */
  detaches: string[];
  /** Maps requestId -> user-specified subtasks */
  customSubtasks: Record<string, CustomSubtask[]>;
  /** Confirmed same-session alias groups persisted across wrapper loss & restarts (optional, backwards-compatible) */
  aliasGroups?: string[][];
  /** Confirmed same-request alias groups persisted across target wrapper loss & restarts (optional, backwards-compatible) */
  requestAliasGroups?: string[][];
  /**
   * Confirmed root-session keys for each standalone/detached merge target request ID
   * (maps targetRequestId -> [rootSession.id, ...rootSession.aliases]), persisted across wrapper loss & restarts.
   */
  mergeTargetSessions?: Record<string, string[]>;
};

export type HookEventRecord = {
  app: Exclude<AppId, "orca">;
  event: string;
  notificationType?: string;
  sessionId?: string;
  conversationId?: string;
  cwd?: string;
  toolName?: string;
  message?: string;
  status?: string;
  receivedAt: string;
};

export type DashboardSessionView = {
  id: string;
  sessionKey: string;
  aliases?: string[];
  app: AppId;
  appLabel: string;
  surface: SessionSurface;
  role: string;
  parentSessionId?: string;
  isSubagent?: boolean;
  status: SessionStatus;
  statusLabel: string;
  linkConfidence: LinkConfidence;
  elapsed: string;
  updatedAtIso: string;
  nowWork: string;
  detailSummary: string;
  questionText?: string;
  questionOptions?: string[];
  evidence: string;
  files?: FileDiffSummary[];
  result?: string;
  openTarget?: OpenTarget;
  limitationNote?: string;
};

export type MiniBar = {
  id: string;
  l: number;
  w: number;
  t: string;
  cls?: "running" | "question" | "failed" | "suspected";
};

export type MiniLane = {
  who: string;
  bars: MiniBar[];
};

export type MiniEdge = {
  a: string;
  b: string;
  hi?: boolean;
  dec?: boolean;
  fail?: boolean;
};

export type FlowLane = {
  id: string;
  name: string;
  role: string;
  sub?: boolean;
  detached?: boolean;
};

export type FlowNode = {
  id: string;
  lane: string;
  col: number;
  title: string;
  sub: string;
  status: SessionStatus | "suspected";
  to: string[];
};

export type SeqStep = {
  id: string;
  idx: string;
  kind: string;
  title: string;
  sub: string;
  status: SessionStatus;
};

export type DashboardTimelineEvent = {
  id: string;
  sessionKey?: string;
  aliases?: string[];
  time: string;
  timeIso: string;
  kind: string;
  kindLbl: string;
  actor: string;
  app: AppId;
  appLabel: string;
  status: SessionStatus | "suspected";
  statusLabel: string;
  linkConfidence?: LinkConfidence;
  title: string;
  body: string;
  questionText?: string;
  questionOptions?: string[];
  evidence: string;
  files?: FileDiffSummary[];
  result?: string;
  suspected?: boolean;
  openTarget?: OpenTarget;
  limitationNote?: string;
};

export type DashboardRequest = {
  id: string;
  aliases?: string[];
  /** Confirmed root session identity keys (`[rootSession.id, ...rootSession.aliases]`) for standalone/detached requests only. */
  rootSessionKeys?: string[];
  bucket: "active" | "finished";
  multiBot: boolean;
  orcaItemStatus?: string;
  title: string;
  repo: string;
  branch: string;
  pr?: string;
  updatedAt: string;
  updatedAtIso: string;
  latestHandoff: string | null;
  unlinkedNote?: string;
  defaultSessionId: string;
  activeSessions: DashboardSessionView[];
  miniLanes?: MiniLane[];
  miniEdges?: MiniEdge[];
  flowLanes?: FlowLane[];
  flowNodes?: FlowNode[];
  seqSteps?: SeqStep[];
  subtasks?: CustomSubtask[];
  events: DashboardTimelineEvent[];
};

export type DashboardAlertCategory = "decision" | "completed" | "failure_or_stalled";

export type DashboardAlertEvent = {
  id: string;
  category: DashboardAlertCategory;
  isStalled?: boolean;
  requestId: string;
  sessionId: string;
  title: string;
  subtitle: string;
  body: string;
  createdAt: string;
};

export type ConnectedAppSummary = {
  app: AppId;
  label: string;
  detected: boolean;
  sessionCount: number;
  readMode: "ro" | "ro+hooks";
  limitationNote?: string;
  error?: string;
  warning?: string;
};

export type DashboardSnapshot = {
  generatedAt: string;
  /** Monotonic server override write generation active when this snapshot was built. */
  overrideGeneration?: number;
  connectedApps: ConnectedAppSummary[];
  requests: DashboardRequest[];
  alerts: DashboardAlertEvent[];
  pollMs: number;
};

export type DashboardOverrideAction =
  | { action: "merge"; sessionKey: string; targetRequestId: string }
  | { action: "detach"; sessionKey: string }
  | { action: "reset"; sessionKey: string }
  | {
      action: "add_subtask";
      requestId: string;
      title: string;
      status?: "running" | "completed" | "failed" | "needs_decision";
    }
  | {
      action: "update_subtask";
      requestId: string;
      subtaskId: string;
      status?: "running" | "completed" | "failed" | "needs_decision";
      title?: string;
    }
  | { action: "remove_subtask"; requestId: string; subtaskId: string };

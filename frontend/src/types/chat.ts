// ----------------------------------------------------------------------
// Chat domain models (shared across layers).
// Backend transcript shapes (Message, ToolCall, SubTask, Step, TurnStatus)
// plus the UI-side execution model (ExecutionStep) and turn grouping (Turn).
// ----------------------------------------------------------------------

export interface ToolCall {
  id?: string;
  name: string;
  args?: Record<string, any>;
  output?: string;
  status?: 'running' | 'completed' | 'failed' | 'unknown' | 'cancelled' | 'pending_approval' | 'denied';
  durationSeconds?: number;
  toolSummary?: string;
  toolAction?: string;
  decision?: 'allow' | 'allow_once' | 'deny' | null;
  command?: string;
  path?: string;
  is_compacted?: boolean;
}

export interface SubTask {
  id: string;
  title: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  assignedAgent?: string;
}

/** Raw backend transcript step shape. */
export interface Step {
  step_index: number;
  source: string;
  type: string;
  status: string;
  created_at: string;
  content?: string;
  tool_calls?: ToolCall[];
  thinking?: string;
  tasks?: SubTask[];
}

export type TurnStatus = 'running' | 'completed' | 'error' | 'aborted' | 'interrupted';
export type RetrySource = 'provider' | 'connection';
export type RetryPhase = 'waiting_for_network' | 'restarting_engine' | 'backoff' | 'connecting';

export interface RetryMeta {
  maxAttempts?: number;
  phase?: RetryPhase;
}

export const CLEAR_RETRY_STATE = {
  retryAttempt: undefined,
  retrySource: undefined,
  retryMaxAttempts: undefined,
  retryPhase: undefined,
} as const;

/** UI-side execution step (streaming timeline entries inside a message). */
export interface ExecutionStep {
  id?: string;
  step_index?: number;
  type?: 'thinking' | 'reasoning' | 'text' | 'tool' | 'diff' | 'system';
  content?: string;
  thinking?: string;
  name?: string;
  args?: Record<string, any>;
  output?: string;
  status?: 'running' | 'completed' | 'failed' | 'unknown' | 'cancelled' | 'pending_approval' | 'denied';
  action_type?: string;
  tool_call_id?: string;
  durationMs?: number;
  durationSeconds?: number;
  thinkingDurationSeconds?: number;
  startTime?: number;
  thoughts?: string[];
  tools?: ToolCall[];
  toolAction?: string;
  toolSummary?: string;
  is_compacted?: boolean;
}

export interface Message {
  id?: string;
  turnId?: string;
  status?: TurnStatus;
  role: 'user' | 'assistant';
  content: string;
  thoughts: string[];
  tools: ToolCall[];
  tasks?: SubTask[];
  steps?: ExecutionStep[];
  timestamp?: string;
  error?: string;
  errorId?: string;
  retryAttempt?: number;
  retrySource?: RetrySource;
  retryMaxAttempts?: number;
  retryPhase?: RetryPhase;
  sessionId?: string;
  thinkingDurationSeconds?: number;
  totalDurationSeconds?: number;
  turnStartTime?: number;
  steeringInjected?: string[];
  compactionBoundary?: boolean;
  compactionSummary?: string;
}

export interface Turn {
  id: string;
  turnId?: string;
  status?: TurnStatus;
  userMsg: Message;
  aiMsgs: Message[];
  flatIdx: number;
  turnIndex?: number;
  compactionBoundary?: boolean;
  compactionSummary?: string;
}

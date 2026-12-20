export type MissionStatus = 'draft' | 'ready';
export type EngineeringStatus = 'queued' | 'preparing' | 'implementing' | 'verifying' | 'publishing' | 'completed' | 'failed' | 'budget_exhausted';
export type EngineeringUsage = {
  requests: number; input_tokens: number; cached_input_tokens: number; output_tokens: number;
  reasoning_tokens: number; total_tokens: number; elapsed_ms: number; usage_status: 'complete' | 'partial';
};
export type EngineeringAttempt = {
  attempt: number;
  model: string | null;
  status: EngineeringStatus;
  usage: EngineeringUsage;
  verification: { command: string; exit_code: number; summary: string }[];
  outcome: string;
  completed_at: string | null;
};
export type EngineeringExecution = {
  execution_id: string;
  mission_id: string;
  status: EngineeringStatus;
  progress: { at: string; message: string }[];
  usage: EngineeringUsage;
  verification: { command: string; exit_code: number; summary: string }[];
  attempt_history: EngineeringAttempt[];
  attempt_usage: EngineeringUsage;
  repository_url: string | null;
  branch: string | null;
  worktree_path: string | null;
  commit_sha: string | null;
  pull_request_number: number | null;
  pull_request_url: string | null;
  pull_request_title: string | null;
  error: string | null;
  attempt: number;
  model: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  completed_at: string | null;
};

export type Mission = {
  id: string;
  title: string;
  objective: string;
  requirements: string[];
  acceptance_criteria: string[];
  constraints: string[];
  status: MissionStatus;
  archived: boolean;
  conversation_id: string;
  created_at: string;
  updated_at: string;
  engineering_execution: EngineeringExecution | null;
  engineering_executions: EngineeringExecution[];
  engineering_usage: EngineeringUsage;
};

export type MissionInput = {
  title: string;
  objective: string;
  requirements?: string[];
  acceptance_criteria?: string[];
  constraints?: string[];
  status?: MissionStatus;
};

export type MissionRefinement = Partial<MissionInput>;

/** Deterministic mission capabilities exposed to the Product Owner's tools. */
export interface MissionOperations {
  createMission(conversationId: string, input: MissionInput): Mission;
  getMission(id: string): Mission;
  listMissions(): Mission[];
  archiveMission(id: string): Mission;
  restoreMission(id: string): Mission;
  refineMission(id: string, changes: MissionRefinement): Mission;
  commissionMission(id: string): EngineeringExecution;
  remediateMission(id: string): EngineeringExecution;
}

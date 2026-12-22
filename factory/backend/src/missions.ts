export type MissionStatus = 'draft' | 'ready';
export type QAStatus = 'queued' | 'preparing' | 'assessing' | 'completed' | 'failed';
export type QAFinding = { id: string; severity: 'critical' | 'high' | 'medium' | 'low' | 'info'; title: string; evidence: string; requirement?: string };
export type QAFindingDisposition = { finding_id: string; disposition: 'resolved' | 'outstanding' | 'superseded'; evidence: string;
  source_assessment_id?: string; source_commit?: string; source_finding_title?: string; source_finding_severity?: QAFinding['severity'] };
export type QACriterionEvidence = { criterion: string; evidence: string };
export type QAAssessment = { assessment_id: string; mission_id: string; target_commit: string; status: QAStatus;
  readiness: 'ready' | 'ready_with_findings' | 'not_ready' | null; summary: string; findings: QAFinding[];
  criterion_evidence: QACriterionEvidence[];
  prior_finding_dispositions: QAFindingDisposition[]; progress: { at: string; message: string }[];
  verification: { command: string; exit_code: number; summary: string; argv?: string[] }[]; usage: EngineeringUsage; model: string | null;
  error: string | null; created_at: string; updated_at: string; started_at: string | null; completed_at: string | null };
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
  source_issue: { repository: string; number: number; url: string } | null;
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
  qa_assessments: QAAssessment[];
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
  getGitHubIssue(reference: string): Promise<import('./engineering.ts').GitHubIssue>;
  createGitHubIssueMission(conversationId: string, reference: string): Promise<Mission>;
  createGitHubIssueMissionWithStatus(conversationId: string, reference: string): Promise<{ mission: Mission; created: boolean }>;
  getMission(id: string): Mission;
  listMissions(): Mission[];
  archiveMission(id: string): Mission;
  restoreMission(id: string): Mission;
  refineMission(id: string, changes: MissionRefinement): Mission;
  commissionMission(id: string): EngineeringExecution;
  remediateMission(id: string): EngineeringExecution;
  commissionQA(id: string, commitSha: string): QAAssessment;
  reassessQA(id: string, commitSha: string): QAAssessment;
}

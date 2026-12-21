export type QAAssessmentStatus = 'queued' | 'preparing' | 'assessing' | 'completed' | 'failed';
type Assessment = { target_commit: string; status: QAAssessmentStatus; readiness?: string | null;
  findings?: { title: string }[]; verification?: { command: string; exit_code: number }[] };

export function isInfrastructureBlockedAssessment(assessment: Assessment) {
  return assessment.status === 'completed' && assessment.readiness === 'not_ready' &&
    assessment.findings?.some(({ title }) => ['Candidate snapshot incomplete', 'Independent dependency provisioning unavailable',
      'Independent verification evidence unavailable'].includes(title)) === true;
}

export function hasActiveOrCompletedAssessmentForCommit(history: readonly Assessment[], commit: string) {
  const candidate = commit.toLowerCase();
  return history.some((assessment) => assessment.target_commit.toLowerCase() === candidate &&
    (['queued', 'preparing', 'assessing'].includes(assessment.status) ||
      (assessment.status === 'completed' && !isInfrastructureBlockedAssessment(assessment))));
}

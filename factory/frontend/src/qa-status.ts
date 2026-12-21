export type QAAssessmentStatus = 'queued' | 'preparing' | 'assessing' | 'completed' | 'failed';

export function hasActiveOrCompletedAssessmentForCommit(
  history: readonly { target_commit: string; status: QAAssessmentStatus }[],
  commit: string,
) {
  const candidate = commit.toLowerCase();
  return history.some(({ target_commit, status }) => target_commit.toLowerCase() === candidate &&
    ['queued', 'preparing', 'assessing', 'completed'].includes(status));
}

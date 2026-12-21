import { describe, expect, it } from 'vitest';
import { hasActiveOrCompletedAssessmentForCommit } from '../src/qa-status';

describe('QA commissioning availability', () => {
  it('allows a failed same-commit attempt to be retried even when it is not the newest history entry', () => {
    const history = [
      { target_commit: 'ABC123', status: 'failed' as const },
      { target_commit: 'def456', status: 'failed' as const },
    ];

    expect(hasActiveOrCompletedAssessmentForCommit(history, 'abc123')).toBe(false);
  });

  it('allows an infrastructure-blocked same-commit retry until a successful assessment exists', () => {
    const blocked = { target_commit: 'ABC123', status: 'completed' as const, readiness: 'not_ready',
      findings: [{ title: 'Independent dependency provisioning unavailable' }] };
    expect(hasActiveOrCompletedAssessmentForCommit([blocked], 'abc123')).toBe(false);
    expect(hasActiveOrCompletedAssessmentForCommit([blocked, { target_commit: 'abc123', status: 'queued' }], 'abc123')).toBe(true);
    expect(hasActiveOrCompletedAssessmentForCommit([blocked, { target_commit: 'abc123', status: 'completed', readiness: 'ready' }], 'abc123')).toBe(true);
    expect(hasActiveOrCompletedAssessmentForCommit([{ ...blocked, findings: [{ title: 'Independent verification check failed' }] }], 'abc123')).toBe(true);
  });

  it.each(['queued', 'preparing', 'assessing', 'completed'] as const)(
    'blocks a duplicate assessment when a same-commit %s record appears anywhere in history', (status) => {
      const history = [
        { target_commit: 'abc123', status: 'failed' as const },
        { target_commit: 'DEF456', status },
      ];

      expect(hasActiveOrCompletedAssessmentForCommit(history, 'def456')).toBe(true);
    },
  );
});

export function missionOutcome(mission) {
  const base = mission.target?.base;
  if (mission.status === 'delivered') {
    return { ...mission.outcome, summary: base ? `GitHub merged the verified change into ${base}.` :
      'GitHub merged the verified change.' };
  }
  if (mission.status === 'satisfied') {
    return { ...mission.outcome, summary: base ? `Verified that ${base} already satisfies the brief.` :
      'Verified that the target already satisfies the brief.' };
  }
  return mission.outcome;
}

export type MissionStatus = 'draft' | 'ready';

export type Mission = {
  id: string;
  title: string;
  objective: string;
  requirements: string[];
  acceptance_criteria: string[];
  constraints: string[];
  status: MissionStatus;
  conversation_id: string;
  created_at: string;
  updated_at: string;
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
  refineMission(id: string, changes: MissionRefinement): Mission;
}

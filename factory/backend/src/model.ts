/** Shared fallback for every agent role; role/deployment configuration may override it. */
export const DEFAULT_AGENT_MODEL = 'gpt-6-luna';

/** Resolve an explicit role-specific model, otherwise use the shared factory default. */
export function resolveAgentModel(override?: string): string {
  return override?.trim() || DEFAULT_AGENT_MODEL;
}

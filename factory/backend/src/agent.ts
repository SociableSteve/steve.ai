import { Agent, Runner } from '@openai/agents';
import type { AgentInputItem } from '@openai/agents';

export type ChatMessage = { role: 'user' | 'assistant'; content: string };
export type AgentUsage = {
  requests: number;
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
  elapsed_ms: number;
  usage_status: 'complete' | 'partial';
};
export type AgentExecutor = {
  run(history: ChatMessage[], onDelta: (delta: string) => void, signal: AbortSignal): Promise<AgentUsage>;
};

export class AgentExecutionError extends Error {
  constructor(message: string, readonly usage: AgentUsage) {
    super(message);
    this.name = 'AgentExecutionError';
  }
}

const numericDetail = (details: unknown, key: string): number | undefined => {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
  const value = (details as Record<string, unknown>)[key];
  return typeof value === 'number' ? value : undefined;
};

export class OpenAIAgentExecutor implements AgentExecutor {
  private readonly model: string;
  private readonly agent: Agent;
  private readonly runner = new Runner({ modelSettings: { preserveRawUsage: true } });

  constructor(model: string) {
    this.model = model;
    this.agent = new Agent({
      name: 'Factory Assistant',
      model,
      instructions: 'You are a helpful, concise conversational assistant. Answer the user directly.',
    });
  }

  async run(history: ChatMessage[], onDelta: (delta: string) => void, signal: AbortSignal): Promise<AgentUsage> {
    const startedAt = performance.now();
    const input = history.map(({ role, content }) => ({
      role,
      content: role === 'assistant' ? [{ type: 'output_text', text: content }] : content,
    })) as AgentInputItem[];
    const result = await this.runner.run(this.agent, input, { stream: true, signal, maxTurns: 1 });
    const usage = (partial: boolean): AgentUsage => {
      const resultUsage = result.runContext.usage;
      const rawResponses = result.rawResponses as { rawUsage?: Record<string, unknown> }[];
      const usageComplete = rawResponses.length > 0 && rawResponses.every(({ rawUsage }) => Boolean(
        rawUsage &&
        typeof rawUsage.input_tokens === 'number' &&
        typeof rawUsage.output_tokens === 'number' &&
        typeof rawUsage.total_tokens === 'number' &&
        numericDetail(rawUsage.input_tokens_details, 'cached_tokens') !== undefined &&
        numericDetail(rawUsage.output_tokens_details, 'reasoning_tokens') !== undefined,
      ));
      const sumDetail = (values: unknown[], key: string) => values.reduce<number>(
        (total, details) => total + (numericDetail(details, key) ?? 0), 0,
      );
      return {
        requests: resultUsage.requests,
        input_tokens: resultUsage.inputTokens,
        cached_input_tokens: sumDetail(resultUsage.inputTokensDetails, 'cached_tokens'),
        output_tokens: resultUsage.outputTokens,
        reasoning_tokens: sumDetail(resultUsage.outputTokensDetails, 'reasoning_tokens'),
        total_tokens: resultUsage.totalTokens,
        elapsed_ms: Math.round(performance.now() - startedAt),
        usage_status: !partial && usageComplete ? 'complete' : 'partial',
      };
    };

    try {
      for await (const delta of result.toTextStream()) onDelta(delta);
      await result.completed;
    } catch (error) {
      throw new AgentExecutionError(error instanceof Error ? error.message : String(error), usage(true));
    }
    return usage(false);
  }
}

import { resolve } from 'node:path';
import { OpenAIAgentExecutor } from './agent.ts';
import { createApp } from './app.ts';
import { ConversationService } from './service.ts';

const model = process.env.OPENAI_MODEL ?? 'gpt-4.1-mini';
const databasePath = resolve(process.env.FACTORY_DATABASE_PATH ?? './data/factory.sqlite');
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const service = new ConversationService({
  databasePath,
  executor: new OpenAIAgentExecutor(model),
  model,
});
const app = createApp(service);

try {
  await app.listen({ port, host });
  console.log(`Factory API listening on http://${host}:${port} (model=${model})`);
} catch (error) {
  app.log.error(error);
  await app.close();
  process.exitCode = 1;
}

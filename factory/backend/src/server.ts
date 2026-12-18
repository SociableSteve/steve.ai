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
let shutdownTask: Promise<void> | undefined;

const shutdown = (signal: NodeJS.Signals) => {
  shutdownTask ??= (async () => {
    // Keep the process alive while Fastify drains streams and awaits close hooks.
    const keepAlive = setInterval(() => {}, 60_000);
    try {
      await app.close();
      console.log(`Factory API stopped after ${signal}`);
    } catch (error) {
      app.log.error(error);
      process.exitCode = 1;
    } finally {
      clearInterval(keepAlive);
      if (process.exitCode !== 1) process.exitCode = signal === 'SIGINT' ? 130 : 143;
    }
  })();
  return shutdownTask;
};
const onSigint = () => { void shutdown('SIGINT'); };
const onSigterm = () => { void shutdown('SIGTERM'); };
process.on('SIGINT', onSigint);
process.on('SIGTERM', onSigterm);

try {
  await app.listen({ port, host });
  console.log(`Factory API listening on http://${host}:${port} (model=${model})`);
} catch (error) {
  app.log.error(error);
  await app.close();
  process.off('SIGINT', onSigint);
  process.off('SIGTERM', onSigterm);
  process.exitCode = 1;
}

import { runAcsQueue } from "../modules/webhooks/acsQueue.js";
import { closePrisma } from "../db/prisma.js";
import { logger } from "../shared/logger.js";
import { JobRunner } from "./jobRunner.js";

export async function startWorker(): Promise<void> {
  const runner = new JobRunner();
  const controller = new AbortController();
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    logger.info("Worker shutdown requested");
    runner.stop();
    controller.abort();
    setTimeout(() => process.exit(1), 25_000).unref();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  try {
    await Promise.all([runner.run().finally(shutdown), runAcsQueue(controller.signal)]);
  } finally {
    shutdown();
    await closePrisma();
  }
}

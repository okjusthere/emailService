import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { ManagedIdentityCredential } from "@azure/identity";
import { QueueClient } from "@azure/storage-queue";
import { config } from "../../config/index.js";
import { prisma } from "../../db/prisma.js";
import { logger } from "../../shared/logger.js";
import { parseAcsQueueEvent, type AcsSource, type DigestReceipt } from "./acsEvents.js";
import { recordVerifiedEvent } from "./service.js";

type SubscriptionQueue = Pick<QueueClient, "receiveMessages" | "deleteMessage">;

function decodeEvents(body: string): unknown[] {
  const text = body.trim();
  try {
    const json =
      text.startsWith("{") || text.startsWith("[")
        ? text
        : Buffer.from(text, "base64").toString("utf8");
    const parsed: unknown = JSON.parse(json);
    if (Array.isArray(parsed)) return parsed.length && parsed.length <= 100 ? parsed : [null];
    return [parsed];
  } catch {
    return [null];
  }
}

async function quarantine(body: string, position: number) {
  // Persist a fingerprint only. Poison messages may contain arbitrary sensitive information.
  const webhookId =
    "acs:invalid:" + createHash("sha256").update(body).digest("hex") + ":" + position;
  const now = new Date();
  await prisma.emailEvent.upsert({
    where: { webhookId },
    create: {
      webhookId,
      eventType: "acs.invalid",
      payload: {},
      eventCreatedAt: now,
      reconciliationStatus: "DEAD_LETTER",
      deadLetteredAt: now,
      processedAt: now,
      processingError: "Invalid or unrelated ACS event",
    },
    update: {},
  });
  logger.warn({ event: "acs_event_rejected" }, "Unrecognized ACS report quarantined");
}

async function recordDigestReceipt(receipt: DigestReceipt) {
  // One recipient per operation. Deduplicate redelivery without retaining the original envelope.
  const { kind, operationId, status, createdAt } = receipt;
  const webhookId = ["acs", "digest", kind, operationId, status, createdAt.toISOString()].join(":");
  await prisma.emailEvent.upsert({
    where: { webhookId },
    create: {
      webhookId,
      eventType: `digest.${kind}.${status}`,
      providerEmailId: `acs:${operationId}`,
      eventCreatedAt: createdAt,
      payload: {},
      reconciliationStatus: "PROCESSED",
      processedAt: new Date(),
    },
    update: {},
  });
}

export async function pollAcsQueue(
  queue: SubscriptionQueue,
  source: AcsSource,
  signal: AbortSignal
) {
  const { receivedMessageItems } = await queue.receiveMessages({
    numberOfMessages: 8,
    visibilityTimeout: 120,
    abortSignal: signal,
  });
  for (const message of receivedMessageItems) {
    if (signal.aborted) break;
    const { messageText, messageId, popReceipt } = message;
    for (const [index, value] of decodeEvents(messageText).entries()) {
      const event = parseAcsQueueEvent(value, source);
      if (!event) await quarantine(messageText, index);
      else if ("verified" in event) await recordVerifiedEvent(event.webhookId, event.verified);
      else if ("digest" in event) await recordDigestReceipt(event.digest);
    }
    // Re-delivery after an acknowledgement failure is safe due to the unique webhook id.
    await queue.deleteMessage(messageId, popReceipt, { abortSignal: signal });
  }
  return receivedMessageItems.length;
}

export async function runAcsQueue(signal: AbortSignal) {
  if (
    config.nodeEnv !== "production" ||
    config.appRole !== "worker" ||
    config.emailProvider !== "acs" ||
    !config.acsQueueUrl ||
    !config.acsResourceId ||
    !config.acsSender
  )
    return;

  const identity = config.azureClientId
    ? new ManagedIdentityCredential({ clientId: config.azureClientId })
    : new ManagedIdentityCredential();
  const queue = new QueueClient(config.acsQueueUrl, identity, {
    retryOptions: { maxTries: 2, tryTimeoutInMs: 10_000 },
  });
  logger.info({ event: "acs_queue_started" }, "Listening for ACS delivery reports");
  let delay = 0;
  let ready = false;
  while (!signal.aborted) {
    try {
      const count = await pollAcsQueue(queue, config, signal);
      if (!ready) logger.info({ event: "acs_queue_ready" }, "ACS queue poll succeeded");
      ready = true;
      delay = count ? 0 : 15_000;
    } catch {
      if (signal.aborted) break;
      ready = false;
      // Never log queue bodies, receipts or SDK errors containing request details.
      logger.error({ event: "acs_queue_failed" }, "ACS receipt processing will retry");
      delay = Math.min(60_000, Math.max(5_000, delay * 2));
    }
    if (delay) await sleep(delay, undefined, { signal }).catch(() => {});
  }
}

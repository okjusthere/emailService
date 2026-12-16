import type { SendBatch } from "@prisma/client";
import { config } from "../../config/index.js";

export type FailureClass = "temporary" | "permanent" | "uncertain";

export function classifyProviderFailure(input: {
  status?: number;
  code?: string;
  timedOutAfterSubmit?: boolean;
}): FailureClass {
  if (input.timedOutAfterSubmit) return "uncertain";
  if (!input.status || input.status === 408 || input.status === 429 || input.status >= 500)
    return "temporary";
  if (
    ["rate_limit_exceeded", "application_error", "internal_server_error"].includes(input.code ?? "")
  )
    return "temporary";
  return "permanent";
}

export function retryDelayMs(
  attempt: number,
  retryAfterSeconds?: number,
  random = Math.random
): number {
  if (retryAfterSeconds && retryAfterSeconds > 0) return retryAfterSeconds * 1000;
  const base = Math.min(3_600_000, 30_000 * 2 ** Math.max(0, attempt - 1));
  return Math.floor(base * (0.8 + random() * 0.4));
}

export function canRetry(
  attempt: number,
  maxAttempts: number,
  expiresAt: Date,
  now = new Date()
): boolean {
  return attempt < maxAttempts && now < expiresAt;
}

export function maySubmitBatch(batch: SendBatch) {
  if (config.emailProvider !== "acs") return !batch.idempotencyKey.startsWith("acs/");
  if (
    batch.idempotencyKey !== `acs/campaign/${batch.campaignId}/batch/${batch.id}` ||
    batch.recipientCount !== 1 ||
    batch.createdAt.getTime() < Date.parse(config.acsCutoverAt)
  )
    return false;
  if (!batch.attemptCount) return batch.status === "PREPARING";
  return (
    batch.lastErrorCode === "ACS_RATE_LIMIT" &&
    (!batch.nextAttemptAt || batch.nextAttemptAt <= new Date()) &&
    canRetry(batch.attemptCount, 4, batch.idempotencyExpiresAt)
  );
}

export function submissionFailure(error: unknown) {
  const details = {
    status:
      typeof error === "object" && error && "status" in error ? Number(error.status) : undefined,
    code: typeof error === "object" && error && "code" in error ? String(error.code) : undefined,
    timedOutAfterSubmit:
      typeof error === "object" && error && "timedOutAfterSubmit" in error
        ? Boolean(error.timedOutAfterSubmit)
        : false,
  };
  if (config.emailProvider === "acs") {
    // Only an explicit POST rejection proves that no provider accepted this message.
    const rejected =
      details.status === 429 && details.code === "ACS_RATE_LIMIT" && !details.timedOutAfterSubmit;
    return rejected
      ? ({ failure: "temporary", code: "ACS_RATE_LIMIT" } as const)
      : ({ failure: "uncertain", code: "ACS_UNCERTAIN" } as const);
  }
  const failure = classifyProviderFailure(details);
  return { failure, code: failure };
}

import type { TransactionClient } from "../../db/transactions.js";
import { inTransaction } from "../../db/transactions.js";

// One subscription shared by the web and worker replicas, across all sender profiles.
// At most 60 submissions and 180 status polls/hour (3 GETs per submission).
export const ACS_INTERVAL_SECONDS = 60;
export const ACS_SLOT_KEY = "ACS_NEXT_SUBMISSION_AT";

async function slot(tx: TransactionClient, cooldownSeconds?: number) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(891011, -1)`;
  const [{ now }] = await tx.$queryRaw<[{ now: Date }]>`SELECT clock_timestamp() AS now`;
  const setting = await tx.systemSetting.findUnique({ where: { key: ACS_SLOT_KEY } });
  const previous = setting ? new Date(String(setting.value)) : new Date(0);
  if (!Number.isFinite(previous.getTime())) throw new Error("ACS quota state invalid");
  if (!cooldownSeconds && previous > now) return previous;
  const until = new Date(
    Math.max(previous.getTime(), now.getTime() + 1000 * (cooldownSeconds ?? ACS_INTERVAL_SECONDS))
  );
  const value = until.toISOString();
  await tx.systemSetting.upsert({
    where: { key: ACS_SLOT_KEY },
    create: { key: ACS_SLOT_KEY, value },
    update: { value },
  });
  return cooldownSeconds ? until : null;
}

export async function claimAcsSlot(tx: TransactionClient) {
  return slot(tx);
}

export async function applyAcsCooldown(error: unknown) {
  const seconds =
    error &&
    typeof error === "object" &&
    "retryAfterSeconds" in error &&
    typeof error.retryAfterSeconds === "number" &&
    Number.isSafeInteger(error.retryAfterSeconds)
      ? error.retryAfterSeconds
      : 0;
  const delay = Math.max(ACS_INTERVAL_SECONDS, Math.min(seconds, 604800));
  return inTransaction(async (tx) => (await slot(tx, delay))!);
}

export function isAcsServiceRejection(code?: string) {
  return (
    !!code &&
    /^ACS_(IDENTITY_UNAVAILABLE|CONFIGURATION_INVALID|DISABLED|INVALID_MESSAGE|HTTP_(400|401|403|404|413|415|422))$/.test(
      code
    )
  );
}

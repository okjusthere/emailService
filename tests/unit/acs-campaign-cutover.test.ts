import type { SendBatch } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeEmailProvider } from "../../src/email/providers/FakeEmailProvider.js";
import { config } from "../../src/config/index.js";
import { maySubmitBatch, submissionFailure } from "../../src/modules/delivery/retry.js";
import {
  campaignSenderEmail,
  matchesProvider,
  providerStamp,
} from "../../src/modules/campaigns/cutover.js";

const original = { ...config };
const now = new Date();
const acs = {
  emailProvider: "acs",
  deliveryMode: "live",
  acsCutoverAt: now.toISOString(),
  acsSender: "listings@campaign.homixny.com",
};
const fresh = {
  id: "new",
  campaignId: "listing",
  createdAt: now,
  idempotencyKey: "acs/campaign/listing/batch/new",
  status: "PREPARING",
  attemptCount: 0,
  recipientCount: 1,
  idempotencyExpiresAt: new Date(now.getTime() + 60_000),
} as SendBatch;

describe("ACS cutover", () => {
  beforeEach(() => {
    Object.assign(config, acs);
  });
  afterEach(() => {
    Object.assign(config, original);
  });

  it("binds delivery to the exact sender and generation, preserving historical addresses", () => {
    const campaign = {
      createdAt: now,
      senderProfile: { fromEmail: "old@example.com" },
      contentSnapshot: null,
    };
    expect(campaignSenderEmail(campaign)).toBe(acs.acsSender);
    expect(matchesProvider(campaign)).toBe(false);
    const frozen = {
      ...campaign,
      contentSnapshot: { ...providerStamp(), sender: { fromEmail: acs.acsSender } },
    };
    expect(matchesProvider(frozen)).toBe(true);
    Object.assign(config, { acsSender: "donotreply@campaign.homixny.com" });
    expect(matchesProvider(frozen)).toBe(false);
    expect(campaignSenderEmail(frozen)).toBe(acs.acsSender);
    Object.assign(config, { ...acs, acsCutoverAt: new Date(now.getTime() - 1000).toISOString() });
    expect(matchesProvider(frozen)).toBe(false);
    Object.assign(config, { emailProvider: "resend" });
    expect(matchesProvider(frozen)).toBe(false);
    expect(maySubmitBatch(fresh)).toBe(false);
  });
  it("blocks stale reservations and only reuses the same throttled batch after backoff", () => {
    expect(maySubmitBatch(fresh)).toBe(true);
    expect(maySubmitBatch({ ...fresh, createdAt: new Date(0) })).toBe(false);
    expect(maySubmitBatch({ ...fresh, recipientCount: 2 })).toBe(false);
    expect(maySubmitBatch({ ...fresh, idempotencyKey: "campaign/listing/batch/new" })).toBe(false);
    const held = { ...fresh, status: "TEMPORARY_FAILED" as const };
    expect(maySubmitBatch(held)).toBe(false);
    const retry = { ...held, attemptCount: 1, lastErrorCode: "ACS_RATE_LIMIT" };
    expect(maySubmitBatch(retry)).toBe(true);
    expect(maySubmitBatch({ ...retry, nextAttemptAt: fresh.idempotencyExpiresAt })).toBe(false);
    expect(maySubmitBatch({ ...retry, idempotencyExpiresAt: new Date(0) })).toBe(false);
    expect(maySubmitBatch({ ...retry, lastErrorCode: "temporary" })).toBe(false);
  });
  it("quarantines every exception except an explicit pre-acceptance throttle", () => {
    const throttle = { status: 429, code: "ACS_RATE_LIMIT" };
    expect(submissionFailure(throttle)).toMatchObject({ failure: "temporary" });
    for (const error of [
      null,
      new Error("network"),
      { status: 429 },
      { status: 503 },
      { ...throttle, timedOutAfterSubmit: true },
    ])
      expect(submissionFailure(error)).toEqual({ failure: "uncertain", code: "ACS_UNCERTAIN" });
    Object.assign(config, { emailProvider: "fake" });
    expect(submissionFailure({ status: 400 })).toMatchObject({ failure: "permanent" });
    expect(maySubmitBatch({ ...fresh, idempotencyKey: "campaign/listing/batch/new" })).toBe(true);
  });
});

it("retains permanent per-recipient rejection and webhook verification in isolated fake mode", async () => {
  const provider = new FakeEmailProvider();
  provider.mode = "permanent";
  const message = {
    from: "Homix <listings@example.com>",
    to: "tester@example.org",
    subject: "Listing",
    html: "<p>Test</p>",
    text: "Test",
    headers: { "X-Homix-Test": "true" },
    tags: [],
  };
  await expect(
    provider.sendSingle(message, { idempotencyKey: "test/fake" })
  ).resolves.toMatchObject({ accepted: false, code: "invalid_parameter" });
  const rawBody = JSON.stringify({
    type: "email.delivered",
    email_id: "fake_1",
    recipient: message.to,
  });
  await expect(provider.verifyWebhook({ rawBody, headers: {} })).rejects.toThrow(
    "Invalid signature"
  );
  await expect(
    provider.verifyWebhook({ rawBody, headers: { "svix-signature": "fake-valid" } })
  ).resolves.toMatchObject({ type: "email.delivered", emailId: "fake_1", recipient: message.to });
});

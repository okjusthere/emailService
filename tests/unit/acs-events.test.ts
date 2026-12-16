import { describe, expect, it, vi } from "vitest";
import { parseAcsEvent } from "../../src/modules/webhooks/acsEvents.js";
import { classifyBounce, classifyClick } from "../../src/modules/webhooks/classification.js";
import { pollAcsQueue, runAcsQueue } from "../../src/modules/webhooks/acsQueue.js";
import * as service from "../../src/modules/webhooks/service.js";
import { FakeEmailProvider } from "../../src/email/providers/FakeEmailProvider.js";
import { prisma } from "../../src/db/prisma.js";

const source = {
  acsResourceId:
    "/subscriptions/demo/resourceGroups/example/providers/Microsoft.Communication/communicationServices/mailer",
  acsSender: "donotreply@campaign.example.com",
};
const report = {
  topic: source.acsResourceId.toLowerCase(),
  id: "1234",
  eventTime: "2025-01-01T00:00:00Z",
  eventType: "Microsoft.Communication.EmailDeliveryReportReceived",
  data: {
    messageId: "DEADBEAF-2468-1234-5678-A12345678901",
    sender: source.acsSender.toUpperCase(),
    recipient: "User@example.com",
    deliveryAttemptTimeStamp: "2025-01-01T00:22:20.2855749+00:00",
    status: "Delivered",
  },
};

describe("private Event Grid schema", () => {
  it.each([
    ["Delivered", "email.delivered"],
    ["Suppressed", "email.suppressed"],
    ["Bounced", "email.bounced"],
    ["FilteredSpam", "email.failed"],
    ["Quarantined", "email.failed"],
    ["Expanded", "email.sent"],
    ["Failed", "email.failed"],
  ])("maps %s without mistaking acceptance for delivery", (status, type) => {
    const mapped = parseAcsEvent({ ...report, data: { ...report.data, status } }, source);
    expect(mapped).toMatchObject({
      webhookId: "acs:1234",
      verified: {
        recipient: "user@example.com",
        type,
        emailId: "acs:" + report.data.messageId.toLowerCase(),
        createdAt: new Date("2025-01-01T00:22:20.285Z"),
      },
    });
    if (status === "Bounced") {
      expect(classifyBounce(mapped!.verified.payload).suppressionReason).toBe("HARD_BOUNCE");
    }
  });

  it("uses the same click and bot classification as historic mail", () => {
    const { sender, messageId } = report.data;
    const link = "https://example.com/listings/1";
    const engagement = {
      ...report,
      eventType: "Microsoft.Communication.EmailEngagementTrackingReportReceived",
      data: {
        sender,
        messageId,
        engagementType: "Click",
        engagementContext: link,
        userAgent: "Googlebot",
      },
    };
    const mapped = parseAcsEvent(engagement, source);
    expect(mapped!.verified.type).toBe("email.clicked");
    expect(
      classifyClick({
        payload: mapped!.verified.payload,
        contentSnapshot: { content: { ctaUrl: link } },
        baseUrl: "https://example.com",
        unsubscribeTokenHash: "",
      })
    ).toEqual({ linkPurpose: "listing", automationClassification: "automated" });
    expect(
      parseAcsEvent({ ...engagement, data: { sender, messageId, engagementType: "view" } }, source)!
        .verified.type
    ).toBe("email.opened");
  });

  it("rejects unrelated resources, senders and unknown statuses", () => {
    for (const change of [
      { topic: source.acsResourceId + "-different" },
      { eventType: "other" },
      { eventTime: "bad" },
      { data: { ...report.data, sender: "other@example.com" } },
      { data: { ...report.data, messageId: "unknown" } },
      { data: { ...report.data, status: "NewStatus" } },
    ])
      expect(parseAcsEvent({ ...report, ...change }, source)).toBeNull();
  });

  it("won't accept ACS events through a legacy provider webhook", async () => {
    await expect(
      service.ingestWebhook(new FakeEmailProvider(), {
        rawBody: JSON.stringify({ email_id: "acs:1234" }),
        headers: { "svix-signature": "fake-valid", "svix-id": "legacy" },
      })
    ).rejects.toThrow("Reserved event namespace");
  });
});

describe("ACS queue acknowledgement", () => {
  it("quarantines malformed reports durably, processes both JSON and base64, then acknowledges", async () => {
    const upsert = vi.spyOn(prisma.emailEvent, "upsert").mockResolvedValue({} as never);
    const record = vi
      .spyOn(service, "recordVerifiedEvent")
      .mockResolvedValue({ duplicate: false, id: "test" });
    const remove = vi.fn();
    const messages = [
      "private-malformed-payload",
      JSON.stringify(report),
      Buffer.from(JSON.stringify([report, report])).toString("base64"),
    ];
    const queue = {
      receiveMessages: vi.fn().mockResolvedValue({
        receivedMessageItems: messages.map((messageText, i) => ({
          messageText,
          messageId: "id" + i,
          popReceipt: "receipt",
        })),
      }),
      deleteMessage: remove,
    };
    const controller = new AbortController();
    try {
      await runAcsQueue(controller.signal);
      upsert.mockRejectedValueOnce(new Error("DB offline"));
      await expect(pollAcsQueue(queue, source, controller.signal)).rejects.toThrow("DB offline");
      expect(remove).not.toHaveBeenCalled();
      record.mockRejectedValueOnce(new Error("event store failure"));
      await expect(pollAcsQueue(queue, source, controller.signal)).rejects.toThrow(
        "event store failure"
      );
      expect(remove).toHaveBeenCalledTimes(1);
      expect(remove.mock.calls[0]?.[0]).toBe("id0");
      expect(JSON.stringify(upsert.mock.calls)).not.toContain(messages[0]);
      remove.mockClear();
      record.mockClear();
      await pollAcsQueue(queue, source, controller.signal);
      expect(record).toHaveBeenCalledTimes(3);
      expect(remove).toHaveBeenCalledTimes(3);
      expect(remove.mock.invocationCallOrder[2]).toBeGreaterThan(
        record.mock.invocationCallOrder[2]!
      );
      controller.abort();
      await pollAcsQueue(queue, source, controller.signal);
      expect(remove).toHaveBeenCalledTimes(3);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../../src/db/prisma.js";
import { parseAcsEvent, parseAcsQueueEvent } from "../../src/modules/webhooks/acsEvents.js";
import { pollAcsQueue } from "../../src/modules/webhooks/acsQueue.js";
import * as service from "../../src/modules/webhooks/service.js";

const source = {
  acsResourceId:
    "/subscriptions/example/resourceGroups/example/providers/Microsoft.Communication/communicationServices/example",
  acsSender: "listings@campaign.homixny.com",
};
const report = {
  topic: source.acsResourceId.toLowerCase(),
  id: "grid-id",
  eventTime: "2026-12-10T13:05:00Z",
  eventType: "Microsoft.Communication.EmailDeliveryReportReceived",
  data: {
    messageId: "01010101-0202-0303-0404-050505050505",
    sender: "DAILY@campaign.homixny.com",
    recipient: "example@example.invalid",
    status: "Delivered",
    deliveryStatusDetails: { statusMessage: "Sensitive details" },
  },
};
const alert = {
  ...report,
  data: {
    ...report.data,
    sender: "alerts@campaign.homixny.com",
    status: "Bounced",
    deliveryAttemptTimeStamp: "2026-12-10T13:04:01Z",
  },
};
const engagement = {
  ...report,
  eventType: "Microsoft.Communication.EmailEngagementTrackingReportReceived",
  data: {
    ...report.data,
    engagementType: "click",
    engagementContext: "https://example.invalid/private",
  },
};

function fixture(batch: unknown[]) {
  const record = vi
    .spyOn(service, "recordVerifiedEvent")
    .mockResolvedValue({ duplicate: false, id: "test" });
  const upsert = vi.spyOn(prisma.emailEvent, "upsert").mockResolvedValue({} as never);
  const deleteMessage = vi.fn();
  const queue = {
    receiveMessages: vi.fn().mockResolvedValue({
      receivedMessageItems: [
        {
          messageId: "receipt",
          popReceipt: "ack",
          messageText: Buffer.from(JSON.stringify(batch)).toString("base64"),
        },
      ],
    }),
    deleteMessage,
  };
  return {
    record,
    upsert,
    deleteMessage,
    run: () => pollAcsQueue(queue, source, new AbortController().signal),
  };
}

describe("Portal digest receipts on shared ACS", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("partitions the two digest senders from campaigns and ignores engagement", async () => {
    const campaign = { ...report, id: "paid", data: { ...report.data, sender: source.acsSender } };
    const { record, upsert, deleteMessage, run } = fixture([report, alert, engagement, campaign]);
    await run();
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(
      "acs:paid",
      expect.objectContaining({ type: "email.delivered" })
    );
    expect(upsert).toHaveBeenCalledTimes(2);
    const [dailyReceipt, alertReceipt] = upsert.mock.calls.map(([input]) => input.create);
    expect(dailyReceipt).toEqual({
      webhookId: expect.stringMatching(/^acs:digest:scripts:/),
      eventType: "digest.scripts.Delivered",
      providerEmailId: "acs:" + report.data.messageId,
      eventCreatedAt: new Date(report.eventTime),
      payload: {},
      reconciliationStatus: "PROCESSED",
      processedAt: expect.any(Date),
    });
    expect(alertReceipt).toEqual({
      ...dailyReceipt,
      webhookId: expect.stringMatching(/^acs:digest:alerts:/),
      eventType: "digest.alerts.Bounced",
      eventCreatedAt: new Date(alert.data.deliveryAttemptTimeStamp),
      processedAt: expect.any(Date),
    });
    expect(JSON.stringify(upsert.mock.calls)).not.toMatch(/example|sensitive|private|grid-id/i);
    expect(deleteMessage).toHaveBeenCalledTimes(1);
  });

  it("deduplicates a redelivered report and acknowledges only after persistence", async () => {
    const { upsert, record, deleteMessage, run } = fixture([alert]);
    upsert.mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(run()).rejects.toThrow("storage unavailable");
    expect(deleteMessage).not.toHaveBeenCalled();
    await run();
    await run();
    expect(deleteMessage).toHaveBeenCalledTimes(2);
    expect(record).not.toHaveBeenCalled();
    const keys = upsert.mock.calls.map(([input]) => input.where.webhookId);
    expect(new Set(keys).size).toBe(1);
    expect(upsert.mock.calls[2]?.[0].update).toEqual({});
  });

  it("keeps a strict topic, sender and schema boundary", () => {
    for (const change of [
      { topic: report.topic + "/different" },
      { topic: "" },
      { data: { ...report.data, sender: "daily@other.homixny.com" } },
      { data: { ...report.data, sender: "alerts@campaign.homixny.com.example.com" } },
      { data: { ...report.data, status: "novel" } },
      { data: { ...report.data, messageId: "invalid" } },
      { eventType: engagement.eventType },
    ])
      expect(parseAcsQueueEvent({ ...report, ...change }, source)).toBeNull();
    for (const event of [alert, report, engagement]) {
      expect(parseAcsEvent(event, source)).toBeNull();
    }
  });
});

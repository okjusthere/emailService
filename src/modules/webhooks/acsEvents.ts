import { z } from "zod";
import type { VerifiedWebhookEvent } from "../../email/providers/EmailProvider.js";

const delivery = "Microsoft.Communication.EmailDeliveryReportReceived";
const engagement = "Microsoft.Communication.EmailEngagementTrackingReportReceived";
const timestamp = z.iso.datetime({ offset: true });
const identity = z.object({
  sender: z.email().toLowerCase(),
  messageId: z.guid().toLowerCase(),
});

const envelope = z.object({
  id: z.string().regex(/^[a-zA-Z0-9._:-]{1,160}$/),
  topic: z.string(),
  eventTime: timestamp,
  eventType: z.enum([delivery, engagement]),
  data: identity.passthrough(),
});

const report = z.object({
  recipient: z.email().toLowerCase(),
  deliveryAttemptTimeStamp: timestamp.optional(),
  status: z.enum([
    "Delivered",
    "Suppressed",
    "Bounced",
    "Quarantined",
    "FilteredSpam",
    "Expanded",
    "Failed",
  ]),
  deliveryStatusDetails: z.object({ statusMessage: z.string().nullish() }).nullish(),
});

const interaction = z.object({
  userActionTimeStamp: timestamp.optional(),
  engagementType: z
    .string()
    .toLowerCase()
    .pipe(z.enum(["click", "view"])),
  engagementContext: z.string().nullish(),
  userAgent: z.string().nullish(),
});

export type AcsSource = { acsSender: string; acsResourceId: string };
export type AcsEvent = { webhookId: string; verified: VerifiedWebhookEvent };

export type DigestReceipt = {
  kind: "scripts" | "alerts";
  operationId: string;
  status: z.infer<typeof report>["status"];
  createdAt: Date;
};

type QueueEvent = AcsEvent | { digest: DigestReceipt } | { ignoreEngagement: true };

export function parseAcsEvent(value: unknown, source: AcsSource): AcsEvent | null {
  const event = parseAcsQueueEvent(value, source);
  return event && "verified" in event ? event : null;
}

// https://learn.microsoft.com/azure/event-grid/communication-services-email-events
// Only the private Event Grid queue is trusted. Bind reports to this ACS resource and sender.
export function parseAcsQueueEvent(value: unknown, source: AcsSource): QueueEvent | null {
  const parsed = envelope.safeParse(value);
  if (!parsed.success) return null;
  const { id, topic, eventTime, eventType, data } = parsed.data;
  if (!source.acsResourceId || topic.toLowerCase() !== source.acsResourceId.toLowerCase())
    return null;

  // The two Portal digests share the ACS resource, never the paid campaign audience or analytics.
  if (
    data.sender === "daily@campaign.homixny.com" ||
    data.sender === "alerts@campaign.homixny.com"
  ) {
    if (eventType === engagement) {
      return interaction.safeParse(data).success ? { ignoreEngagement: true } : null;
    }
    const result = report.safeParse(data);
    if (!result.success) return null;
    return {
      digest: {
        kind: data.sender === "daily@campaign.homixny.com" ? "scripts" : "alerts",
        operationId: data.messageId,
        status: result.data.status,
        createdAt: new Date(result.data.deliveryAttemptTimeStamp ?? eventTime),
      },
    };
  }
  if (data.sender !== source.acsSender.toLowerCase()) return null;
  const webhookId = "acs:" + id;
  const emailId = "acs:" + data.messageId;

  if (eventType === delivery) {
    const result = report.safeParse(data);
    if (!result.success) return null;
    const { status, recipient, deliveryAttemptTimeStamp, deliveryStatusDetails } = result.data;
    const types = {
      Delivered: "email.delivered",
      Suppressed: "email.suppressed",
      Bounced: "email.bounced",
      Quarantined: "email.failed",
      FilteredSpam: "email.failed",
      Failed: "email.failed",
      // Expanding a distribution list does not confirm delivery to a mailbox.
      Expanded: "email.sent",
    };
    const bounce =
      status === "Bounced"
        ? {
            bounce: {
              type: "Permanent",
              diagnosticCode: deliveryStatusDetails?.statusMessage ?? null,
            },
          }
        : {};
    return {
      webhookId,
      verified: {
        type: types[status],
        emailId,
        recipient,
        createdAt: new Date(deliveryAttemptTimeStamp ?? eventTime),
        payload: { data: { status, ...bounce } },
      },
    };
  }
  const result = interaction.safeParse(data);
  if (!result.success) return null;
  const { engagementType, userActionTimeStamp, engagementContext, userAgent } = result.data;
  const isClick = engagementType === "click";
  return {
    webhookId,
    verified: {
      type: isClick ? "email.clicked" : "email.opened",
      emailId,
      createdAt: new Date(userActionTimeStamp ?? eventTime),
      payload: {
        data: isClick
          ? { click: { link: engagementContext ?? "", userAgent: userAgent ?? "" } }
          : {},
      },
    },
  };
}

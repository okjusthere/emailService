import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ManagedIdentityCredential } from "@azure/identity";
import { z } from "zod";
import type {
  EmailProvider,
  ProviderBatchResult,
  ProviderItemResult,
  ProviderMessage,
  VerifiedWebhookEvent,
} from "./EmailProvider.js";

const API_VERSION = "2025-09-01";
const sendResult = z.object({
  id: z.uuid(),
  status: z.enum(["NotStarted", "Running", "Succeeded", "Failed", "Canceled"]),
  error: z.unknown().optional(),
});
const mailbox = z.email();
type Settings = {
  acsEndpoint: string;
  acsSender: string;
  acsCutoverAt: string;
  azureClientId?: string;
  deliveryMode: "disabled" | "sandbox" | "live";
};

// UUIDv8 for the ACS Operation-Id header. Reconciliation uses the same ID as
// Event Grid. Neither this ID nor Message-ID is a license to replay a timeout.
export function operationId(key: string) {
  const bytes = createHash("sha256").update("homix:acs:").update(key).digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function retryAfterSeconds(value: string | null) {
  if (!value) return 60;
  const seconds = /^\d+$/.test(value)
    ? Number(value)
    : Math.ceil((Date.parse(value) - Date.now()) / 1000);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 604800) : 60;
}

function rejected(code: string): ProviderItemResult {
  return { index: 0, accepted: false, code, message: code };
}

export type DigestKind = "scripts" | "alerts";
export const digestSenders = {
  scripts: "daily@campaign.homixny.com",
  alerts: "alerts@campaign.homixny.com",
} as const;

const unsubscribeLinks = {
  scripts:
    /^<https:\/\/agents\.homixny\.com\/api\/public\/daily-scripts\/unsubscribe\/[a-f0-9-]{36}>$/i,
  alerts:
    /^<https:\/\/(?:www\.)?homixny\.com\/api\/listing-alerts\/unsubscribe\/[a-f0-9-]{36}\?locale=(zh|en)>$/i,
};

function validMessage(
  message: ProviderMessage,
  sender: string,
  test: boolean,
  digest?: DigestKind
) {
  const { from, to, replyTo, subject, text, html, headers } = message;
  const address = from.match(/^[^<>]*<([^<>]+)>$/)?.[1] ?? from;
  if (
    address.toLowerCase() !== sender ||
    [from, to, replyTo ?? "", subject, ...Object.values(headers)].some((v) => /[\r\n\0]/.test(v)) ||
    !subject.trim() ||
    !text.trim() ||
    !html.trim() ||
    !mailbox.safeParse(to).success ||
    (replyTo !== undefined && !mailbox.safeParse(replyTo).success)
  )
    return false;
  // Restrict custom headers to those produced by our two rendering paths.
  if (test) return Object.keys(headers).length === 1 && headers["X-Homix-Test"] === "true";
  return (
    Object.keys(headers).length === 2 &&
    headers["List-Unsubscribe-Post"] === "List-Unsubscribe=One-Click" &&
    (digest
      ? unsubscribeLinks[digest]
      : /^<https:\/\/marketing\.homixny\.com\/api\/public\/unsubscribe\/one-click\?token=[\w-]+>$/
    ).test(headers["List-Unsubscribe"] ?? "")
  );
}

export class AzureEmailProvider implements EmailProvider {
  private credential?: ManagedIdentityCredential;
  constructor(private readonly settings: Settings) {}

  async sendBatch(
    messages: ProviderMessage[],
    options: { idempotencyKey: string }
  ): Promise<ProviderBatchResult> {
    // Each Homix slot reserves one recipient. Reject larger batches before
    // any side effect so partial acceptance can never trigger a batch replay.
    if (messages.length !== 1) throw Object.assign(new Error("ACS_BATCH_SIZE"), { status: 400 });
    const item = await this.submit(messages[0]!, options.idempotencyKey, false);
    return { items: [item], providerRequestId: item.providerEmailId };
  }

  async sendSingle(
    message: ProviderMessage,
    options: { idempotencyKey: string }
  ): Promise<ProviderItemResult> {
    return this.submit(message, options.idempotencyKey, true);
  }

  async sendDigest(kind: DigestKind, message: Omit<ProviderMessage, "from" | "tags">, key: string) {
    return this.submit({ ...message, from: digestSenders[kind], tags: [] }, key, false, kind);
  }

  async verifyWebhook(): Promise<VerifiedWebhookEvent> {
    // The public Resend endpoint cannot authenticate Azure events.
    throw new Error("ACS_REQUIRES_EVENT_GRID");
  }

  private async submit(
    message: ProviderMessage,
    key: string,
    test: boolean,
    digest?: DigestKind
  ): Promise<ProviderItemResult> {
    const { acsEndpoint, acsSender, azureClientId, deliveryMode } = this.settings;
    if (deliveryMode !== "live" || !(Date.parse(this.settings.acsCutoverAt) <= Date.now()))
      return rejected("ACS_DISABLED");
    if (
      !/^https:\/\/[a-z0-9-]+\.unitedstates\.communication\.azure\.com\/?$/.test(acsEndpoint) ||
      !/^(?:donotreply|listings)@campaign\.homixny\.com$/.test(acsSender)
    )
      return rejected("ACS_CONFIGURATION_INVALID");
    const sender = digest ? digestSenders[digest] : acsSender;
    if (!key.trim() || !validMessage(message, sender, test, digest))
      return rejected("ACS_INVALID_MESSAGE");

    const id = operationId(key);
    const url = acsEndpoint.replace(/\/$/, "");
    const signal = AbortSignal.timeout(25_000);
    let token: string;
    try {
      this.credential ??= azureClientId
        ? new ManagedIdentityCredential({ clientId: azureClientId })
        : new ManagedIdentityCredential();
      token = (
        await this.credential.getToken("https://communication.azure.com/.default", {
          abortSignal: signal,
        })
      ).token;
      if (!token) return rejected("ACS_IDENTITY_UNAVAILABLE");
    } catch {
      return rejected("ACS_IDENTITY_UNAVAILABLE");
    }
    const options = {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error" as const,
      signal,
    };
    const body = JSON.stringify({
      senderAddress: sender,
      recipients: { to: [{ address: message.to }] },
      replyTo: message.replyTo ? [{ address: message.replyTo }] : undefined,
      content: { subject: message.subject, html: message.html, plainText: message.text },
      headers: {
        ...message.headers,
        "Message-ID": `<${id}@campaign.homixny.com>`,
        "x-ms-acsemail-validate-message-id": "true",
      },
    });

    // One POST only. Only an explicit submission throttle is safe to retry.
    // Build poll URLs locally so a remote operation URL never receives a token.
    const throttled = Object.assign(new Error("ACS_RATE_LIMIT"), {
      status: 429,
      code: "ACS_RATE_LIMIT",
    });
    try {
      let response = await fetch(`${url}/emails:send?api-version=${API_VERSION}`, {
        ...options,
        method: "POST",
        headers: { ...options.headers, "Content-Type": "application/json", "Operation-Id": id },
        body,
      });
      if (response.status === 429)
        throw Object.assign(throttled, {
          retryAfterSeconds: retryAfterSeconds(response.headers.get("retry-after")),
        });
      if ([400, 401, 403, 404, 413, 415, 422].includes(response.status))
        return rejected(`ACS_HTTP_${response.status}`);
      for (let poll = 0; poll <= 3; poll++) {
        if (response.status !== (poll === 0 ? 202 : 200)) break;
        const result = sendResult.safeParse(await response.json());
        if (!result.success || result.data.id.toLowerCase() !== id) break;
        if (["Failed", "Canceled"].includes(result.data.status)) return rejected("ACS_SEND_FAILED");
        if (result.data.error != null) break;
        // For digests, Event Grid records final delivery. Reserve polling capacity for campaigns.
        if (digest || result.data.status === "Succeeded")
          return { index: 0, accepted: true, providerEmailId: `acs:${id}` };
        if (poll === 3) break;
        const seconds = Number(response.headers.get("retry-after") ?? 2);
        if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > 25) break;
        await delay(Math.max(1, seconds) * 1000, undefined, { signal });
        response = await fetch(
          `${url}/emails/operations/${id}?api-version=${API_VERSION}`,
          options
        );
      }
    } catch (err) {
      if (err === throttled) throw err;
      // Network, parse and polling failures after submission are ambiguous.
    }
    throw Object.assign(new Error(`ACS_UNCERTAIN ${id}`), {
      code: "ACS_UNCERTAIN",
      providerRequestId: `acs:${id}`,
      timedOutAfterSubmit: true,
    });
  }
}

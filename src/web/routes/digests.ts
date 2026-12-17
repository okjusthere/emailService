import { createHmac, timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";
import { z } from "zod";
import { config } from "../../config/index.js";
import { AzureEmailProvider, operationId } from "../../email/providers/AzureEmailProvider.js";
import { digestQuota } from "../../modules/delivery/digestQuota.js";

const messageSchema = z.strictObject({
  kind: z.enum(["scripts", "alerts"]),
  key: z.string().max(90),
  to: z.email(),
  replyTo: z.email().optional(),
  subject: z.string().trim().min(1).max(500),
  html: z.string().min(1),
  text: z.string().min(1),
  headers: z.strictObject({
    "List-Unsubscribe": z.string().max(300),
    "List-Unsubscribe-Post": z.literal("List-Unsubscribe=One-Click"),
  }),
});

const route = "/api/integrations/homix/v1/digests";
const ny = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
});

// This server-to-server request never creates an agent, checkout, campaign or audience.
export const portalDigest: RequestHandler = async (req, res) => {
  res.set("Cache-Control", "no-store");
  const secret = process.env.HOMIX_PORTAL_INTEGRATION_SECRET?.trim();
  if (
    config.nodeEnv !== "production" ||
    config.appRole !== "web" ||
    config.baseUrl !== "https://marketing.homixny.com" ||
    config.emailProvider !== "acs" ||
    config.deliveryMode !== "live" ||
    !secret ||
    secret.length < 32 ||
    !(Date.parse(config.acsCutoverAt) <= Date.now())
  ) {
    res.sendStatus(503);
    return;
  }
  const signed = /^Digest (\d{10})\.([a-f0-9]{64})$/.exec(req.get("authorization") ?? "");
  if (
    req.originalUrl !== route ||
    req.method !== "POST" ||
    !req.is("application/json") ||
    !signed ||
    Math.abs(Date.now() / 1000 - Number(signed[1])) > 90 ||
    !timingSafeEqual(
      createHmac("sha256", secret)
        .update(`homix-digest-v1\nPOST\n${route}\n${signed[1]}\n${JSON.stringify(req.body)}`)
        .digest(),
      Buffer.from(signed[2]!, "hex")
    )
  ) {
    res.sendStatus(401);
    return;
  }
  const parsed = messageSchema.safeParse(req.body);
  if (!parsed.success) {
    res.sendStatus(400);
    return;
  }
  const { key, kind, ...message } = parsed.data;
  const [date, hour] = ny.format(new Date()).split(" ");
  const scripts = kind === "scripts";
  const prefix = `${scripts ? "daily-scripts" : "listing-alerts"}/${date}/`;
  const start = scripts ? 8 : 10;
  if (
    !key.startsWith(prefix) ||
    !/^[1-9][0-9]*$/.test(key.slice(prefix.length)) ||
    !(Number(hour) >= start && Number(hour) < start + 2) ||
    (scripts && message.replyTo)
  ) {
    res.sendStatus(422);
    return;
  }
  const deliveryKey = "portal-digest/" + key;
  const id = operationId(deliveryKey);
  const throttle = (wait: number) =>
    res.set("Retry-After", String(wait)).status(429).json({ code: "ACS_RATE_LIMIT" });
  try {
    const slot = await digestQuota(id);
    if (slot.state === "limited") {
      throttle(slot.wait);
      return;
    }
    if (slot.state === "duplicate") {
      res.sendStatus(409);
      return;
    }
    const result = await new AzureEmailProvider(config).sendDigest(kind, message, deliveryKey);
    if (!result.accepted || !result.providerEmailId) {
      res.sendStatus(422);
      return;
    }
    res.status(202).json({ id: result.providerEmailId });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ACS_RATE_LIMIT") {
      const wait =
        "retryAfterSeconds" in error && typeof error.retryAfterSeconds === "number"
          ? error.retryAfterSeconds
          : 300;
      try {
        await digestQuota(id, wait);
      } catch {
        res.sendStatus(503);
        return;
      }
      throttle(wait);
      return;
    }
    res.sendStatus(503);
  }
};

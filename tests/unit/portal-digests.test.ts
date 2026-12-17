import { createHmac } from "node:crypto";
import express from "express";
import request from "supertest";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { portalDigest } from "../../src/web/routes/digests.js";
import { digestQuota } from "../../src/modules/delivery/digestQuota.js";

const m = vi.hoisted(() => ({
  state: null as unknown,
  clock: new Date(),
  send: vi.fn<typeof fetch>(),
}));
vi.mock("../../src/config/index.js", () => ({
  config: {
    nodeEnv: "production",
    appRole: "web",
    baseUrl: "https://marketing.homixny.com",
    emailProvider: "acs",
    deliveryMode: "live",
    acsCutoverAt: "2026-01-01T00:00:00Z",
    acsEndpoint: "https://example.unitedstates.communication.azure.com",
    acsSender: "listings@campaign.homixny.com",
  },
}));
vi.mock("@azure/identity", () => ({
  ManagedIdentityCredential: class {
    async getToken() {
      return { token: "test-token" };
    }
  },
}));
vi.mock("../../src/db/transactions.js", () => ({
  inTransaction: (fn: (arg: unknown) => unknown) =>
    fn({
      $executeRaw: vi.fn(),
      $queryRaw: async () => [{ clock: m.clock }],
      systemSetting: {
        findUnique: async () => m.state,
        upsert: async ({ create }: { create: unknown }) => {
          m.state = create;
        },
      },
    }),
}));
const route = "/api/integrations/homix/v1/digests";
const app = express().use(express.json()).post(route, portalDigest);
const secret = "test-only-signature-no-real-secrets";
const uuid = "bac7208a-dd83-4b69-9047-12bb4cf5639b";
const payload = {
  kind: "scripts",
  key: "daily-scripts/2026-12-17/42",
  to: "example@example.invalid",
  subject: "Example",
  html: "<p>Sample</p>",
  text: "Sample",
  headers: {
    "List-Unsubscribe": `<https://agents.homixny.com/api/public/daily-scripts/unsubscribe/${uuid}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  },
};
function submit(body: unknown = payload, stamp = Math.floor(Date.now() / 1000), signed = body) {
  const mac = createHmac("sha256", secret)
    .update(`homix-digest-v1\nPOST\n${route}\n${stamp}\n${JSON.stringify(signed)}`)
    .digest("hex");
  return request(app)
    .post(route)
    .set("authorization", `Digest ${stamp}.${mac}`)
    .send(body as object);
}
beforeEach(() => {
  m.state = null;
  m.clock = new Date("2026-12-17T13:02:30Z");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(m.clock);
  vi.stubEnv("HOMIX_PORTAL_INTEGRATION_SECRET", secret);
  vi.stubGlobal(
    "fetch",
    m.send
      .mockReset()
      .mockImplementation(async (_url, init) =>
        Response.json(
          { status: "Running", id: new Headers(init?.headers).get("Operation-Id") },
          { status: 202 }
        )
      )
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
it("hands one signed request to Azure, records acceptance and does not replay", async () => {
  const r = await submit().expect(202);
  expect(r.body.id).toMatch(/^acs:/);
  await submit().expect(409);
  expect(m.send).toHaveBeenCalledTimes(1);
  const data = JSON.parse(String(m.send.mock.calls[0]![1]!.body));
  expect(data.senderAddress).toBe("daily@campaign.homixny.com");
  expect(data.recipients).toEqual({ to: [{ address: payload.to }] });
  expect(data.headers).toMatchObject(payload.headers);
  expect(JSON.stringify(m.state)).not.toContain(payload.to);
});
it("sends confirmed area updates from alerts with reply and one-click links", async () => {
  vi.setSystemTime(new Date("2026-12-17T15:00:00Z"));
  const body = {
    ...payload,
    kind: "alerts",
    key: "listing-alerts/2026-12-17/3",
    replyTo: "agent@example.invalid",
    headers: {
      ...payload.headers,
      "List-Unsubscribe": `<https://www.homixny.com/api/listing-alerts/unsubscribe/${uuid}?locale=zh>`,
    },
  };
  await submit(body).expect(202);
  expect(JSON.parse(String(m.send.mock.calls[0]![1]!.body))).toMatchObject({
    senderAddress: "alerts@campaign.homixny.com",
    replyTo: [{ address: body.replyTo }],
    headers: body.headers,
  });
});
it("rejects stale/modified requests, old dates, wrong window, extra recipients and invalid unsubscribe URLs", async () => {
  await submit(payload, Date.now() / 1000 - 91).expect(401);
  await submit(payload, undefined, { ...payload, subject: "altered" }).expect(401);
  await submit({ ...payload, key: "daily-scripts/2026-12-16/42" }).expect(422);
  await submit({ ...payload, cc: "other@example.invalid" }).expect(400);
  await submit({ ...payload, kind: "alerts", key: "listing-alerts/2026-12-17/32" }).expect(422);
  await submit({
    ...payload,
    headers: { ...payload.headers, "List-Unsubscribe": "<https://example.invalid/>" },
  }).expect(422);
  expect(m.send).not.toHaveBeenCalled();
});
it("preserves uncertainty after transport failure, releasing only explicit throttles", async () => {
  m.send.mockResolvedValueOnce(
    new Response(null, { status: 429, headers: { "Retry-After": "400" } })
  );
  await submit().expect(429).expect("Retry-After", "400");
  await submit().expect(429);
  expect(m.send).toHaveBeenCalledTimes(1);
  m.clock = new Date(m.clock.getTime() + 401000);
  m.send.mockRejectedValueOnce(new Error("connection lost"));
  await submit().expect(503);
  await submit().expect(409);
  expect(m.send).toHaveBeenCalledTimes(2);
});
it("reserves 3 slots per tick and at most 36 in a rolling hour across both digest types", async () => {
  for (let i = 0; i < 12; i++) {
    for (let j = 0; j < 3; j++) expect((await digestQuota(`${i}-${j}`)).state).toBe("ready");
    expect((await digestQuota("overflow")).state).toBe("limited");
    m.clock = new Date(m.clock.getTime() + (i === 0 ? 150000 : 300000));
  }
  expect((await digestQuota("rolling")).state).toBe("limited");
  m.clock = new Date(m.clock.getTime() + 150000);
  expect((await digestQuota("released")).state).toBe("ready");
});

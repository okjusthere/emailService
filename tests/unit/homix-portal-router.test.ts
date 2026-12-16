import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { createHash, createHmac, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
const fake = vi.hoisted(() => ({
  findFirst: vi.fn(),
  deleteDraft: vi.fn(),
  audit: vi.fn(),
  findMany: vi.fn(),
  userFind: vi.fn(),
  userUpdate: vi.fn(),
  userCreate: vi.fn(),
  execute: vi.fn(),
  preview: vi.fn(),
  testSend: vi.fn(),
  publish: vi.fn(),
  transition: vi.fn(),
  systemSetting: vi.fn(),
  contacts: vi.fn(),
  suppressed: vi.fn(),
}));
vi.mock("../../src/db/prisma.js", () => {
  const tx = {
    user: { findUnique: fake.userFind, update: fake.userUpdate, create: fake.userCreate },
    $executeRaw: fake.execute,
    campaign: { updateMany: fake.deleteDraft },
  };
  return {
    prisma: {
      ...tx,
      $transaction: (fn: (value: unknown) => unknown) => fn(tx),
      campaign: { findFirst: fake.findFirst, findMany: fake.findMany },
      systemSetting: { findUnique: fake.systemSetting },
      contact: { findMany: fake.contacts },
      suppression: { count: fake.suppressed },
    },
  };
});
vi.mock("../../src/modules/audit/service.js", () => ({ writeAudit: fake.audit }));
vi.mock("../../src/modules/campaigns/service.js", () => ({
  quickStartCampaign: vi.fn(),
  updateCampaign: vi.fn(),
  previewCampaign: fake.preview,
  testSendCampaign: fake.testSend,
  publishCampaign: fake.publish,
  transitionCampaign: fake.transition,
}));
vi.mock("../../src/modules/onekey/service.js", () => ({
  searchOneKeyListings: vi.fn(),
  importOneKeyListing: vi.fn(),
  configureCampaignOneKeyRecipients: vi.fn(),
}));
vi.mock("../../src/modules/ai/service.js", () => ({
  generateCampaignCopy: vi.fn(),
  applyCampaignCopy: vi.fn(),
}));
import { homixRouter } from "../../src/web/routes/homix.js";
import { errorHandler } from "../../src/shared/errors.js";
import { config } from "../../src/config/index.js";
import { buildCampaignReporting } from "../../src/modules/analytics/reporting.js";
const mutableConfig = config as {
  deliveryMode: "disabled" | "sandbox" | "live";
  testAllowlist: string[];
};
const originalMode = mutableConfig.deliveryMode;
const originalAllowlist = mutableConfig.testAllowlist;
const secret = "router-test-signing-key-at-least-32-characters",
  id = "f717651f-27b6-439d-a250-b0057caf63fb";
const prefix = "/api/integrations/homix/v1";
const brand = {
  agentId: 42,
  name: "Portal Agent",
  email: "agent@example.com",
  phone: "",
  title: "",
  licenseNumber: "",
  companyId: "homix_realty",
  companyName: "Homix Realty",
  photoUrl: null,
};
function token(method: string, path: string, body: unknown, admin = false) {
  const now = Math.floor(Date.now() / 1000),
    header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
    payload = Buffer.from(
      JSON.stringify({
        iss: "homixliving",
        aud: "email-service",
        sub: "42",
        iat: now,
        exp: now + 90,
        jti: randomUUID(),
        admin,
        email: brand.email,
        brand,
        method,
        path: prefix + path,
        bodyHash: createHash("sha256")
          .update(method === "GET" ? "" : JSON.stringify(body))
          .digest("hex"),
      })
    ).toString("base64url"),
    input = `${header}.${payload}`;
  return `${input}.${createHmac("sha256", secret).update(input).digest("base64url")}`;
}
const app = express();
app.use(express.json());
app.use(prefix, homixRouter);
app.use(errorHandler);
describe("Portal receiver ownership boundary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.HOMIX_PORTAL_INTEGRATION_SECRET = secret;
    vi.stubEnv(
      "HOMIX_PORTAL_COMPANIES_JSON",
      JSON.stringify({
        homix_realty: {
          senderProfileId: id,
          companyName: "Homix Realty",
          companyAddress: "123 Main Street",
          companyWebsite: "https://example.com",
        },
      })
    );
    const user = {
      id: "mapped-user",
      portalAgentId: 42,
      email: brand.email,
      emailNormalized: brand.email,
      displayName: brand.name,
      isActive: true,
      role: "MARKETER",
    };
    fake.userFind.mockResolvedValue(user);
    fake.userUpdate.mockResolvedValue(user);
    fake.findFirst.mockResolvedValue(null);
    fake.findMany.mockResolvedValue([]);
    fake.systemSetting.mockResolvedValue(null);
  });
  afterEach(() => {
    mutableConfig.deliveryMode = originalMode;
    mutableConfig.testAllowlist = originalAllowlist;
    vi.unstubAllEnvs();
  });
  it.each([
    { mode: "live", allowlist: [], allowed: true },
    { mode: "sandbox", allowlist: [], allowed: false },
    { mode: "sandbox", allowlist: [brand.email], allowed: true },
    { mode: "disabled", allowlist: [], allowed: false },
    { mode: "disabled", allowlist: [brand.email], allowed: false },
  ] as const)(
    "reports self-test eligibility for $mode and $allowlist",
    async ({ mode, allowlist, allowed }) => {
      mutableConfig.deliveryMode = mode;
      mutableConfig.testAllowlist = [...allowlist];
      const response = await request(app)
        .get(prefix + "/status")
        .set("Authorization", `Bearer ${token("GET", "/status", undefined)}`)
        .expect(200);
      expect(response.body).toMatchObject({ email: brand.email, selfTestAllowed: allowed });
    }
  );
  it("takes the test recipient from the signed identity", async () => {
    fake.findFirst.mockResolvedValue({
      id,
      version: 3,
      sourceApplication: "homixliving",
      portalOwnerAgentId: 42,
      marketingIdentity: {
        ...brand,
        companyAddress: "123 Main Street",
        companyWebsite: "https://example.com",
      },
      senderProfile: { fromEmail: "listings@example.com" },
    });
    const path = `/campaigns/${id}/test`;
    const body = { version: 3, clientRequestId: "self-test-request" };
    await request(app)
      .post(prefix + path)
      .set("Authorization", `Bearer ${token("POST", path, body)}`)
      .send(body)
      .expect(200);
    expect(fake.testSend).toHaveBeenCalledWith(
      id,
      brand.email,
      3,
      body.clientRequestId,
      expect.objectContaining({ userId: "mapped-user" })
    );
  });
  it.each(["email", "to", "recipient"])(
    "rejects a client-supplied %s for self-tests",
    async (field) => {
      fake.findFirst.mockResolvedValue({ id, version: 3 });
      const path = `/campaigns/${id}/test`;
      const body = {
        version: 3,
        clientRequestId: "self-test-request",
        [field]: "other@example.com",
      };
      await request(app)
        .post(prefix + path)
        .set("Authorization", `Bearer ${token("POST", path, body)}`)
        .send(body)
        .expect(400);
      expect(fake.testSend).not.toHaveBeenCalled();
    }
  );
  it("does not expose legacy or another Agent's campaign", async () => {
    const path = `/campaigns/${id}`;
    await request(app)
      .get(prefix + path)
      .set("Authorization", `Bearer ${token("GET", path, undefined)}`)
      .expect(404);
    expect(fake.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id, sourceApplication: "homixliving", deletedAt: null, portalOwnerAgentId: 42 },
      })
    );
  });
  it("does not read reporting or global state before campaign ownership is established", async () => {
    const path = `/campaigns/${id}/stats`;
    await request(app)
      .get(prefix + path)
      .set("Authorization", `Bearer ${token("GET", path, undefined)}`)
      .expect(404);
    expect(fake.systemSetting).not.toHaveBeenCalled();
  });
  describe("live checkout readiness", () => {
    const draft = {
      id,
      status: "DRAFT",
      version: 1,
      lastTestedVersion: 1,
      lastSuccessfulTestAt: new Date(),
      testSends: [{ campaignVersion: 1 }],
      sendBatches: [],
      listingId: randomUUID(),
      senderProfile: {
        isActive: true,
        verificationStatus: "VERIFIED",
        fromEmail: "listings@example.com",
      },
      savedAudience: { lastEstimatedCount: 2 },
      audienceFilter: { includeContactIds: [id], excludePreviouslySentListing: true },
    };
    beforeEach(() => {
      mutableConfig.deliveryMode = "live";
      fake.findFirst.mockResolvedValue(draft);
      fake.contacts.mockResolvedValue([{ emailNormalized: "test@example.org" }]);
      fake.suppressed.mockResolvedValue(0);
    });
    async function check(allowed: boolean, hold = false) {
      for (const path of [`/campaigns/${id}`, `/campaigns/${id}/stats`]) {
        const response = await request(app)
          .get(prefix + path)
          .set("Authorization", `Bearer ${token("GET", path, undefined)}`)
          .expect(200);
        expect(response.body).toMatchObject({
          globalPause: hold,
          campaign: { checkoutAllowed: allowed },
        });
      }
    }
    it("requires at least one still-eligible recipient", async () => {
      await check(true);
      expect(fake.contacts).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            campaignRecipients: {
              none: {
                sendState: "ACCEPTED",
                campaign: { listingId: draft.listingId, id: { not: id } },
              },
            },
          }),
        })
      );
      fake.suppressed.mockResolvedValue(1);
      await check(false);
      fake.contacts.mockResolvedValue([]);
      await check(false);
    });
    it("never broadens an empty draft audience", async () => {
      fake.findFirst.mockResolvedValue({ ...draft, audienceFilter: { includeContactIds: [] } });
      await check(false);
      fake.findFirst.mockResolvedValue({ ...draft, savedAudience: { lastEstimatedCount: 0 } });
      await check(false);
      expect(fake.contacts).not.toHaveBeenCalled();
    });
    it.each(["GLOBAL_SEND_PAUSED", "RECOVERY_GUARD"])("blocks checkout on %s", async (key) => {
      fake.systemSetting.mockImplementation(({ where }) =>
        where.key === key
          ? { value: key === "GLOBAL_SEND_PAUSED" ? true : { required: true } }
          : null
      );
      await check(false, true);
      expect(fake.contacts).not.toHaveBeenCalled();
    });
    it("does not re-evaluate the audience when resuming a paid campaign", async () => {
      fake.findFirst.mockResolvedValue({ ...draft, status: "PAUSED", savedAudience: null });
      await check(true);
      expect(fake.contacts).not.toHaveBeenCalled();
    });
    it("keeps the test and list responses consistent with the checkout endpoint", async () => {
      fake.findMany.mockResolvedValue([draft]);
      fake.suppressed.mockResolvedValue(1);
      const path = `/campaigns/${id}/test`;
      const body = { version: 1, clientRequestId: "self-test-request" };
      const tested = await request(app)
        .post(prefix + path)
        .set("Authorization", `Bearer ${token("POST", path, body)}`)
        .send(body)
        .expect(200);
      expect(tested.body.campaign.checkoutAllowed).toBe(false);
      const list = await request(app)
        .get(prefix + "/campaigns")
        .set("Authorization", `Bearer ${token("GET", "/campaigns", undefined)}`)
        .expect(200);
      expect(list.body.campaigns[0].checkoutAllowed).toBe(false);
    });
  });
  it("returns null reporting for an older campaign without claiming engagement is zero", async () => {
    fake.findFirst.mockResolvedValue({
      id,
      status: "SENDING",
      senderProfile: { fromEmail: "listings@example.com" },
      openedCount: 0,
      clickedCount: 0,
      reportingSummary: null,
    });
    const path = `/campaigns/${id}/stats`;
    const response = await request(app)
      .get(prefix + path)
      .set("Authorization", `Bearer ${token("GET", path, undefined)}`)
      .expect(200);
    expect(response.body.campaign).toMatchObject({
      reporting: null,
      stats: { openedCount: 0, clickedCount: 0 },
    });
  });
  it("exposes the persisted coverage report with current sending state and global pause", async () => {
    const reporting = buildCampaignReporting([], new Date("2026-09-22T13:00:00Z"));
    fake.findFirst.mockResolvedValue({
      id,
      status: "COMPLETED",
      scheduledAt: null,
      senderProfile: { fromEmail: "listings@example.com" },
      reportingSummary: reporting,
      statsComputedAt: new Date(reporting.asOf),
    });
    fake.systemSetting.mockResolvedValue({ value: true });
    const path = `/campaigns/${id}/stats`;
    const response = await request(app)
      .get(prefix + path)
      .set("Authorization", `Bearer ${token("GET", path, undefined)}`)
      .expect(200);
    expect(response.body).toMatchObject({
      globalPause: true,
      campaign: {
        statsComputedAt: reporting.asOf,
        reporting: {
          ...reporting,
          sending: { state: "completed", nextSendAt: null, estimateKind: null },
        },
      },
    });
  });
  it.each(["preview", "test", "publish", "pause", "resume", "cancel", "nearby", "ai", "ai-apply"])(
    "checks ownership before %s",
    async (action) => {
      const path = `/campaigns/${id}/${action}`,
        body = {};
      await request(app)
        .post(prefix + path)
        .set("Authorization", `Bearer ${token("POST", path, body)}`)
        .send(body)
        .expect(404);
      expect(fake.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id, sourceApplication: "homixliving", deletedAt: null, portalOwnerAgentId: 42 },
        })
      );
      expect(fake.preview).not.toHaveBeenCalled();
      expect(fake.testSend).not.toHaveBeenCalled();
      expect(fake.publish).not.toHaveBeenCalled();
      expect(fake.transition).not.toHaveBeenCalled();
    }
  );
  it("limits an administrator's list to Portal campaigns", async () => {
    const path = "/campaigns";
    await request(app)
      .get(prefix + path)
      .set("Authorization", `Bearer ${token("GET", path, undefined, true)}`)
      .expect(200);
    expect(fake.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { sourceApplication: "homixliving", deletedAt: null } })
    );
  });
  it("provisions an isolated Portal principal even when a native account has the same email", async () => {
    fake.userFind.mockImplementation(async ({ where }) =>
      where.portalAgentId ? null : { id: "legacy-admin", role: "ADMIN" }
    );
    fake.userCreate.mockImplementation(async ({ data }) => ({ id: "portal-user", ...data }));
    const path = "/campaigns";
    await request(app)
      .get(prefix + path)
      .set("Authorization", `Bearer ${token("GET", path, undefined)}`)
      .expect(200);
    expect(fake.userCreate).toHaveBeenCalledWith({
      data: {
        portalAgentId: 42,
        email: brand.email,
        emailNormalized: "portal-agent:42",
        displayName: brand.name,
        role: "MARKETER",
      },
    });
    expect(fake.userFind).toHaveBeenCalledTimes(1);
    expect(fake.userUpdate).not.toHaveBeenCalled();
  });
  it("rejects disabled mapped users before accessing campaigns", async () => {
    fake.userFind.mockResolvedValue({ id: "mapped-user", isActive: false });
    const path = "/campaigns";
    await request(app)
      .get(prefix + path)
      .set("Authorization", `Bearer ${token("GET", path, undefined)}`)
      .expect(403);
    expect(fake.findMany).not.toHaveBeenCalled();
  });
  it("deletes only the owned, unchanged draft and keeps an audit record", async () => {
    fake.deleteDraft.mockResolvedValue({ count: 1 });
    const path = `/campaigns/${id}`,
      body = { version: 3 };
    await request(app)
      .delete(prefix + path)
      .set("Authorization", `Bearer ${token("DELETE", path, body)}`)
      .send(body)
      .expect(200);
    expect(fake.deleteDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id,
          sourceApplication: "homixliving",
          deletedAt: null,
          portalOwnerAgentId: 42,
          status: "DRAFT",
          version: 3,
        },
      })
    );
    expect(fake.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ action: "campaign.delete_draft", entityId: id })
    );
  });
  it("rejects foreign, published, deleted or changed drafts without an audit mutation", async () => {
    fake.deleteDraft.mockResolvedValue({ count: 0 });
    const path = `/campaigns/${id}`,
      body = { version: 3 };
    await request(app)
      .delete(prefix + path)
      .set("Authorization", `Bearer ${token("DELETE", path, body)}`)
      .send(body)
      .expect(409);
    expect(fake.audit).not.toHaveBeenCalled();
  });
  it("rejects unsigned deletion", async () => {
    await request(app)
      .delete(prefix + `/campaigns/${id}`)
      .send({ version: 3 })
      .expect(401);
    expect(fake.deleteDraft).not.toHaveBeenCalled();
  });
});

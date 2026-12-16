import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unsubscribeHeaders } from "../../src/email/compliance.js";
import type { ProviderMessage } from "../../src/email/providers/EmailProvider.js";
import { AzureEmailProvider } from "../../src/email/providers/AzureEmailProvider.js";
import { classifyProviderFailure } from "../../src/modules/delivery/retry.js";

const mock = vi.hoisted(() => ({
  getToken: vi.fn(),
  identity: vi.fn(),
  request: vi.fn<typeof fetch>(),
  wait: vi.fn(),
}));
vi.mock("../../src/config/index.js", () => ({
  config: { emailProvider: "acs", deliveryMode: "disabled", logLevel: "silent" },
}));
vi.mock("@azure/identity", () => ({ ManagedIdentityCredential: mock.identity }));
vi.mock("node:timers/promises", () => ({ setTimeout: mock.wait }));

const settings = {
  acsEndpoint: "https://mock-marketing.unitedstates.communication.azure.com",
  acsSender: "donotreply@campaign.homixny.com",
  acsCutoverAt: "2000-01-01T00:00:00Z",
  azureClientId: "mock-id",
  deliveryMode: "live" as const,
};
const message: ProviderMessage = {
  from: `Homix 房源 <${settings.acsSender}>`,
  to: "buyer@example.invalid",
  replyTo: "agent@example.invalid",
  subject: "Test / 测试",
  html: "<b>Homix</b>",
  text: "Homix",
  headers: unsubscribeHeaders(
    "https://marketing.homixny.com/api/public/unsubscribe/one-click?token=test_123-token"
  ),
  tags: [{ name: "recipient_id", value: "private-id" }],
};
const key = { idempotencyKey: "campaign/mock/batch/123" };
function opId(index = 0) {
  return new Headers(mock.request.mock.calls[index]![1]?.headers).get("Operation-Id")!;
}
function operation(status: string, http = 202, id = opId()) {
  return Response.json(
    { id, status },
    {
      status: http,
      headers: { "Retry-After": "2", "Operation-Location": "https://untrusted.invalid/status" },
    }
  );
}
describe("AzureEmailProvider", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mock.identity.mockImplementation(() => ({ getToken: mock.getToken }));
    mock.getToken.mockResolvedValue({ token: "opaque-test-value" });
    vi.stubGlobal("fetch", mock.request);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("selects ACS without a Resend fallback even when sending is disabled", async () => {
    const { getEmailProvider } = await import("../../src/email/providers/index.js");
    const provider = getEmailProvider();
    expect(provider).toBeInstanceOf(AzureEmailProvider);
    await expect(provider.sendBatch([message], key)).resolves.toMatchObject({
      items: [{ accepted: false, code: "ACS_DISABLED" }],
    });
    expect(getEmailProvider()).toBe(provider);
    expect(mock.getToken).not.toHaveBeenCalled();
    expect(mock.request).not.toHaveBeenCalled();
  });
  it("uses managed identity, only polls the bound endpoint, and maps a successful operation to the event key", async () => {
    mock.request
      .mockImplementationOnce(async () => operation("Running"))
      .mockImplementationOnce(async () => operation("Succeeded", 200, opId().toUpperCase()));
    const provider = new AzureEmailProvider(settings);
    const result = await provider.sendBatch([message], key);
    const id = opId();
    expect(id).toMatch(/^[\da-f]{8}-[\da-f]{4}-8[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
    expect(result).toEqual({
      items: [{ index: 0, accepted: true, providerEmailId: `acs:${id}` }],
      providerRequestId: `acs:${id}`,
    });
    expect(mock.identity).toHaveBeenCalledWith({ clientId: "mock-id" });
    expect(mock.getToken).toHaveBeenCalledWith("https://communication.azure.com/.default", {
      abortSignal: expect.any(AbortSignal),
    });
    expect(mock.request).toHaveBeenCalledTimes(2);
    expect(mock.request).toHaveBeenNthCalledWith(
      1,
      settings.acsEndpoint + "/emails:send?api-version=2025-09-01",
      expect.objectContaining({
        method: "POST",
        redirect: "error",
        headers: {
          "Operation-Id": id,
          Authorization: "Bearer opaque-test-value",
          "Content-Type": "application/json",
        },
      })
    );
    const req = mock.request.mock.calls[0]![1]!;
    expect(JSON.parse(String(req.body))).toEqual({
      senderAddress: settings.acsSender,
      recipients: { to: [{ address: message.to }] },
      replyTo: [{ address: message.replyTo }],
      content: { subject: message.subject, plainText: message.text, html: message.html },
      headers: {
        ...message.headers,
        "Message-ID": `<${id}@campaign.homixny.com>`,
        "x-ms-acsemail-validate-message-id": "true",
      },
    });
    expect(mock.wait).toHaveBeenCalledWith(2000, undefined, { signal: req.signal });
    expect(mock.request).toHaveBeenNthCalledWith(
      2,
      settings.acsEndpoint + `/emails/operations/${id}?api-version=2025-09-01`,
      {
        redirect: "error",
        headers: { Authorization: "Bearer opaque-test-value" },
        signal: req.signal,
      }
    );
  });
  it("uses the same operation ID for the same key, distinct IDs for distinct keys and isolates the self-test path", async () => {
    const provider = new AzureEmailProvider({ ...settings, azureClientId: undefined });
    mock.request.mockImplementation(async () =>
      operation("Succeeded", 202, opId(mock.request.mock.calls.length - 1))
    );
    const sample = { ...message, headers: { "X-Homix-Test": "true" }, replyTo: undefined };
    await expect(provider.sendSingle(sample, key)).resolves.toMatchObject({ accepted: true });
    expect(mock.identity).toHaveBeenCalledWith();
    await provider.sendSingle(sample, key);
    await provider.sendSingle(sample, { idempotencyKey: "different" });
    expect(opId(1)).toBe(opId());
    expect(opId(2)).not.toBe(opId());
    expect(JSON.parse(String(mock.request.mock.calls[0]![1]?.body))).not.toHaveProperty("replyTo");
    await expect(provider.sendBatch([sample], key)).resolves.toMatchObject({
      items: [{ accepted: false }],
    });
    await expect(provider.sendSingle(message, key)).resolves.toMatchObject({ accepted: false });
    expect(mock.request).toHaveBeenCalledTimes(3);
  });
  it("blocks disabled, sandbox, invalid domains and multi-recipient batches before authentication", async () => {
    for (const change of [
      { deliveryMode: "disabled" },
      { deliveryMode: "sandbox" },
      { acsCutoverAt: "invalid" },
      { acsCutoverAt: "3000-01-01T00:00:00Z" },
      { acsSender: "notify@mail.homixny.com" },
      { acsEndpoint: "https://a.unitedstates.communication.azure.com.evil.invalid" },
      { acsEndpoint: "https://a.unitedstates.communication.azure.com@evil.invalid" },
      { acsEndpoint: "https://a.unitedstates.communication.azure.com/path" },
    ] as const) {
      await expect(
        new AzureEmailProvider({ ...settings, ...change }).sendBatch([message], key)
      ).resolves.toMatchObject({ items: [{ accepted: false }] });
    }
    const provider = new AzureEmailProvider(settings);
    await expect(provider.sendBatch([message, message], key)).rejects.toMatchObject({
      status: 400,
    });
    await expect(provider.sendBatch([], key)).rejects.toMatchObject({ status: 400 });
    await expect(provider.verifyWebhook()).rejects.toThrow("ACS_REQUIRES_EVENT_GRID");
    expect(mock.getToken).not.toHaveBeenCalled();
    expect(mock.request).not.toHaveBeenCalled();
  });
  it("prevents header injection and refuses missing unsubscribe headers or an unrelated sender", async () => {
    const provider = new AzureEmailProvider(settings);
    for (const change of [
      { from: "Homix <listings@updates.homixny.com>" },
      { from: "Homes\r\nX: Hi <" + settings.acsSender + ">" },
      { to: "bad\n@example.invalid" },
      { to: "a@example.invalid,b@example.invalid" },
      { replyTo: "ok@example.invalid\nX: Hi" },
      { subject: "Test\rNew" },
      { headers: {} },
      { headers: { ...message.headers, Bcc: "other@example.invalid" } },
      { headers: { ...message.headers, "List-Unsubscribe": "<https://other.invalid/>" } },
      { headers: { ...message.headers, "List-Unsubscribe-Post": "yes\nX: Hi" } },
    ]) {
      await expect(provider.sendBatch([{ ...message, ...change }], key)).resolves.toMatchObject({
        items: [{ accepted: false, code: "ACS_INVALID_MESSAGE" }],
      });
    }
    expect(mock.getToken).not.toHaveBeenCalled();
    expect(mock.request).not.toHaveBeenCalled();
  });
  it("redacts identity and rejection details and only signals safe automatic retry for explicit POST throttling", async () => {
    const provider = new AzureEmailProvider(settings);
    mock.getToken.mockRejectedValueOnce(new Error("private@example.invalid"));
    const identity = await provider.sendBatch([message], key);
    expect(identity.items[0]).toMatchObject({ accepted: false, code: "ACS_IDENTITY_UNAVAILABLE" });
    expect(JSON.stringify(identity)).not.toContain("private");
    expect(mock.request).not.toHaveBeenCalled();
    mock.request
      .mockResolvedValueOnce(new Response("private@example.invalid", { status: 422 }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }));
    const failed = await provider.sendBatch([message], key);
    expect(failed.items[0]).toMatchObject({ accepted: false, code: "ACS_HTTP_422" });
    expect(JSON.stringify(failed)).not.toContain("private");
    await expect(provider.sendBatch([message], key)).rejects.toMatchObject({
      code: "ACS_RATE_LIMIT",
      status: 429,
    });
    expect(mock.request).toHaveBeenCalledTimes(2);
  });
  it.each([
    ["300", 300],
    ["invalid", 60],
    ["-2", 60],
    ["0", 60],
  ])("reads the POST throttle delay %s safely", async (value, seconds) => {
    mock.request.mockResolvedValueOnce(
      new Response(null, { status: 429, headers: { "retry-after": value } })
    );
    await expect(new AzureEmailProvider(settings).sendBatch([message], key)).rejects.toMatchObject({
      code: "ACS_RATE_LIMIT",
      retryAfterSeconds: seconds,
    });
  });
  it("does not report a rejected terminal result as accepted", async () => {
    mock.request
      .mockImplementationOnce(async () => operation("Running"))
      .mockImplementationOnce(async () =>
        Response.json({
          id: opId(),
          status: "Failed",
          error: { message: "private@example.invalid" },
        })
      );
    await expect(new AzureEmailProvider(settings).sendBatch([message], key)).resolves.toMatchObject(
      { items: [{ accepted: false, code: "ACS_SEND_FAILED", message: "ACS_SEND_FAILED" }] }
    );
  });
  it.each([
    "timeout",
    "server",
    "408",
    "409",
    "invalid",
    "inconsistent",
    "mismatched",
    "unknown",
    "poll429",
    "pending",
  ])("quarantines %s after a single POST without leaking data or replaying", async (mode) => {
    mock.request.mockImplementation(async (_url, init) => {
      if (mode === "timeout") throw new Error("private@example.invalid");
      if (mode === "server") return new Response(null, { status: 503 });
      if (mode === "408" || mode === "409") return new Response(null, { status: Number(mode) });
      if (mode === "invalid") return new Response("oops", { status: 202 });
      if (mode === "inconsistent")
        return Response.json({ status: "Succeeded", id: opId(), error: "bad" }, { status: 202 });
      if (mode === "mismatched")
        return operation("Succeeded", 202, "7e25e5e0-8994-4a28-bb01-335e3ffd44ee");
      if (mode === "unknown") return operation("Unknown");
      if (mode === "poll429" && !init?.method) return new Response(null, { status: 429 });
      return operation("Running", init?.method ? 202 : 200);
    });
    const result = await new AzureEmailProvider(settings)
      .sendBatch([message], key)
      .catch((e: unknown) => e);
    expect(result).toMatchObject({
      code: "ACS_UNCERTAIN",
      timedOutAfterSubmit: true,
      providerRequestId: `acs:${opId()}`,
    });
    expect(classifyProviderFailure(result as Parameters<typeof classifyProviderFailure>[0])).toBe(
      "uncertain"
    );
    expect(String(result)).not.toContain("private");
    expect(mock.request.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    expect(mock.request.mock.calls.length).toBeLessThanOrEqual(4);
  });
});

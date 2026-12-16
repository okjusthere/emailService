import { describe, expect, it } from "vitest";
import { parseEnv } from "../../src/config/env.js";

const production = {
  NODE_ENV: "production",
  APP_ROLE: "worker",
  AUTH_MODE: "azure-easyauth",
  DATABASE_URL: "postgresql://db/runtime?sslmode=require",
  DIRECT_DATABASE_URL: "postgresql://db/admin?sslmode=require",
  STORAGE_PROVIDER: "azure",
  AZURE_STORAGE_ACCOUNT_URL: "https://assets.blob.core.windows.net",
  SESSION_SECRET: "a-secure-production-session-secret",
  UNSUBSCRIBE_SIGNING_SECRET: "a-secure-production-unsubscribe-signing-secret",
  BASE_URL: "https://marketing.homixny.com",
  COMPANY_POSTAL_ADDRESS: "123 Main Street, New York, NY 10001",
  AZURE_CLIENT_ID: "d0cc55ad-030d-429e-8b87-0aab5dd731a5",
  EMAIL_PROVIDER: "acs",
  ACS_ENDPOINT: "https://homix-acs.unitedstates.communication.azure.com",
  ACS_RESOURCE_ID:
    "/subscriptions/d0cc55ad-030d-429e-8b87-0aab5dd731a5/resourceGroups/test/providers/Microsoft.Communication/communicationServices/homix-acs",
  ACS_QUEUE_URL: "https://assets.queue.core.windows.net/homix-campaign-acs-events",
  ACS_SENDER: "listings@campaign.homixny.com",
  ACS_CUTOVER_AT: "2026-12-16T12:00:00Z",
} as NodeJS.ProcessEnv;

describe("ACS campaign configuration", () => {
  it("defaults to no delivery without a Resend key", () => {
    expect(parseEnv(production)).toMatchObject({
      emailProvider: "acs",
      deliveryMode: "disabled",
      resendApiKey: "",
    });
    expect(parseEnv({ ...production, EMAIL_DELIVERY_MODE: "live" }).deliveryMode).toBe("live");
  });
  it.each([
    ["ACS_SENDER", "listings@updates.homixny.com"],
    ["ACS_ENDPOINT", "https://other.unitedstates.communication.azure.com"],
    ["ACS_RESOURCE_ID", ""],
    ["ACS_QUEUE_URL", "https://example.org/homix-campaign-acs-events"],
    ["ACS_CUTOVER_AT", "yesterday"],
    ["BASE_URL", "https://example.org"],
    ["AZURE_CLIENT_ID", ""],
    ["EMAIL_DELIVERY_MODE", "sandbox"],
  ])("rejects invalid %s even with legacy credentials", (key, value) => {
    expect(() => parseEnv({ ...production, RESEND_API_KEY: "unused", [key]: value })).toThrow(key);
  });
  it("never allows live ACS from nonproduction", () => {
    expect(() =>
      parseEnv({ ...production, NODE_ENV: "test", EMAIL_DELIVERY_MODE: "live" })
    ).toThrow("EMAIL_DELIVERY_MODE");
  });
});

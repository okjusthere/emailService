import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const group = "RG-HOMIX-MKT-DEV-CENTRALUS";
const app = {
  EMAIL_PROVIDER: "acs",
  EMAIL_DELIVERY_MODE: "disabled",
  ACS_ENDPOINT: "https://mock.unitedstates.communication.azure.com",
  ACS_RESOURCE_ID: "/mock",
  ACS_QUEUE_URL: "https://mock.queue.core.windows.net/homix-campaign-acs-events",
  ACS_SENDER: "donotreply@campaign.homixny.com",
  ACS_CUTOVER_AT: "2026-01-01T00:00:00Z",
};
function release(worker: Partial<typeof app> = {}, deliveryMode = "disabled") {
  const rows = (settings: Partial<typeof app>) =>
    JSON.stringify(Object.entries(settings).map(([key, value]) => ({ key, value })));
  // Run only the release preflight, with a shell function standing in for the CLI.
  const script = readFileSync("scripts/deploy-release.sh", "utf8").split("current_web_image=")[0]!;
  return spawnSync(
    "bash",
    [
      "-c",
      `
    az() { if [[ "$*" == *-worker* ]]; then echo "$WORKER"; else echo "$WEB"; fi; }
    ${script}
    echo "$acs_settings $USE_RESEND_SECRETS $USE_PREVIOUS_RESEND_WEBHOOK_SECRET"
    `,
      "release",
      group,
      "dev",
      "mock",
    ],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOMIX_BASE_URL: "https://marketing.homixny.com",
        EMAIL_DELIVERY_MODE: deliveryMode,
        USE_RESEND_SECRETS: "true",
        USE_PREVIOUS_RESEND_WEBHOOK_SECRET: "true",
        WEB: rows(app),
        WORKER: rows({ ...app, ...worker }),
      },
    }
  );
}
describe("Homix marketing Azure deployment guards", () => {
  it("copies matching disabled ACS settings and ignores stale Resend flags", () => {
    const result = release();
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toMatch(/ false false$/);
    expect(JSON.parse(result.stdout.split(" ")[0]!)).toEqual(app);
  });
  it("blocks stale providers, missing or divergent settings and live delivery", () => {
    for (const change of [
      { EMAIL_PROVIDER: "resend" },
      { ACS_RESOURCE_ID: "" },
      { ACS_QUEUE_URL: "mismatch" },
      { EMAIL_DELIVERY_MODE: "live" },
    ]) {
      expect(release(change).status).not.toBe(0);
    }
    expect(release({}, "live").status).not.toBe(0);
  });
  it("guards direct template deployments and stops bootstrap before Azure access", () => {
    const template = readFileSync("infra/main.bicep", "utf8");
    expect(template).toContain("resourceGroup().name =~ 'rg-homix-mkt-dev-centralus'");
    expect(template).toContain("campaignReady ? 'acs' : fail(");
    expect(template).toContain("value: homixCampaign ? 'disabled' : emailDeliveryMode");
    for (const key of Object.keys(app)) expect(template).toContain(`name: '${key}'`);
    const bootstrap = readFileSync("scripts/provision-azure.sh", "utf8").split(
      "for command_name in"
    )[0]!;
    const result = spawnSync(
      "bash",
      [
        "-c",
        bootstrap,
        "provision",
        "--environment",
        "dev",
        "--resource-group",
        group,
        "--location",
        "centralus",
        "--parameters-file",
        "infra/dev.example.bicepparam",
      ],
      { encoding: "utf8" }
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("deploy-release.sh");
  });
});

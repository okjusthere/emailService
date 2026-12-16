import { z } from "zod";
import type { Campaign, SenderProfile } from "@prisma/client";
import { config } from "../../config/index.js";
import { DomainError } from "../../shared/errors.js";

type DeliveryCampaign = Pick<Campaign, "createdAt" | "contentSnapshot">;
type TestedCampaign = DeliveryCampaign &
  Pick<Campaign, "lastTestedVersion" | "lastSuccessfulTestAt" | "version" | "status"> & {
    testSends: { campaignVersion: number }[];
    senderProfile: Pick<SenderProfile, "isActive" | "verificationStatus">;
  };

function acsGeneration() {
  return "acs/" + config.acsCutoverAt + "/" + config.acsSender + "/";
}

// Prefix both the approval and the immutable snapshot with the same sender generation.
// This excludes tests, jobs and paused campaigns from before a change of provider.
export function testKeyPrefix() {
  return config.emailProvider === "acs" ? acsGeneration() : "";
}

export function latestSuccessfulTest() {
  return {
    where: {
      success: true,
      ...(config.emailProvider === "acs"
        ? {
            idempotencyKey: { startsWith: acsGeneration() },
            providerEmailId: { startsWith: "acs:" },
          }
        : { NOT: { idempotencyKey: { startsWith: "acs/" } } }),
    },
    select: { campaignVersion: true },
    orderBy: { createdAt: "desc" as const },
    take: 1,
  };
}

export function acsEnabled() {
  return (
    config.emailProvider !== "acs" ||
    (config.deliveryMode === "live" &&
      !!config.acsSender &&
      Date.parse(config.acsCutoverAt) <= Date.now())
  );
}

export function assertDeliveryEnabled() {
  if (!acsEnabled())
    throw new DomainError(
      "DELIVERY_DISABLED",
      "Email delivery is paused. Preview remains available.",
      409
    );
}

function afterCutover(campaign: DeliveryCampaign) {
  return campaign.createdAt.getTime() >= Date.parse(config.acsCutoverAt);
}

export function assertCurrentCampaign(campaign: DeliveryCampaign) {
  if (
    config.emailProvider === "acs" &&
    (!afterCutover(campaign) || (campaign.contentSnapshot && !matchesProvider(campaign)))
  )
    throw new DomainError(
      "CAMPAIGN_PROVIDER_CHANGED",
      "Create a new campaign after the sender change.",
      409
    );
}

export function campaignSenderEmail(
  campaign: DeliveryCampaign & { senderProfile: { fromEmail: string } }
) {
  const frozen = campaign.contentSnapshot as { sender?: { fromEmail?: string } } | null;
  if (frozen?.sender?.fromEmail) return frozen.sender.fromEmail;
  return config.emailProvider === "acs" && afterCutover(campaign)
    ? config.acsSender
    : campaign.senderProfile.fromEmail;
}

export function providerStamp() {
  return config.emailProvider === "acs" ? { deliveryGeneration: acsGeneration() } : {};
}

export function matchesProvider(campaign: DeliveryCampaign) {
  const frozen = campaign.contentSnapshot as {
    deliveryGeneration?: string;
    sender?: { fromEmail?: string };
  } | null;
  if (config.emailProvider !== "acs") return !frozen?.deliveryGeneration;
  return (
    acsEnabled() &&
    afterCutover(campaign) &&
    frozen?.deliveryGeneration === acsGeneration() &&
    frozen.sender?.fromEmail === config.acsSender
  );
}

export function hasCurrentTest(campaign: TestedCampaign) {
  return (
    campaign.lastTestedVersion === campaign.version &&
    !!campaign.lastSuccessfulTestAt &&
    (config.emailProvider !== "acs" || afterCutover(campaign)) &&
    (config.emailProvider === "fake" || campaign.testSends[0]?.campaignVersion === campaign.version)
  );
}

export function campaignCheckoutAllowed(campaign: TestedCampaign) {
  if (
    config.deliveryMode !== "live" ||
    !acsEnabled() ||
    !campaign.senderProfile.isActive ||
    campaign.senderProfile.verificationStatus !== "VERIFIED"
  )
    return false;
  if (campaign.status === "PAUSED") return matchesProvider(campaign);
  return campaign.status === "DRAFT" && hasCurrentTest(campaign);
}

export function uncertainOperationId(error: unknown) {
  if (
    config.emailProvider !== "acs" ||
    typeof error !== "object" ||
    error === null ||
    !("providerRequestId" in error) ||
    typeof error.providerRequestId !== "string" ||
    !error.providerRequestId.startsWith("acs:")
  )
    return undefined;
  return z.guid().safeParse(error.providerRequestId.slice(4)).success
    ? error.providerRequestId
    : undefined;
}

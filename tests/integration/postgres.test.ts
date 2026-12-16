import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { config } from "../../src/config/index.js";
import { prisma } from "../../src/db/prisma.js";
import {
  claimDueJob,
  claimSenderDeliverySlot,
  reserveCampaignRecipients,
} from "../../src/db/rawQueries.js";
import { inTransaction } from "../../src/db/transactions.js";
import { FakeEmailProvider } from "../../src/email/providers/FakeEmailProvider.js";
import type {
  ProviderBatchResult,
  ProviderMessage,
} from "../../src/email/providers/EmailProvider.js";
import { setEmailProviderForTest } from "../../src/email/providers/index.js";
import type { ListingEmailSnapshot } from "../../src/email/render.js";
import {
  FakeOneKeyProvider,
  fakeOneKeyListing,
} from "../../src/integrations/onekey/FakeOneKeyProvider.js";
import { setOneKeyProviderForTests } from "../../src/integrations/onekey/index.js";
import {
  createCampaign,
  listCampaigns,
  markCampaignReady,
  publishCampaign,
  previewCampaign,
  quickStartCampaign,
  queueCampaignSnapshot,
  snapshotCampaign,
  testSendCampaign,
  transitionCampaign,
  updateCampaign,
} from "../../src/modules/campaigns/service.js";
import {
  campaignCheckoutAllowed,
  latestSuccessfulTest,
  providerStamp,
} from "../../src/modules/campaigns/cutover.js";
import { ACS_SLOT_KEY } from "../../src/modules/delivery/acsQuota.js";
import { dispatchCampaign, executeReservedBatch } from "../../src/modules/delivery/service.js";
import { resolveManualReview } from "../../src/modules/delivery/manualReview.js";
import { localDate } from "../../src/modules/delivery/quota.js";
import { ingestWebhook, processWebhookEvent } from "../../src/modules/webhooks/service.js";
import { recomputeCampaignStats } from "../../src/modules/analytics/service.js";
import { observeDomainTracking } from "../../src/modules/tracking/service.js";
import { resolveAzureUser } from "../../src/modules/auth/service.js";
import {
  confirmedImportMapping,
  processContactImport,
  queueContactImport,
  validateContactImport,
} from "../../src/modules/imports/service.js";
import { upsertSuppression } from "../../src/modules/suppressions/domain.js";
import {
  configureCampaignOneKeyRecipients,
  importOneKeyListing,
  searchOneKeyListings,
} from "../../src/modules/onekey/service.js";
import { getPrivateObjectStorage } from "../../src/storage/PrivateObjectStorage.js";
import { completeClaimedJob, failClaimedJob } from "../../src/worker/jobRunner.js";
import { seedDatabase } from "../../prisma/seedData.js";

const frozenContent: ListingEmailSnapshot = {
  listing: {
    id: "frozen",
    title: "Frozen Listing",
    address: "10 Main Street",
    city: "Huntington",
    stateCode: "NY",
    postalCode: "11743",
    priceText: "$1,000,000",
    highlights: ["Test"],
    facts: [{ label: "Building", value: "1,000 SF" }],
    heroUrl: "https://assets.example.com/hero.jpg",
    heroAlt: "Building",
  },
  agent: { name: "Test Agent", email: "agent@example.com" },
  sender: {
    fromName: "Homix Listings",
    fromEmail: "listings@example.com",
    replyTo: "agent@example.com",
  },
  company: {
    name: "Homix Realty",
    postalAddress: "123 Main Street, Huntington, NY 11743",
    website: "https://homixny.com",
  },
  content: {
    subject: "A frozen listing",
    introHtml: "<p>Hello.</p>",
    ctaLabel: "View listing",
    ctaUrl: "https://homixny.com/listing",
  },
  templateVersion: "listing-branded@1",
};

let actorId: string;

describe("Azure identity binding", () => {
  it("claims only unbound provisioned emails and rejects a different object ID", async () => {
    const marker = randomUUID();
    const email = `entra-${marker}@example.com`;
    const user = await prisma.user.create({
      data: { email, emailNormalized: email, role: "ADMIN" },
    });
    const claimed = await resolveAzureUser({ objectId: marker, email, displayName: "First User" });
    expect(claimed).toMatchObject({ id: user.id, entraObjectId: marker, role: "ADMIN" });

    await expect(
      resolveAzureUser({ objectId: randomUUID(), email, displayName: "Different User" })
    ).rejects.toMatchObject({ code: "IDENTITY_MISMATCH", status: 403 });
    expect(await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).toMatchObject({
      entraObjectId: marker,
      role: "ADMIN",
    });
  });
});

async function createFixture(recipientCount: number, status: "QUEUED" | "SENDING" = "QUEUED") {
  const key = randomUUID();
  const sender = await prisma.senderProfile.create({
    data: {
      name: `Integration ${key}`,
      fromName: "Homix Integration",
      fromEmail: `${key}@example.com`,
      fromEmailNormalized: `${key}@example.com`,
      domain: "example.com",
      fixedReplyToEmail: "agent@example.com",
      verificationStatus: "VERIFIED",
      verifiedAt: new Date(),
      dailyLimit: 100,
      batchSize: 100,
      minBatchIntervalSeconds: 1,
      allowedWeekdays: [0, 1, 2, 3, 4, 5, 6],
      sendWindowStart: "00:00",
      sendWindowEnd: "23:59",
    },
  });
  const campaign = await prisma.campaign.create({
    data: {
      name: `Integration ${key}`,
      status,
      senderProfileId: sender.id,
      templateKey: "LISTING_BRANDED",
      subject: frozenContent.content.subject,
      ctaLabel: frozenContent.content.ctaLabel,
      ctaUrl: frozenContent.content.ctaUrl,
      audienceFilter: {},
      contentSnapshot: frozenContent,
      createdByUserId: actorId,
      updatedByUserId: actorId,
      targetCount: recipientCount,
      eligibleCount: recipientCount,
    },
  });
  await prisma.campaignRecipient.createMany({
    data: Array.from({ length: recipientCount }, (_, index) => ({
      campaignId: campaign.id,
      email: `recipient-${key}-${index}@example.com`,
      emailNormalized: `recipient-${key}-${index}@example.com`,
      firstName: `Recipient ${index}`,
      unsubscribeTokenHash: `${key.replaceAll("-", "")}${index}`,
    })),
  });
  const recipients = await prisma.campaignRecipient.findMany({
    where: { campaignId: campaign.id },
    orderBy: { createdAt: "asc" },
  });
  return { sender, campaign, recipients };
}

async function reserveAll(fixture: Awaited<ReturnType<typeof createFixture>>, limit = 100) {
  const claimed = await reserveCampaignRecipients({
    campaignId: fixture.campaign.id,
    senderProfileId: fixture.sender.id,
    localDate: localDate(new Date(), fixture.sender.timezone),
    timezone: fixture.sender.timezone,
    effectiveLimit: limit,
    requested: 100,
  });
  if (!claimed) throw new Error("Expected recipients to be reserved");
  return claimed;
}

function testActor() {
  return {
    userId: actorId,
    role: "ADMIN" as const,
    requestId: randomUUID(),
    maskedIp: "127.0.0.x",
    userAgent: "vitest",
  };
}

async function createRenderableCampaign() {
  const key = randomUUID();
  const agent = await prisma.agent.create({
    data: {
      firstName: "Alex",
      lastName: "Broker",
      displayName: `Alex Broker ${key}`,
      email: `agent-${key}@example.com`,
      emailNormalized: `agent-${key}@example.com`,
      phone: "+1 631 555 0100",
      title: "Licensed Real Estate Broker",
      headshotUrl: "https://assets.example.com/headshot.jpg",
      signatureHtml: "<p>Alex Broker</p>",
    },
  });
  const listing = await prisma.listing.create({
    data: {
      internalName: `Campaign listing ${key}`,
      title: "Fully rendered integration listing",
      slug: `campaign-listing-${key}`,
      status: "ACTIVE",
      transactionType: "FOR_SALE",
      propertyType: "OFFICE",
      addressLine1: "10 Main Street",
      city: "Huntington",
      stateCode: "NY",
      postalCode: "11743",
      askingPrice: 1_250_000,
      buildingSqFt: 10_000,
      lotSqFt: 20_000,
      zoning: "C-1",
      capRate: 0.065,
      shortDescription: "A complete test listing.",
      highlights: ["Corner location", "Recently renovated"],
      listingUrl: "https://homixny.com/listings/integration",
      agentId: agent.id,
      createdByUserId: actorId,
      updatedByUserId: actorId,
      assets: {
        create: {
          kind: "HERO",
          blobName: `integration/${key}.jpg`,
          publicUrl: "https://assets.example.com/hero.jpg",
          mimeType: "image/jpeg",
          byteSize: 1024,
          altText: "Integration listing",
          isEmailSafe: true,
        },
      },
    },
  });
  const sender = await prisma.senderProfile.create({
    data: {
      name: `Campaign sender ${key}`,
      fromName: "Homix Listings",
      fromEmail: `sender-${key}@example.com`,
      fromEmailNormalized: `sender-${key}@example.com`,
      domain: "example.com",
      fixedReplyToEmail: "reply@example.com",
      verificationStatus: "VERIFIED",
      verifiedAt: new Date(),
      dailyLimit: 100,
      batchSize: 50,
      minBatchIntervalSeconds: 1,
      allowedWeekdays: [0, 1, 2, 3, 4, 5, 6],
      sendWindowStart: "00:00",
      sendWindowEnd: "23:59",
    },
  });
  const contacts = await Promise.all(
    ["eligible", "unknown", "suppressed", "previous"].map((kind) =>
      prisma.contact.create({
        data: {
          email: `${kind}-${key}@example.com`,
          emailNormalized: `${kind}-${key}@example.com`,
          firstName: kind,
          displayName: `${kind} contact`,
          sourceType: "MANUAL",
          permissionBasis: kind === "unknown" ? "UNKNOWN" : "BUSINESS_CONTACT",
        },
      })
    )
  );
  await prisma.suppression.create({
    data: {
      email: contacts[2]!.email,
      emailNormalized: contacts[2]!.emailNormalized,
      reason: "MANUAL",
      source: "ADMIN",
    },
  });
  const priorCampaign = await prisma.campaign.create({
    data: {
      name: `Prior listing send ${key}`,
      status: "COMPLETED",
      listingId: listing.id,
      senderProfileId: sender.id,
      templateKey: "LISTING_BRANDED",
      subject: "Prior campaign",
      ctaLabel: "View listing",
      ctaUrl: listing.listingUrl,
      audienceFilter: {},
      createdByUserId: actorId,
      updatedByUserId: actorId,
    },
  });
  await prisma.campaignRecipient.create({
    data: {
      campaignId: priorCampaign.id,
      contactId: contacts[3]!.id,
      email: contacts[3]!.email,
      emailNormalized: contacts[3]!.emailNormalized,
      unsubscribeTokenHash: randomUUID().replaceAll("-", ""),
      sendState: "ACCEPTED",
    },
  });
  const campaign = await createCampaign(
    {
      name: `Lifecycle ${key}`,
      listingId: listing.id,
      senderProfileId: sender.id,
      replyToAgentId: agent.id,
      templateKey: "LISTING_BRANDED",
      subject: "Lifecycle campaign",
      preheader: "Integration preheader",
      introHtml: '<p>Hello</p><script>alert("unsafe")</script>',
      introText: "Hello",
      ctaLabel: "View listing",
      ctaUrl: listing.listingUrl,
      audienceFilter: {
        includeContactIds: contacts.map((contact) => contact.id),
        excludePreviouslySentListing: true,
        requireKnownPermissionBasis: true,
      },
      timezone: "America/New_York",
    },
    testActor()
  );
  return { agent, listing, sender, contacts, campaign };
}

describe("PostgreSQL delivery invariants", () => {
  beforeAll(async () => {
    const actor = await prisma.user.upsert({
      where: { emailNormalized: "integration@homixny.com" },
      create: {
        email: "integration@homixny.com",
        emailNormalized: "integration@homixny.com",
        displayName: "Integration Admin",
        role: "ADMIN",
      },
      update: { role: "ADMIN", isActive: true },
    });
    actorId = actor.id;
  });

  afterAll(async () => {
    setEmailProviderForTest(undefined);
    await prisma.$disconnect();
  });

  it("returns a BBO listing whose MLS ID adds KEY to a bare user search", async () => {
    const sourceKey = `KEY${randomUUID().replaceAll("-", "")}`;
    const provider = new FakeOneKeyProvider();
    let providerQuery = "";
    provider.search = async (input) => {
      providerQuery = input.query;
      return [
        {
          ...fakeOneKeyListing,
          sourceKey,
          listingId: "KEY1033074",
          raw: { fixture: "prefixed-mls-regression" },
        },
      ];
    };
    setOneKeyProviderForTests(provider);
    try {
      const result = await searchOneKeyListings(" 1033074 ", 20);
      expect(providerQuery).toBe("1033074");
      expect(result).toMatchObject({
        source: "local+provider",
        items: [{ sourceKey, listingId: "KEY1033074" }],
      });
      await expect(searchOneKeyListings("key1033074", 20)).resolves.toMatchObject({
        source: "local",
        items: [{ sourceKey, listingId: "KEY1033074" }],
      });
    } finally {
      setOneKeyProviderForTests(undefined);
      await prisma.oneKeyListingIndex.deleteMany({ where: { sourceKey } });
    }
  });

  it("migrates from empty PostgreSQL and seeds reference data idempotently", async () => {
    const migrations = await prisma.$queryRaw<
      Array<{ count: bigint }>
    >`SELECT count(*) AS count FROM _prisma_migrations WHERE finished_at IS NOT NULL`;
    expect(Number(migrations[0]?.count)).toBeGreaterThan(0);
    expect(await prisma.propertyInterest.count()).toBeGreaterThanOrEqual(10);
    expect(await prisma.market.count()).toBeGreaterThanOrEqual(7);
    expect(await prisma.tag.count()).toBeGreaterThanOrEqual(5);
    expect(await prisma.senderProfile.count({ where: { isDefault: true } })).toBe(1);
  });

  it("allows only one sender-wide delivery slot per minute even without a daily quota", async () => {
    const fixture = await createFixture(0);
    await prisma.senderProfile.update({
      where: { id: fixture.sender.id },
      data: { dailyLimit: null, batchSize: 1, minBatchIntervalSeconds: 60 },
    });
    const now = new Date("2026-08-25T15:00:00.000Z");
    const claims = await Promise.all([
      claimSenderDeliverySlot({
        senderProfileId: fixture.sender.id,
        minIntervalSeconds: 60,
        now,
      }),
      claimSenderDeliverySlot({
        senderProfileId: fixture.sender.id,
        minIntervalSeconds: 60,
        now,
      }),
    ]);

    expect(claims.filter((claim) => claim.allowed)).toHaveLength(1);
    expect(claims.filter((claim) => !claim.allowed)).toHaveLength(1);
    expect(
      claims.every((claim) => claim.nextAllowedAt.toISOString() === "2026-08-25T15:01:00.000Z")
    ).toBe(true);
    await expect(
      claimSenderDeliverySlot({
        senderProfileId: fixture.sender.id,
        minIntervalSeconds: 60,
        now: new Date(now.getTime() + 59_999),
      })
    ).resolves.toMatchObject({ allowed: false });
    await expect(
      claimSenderDeliverySlot({
        senderProfileId: fixture.sender.id,
        minIntervalSeconds: 60,
        now: new Date(now.getTime() + 60_000),
      })
    ).resolves.toMatchObject({ allowed: true });
    await prisma.campaign.delete({ where: { id: fixture.campaign.id } });
    await prisma.senderProfile.delete({ where: { id: fixture.sender.id } });
  });

  it("preserves an operator-configured default sender when reseeded", async () => {
    const configured = await prisma.senderProfile.findFirstOrThrow({ where: { isDefault: true } });
    await prisma.senderProfile.update({
      where: { id: configured.id },
      data: {
        fromEmail: "listings@updates.homixny.com",
        fromEmailNormalized: "listings@updates.homixny.com",
        domain: "updates.homixny.com",
        verificationStatus: "VERIFIED",
      },
    });

    await seedDatabase(prisma);

    await expect(
      prisma.senderProfile.findUniqueOrThrow({ where: { id: configured.id } })
    ).resolves.toMatchObject({
      fromEmail: "listings@updates.homixny.com",
      domain: "updates.homixny.com",
      verificationStatus: "VERIFIED",
      isDefault: true,
    });
    expect(await prisma.senderProfile.count()).toBe(1);
  });

  it("imports the current OneKey listing Agent and repairs a legacy wrong signature", async () => {
    const marker = randomUUID();
    const initial = await importOneKeyListing("KEY900000001", undefined, testActor());
    const syncedAgent = await prisma.agent.findUniqueOrThrow({
      where: {
        sourceSystem_sourceAgentKey: {
          sourceSystem: "bbo-onekey",
          sourceAgentKey: "KEY_FIXTURE_AGENT",
        },
      },
    });
    expect(syncedAgent).toMatchObject({
      displayName: "Fixture Agent",
      email: "fixture-agent@homixny.com",
      phone: "718-555-0100",
      licenseNumber: "10401300000",
      sourceMlsId: "FIXTURE100",
      isActive: true,
    });

    const wrongAgent = await prisma.agent.create({
      data: {
        firstName: "Legacy",
        lastName: "Default",
        displayName: `Legacy Default ${marker}`,
        email: `legacy-${marker}@example.com`,
        emailNormalized: `legacy-${marker}@example.com`,
      },
    });
    await prisma.listing.update({
      where: { id: initial.listing.id },
      data: { agentId: wrongAgent.id },
    });
    const sender = await prisma.senderProfile.findFirstOrThrow({
      where: { isActive: true, verificationStatus: "VERIFIED" },
    });
    const draft = await prisma.campaign.create({
      data: {
        name: `Legacy wrong signature ${marker}`,
        listingId: initial.listing.id,
        senderProfileId: sender.id,
        replyToAgentId: wrongAgent.id,
        templateKey: "LISTING_BRANDED",
        subject: "Legacy wrong signature",
        audienceFilter: {},
        lastSuccessfulTestAt: new Date(),
        lastTestedVersion: 1,
        createdByUserId: actorId,
        updatedByUserId: actorId,
      },
    });

    const repaired = await importOneKeyListing("KEY900000001", undefined, testActor());
    const listing = await prisma.listing.findUniqueOrThrow({ where: { id: repaired.listing.id } });
    const repairedDraft = await prisma.campaign.findUniqueOrThrow({ where: { id: draft.id } });
    expect(listing.agentId).toBe(syncedAgent.id);
    expect(repairedDraft).toMatchObject({
      replyToAgentId: syncedAgent.id,
      version: 2,
      lastSuccessfulTestAt: null,
      lastTestedVersion: null,
    });
    expect(
      await prisma.agent.count({
        where: { sourceSystem: "bbo-onekey", sourceAgentKey: "KEY_FIXTURE_AGENT" },
      })
    ).toBe(1);
  });

  it("reconciles an imported listing and its draft to the explicitly selected agent", async () => {
    const marker = randomUUID();
    const wrongAgent = await prisma.agent.create({
      data: {
        firstName: "Wrong",
        lastName: "Default",
        displayName: `Wrong Default ${marker}`,
        email: `wrong-${marker}@example.com`,
        emailNormalized: `wrong-${marker}@example.com`,
      },
    });
    const first = await importOneKeyListing("KEY900000001", wrongAgent.id, testActor());
    const sender = await prisma.senderProfile.findFirstOrThrow({
      where: { isActive: true, verificationStatus: "VERIFIED" },
    });
    const campaign = await prisma.campaign.create({
      data: {
        name: `Wrong agent draft ${marker}`,
        listingId: first.listing.id,
        senderProfileId: sender.id,
        replyToAgentId: wrongAgent.id,
        templateKey: "LISTING_BRANDED",
        subject: "Wrong agent regression",
        audienceFilter: {},
        lastSuccessfulTestAt: new Date(),
        lastTestedVersion: 1,
        createdByUserId: actorId,
        updatedByUserId: actorId,
      },
    });

    const correctAgent = await prisma.agent.create({
      data: {
        firstName: "Fixture",
        lastName: "Agent",
        displayName: "Fixture Agent",
        email: `fixture-${marker}@homixny.com`,
        emailNormalized: `fixture-${marker}@homixny.com`,
        phone: "718-555-0100",
        licenseNumber: "10401300000",
      },
    });
    const reconciled = await importOneKeyListing("KEY900000001", correctAgent.id, testActor());
    const listing = await prisma.listing.findUniqueOrThrow({
      where: { id: reconciled.listing.id },
      include: { agent: true },
    });
    const draft = await prisma.campaign.findUniqueOrThrow({ where: { id: campaign.id } });

    expect(reconciled.created).toBe(false);
    expect(listing.agent).toMatchObject({
      displayName: "Fixture Agent",
      email: `fixture-${marker}@homixny.com`,
      phone: "718-555-0100",
      licenseNumber: "10401300000",
    });
    expect(draft).toMatchObject({
      replyToAgentId: listing.agent.id,
      version: 2,
      lastSuccessfulTestAt: null,
      lastTestedVersion: null,
    });
  });

  it("marks a malformed import failed and retries processed rows idempotently", async () => {
    const marker = randomUUID();
    const email = `import-${marker}@example.com`;
    const blobName = `contact-imports/${marker}.csv`;
    await getPrivateObjectStorage().put(
      blobName,
      Buffer.from(`email,name\n${email},Imported Contact\n"unterminated`),
      "text/csv"
    );
    const contactImport = await prisma.contactImport.create({
      data: {
        fileName: "malformed.csv",
        blobName,
        sourceMetadata: { sourceType: "MANUAL", permissionBasis: "BUSINESS_CONTACT" },
        status: "PROCESSING",
        createdByUserId: actorId,
      },
    });

    await expect(processContactImport(contactImport.id)).rejects.toThrow();
    expect(
      await prisma.contactImport.findUniqueOrThrow({ where: { id: contactImport.id } })
    ).toMatchObject({ status: "FAILED", totalRows: 1, createdCount: 1, updatedCount: 0 });
    expect(await prisma.contact.count({ where: { emailNormalized: email } })).toBe(1);

    await expect(processContactImport(contactImport.id)).rejects.toThrow();
    expect(
      await prisma.contactImport.findUniqueOrThrow({ where: { id: contactImport.id } })
    ).toMatchObject({ status: "FAILED", totalRows: 1, createdCount: 1, updatedCount: 0 });
    expect(
      await prisma.contactImportRow.count({ where: { contactImportId: contactImport.id } })
    ).toBe(1);
    expect(await prisma.contact.count({ where: { emailNormalized: email } })).toBe(1);
  });

  it("queues an import once without resetting an active worker lease", async () => {
    const importId = (
      await prisma.contactImport.create({
        data: {
          fileName: "concurrent.csv",
          sourceMetadata: { sourceType: "MANUAL", permissionBasis: "BUSINESS_CONTACT" },
          mapping: {
            columns: { email: "email" },
            unknownReferences: { tags: [], markets: [], propertyInterests: [] },
            createUnknownReferences: false,
          },
          status: "READY",
          createdByUserId: actorId,
        },
      })
    ).id;

    const queued = await Promise.all([
      queueContactImport(importId, false),
      queueContactImport(importId, false),
    ]);
    expect(queued.map((result) => result.status)).toEqual(["PROCESSING", "PROCESSING"]);
    expect(queued.filter((result) => result.alreadyProcessing)).toHaveLength(1);
    expect(await prisma.job.count({ where: { uniqueKey: `IMPORT_CONTACTS/${importId}` } })).toBe(1);

    const leaseExpiry = new Date(Date.now() + 60_000);
    await prisma.job.update({
      where: { uniqueKey: `IMPORT_CONTACTS/${importId}` },
      data: {
        status: "RUNNING",
        attempts: 3,
        lockedBy: "active-import-worker",
        lockedAt: new Date(),
        lockExpiresAt: leaseExpiry,
      },
    });
    await expect(queueContactImport(importId, false)).resolves.toMatchObject({
      status: "PROCESSING",
      alreadyProcessing: true,
    });
    expect(
      await prisma.job.findUniqueOrThrow({ where: { uniqueKey: `IMPORT_CONTACTS/${importId}` } })
    ).toMatchObject({
      status: "RUNNING",
      attempts: 3,
      lockedBy: "active-import-worker",
      lockExpiresAt: leaseExpiry,
    });
  });

  it("requires explicit column mapping and unknown-reference confirmation", async () => {
    const marker = randomUUID();
    const email = `mapped-${marker}@example.com`;
    const existingEmail = `mapped-existing-${marker}@example.com`;
    const blobName = `contact-imports/${marker}.csv`;
    await prisma.contact.create({
      data: {
        email: existingEmail,
        emailNormalized: existingEmail,
        displayName: "Before import",
        sourceType: "MANUAL",
        permissionBasis: "UNKNOWN",
      },
    });
    await prisma.suppression.create({
      data: {
        email: existingEmail,
        emailNormalized: existingEmail,
        reason: "MANUAL",
        source: "ADMIN",
      },
    });
    await getPrivateObjectStorage().put(
      blobName,
      Buffer.from(
        [
          "Email Address,Full Name,Labels,Markets,Interests",
          `${email},Mapped Contact,New Custom Tag,North Fork,Medical Office`,
          `${email},Duplicate Contact,New Custom Tag,North Fork,Medical Office`,
          "not-an-email,Invalid Contact,New Custom Tag,North Fork,Medical Office",
          `${existingEmail},Updated Contact,New Custom Tag,North Fork,Medical Office`,
        ].join("\n")
      ),
      "text/csv"
    );
    const contactImport = await prisma.contactImport.create({
      data: {
        fileName: "mapped.csv",
        blobName,
        sourceMetadata: { sourceType: "CRM_IMPORT", permissionBasis: "BUSINESS_CONTACT" },
        createdByUserId: actorId,
      },
    });

    const validation = await validateContactImport(contactImport.id, {
      email: "email address",
      name: "full name",
      tags: "labels",
      markets: "markets",
      property_interests: "interests",
    });
    expect(validation).toMatchObject({
      totalRows: 4,
      valid: 2,
      invalid: 1,
      duplicates: 1,
      suppressed: 1,
    });
    expect(validation.unknownReferences.tags).toEqual(["new custom tag"]);
    expect(validation.unknownReferences.markets).toEqual(["north-fork"]);
    expect(validation.unknownReferences.propertyInterests).toEqual(["medical-office"]);
    const ready = await prisma.contactImport.findUniqueOrThrow({ where: { id: contactImport.id } });
    expect(() => confirmedImportMapping(ready.mapping, false)).toThrow(/Confirm creation/);
    const mapping = confirmedImportMapping(ready.mapping, true);
    await prisma.contactImport.update({
      where: { id: contactImport.id },
      data: { status: "PROCESSING", mapping },
    });

    await processContactImport(contactImport.id);

    expect(
      await prisma.contact.findUniqueOrThrow({ where: { emailNormalized: email } })
    ).toMatchObject({
      displayName: "Mapped Contact",
    });
    expect(
      await prisma.contactTag.count({
        where: { contact: { emailNormalized: email }, tag: { normalizedName: "new custom tag" } },
      })
    ).toBe(1);
    expect(
      await prisma.contactImport.findUniqueOrThrow({ where: { id: contactImport.id } })
    ).toMatchObject({
      status: "COMPLETED",
      totalRows: 4,
      createdCount: 1,
      updatedCount: 1,
      skippedCount: 1,
      invalidCount: 1,
      suppressedCount: 1,
    });
    expect(
      await prisma.contact.findUniqueOrThrow({ where: { emailNormalized: existingEmail } })
    ).toMatchObject({ displayName: "Updated Contact", permissionBasis: "BUSINESS_CONTACT" });
    expect(
      await prisma.contactMarket.count({
        where: { contact: { emailNormalized: existingEmail }, market: { slug: "north-fork" } },
      })
    ).toBe(1);
    expect(
      await prisma.contactPropertyInterest.count({
        where: {
          contact: { emailNormalized: existingEmail },
          propertyInterest: { slug: "medical-office" },
        },
      })
    ).toBe(1);
  });

  it("rejects missing import files and mappings to absent columns", async () => {
    const missing = await prisma.contactImport.create({
      data: {
        fileName: "missing.csv",
        sourceMetadata: { sourceType: "MANUAL", permissionBasis: "BUSINESS_CONTACT" },
        createdByUserId: actorId,
      },
    });
    await expect(validateContactImport(missing.id)).rejects.toThrow("Import file is missing");
    await expect(processContactImport(missing.id)).rejects.toThrow("Import file is missing");

    const blobName = `contact-imports/${randomUUID()}.csv`;
    await getPrivateObjectStorage().put(
      blobName,
      Buffer.from("email,name\nvalid@example.com,Valid"),
      "text/csv"
    );
    const invalidMapping = await prisma.contactImport.create({
      data: {
        fileName: "bad-mapping.csv",
        blobName,
        sourceMetadata: { sourceType: "MANUAL", permissionBasis: "BUSINESS_CONTACT" },
        createdByUserId: actorId,
      },
    });
    await expect(
      validateContactImport(invalidMapping.id, { email: "missing email column" })
    ).rejects.toThrow("Mapped CSV column not found");
  });

  it("runs the complete campaign lifecycle while AI_PROVIDER is disabled", async () => {
    const fixture = await createRenderableCampaign();
    await prisma.campaign.update({
      where: { id: fixture.campaign.id },
      data: { templateKey: "BROKER_PERSONAL" },
    });
    const mutableConfig = config as {
      deliveryMode: "disabled" | "sandbox" | "live";
      testAllowlist: string[];
      aiProvider: "disabled" | "openai" | "fake";
    };
    const originalMode = mutableConfig.deliveryMode;
    const originalAllowlist = mutableConfig.testAllowlist;
    const originalAiProvider = mutableConfig.aiProvider;
    const testEmail = "integration@homixny.com";
    try {
      mutableConfig.aiProvider = "disabled";
      const page = await listCampaigns({
        page: 1,
        limit: 1,
        search: fixture.campaign.name,
        status: "DRAFT",
        listingId: fixture.listing.id,
        senderProfileId: fixture.sender.id,
        createdByUserId: actorId,
        dateFrom: new Date(0).toISOString(),
        dateTo: new Date(Date.now() + 60_000).toISOString(),
      });
      expect(page).toMatchObject({ total: 1, page: 1, limit: 1 });
      expect(page.items[0]?.id).toBe(fixture.campaign.id);
      expect(page.nextCursor).toBe(fixture.campaign.id);
      const unfilteredPage = await listCampaigns({ page: 1, limit: 100 });
      expect(unfilteredPage.items.length).toBeGreaterThan(1);
      expect(unfilteredPage.nextCursor).toBeNull();
      const cursorPage = await listCampaigns({
        page: 1,
        limit: 100,
        cursor: fixture.campaign.id,
      });
      expect(cursorPage.items.every((item) => item.id !== fixture.campaign.id)).toBe(true);

      const preview = await previewCampaign(fixture.campaign.id, {
        firstName: "Preview",
        fullName: "Preview Recipient",
        company: "Homix",
      });
      expect(preview.subject).toBe("Lifecycle campaign");
      expect(preview.html).toContain("Fully rendered integration listing");
      expect(preview.html).not.toContain("<script");

      mutableConfig.deliveryMode = "disabled";
      await expect(
        testSendCampaign(
          fixture.campaign.id,
          testEmail,
          fixture.campaign.version,
          randomUUID(),
          testActor()
        )
      ).rejects.toMatchObject({ code: "DELIVERY_DISABLED" });

      mutableConfig.deliveryMode = "sandbox";
      mutableConfig.testAllowlist = [];
      await expect(
        testSendCampaign(
          fixture.campaign.id,
          testEmail,
          fixture.campaign.version,
          randomUUID(),
          testActor()
        )
      ).rejects.toMatchObject({ code: "TEST_RECIPIENT_NOT_ALLOWED" });
      mutableConfig.testAllowlist = [testEmail];
      await expect(
        testSendCampaign(
          fixture.campaign.id,
          "not-allowlisted@example.com",
          fixture.campaign.version,
          randomUUID(),
          testActor()
        )
      ).rejects.toMatchObject({ code: "TEST_RECIPIENT_MUST_BE_SELF" });
      await expect(
        testSendCampaign(
          fixture.campaign.id,
          testEmail,
          fixture.campaign.version + 1,
          randomUUID(),
          testActor()
        )
      ).rejects.toMatchObject({ code: "CAMPAIGN_VERSION_CONFLICT" });

      const rejectedProvider = new FakeEmailProvider();
      rejectedProvider.mode = "permanent";
      setEmailProviderForTest(rejectedProvider);
      const acceptedRequestId = randomUUID();
      await expect(
        testSendCampaign(
          fixture.campaign.id,
          testEmail,
          fixture.campaign.version,
          acceptedRequestId,
          testActor()
        )
      ).rejects.toMatchObject({ code: "TEST_SEND_FAILED" });

      const acceptedProvider = new FakeEmailProvider();
      setEmailProviderForTest(acceptedProvider);
      await expect(
        testSendCampaign(
          fixture.campaign.id,
          testEmail.toUpperCase(),
          fixture.campaign.version,
          acceptedRequestId,
          testActor()
        )
      ).resolves.toMatchObject({
        accepted: true,
        providerEmailId: expect.stringMatching(/^fake_/),
      });
      expect(acceptedProvider.outbound[0]?.messages[0]).toMatchObject({
        to: testEmail,
        subject: "[TEST] Lifecycle campaign",
        headers: { "X-Homix-Test": "true" },
      });
      expect(acceptedProvider.outbound[0]?.messages[0]?.html).toContain("Hi Integration,");
      await expect(
        testSendCampaign(
          fixture.campaign.id,
          testEmail,
          fixture.campaign.version,
          acceptedRequestId,
          testActor()
        )
      ).resolves.toMatchObject({ accepted: true, duplicate: true });
      expect(acceptedProvider.outbound).toHaveLength(1);

      const ready = await markCampaignReady(fixture.campaign.id, testActor());
      expect(ready.status).toBe("READY");
      await expect(markCampaignReady(fixture.campaign.id, testActor())).rejects.toMatchObject({
        code: "CAMPAIGN_INVALID_STATE",
      });

      const scheduledAt = new Date(Date.now() + 60 * 60_000);
      const snapping = await queueCampaignSnapshot(
        fixture.campaign.id,
        testActor(),
        fixture.campaign.version,
        scheduledAt,
        "integration queue!"
      );
      expect(snapping.status).toBe("SNAPSHOTTING");
      await expect(
        queueCampaignSnapshot(
          fixture.campaign.id,
          testActor(),
          fixture.campaign.version,
          scheduledAt,
          "integration queue!"
        )
      ).resolves.toMatchObject({ status: "SNAPSHOTTING" });
      expect(
        await prisma.job.count({
          where: { uniqueKey: `SNAPSHOT_CAMPAIGN/${fixture.campaign.id}/integrationqueue` },
        })
      ).toBe(1);
      const scheduled = await snapshotCampaign(
        fixture.campaign.id,
        testActor(),
        fixture.campaign.version,
        scheduledAt,
        "integration queue!"
      );
      expect(scheduled).toMatchObject({
        status: "SCHEDULED",
        targetCount: 4,
        eligibleCount: 1,
        suppressedCount: 3,
      });
      expect(scheduled.audienceSnapshotSummary).toMatchObject({
        matched: 4,
        eligible: 1,
        suppressed: 3,
        unknownPermission: 1,
        previouslySent: 1,
      });
      expect(
        await prisma.campaignRecipient.count({
          where: { campaignId: fixture.campaign.id, sendState: "SUPPRESSED" },
        })
      ).toBe(3);
      await expect(
        snapshotCampaign(
          fixture.campaign.id,
          testActor(),
          fixture.campaign.version,
          scheduledAt,
          "integration queue!"
        )
      ).resolves.toMatchObject({ status: "SCHEDULED" });
      await expect(
        updateCampaign(
          fixture.campaign.id,
          { subject: "Locked edit" },
          fixture.campaign.version,
          testActor()
        )
      ).rejects.toMatchObject({ code: "CAMPAIGN_LOCKED" });
    } finally {
      mutableConfig.deliveryMode = originalMode;
      mutableConfig.testAllowlist = originalAllowlist;
      mutableConfig.aiProvider = originalAiProvider;
      setEmailProviderForTest(undefined);
    }
  });

  it("rejects publish when every matching recipient is ineligible", async () => {
    const fixture = await createRenderableCampaign();
    const filter = fixture.campaign.audienceFilter as { includeContactIds: string[] };
    await prisma.contact.updateMany({
      where: { id: { in: filter.includeContactIds } },
      data: { permissionBasis: "UNKNOWN" },
    });
    const mutableConfig = config as {
      deliveryMode: "disabled" | "sandbox" | "live";
      testAllowlist: string[];
    };
    const originalMode = mutableConfig.deliveryMode;
    const originalAllowlist = mutableConfig.testAllowlist;
    try {
      mutableConfig.deliveryMode = "sandbox";
      mutableConfig.testAllowlist = ["integration@homixny.com"];
      setEmailProviderForTest(new FakeEmailProvider());
      await testSendCampaign(
        fixture.campaign.id,
        "integration@homixny.com",
        fixture.campaign.version,
        randomUUID(),
        testActor()
      );
      await expect(
        publishCampaign(
          fixture.campaign.id,
          testActor(),
          fixture.campaign.version,
          undefined,
          "all-ineligible-publish"
        )
      ).rejects.toMatchObject({ code: "AUDIENCE_EMPTY" });
      await expect(
        prisma.campaign.findUniqueOrThrow({ where: { id: fixture.campaign.id } })
      ).resolves.toMatchObject({ status: "DRAFT" });
    } finally {
      mutableConfig.deliveryMode = originalMode;
      mutableConfig.testAllowlist = originalAllowlist;
      setEmailProviderForTest(undefined);
    }
  });

  it("keeps reusable audiences isolated and reports unknown OneKey permissions", async () => {
    const fixture = await createRenderableCampaign();
    const shared = await prisma.savedAudience.create({
      data: {
        name: "Reusable brokers",
        filter: { contactTypes: ["BROKER"], requireKnownPermissionBasis: true },
        lastEstimatedCount: 99,
        createdByUserId: actorId,
        updatedByUserId: actorId,
      },
    });
    await prisma.$transaction([
      prisma.listing.update({
        where: { id: fixture.listing.id },
        data: { source: "ONEKEY", sourceKey: `KEY-${randomUUID()}` },
      }),
      prisma.campaign.update({
        where: { id: fixture.campaign.id },
        data: { savedAudienceId: shared.id },
      }),
      prisma.contact.create({
        data: {
          email: "external-agent@example.com",
          emailNormalized: "external-agent@example.com",
          sourceType: "MANUAL",
          permissionBasis: "UNKNOWN",
          contactType: "BROKER",
        },
      }),
    ]);
    const result = await configureCampaignOneKeyRecipients(
      fixture.campaign.id,
      {
        version: fixture.campaign.version,
        nearbyZipCount: 3,
        closedMonths: 12,
        limit: 2000,
        excludeEmailedWithinDays: 14,
      },
      testActor()
    );
    expect(result.summary).toMatchObject({ matched: 1, eligible: 0, unknownPermission: 1 });
    expect(result.audience.id).not.toBe(shared.id);
    await expect(
      prisma.savedAudience.findUniqueOrThrow({ where: { id: shared.id } })
    ).resolves.toMatchObject({ name: "Reusable brokers", lastEstimatedCount: 99 });
    expect(result.audience.lastEstimatedCount).toBe(0);
  });

  it("reuses quick-start drafts and atomically publishes a tested version", async () => {
    const fixture = await createRenderableCampaign();
    const first = await quickStartCampaign(fixture.listing.id, testActor());
    const second = await quickStartCampaign(fixture.listing.id, testActor());
    expect(first).toMatchObject({
      created: false,
      campaign: { id: fixture.campaign.id },
      defaults: { senderResolved: true, replyToResolved: true, templateResolved: true },
    });
    expect(second).toMatchObject({ created: false, campaign: { id: fixture.campaign.id } });

    const mutableConfig = config as {
      deliveryMode: "disabled" | "sandbox" | "live";
      testAllowlist: string[];
    };
    const originalMode = mutableConfig.deliveryMode;
    const originalAllowlist = mutableConfig.testAllowlist;
    try {
      mutableConfig.deliveryMode = "sandbox";
      mutableConfig.testAllowlist = ["integration@homixny.com"];
      await prisma.listing.update({
        where: { id: fixture.listing.id },
        data: { status: "DRAFT", publishedAt: null },
      });
      setEmailProviderForTest(new FakeEmailProvider());
      await expect(
        publishCampaign(
          fixture.campaign.id,
          testActor(),
          fixture.campaign.version,
          undefined,
          "simplified-untested-publish"
        )
      ).rejects.toMatchObject({ code: "CURRENT_TEST_SEND_REQUIRED" });
      await testSendCampaign(
        fixture.campaign.id,
        "integration@homixny.com",
        fixture.campaign.version,
        randomUUID(),
        testActor()
      );
      await expect(
        publishCampaign(
          fixture.campaign.id,
          testActor(),
          fixture.campaign.version + 1,
          undefined,
          "simplified-stale-publish"
        )
      ).rejects.toMatchObject({ code: "CAMPAIGN_VERSION_CONFLICT" });
      const queued = await publishCampaign(
        fixture.campaign.id,
        testActor(),
        fixture.campaign.version,
        undefined,
        "simplified-publish"
      );
      expect(queued.status).toBe("SNAPSHOTTING");
      await expect(
        prisma.listing.findUnique({ where: { id: fixture.listing.id } })
      ).resolves.toMatchObject({ status: "ACTIVE" });
      await expect(
        publishCampaign(
          fixture.campaign.id,
          testActor(),
          fixture.campaign.version,
          undefined,
          "simplified-publish"
        )
      ).resolves.toMatchObject({ status: "SNAPSHOTTING" });
      expect(
        await prisma.job.count({
          where: {
            uniqueKey: `SNAPSHOT_CAMPAIGN/${fixture.campaign.id}/simplified-publish`,
          },
        })
      ).toBe(1);
      await prisma.$transaction([
        prisma.campaign.update({
          where: { id: fixture.campaign.id },
          data: { status: "READY" },
        }),
        prisma.job.update({
          where: {
            uniqueKey: `SNAPSHOT_CAMPAIGN/${fixture.campaign.id}/simplified-publish`,
          },
          data: {
            status: "FAILED",
            attempts: 3,
            lastError: "temporary failure",
            completedAt: new Date(),
          },
        }),
      ]);
      await expect(
        publishCampaign(
          fixture.campaign.id,
          testActor(),
          fixture.campaign.version,
          undefined,
          "simplified-publish"
        )
      ).resolves.toMatchObject({ status: "SNAPSHOTTING" });
      await expect(
        prisma.job.findUniqueOrThrow({
          where: {
            uniqueKey: `SNAPSHOT_CAMPAIGN/${fixture.campaign.id}/simplified-publish`,
          },
        })
      ).resolves.toMatchObject({ status: "PENDING", attempts: 0, lastError: null });
    } finally {
      mutableConfig.deliveryMode = originalMode;
      mutableConfig.testAllowlist = originalAllowlist;
      setEmailProviderForTest(undefined);
    }
  });

  it("creates a safe quick-start draft when no recent draft exists", async () => {
    const fixture = await createRenderableCampaign();
    await prisma.campaign.delete({ where: { id: fixture.campaign.id } });

    const result = await quickStartCampaign(fixture.listing.id, testActor());

    expect(result).toMatchObject({
      created: true,
      campaign: {
        listingId: fixture.listing.id,
        replyToAgentId: fixture.agent.id,
        status: "DRAFT",
        templateKey: "LISTING_BRANDED",
        ctaUrl: "https://homixny.com/listings/integration",
      },
      defaults: { senderResolved: true, replyToResolved: true, templateResolved: true },
    });
    expect(result.campaign.name).toMatch(/^10 Main Street · \d{4}-\d{2}-\d{2}$/);
  });

  it("returns an actionable quick-start error when no verified active sender exists", async () => {
    const fixture = await createRenderableCampaign();
    await prisma.campaign.delete({ where: { id: fixture.campaign.id } });
    const activeVerified = await prisma.senderProfile.findMany({
      where: { isActive: true, verificationStatus: "VERIFIED" },
      select: { id: true },
    });
    try {
      await prisma.senderProfile.updateMany({
        where: { id: { in: activeVerified.map((item) => item.id) } },
        data: { isActive: false },
      });
      await expect(quickStartCampaign(fixture.listing.id, testActor())).rejects.toMatchObject({
        code: "VERIFIED_SENDER_REQUIRED",
        message: "No verified sender is configured. Ask an admin to configure the From address.",
      });
    } finally {
      await prisma.senderProfile.updateMany({
        where: { id: { in: activeVerified.map((item) => item.id) } },
        data: { isActive: true },
      });
    }
  });

  it("keeps Portal marketing identity separate from the shared listing agent", async () => {
    const fixture = await createRenderableCampaign();
    const context = {
      sourceApplication: "homixliving" as const,
      portalOwnerAgentId: 901,
      portalRequestKey: randomUUID(),
      senderProfileId: fixture.sender.id,
      marketingIdentity: {
        agentId: 901,
        name: "Portal Marketing Agent",
        email: "portal-agent@example.com",
        phone: "+1 212 555 0101",
        title: "Licensed Salesperson",
        licenseNumber: "TEST901",
        companyId: "homix_living",
        companyName: "Homix Living Inc.",
        photoUrl: null,
        companyAddress: "110 Charlton St, New York, NY 10014",
        companyWebsite: "https://homixny.com",
      },
    };
    const created = await quickStartCampaign(fixture.listing.id, testActor(), context);
    expect(created.created).toBe(true);
    expect(created.campaign.id).not.toBe(fixture.campaign.id);
    expect(created.campaign.portalOwnerAgentId).toBe(901);
    const repeated = await quickStartCampaign(fixture.listing.id, testActor(), context);
    expect(repeated.created).toBe(false);
    expect(repeated.campaign.id).toBe(created.campaign.id);
    const preview = await previewCampaign(created.campaign.id);
    expect(preview.html).toContain("Portal Marketing Agent");
    expect(preview.html).toContain("portal-agent@example.com");
    expect(preview.html).toContain("Homix Living Inc.");
    expect(preview.html).not.toContain(fixture.agent.displayName);
    expect(
      (await prisma.listing.findUniqueOrThrow({ where: { id: fixture.listing.id } })).agentId
    ).toBe(fixture.agent.id);
    const legacy = await previewCampaign(fixture.campaign.id);
    expect(legacy.html).toContain(fixture.agent.displayName);
    expect(legacy.html).not.toContain("Portal Marketing Agent");
  });

  it("uses the Homix listings page when campaign and listing CTA URLs are missing", async () => {
    const fixture = await createRenderableCampaign();
    await prisma.$transaction([
      prisma.listing.update({ where: { id: fixture.listing.id }, data: { listingUrl: null } }),
      prisma.campaign.update({ where: { id: fixture.campaign.id }, data: { ctaUrl: null } }),
    ]);

    const preview = await previewCampaign(fixture.campaign.id);

    expect(preview.html).toContain(`href="${config.companyListingsUrl}"`);
    expect(config.companyListingsUrl).toBe("https://www.homixny.com/listings");
  });

  it("pauses and resumes a sending campaign with one durable resume job", async () => {
    const fixture = await createFixture(1, "SENDING");
    const paused = await transitionCampaign(fixture.campaign.id, "pause", testActor());
    expect(paused.status).toBe("PAUSED");
    const resumed = await transitionCampaign(fixture.campaign.id, "resume", testActor());
    expect(resumed.status).toBe("SENDING");
    await prisma.campaign.update({
      where: { id: fixture.campaign.id },
      data: { status: "PAUSED" },
    });
    await transitionCampaign(fixture.campaign.id, "resume", testActor());
    expect(
      await prisma.job.count({
        where: { uniqueKey: `DISPATCH_CAMPAIGN/${fixture.campaign.id}/resume` },
      })
    ).toBe(1);
  });

  it("never revives a campaign when cancel races with pause or resume", async () => {
    for (const action of ["pause", "resume"] as const) {
      const initialStatus = action === "pause" ? "SENDING" : "PAUSED";
      const fixture = await createFixture(1, "SENDING");
      if (initialStatus === "PAUSED")
        await prisma.campaign.update({
          where: { id: fixture.campaign.id },
          data: { status: initialStatus },
        });

      await Promise.allSettled([
        transitionCampaign(fixture.campaign.id, action, testActor()),
        transitionCampaign(fixture.campaign.id, "cancel", testActor()),
      ]);
      expect(
        await prisma.campaign.findUniqueOrThrow({ where: { id: fixture.campaign.id } })
      ).toMatchObject({ status: "CANCELLED" });
    }
  });

  it("returns stable not-found errors across campaign commands", async () => {
    const id = randomUUID();
    await expect(previewCampaign(id)).rejects.toMatchObject({ code: "CAMPAIGN_NOT_FOUND" });
    await expect(markCampaignReady(id, testActor())).rejects.toMatchObject({
      code: "CAMPAIGN_NOT_FOUND",
    });
    await expect(queueCampaignSnapshot(id, testActor(), 1)).rejects.toMatchObject({
      code: "CAMPAIGN_NOT_FOUND",
    });
    await expect(transitionCampaign(id, "cancel", testActor())).rejects.toMatchObject({
      code: "CAMPAIGN_NOT_FOUND",
    });
    await expect(updateCampaign(id, { name: "Missing" }, 1, testActor())).rejects.toMatchObject({
      code: "CAMPAIGN_NOT_FOUND",
    });
  });

  it("allows only one worker to claim a due durable job", async () => {
    const job = await prisma.job.create({
      data: {
        type: "CLEANUP_EXPIRED_DATA",
        uniqueKey: `claim/${randomUUID()}`,
        payload: {},
        runAt: new Date(0),
      },
    });
    const claims = await Promise.all([claimDueJob("worker-a", 120), claimDueJob("worker-b", 120)]);
    expect(claims.filter((item) => item?.id === job.id)).toHaveLength(1);
    await prisma.job.update({
      where: { id: job.id },
      data: { status: "RUNNING", lockExpiresAt: new Date(Date.now() - 1_000) },
    });
    expect((await claimDueJob("worker-after-crash", 120))?.id).toBe(job.id);
  });

  it("prevents a stale worker from completing or failing a reclaimed job", async () => {
    const job = await prisma.job.create({
      data: {
        type: "CLEANUP_EXPIRED_DATA",
        uniqueKey: `lease-owner/${randomUUID()}`,
        payload: {},
        status: "RUNNING",
        attempts: 2,
        lockedAt: new Date(),
        lockedBy: "current-worker",
        lockExpiresAt: new Date(Date.now() + 60_000),
      },
    });

    await expect(completeClaimedJob(job.id, "stale-worker")).resolves.toBe(false);
    await expect(failClaimedJob(job, "stale-worker", "stale failure")).resolves.toBe(false);
    expect(await prisma.job.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
      status: "RUNNING",
      lockedBy: "current-worker",
      lastError: null,
    });
    await expect(completeClaimedJob(job.id, "current-worker")).resolves.toBe(true);
    expect(await prisma.job.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
      status: "COMPLETED",
      lockedBy: null,
    });
  });

  it("keeps the strictest suppression under concurrent webhook-style writes", async () => {
    const email = `suppression-race-${randomUUID()}@example.com`;
    await Promise.all([
      inTransaction((tx) =>
        upsertSuppression(tx, { email, reason: "COMPLAINT", source: "RESEND" })
      ),
      inTransaction((tx) => upsertSuppression(tx, { email, reason: "MANUAL", source: "ADMIN" })),
    ]);
    expect(
      await prisma.suppression.findUniqueOrThrow({ where: { emailNormalized: email } })
    ).toMatchObject({
      reason: "COMPLAINT",
      source: "RESEND",
      isActive: true,
    });
  });

  it("keeps a durable wake-up without provider calls while delivery is disabled", async () => {
    const fixture = await createFixture(1);
    const provider = new FakeEmailProvider();
    setEmailProviderForTest(provider);

    await dispatchCampaign({ campaignId: fixture.campaign.id });

    expect(provider.outbound).toHaveLength(0);
    const hold = await prisma.job.findFirstOrThrow({
      where: {
        type: "DISPATCH_CAMPAIGN",
        uniqueKey: { startsWith: `DISPATCH_CAMPAIGN/${fixture.campaign.id}/disabled-` },
      },
    });
    expect(hold).toMatchObject({ status: "PENDING", payload: { campaignId: fixture.campaign.id } });
    expect(hold.runAt.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000);
  });

  it("treats missing, terminal, and unknown reserved batches as safe delivery no-ops", async () => {
    const provider = new FakeEmailProvider();
    setEmailProviderForTest(provider);
    await executeReservedBatch(randomUUID(), randomUUID());
    await dispatchCampaign({ campaignId: randomUUID() });

    const terminal = await createFixture(1);
    await prisma.campaign.update({
      where: { id: terminal.campaign.id },
      data: { status: "CANCELLED" },
    });
    await dispatchCampaign({ campaignId: terminal.campaign.id });
    await executeReservedBatch(terminal.campaign.id, randomUUID());
    expect(provider.outbound).toHaveLength(0);
  });

  it("enforces pause, recovery, window, sandbox, and quota gates at dispatch", async () => {
    const mutableConfig = config as {
      deliveryMode: "disabled" | "sandbox" | "live";
      testAllowlist: string[];
    };
    const originalMode = mutableConfig.deliveryMode;
    const originalAllowlist = mutableConfig.testAllowlist;
    mutableConfig.deliveryMode = "sandbox";
    mutableConfig.testAllowlist = ["admin@homixny.com"];
    const provider = new FakeEmailProvider();
    setEmailProviderForTest(provider);
    try {
      const paused = await createFixture(1);
      await prisma.systemSetting.upsert({
        where: { key: "GLOBAL_SEND_PAUSED" },
        create: { key: "GLOBAL_SEND_PAUSED", value: true },
        update: { value: true },
      });
      await prisma.systemSetting.upsert({
        where: { key: "RECOVERY_GUARD" },
        create: { key: "RECOVERY_GUARD", value: { required: false } },
        update: { value: { required: false } },
      });
      await dispatchCampaign({ campaignId: paused.campaign.id });
      expect(
        await prisma.job.count({
          where: { uniqueKey: { startsWith: `DISPATCH_CAMPAIGN/${paused.campaign.id}/paused-` } },
        })
      ).toBe(1);

      const recovery = await createFixture(1);
      await prisma.systemSetting.update({
        where: { key: "GLOBAL_SEND_PAUSED" },
        data: { value: false },
      });
      await prisma.systemSetting.update({
        where: { key: "RECOVERY_GUARD" },
        data: { value: { required: true } },
      });
      await dispatchCampaign({ campaignId: recovery.campaign.id });
      expect(
        await prisma.job.count({
          where: { uniqueKey: { startsWith: `DISPATCH_CAMPAIGN/${recovery.campaign.id}/paused-` } },
        })
      ).toBe(1);

      await prisma.systemSetting.update({
        where: { key: "RECOVERY_GUARD" },
        data: { value: { required: false } },
      });
      const outsideWindow = await createFixture(1);
      await prisma.senderProfile.update({
        where: { id: outsideWindow.sender.id },
        data: { allowedWeekdays: [(new Date().getUTCDay() + 1) % 7] },
      });
      await dispatchCampaign({ campaignId: outsideWindow.campaign.id });
      expect(
        await prisma.job.count({
          where: {
            uniqueKey: { startsWith: `DISPATCH_CAMPAIGN/${outsideWindow.campaign.id}/window-` },
          },
        })
      ).toBe(1);

      const denied = await createFixture(1);
      await dispatchCampaign({ campaignId: denied.campaign.id });
      expect(
        await prisma.campaignRecipient.findUniqueOrThrow({
          where: { id: denied.recipients[0]!.id },
        })
      ).toMatchObject({ sendState: "PERMANENT_FAILED", lastErrorCode: "sandbox_recipient_denied" });
      expect(
        await prisma.campaign.findUniqueOrThrow({ where: { id: denied.campaign.id } })
      ).toMatchObject({
        status: "COMPLETED",
        completedAt: expect.any(Date),
      });

      const quota = await createFixture(1);
      await prisma.campaignRecipient.update({
        where: { id: quota.recipients[0]!.id },
        data: { email: "admin@homixny.com", emailNormalized: "admin@homixny.com" },
      });
      await prisma.senderDailyUsage.create({
        data: {
          senderProfileId: quota.sender.id,
          localDate: localDate(new Date(), quota.sender.timezone),
          timezone: quota.sender.timezone,
          acceptedCount: quota.sender.dailyLimit!,
        },
      });
      await dispatchCampaign({ campaignId: quota.campaign.id });
      expect(
        await prisma.job.count({
          where: { uniqueKey: { startsWith: `DISPATCH_CAMPAIGN/${quota.campaign.id}/quota-` } },
        })
      ).toBe(1);
      expect(provider.outbound).toHaveLength(0);
    } finally {
      mutableConfig.deliveryMode = originalMode;
      mutableConfig.testAllowlist = originalAllowlist;
      await prisma.systemSetting.update({
        where: { key: "GLOBAL_SEND_PAUSED" },
        data: { value: true },
      });
      await prisma.systemSetting.update({
        where: { key: "RECOVERY_GUARD" },
        data: { value: { required: true } },
      });
    }
  });

  it("continues reserving after 100 accepted emails when the daily quota is removed", async () => {
    const fixture = await createFixture(2);
    const sender = await prisma.senderProfile.update({
      where: { id: fixture.sender.id },
      data: { dailyLimit: null, batchSize: 1, minBatchIntervalSeconds: 60 },
    });
    const usageDate = localDate(new Date(), sender.timezone);
    await prisma.senderDailyUsage.create({
      data: {
        senderProfileId: sender.id,
        localDate: usageDate,
        timezone: sender.timezone,
        acceptedCount: 1_000,
      },
    });

    const reservations = await Promise.all(
      Array.from({ length: 2 }, () =>
        reserveCampaignRecipients({
          campaignId: fixture.campaign.id,
          senderProfileId: sender.id,
          localDate: usageDate,
          timezone: sender.timezone,
          effectiveLimit: sender.dailyLimit,
          requested: sender.batchSize,
        })
      )
    );

    expect(reservations.map((reservation) => reservation?.reserved)).toEqual([1, 1]);
    const ids = reservations.flatMap((reservation) =>
      (reservation?.recipients ?? []).map((recipient) => recipient.id)
    );
    expect(new Set(ids).size).toBe(2);
    await expect(
      prisma.senderDailyUsage.findUniqueOrThrow({
        where: { senderProfileId_localDate: { senderProfileId: sender.id, localDate: usageDate } },
      })
    ).resolves.toMatchObject({ acceptedCount: 1_000, reservedCount: 2, releasedCount: 0 });
  });

  it("serializes concurrent quota reservations without duplicate recipients", async () => {
    const fixture = await createFixture(20);
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        reserveCampaignRecipients({
          campaignId: fixture.campaign.id,
          senderProfileId: fixture.sender.id,
          localDate: localDate(new Date(), fixture.sender.timezone),
          timezone: fixture.sender.timezone,
          effectiveLimit: 5,
          requested: 5,
        })
      )
    );
    expect(results.reduce((total, item) => total + (item?.reserved ?? 0), 0)).toBe(5);
    const sending = await prisma.campaignRecipient.findMany({
      where: { campaignId: fixture.campaign.id, sendState: "SENDING" },
    });
    expect(new Set(sending.map((item) => item.id)).size).toBe(5);
    const usage = await prisma.senderDailyUsage.findUniqueOrThrow({
      where: {
        senderProfileId_localDate: {
          senderProfileId: fixture.sender.id,
          localDate: localDate(new Date(), fixture.sender.timezone),
        },
      },
    });
    expect(usage.reservedCount + usage.acceptedCount).toBeLessThanOrEqual(5);
  });

  it("double-checks suppression after reservation and before provider submission", async () => {
    const fixture = await createFixture(1);
    const claimed = await reserveAll(fixture);
    await prisma.suppression.create({
      data: {
        email: fixture.recipients[0]!.email,
        emailNormalized: fixture.recipients[0]!.emailNormalized,
        reason: "UNSUBSCRIBE",
        source: "USER",
      },
    });
    const provider = new FakeEmailProvider();
    setEmailProviderForTest(provider);
    await executeReservedBatch(fixture.campaign.id, claimed.batchId);
    expect(provider.outbound).toHaveLength(0);
    expect(
      (
        await prisma.campaignRecipient.findUniqueOrThrow({
          where: { id: fixture.recipients[0]!.id },
        })
      ).sendState
    ).toBe("SUPPRESSED");
    const usage = await prisma.senderDailyUsage.findUniqueOrThrow({
      where: {
        senderProfileId_localDate: {
          senderProfileId: fixture.sender.id,
          localDate: localDate(new Date(), fixture.sender.timezone),
        },
      },
    });
    expect(usage).toMatchObject({ reservedCount: 0, acceptedCount: 0, releasedCount: 1 });
  });

  it("pauses delivery and suspends the sender at configured complaint thresholds", async () => {
    const fixture = await createFixture(100, "SENDING");
    await prisma.campaignRecipient.updateMany({
      where: { campaignId: fixture.campaign.id },
      data: { sendState: "ACCEPTED", acceptedAt: new Date() },
    });
    await prisma.campaignRecipient.update({
      where: { id: fixture.recipients[0]!.id },
      data: { deliveryState: "COMPLAINED", complainedAt: new Date() },
    });
    const stats = await recomputeCampaignStats(fixture.campaign.id);
    expect(stats.complaintRate).toBe(0.01);
    expect(
      (await prisma.campaign.findUniqueOrThrow({ where: { id: fixture.campaign.id } })).status
    ).toBe("PAUSED");
    expect(
      (await prisma.senderProfile.findUniqueOrThrow({ where: { id: fixture.sender.id } }))
        .verificationStatus
    ).toBe("SUSPENDED");
    expect(
      await prisma.systemSetting.findUniqueOrThrow({ where: { key: "DELIVERABILITY_ALERT" } })
    ).toMatchObject({ value: { actionRequired: true, campaignId: fixture.campaign.id } });
  });

  it("rolls back the snapshot status and recipients when the audience is empty", async () => {
    const fixture = await createFixture(0);
    const broker = await prisma.agent.create({
      data: {
        firstName: "Snapshot",
        lastName: "Broker",
        displayName: `Snapshot Broker ${randomUUID()}`,
        email: `${randomUUID()}@example.com`,
        emailNormalized: `${randomUUID()}@example.net`,
      },
    });
    const listing = await prisma.listing.create({
      data: {
        internalName: `Snapshot ${randomUUID()}`,
        title: "Snapshot rollback listing",
        slug: `snapshot-${randomUUID()}`,
        transactionType: "FOR_SALE",
        propertyType: "OFFICE",
        addressLine1: "1 Transaction Way",
        city: "Huntington",
        stateCode: "NY",
        postalCode: "11743",
        askingPrice: 1,
        listingUrl: "https://homixny.com/listing",
        agentId: broker.id,
        createdByUserId: actorId,
        updatedByUserId: actorId,
        assets: {
          create: {
            kind: "HERO",
            blobName: `integration/${randomUUID()}.jpg`,
            publicUrl: "https://assets.example.com/hero.jpg",
            mimeType: "image/jpeg",
            byteSize: 1,
            isEmailSafe: true,
          },
        },
      },
    });
    await prisma.campaign.update({
      where: { id: fixture.campaign.id },
      data: {
        status: "READY",
        listingId: listing.id,
        audienceFilter: { includeContactIds: [randomUUID()] },
      },
    });
    const actor = {
      userId: actorId,
      requestId: randomUUID(),
      maskedIp: "127.0.0.x",
      userAgent: "vitest",
    };
    await expect(
      snapshotCampaign(fixture.campaign.id, actor, fixture.campaign.version + 1)
    ).rejects.toMatchObject({ code: "CAMPAIGN_VERSION_CONFLICT" });
    await expect(
      snapshotCampaign(fixture.campaign.id, actor, fixture.campaign.version)
    ).rejects.toMatchObject({ code: "AUDIENCE_EMPTY" });
    expect(
      (await prisma.campaign.findUniqueOrThrow({ where: { id: fixture.campaign.id } })).status
    ).toBe("READY");
    expect(
      await prisma.campaignRecipient.count({ where: { campaignId: fixture.campaign.id } })
    ).toBe(0);
    expect(
      await prisma.job.count({
        where: { uniqueKey: `DISPATCH_CAMPAIGN/${fixture.campaign.id}/default` },
      })
    ).toBe(0);
  });

  it("allows only one concurrent campaign edit for the same optimistic version", async () => {
    const fixture = await createFixture(0);
    await prisma.campaign.update({
      where: { id: fixture.campaign.id },
      data: { status: "DRAFT" },
    });
    const actor = {
      userId: actorId,
      requestId: randomUUID(),
      maskedIp: "127.0.0.x",
      userAgent: "vitest",
    };
    const results = await Promise.allSettled([
      updateCampaign(fixture.campaign.id, { name: "First concurrent edit" }, 1, actor),
      updateCampaign(fixture.campaign.id, { name: "Second concurrent edit" }, 1, actor),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({
      status: "rejected",
      reason: { code: "CAMPAIGN_VERSION_CONFLICT", status: 409 },
    });
    expect(
      (await prisma.campaign.findUniqueOrThrow({ where: { id: fixture.campaign.id } })).version
    ).toBe(2);
  });

  it("commits accepted recipients, attempts, and quota atomically", async () => {
    const fixture = await createFixture(2);
    const claimed = await reserveAll(fixture);
    const provider = new FakeEmailProvider();
    setEmailProviderForTest(provider);
    await executeReservedBatch(fixture.campaign.id, claimed.batchId);
    expect(
      await prisma.campaignRecipient.count({
        where: { campaignId: fixture.campaign.id, sendState: "ACCEPTED" },
      })
    ).toBe(2);
    expect(
      await prisma.sendAttempt.count({
        where: { sendBatchId: claimed.batchId, outcome: "ACCEPTED" },
      })
    ).toBe(1);
    const batch = await prisma.sendBatch.findUniqueOrThrow({ where: { id: claimed.batchId } });
    expect(provider.outbound[0]?.idempotencyKey).toBe(batch.idempotencyKey);
    const usage = await prisma.senderDailyUsage.findUniqueOrThrow({
      where: {
        senderProfileId_localDate: {
          senderProfileId: fixture.sender.id,
          localDate: localDate(new Date(), fixture.sender.timezone),
        },
      },
    });
    expect(usage).toMatchObject({ reservedCount: 0, acceptedCount: 2 });
  });

  it("preserves retry history but marks coverage unknown after domain configuration changes", async () => {
    class TrackedProvider extends FakeEmailProvider {
      enabled = true;
      calls = 0;
      async getDomainTracking(domain: string) {
        this.calls++;
        return {
          providerDomainId: "test-domain",
          domain,
          openTrackingEnabled: false,
          clickTrackingEnabled: this.enabled,
          trackingDomain: `links.${domain}`,
          trackingVerified: true,
        };
      }
    }
    const provider = new TrackedProvider();
    setEmailProviderForTest(provider);
    await prisma.providerDomainTracking.deleteMany({ where: { domain: "example.com" } });
    const first = await createFixture(1);
    const claimed = await reserveAll(first);
    provider.mode = "temporary";
    await executeReservedBatch(first.campaign.id, claimed.batchId);
    const frozen = (await prisma.sendBatch.findUniqueOrThrow({ where: { id: claimed.batchId } }))
      .trackingSnapshot;
    expect(frozen).toMatchObject({ clickTrackingEnabled: true, openTrackingEnabled: false });
    provider.enabled = false;
    await observeDomainTracking(first.sender.provider, "example.com", true);
    provider.mode = "accepted";
    await executeReservedBatch(first.campaign.id, claimed.batchId);
    const accepted = await prisma.campaignRecipient.findUniqueOrThrow({
      where: { id: first.recipients[0]!.id },
    });
    expect(accepted).toMatchObject({ clickTrackingEnabled: null, openTrackingEnabled: null });
    expect(
      (await prisma.sendBatch.findUniqueOrThrow({ where: { id: claimed.batchId } }))
        .trackingSnapshot
    ).toEqual(frozen);
    expect(
      await prisma.sendBatch.findUniqueOrThrow({ where: { id: claimed.batchId } })
    ).toMatchObject({ trackingCoverageUncertain: true });
    const second = await createFixture(1);
    const next = await reserveAll(second);
    await executeReservedBatch(second.campaign.id, next.batchId);
    expect(
      await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: second.recipients[0]!.id } })
    ).toMatchObject({ clickTrackingEnabled: false, openTrackingEnabled: false });
    expect(provider.calls).toBe(3);
  });

  it.each([true, false])(
    "retains known retry coverage when click tracking remains %s",
    async (enabled) => {
      class StableTrackingProvider extends FakeEmailProvider {
        calls = 0;
        async getDomainTracking(domain: string) {
          this.calls++;
          return {
            providerDomainId: "stable-domain",
            domain,
            openTrackingEnabled: false,
            clickTrackingEnabled: enabled,
            trackingDomain: `links.${domain}`,
            trackingVerified: true,
          };
        }
      }
      const provider = new StableTrackingProvider();
      setEmailProviderForTest(provider);
      await prisma.providerDomainTracking.deleteMany({ where: { domain: "example.com" } });
      const fixture = await createFixture(1);
      const claimed = await reserveAll(fixture);
      provider.mode = "temporary";
      await executeReservedBatch(fixture.campaign.id, claimed.batchId);
      const frozen = (await prisma.sendBatch.findUniqueOrThrow({ where: { id: claimed.batchId } }))
        .trackingSnapshot;
      provider.mode = "accepted";
      await executeReservedBatch(fixture.campaign.id, claimed.batchId);
      expect(
        await prisma.campaignRecipient.findUniqueOrThrow({
          where: { id: fixture.recipients[0]!.id },
        })
      ).toMatchObject({ clickTrackingEnabled: enabled, openTrackingEnabled: false });
      expect(
        await prisma.sendBatch.findUniqueOrThrow({ where: { id: claimed.batchId } })
      ).toMatchObject({ trackingSnapshot: frozen, trackingCoverageUncertain: false });
      expect(provider.calls).toBe(2);
    }
  );

  it("keeps retry coverage unknown after an unavailable observation even if settings recover", async () => {
    class RecoveringTrackingProvider extends FakeEmailProvider {
      unavailable = false;
      async getDomainTracking(domain: string) {
        if (this.unavailable) throw new Error("temporary observation failure");
        return {
          providerDomainId: "recovering-domain",
          domain,
          openTrackingEnabled: false,
          clickTrackingEnabled: true,
          trackingDomain: `links.${domain}`,
          trackingVerified: true,
        };
      }
    }
    const provider = new RecoveringTrackingProvider();
    setEmailProviderForTest(provider);
    await prisma.providerDomainTracking.deleteMany({ where: { domain: "example.com" } });
    const fixture = await createFixture(1);
    const claimed = await reserveAll(fixture);
    provider.mode = "temporary";
    await executeReservedBatch(fixture.campaign.id, claimed.batchId);
    const frozen = (await prisma.sendBatch.findUniqueOrThrow({ where: { id: claimed.batchId } }))
      .trackingSnapshot;
    provider.unavailable = true;
    await executeReservedBatch(fixture.campaign.id, claimed.batchId);
    provider.unavailable = false;
    await observeDomainTracking(fixture.sender.provider, "example.com", true);
    provider.mode = "accepted";
    await executeReservedBatch(fixture.campaign.id, claimed.batchId);
    expect(
      await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: fixture.recipients[0]!.id } })
    ).toMatchObject({ clickTrackingEnabled: null, openTrackingEnabled: null });
    expect(
      await prisma.sendBatch.findUniqueOrThrow({ where: { id: claimed.batchId } })
    ).toMatchObject({ trackingSnapshot: frozen, trackingCoverageUncertain: true });
  });

  it("keeps historical acceptance and partial click denominators in the persisted report", async () => {
    const f = await createFixture(5);
    const at = new Date("2026-09-22T13:00:00Z");
    await prisma.campaignRecipient.updateMany({
      where: { campaignId: f.campaign.id },
      data: { sendState: "ACCEPTED", acceptedAt: at },
    });
    await prisma.campaignRecipient.update({
      where: { id: f.recipients[0]!.id },
      data: { clickTrackingEnabled: true, deliveredAt: at, listingClickedAt: at },
    });
    await prisma.campaignRecipient.update({
      where: { id: f.recipients[1]!.id },
      data: { clickTrackingEnabled: true, listingClickedAt: at },
    });
    await prisma.campaignRecipient.update({
      where: { id: f.recipients[2]!.id },
      data: { clickTrackingEnabled: false, deliveredAt: at },
    });
    await prisma.campaignRecipient.update({
      where: { id: f.recipients[3]!.id },
      data: { sendState: "PERMANENT_FAILED", deliveredAt: at },
    });
    await prisma.campaignRecipient.update({
      where: { id: f.recipients[4]!.id },
      data: {
        deliveredAt: at,
        bouncedAt: at,
        bounceType: "Transient",
        deliveryState: "COMPLAINED",
        complainedAt: at,
      },
    });
    const result = await recomputeCampaignStats(f.campaign.id);
    expect(result.reporting.delivery).toMatchObject({
      targetCount: 5,
      acceptedCount: 5,
      deliveredCount: 2,
      pendingCount: 1,
      undeliveredCount: 2,
      bounce: { transientCount: 1 },
    });
    expect(result.reporting.clicks).toMatchObject({
      availability: "partial",
      count: 2,
      rate: 1,
      coverageSentCount: 2,
      coverageDeliveredCount: 1,
      untrackedSentCount: 1,
      unknownSentCount: 2,
    });
    expect(
      (await prisma.campaign.findUniqueOrThrow({ where: { id: f.campaign.id } })).reportingSummary
    ).toEqual(result.reporting);
  });

  it("persists partial provider acceptance and releases only rejected quota", async () => {
    const fixture = await createFixture(2);
    const claimed = await reserveAll(fixture);
    const provider = new FakeEmailProvider();
    provider.mode = "partial";
    setEmailProviderForTest(provider);

    await executeReservedBatch(fixture.campaign.id, claimed.batchId);

    expect(
      await prisma.campaignRecipient.count({
        where: { campaignId: fixture.campaign.id, sendState: "ACCEPTED" },
      })
    ).toBe(1);
    expect(
      await prisma.campaignRecipient.count({
        where: { campaignId: fixture.campaign.id, sendState: "PERMANENT_FAILED" },
      })
    ).toBe(1);
    expect(
      await prisma.sendBatch.findUniqueOrThrow({ where: { id: claimed.batchId } })
    ).toMatchObject({ status: "PARTIAL", acceptedCount: 1, failedCount: 1 });
    expect(
      await prisma.sendAttempt.findFirstOrThrow({ where: { sendBatchId: claimed.batchId } })
    ).toMatchObject({ outcome: "PARTIAL" });
    const usage = await prisma.senderDailyUsage.findUniqueOrThrow({
      where: {
        senderProfileId_localDate: {
          senderProfileId: fixture.sender.id,
          localDate: localDate(new Date(), fixture.sender.timezone),
        },
      },
    });
    expect(usage).toMatchObject({ reservedCount: 0, acceptedCount: 1, releasedCount: 1 });
  });

  it("treats a missing provider item as a permanent per-recipient failure", async () => {
    class TruncatedProvider extends FakeEmailProvider {
      override async sendBatch(
        messages: ProviderMessage[],
        options: { idempotencyKey: string }
      ): Promise<ProviderBatchResult> {
        const result = await super.sendBatch(messages, options);
        return { ...result, items: result.items.slice(0, 1) };
      }
    }

    const fixture = await createFixture(2);
    const claimed = await reserveAll(fixture);
    setEmailProviderForTest(new TruncatedProvider());

    await executeReservedBatch(fixture.campaign.id, claimed.batchId);

    const failed = await prisma.campaignRecipient.findFirstOrThrow({
      where: { campaignId: fixture.campaign.id, sendState: "PERMANENT_FAILED" },
    });
    expect(failed).toMatchObject({
      lastErrorCode: "missing_provider_result",
      lastErrorMessage: "Provider returned no result",
    });
    expect(
      await prisma.sendBatch.findUniqueOrThrow({ where: { id: claimed.batchId } })
    ).toMatchObject({ status: "PARTIAL", acceptedCount: 1, failedCount: 1 });
  });

  it("retries a temporary failure with the identical batch idempotency key", async () => {
    const fixture = await createFixture(1);
    const claimed = await reserveAll(fixture);
    const provider = new FakeEmailProvider();
    provider.mode = "temporary";
    setEmailProviderForTest(provider);
    await executeReservedBatch(fixture.campaign.id, claimed.batchId);
    expect(
      (await prisma.sendBatch.findUniqueOrThrow({ where: { id: claimed.batchId } })).status
    ).toBe("TEMPORARY_FAILED");
    provider.mode = "accepted";
    await executeReservedBatch(fixture.campaign.id, claimed.batchId);
    expect(provider.outbound.map((item) => item.idempotencyKey)).toEqual([
      provider.outbound[0]!.idempotencyKey,
      provider.outbound[0]!.idempotencyKey,
    ]);
    expect(
      (
        await prisma.campaignRecipient.findUniqueOrThrow({
          where: { id: fixture.recipients[0]!.id },
        })
      ).sendState
    ).toBe("ACCEPTED");
  });

  it("holds an uncertain provider outcome for manual review and never blindly retries", async () => {
    const fixture = await createFixture(1);
    const claimed = await reserveAll(fixture);
    const provider = new FakeEmailProvider();
    provider.mode = "uncertain";
    setEmailProviderForTest(provider);
    await executeReservedBatch(fixture.campaign.id, claimed.batchId);
    expect(
      (await prisma.sendBatch.findUniqueOrThrow({ where: { id: claimed.batchId } })).status
    ).toBe("MANUAL_REVIEW");
    expect(
      (
        await prisma.campaignRecipient.findUniqueOrThrow({
          where: { id: fixture.recipients[0]!.id },
        })
      ).sendState
    ).toBe("MANUAL_REVIEW");
    await executeReservedBatch(fixture.campaign.id, claimed.batchId);
    expect(provider.outbound).toHaveLength(1);
    await resolveManualReview(
      claimed.batchId,
      {
        action: "ATTACH_PROVIDER_ID",
        reason: "Confirmed the accepted provider message in the integration fixture",
        recipientId: fixture.recipients[0]!.id,
        providerEmailId: `confirmed-${randomUUID()}`,
      },
      testActor()
    );
    expect(
      await prisma.campaignRecipient.findUniqueOrThrow({
        where: { id: fixture.recipients[0]!.id },
      })
    ).toMatchObject({ sendState: "ACCEPTED", resendEmailId: expect.stringMatching(/^confirmed-/) });
    expect(
      await prisma.senderDailyUsage.findUniqueOrThrow({
        where: {
          senderProfileId_localDate: {
            senderProfileId: fixture.sender.id,
            localDate: localDate(new Date(), fixture.sender.timezone),
          },
        },
      })
    ).toMatchObject({ reservedCount: 0, acceptedCount: 1 });
    await expect(
      resolveManualReview(
        claimed.batchId,
        { action: "KEEP_IN_REVIEW", reason: "Duplicate operator action must be rejected" },
        testActor()
      )
    ).rejects.toMatchObject({ code: "MANUAL_REVIEW_ALREADY_RESOLVED", status: 409 });
  });

  it("reduces duplicate and out-of-order webhook events without state regression", async () => {
    const fixture = await createFixture(1);
    const recipient = await prisma.campaignRecipient.update({
      where: { id: fixture.recipients[0]!.id },
      data: { sendState: "ACCEPTED", resendEmailId: `fake-${randomUUID()}` },
    });
    const opened = await prisma.emailEvent.create({
      data: {
        webhookId: `opened-${randomUUID()}`,
        eventType: "email.opened",
        providerEmailId: recipient.resendEmailId,
        eventCreatedAt: new Date("2026-08-21T15:00:00Z"),
        campaignRecipientId: recipient.id,
        payload: {},
      },
    });
    const delivered = await prisma.emailEvent.create({
      data: {
        webhookId: `delivered-${randomUUID()}`,
        eventType: "email.delivered",
        providerEmailId: recipient.resendEmailId,
        eventCreatedAt: new Date("2026-08-21T14:00:00Z"),
        campaignRecipientId: recipient.id,
        payload: {},
      },
    });
    await processWebhookEvent(opened.id);
    await processWebhookEvent(delivered.id);
    await processWebhookEvent(opened.id);
    const reduced = await prisma.campaignRecipient.findUniqueOrThrow({
      where: { id: recipient.id },
    });
    expect(reduced.deliveryState).toBe("DELIVERED");
    expect(reduced.openedAt?.toISOString()).toBe("2026-08-21T15:00:00.000Z");
    expect(reduced.lastProviderEventAt?.toISOString()).toBe("2026-08-21T15:00:00.000Z");

    const complaint = await prisma.emailEvent.create({
      data: {
        webhookId: `complaint-${randomUUID()}`,
        eventType: "email.complained",
        providerEmailId: recipient.resendEmailId,
        eventCreatedAt: new Date("2026-08-21T13:00:00Z"),
        campaignRecipientId: recipient.id,
        payload: {},
      },
    });
    const deliveredAfterComplaint = await prisma.emailEvent.create({
      data: {
        webhookId: `delivered-after-complaint-${randomUUID()}`,
        eventType: "email.delivered",
        providerEmailId: recipient.resendEmailId,
        eventCreatedAt: new Date("2026-08-21T16:00:00Z"),
        campaignRecipientId: recipient.id,
        payload: {},
      },
    });
    await Promise.all([
      processWebhookEvent(complaint.id),
      processWebhookEvent(deliveredAfterComplaint.id),
    ]);
    const repeatedComplaint = await prisma.emailEvent.create({
      data: {
        webhookId: `complaint-repeat-${randomUUID()}`,
        eventType: "email.complained",
        providerEmailId: recipient.resendEmailId,
        eventCreatedAt: new Date("2026-08-21T17:00:00Z"),
        campaignRecipientId: recipient.id,
        payload: {},
      },
    });
    await processWebhookEvent(repeatedComplaint.id);
    expect(
      (await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: recipient.id } }))
        .deliveryState
    ).toBe("COMPLAINED");
    expect(
      (
        await prisma.suppression.findUniqueOrThrow({
          where: { emailNormalized: recipient.emailNormalized },
        })
      ).reason
    ).toBe("COMPLAINT");
  });

  it("creates durable suppressions for hard bounces and provider suppressions", async () => {
    for (const eventType of ["email.bounced", "email.suppressed"] as const) {
      const fixture = await createFixture(1);
      const recipient = await prisma.campaignRecipient.update({
        where: { id: fixture.recipients[0]!.id },
        data: { sendState: "ACCEPTED", resendEmailId: `fake-${randomUUID()}` },
      });
      const event = await prisma.emailEvent.create({
        data: {
          webhookId: `${eventType}-${randomUUID()}`,
          eventType,
          providerEmailId: recipient.resendEmailId,
          eventCreatedAt: new Date(),
          campaignRecipientId: recipient.id,
          payload: eventType === "email.bounced" ? { data: { bounce: { type: "Permanent" } } } : {},
        },
      });

      await processWebhookEvent(event.id);

      const repeated = await prisma.emailEvent.create({
        data: {
          webhookId: `${eventType}-repeat-${randomUUID()}`,
          eventType,
          providerEmailId: recipient.resendEmailId,
          eventCreatedAt: new Date(Date.now() + 60_000),
          campaignRecipientId: recipient.id,
          payload: eventType === "email.bounced" ? { data: { bounce: { type: "Permanent" } } } : {},
        },
      });
      await processWebhookEvent(repeated.id);

      const expected =
        eventType === "email.bounced"
          ? { deliveryState: "BOUNCED", reason: "HARD_BOUNCE" }
          : { deliveryState: "PROVIDER_SUPPRESSED", reason: "PROVIDER_SUPPRESSED" };
      expect(
        await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: recipient.id } })
      ).toMatchObject({ deliveryState: expected.deliveryState });
      expect(
        await prisma.suppression.findUniqueOrThrow({
          where: { emailNormalized: recipient.emailNormalized },
        })
      ).toMatchObject({ reason: expected.reason, source: "RESEND", isActive: true });
    }
  });

  it("retains and reduces sent, delayed, clicked, failed, unknown, and orphan events", async () => {
    const fixture = await createFixture(1);
    const recipient = await prisma.campaignRecipient.update({
      where: { id: fixture.recipients[0]!.id },
      data: { sendState: "ACCEPTED", resendEmailId: `fake-${randomUUID()}` },
    });
    for (const eventType of [
      "email.sent",
      "email.delivery_delayed",
      "email.clicked",
      "email.failed",
      "future.unknown",
    ]) {
      const event = await prisma.emailEvent.create({
        data: {
          webhookId: `${eventType}-${randomUUID()}`,
          eventType,
          providerEmailId: recipient.resendEmailId,
          eventCreatedAt: new Date(),
          campaignRecipientId: recipient.id,
          payload: {},
        },
      });
      await processWebhookEvent(event.id);
      expect(await prisma.emailEvent.findUniqueOrThrow({ where: { id: event.id } })).toMatchObject({
        processedAt: expect.any(Date),
        processingError: null,
      });
    }
    for (const eventType of ["email.opened", "email.clicked"] as const) {
      const repeated = await prisma.emailEvent.create({
        data: {
          webhookId: `${eventType}-repeat-${randomUUID()}`,
          eventType,
          providerEmailId: recipient.resendEmailId,
          eventCreatedAt: new Date(Date.now() + 60_000),
          campaignRecipientId: recipient.id,
          payload: {},
        },
      });
      await processWebhookEvent(repeated.id);
    }
    expect(
      await prisma.campaignRecipient.findUniqueOrThrow({ where: { id: recipient.id } })
    ).toMatchObject({
      sendState: "PERMANENT_FAILED",
      clickedAt: expect.any(Date),
      lastErrorCode: "provider_failed",
    });

    const orphan = await prisma.emailEvent.create({
      data: {
        webhookId: `orphan-${randomUUID()}`,
        eventType: "email.delivered",
        providerEmailId: `missing-${randomUUID()}`,
        eventCreatedAt: new Date(),
        payload: {},
      },
    });
    await processWebhookEvent(orphan.id);
    expect(await prisma.emailEvent.findUniqueOrThrow({ where: { id: orphan.id } })).toMatchObject({
      processedAt: null,
      processingError: "orphan: no campaign recipient matched",
      reconciliationStatus: "RETRY_PENDING",
      reconciliationAttempts: 1,
      nextReconcileAt: expect.any(Date),
    });

    const testSendEvent = await prisma.emailEvent.create({
      data: {
        webhookId: `test-send-${randomUUID()}`,
        eventType: "email.delivered",
        providerEmailId: `test-send-${randomUUID()}`,
        eventCreatedAt: new Date(),
        payload: { data: { tags: { campaign_id: fixture.campaign.id, test: "true" } } },
      },
    });
    await processWebhookEvent(testSendEvent.id);
    expect(
      await prisma.emailEvent.findUniqueOrThrow({ where: { id: testSendEvent.id } })
    ).toMatchObject({
      processedAt: expect.any(Date),
      processingError: null,
      reconciliationStatus: "PROCESSED",
      reconciliationAttempts: 0,
      nextReconcileAt: null,
    });
  });

  it("ingests a signed webhook once and deduplicates replay", async () => {
    const fixture = await createFixture(1);
    const recipient = await prisma.campaignRecipient.update({
      where: { id: fixture.recipients[0]!.id },
      data: { sendState: "ACCEPTED", resendEmailId: `fake-${randomUUID()}` },
    });
    const provider = new FakeEmailProvider();
    const webhookId = `ingest-${randomUUID()}`;
    const rawBody = JSON.stringify({
      type: "email.delivered",
      created_at: new Date().toISOString(),
      email_id: recipient.resendEmailId,
      recipient: recipient.email,
    });
    const input = {
      rawBody,
      headers: { "svix-id": webhookId, "svix-signature": "fake-valid" },
    };

    await expect(
      ingestWebhook(provider, {
        rawBody,
        headers: { "svix-signature": "fake-valid" },
      })
    ).rejects.toThrow("Missing svix-id");

    const noProviderId = `ingest-no-provider-${randomUUID()}`;
    const orphanIngest = await ingestWebhook(provider, {
      rawBody: JSON.stringify({
        type: "email.delivered",
        created_at: new Date().toISOString(),
        recipient: `missing-${randomUUID()}@example.com`,
      }),
      headers: { "svix-id": noProviderId, "svix-signature": "fake-valid" },
    });
    await processWebhookEvent(orphanIngest.id);
    expect(
      await prisma.emailEvent.findUniqueOrThrow({ where: { webhookId: noProviderId } })
    ).toMatchObject({
      processedAt: null,
      processingError: "orphan: no campaign recipient matched",
      reconciliationStatus: "RETRY_PENDING",
    });

    await expect(ingestWebhook(provider, input)).resolves.toMatchObject({ duplicate: false });
    await expect(ingestWebhook(provider, input)).resolves.toMatchObject({ duplicate: true });
    expect(await prisma.emailEvent.count({ where: { webhookId } })).toBe(1);
    expect(
      await prisma.job.count({ where: { uniqueKey: { startsWith: "PROCESS_WEBHOOK_EVENT/" } } })
    ).toBeGreaterThan(0);
  });

  it("cancels unsent recipients without calling the provider", async () => {
    const fixture = await createFixture(3, "SENDING");
    const provider = new FakeEmailProvider();
    setEmailProviderForTest(provider);
    await transitionCampaign(fixture.campaign.id, "cancel", {
      userId: actorId,
      requestId: randomUUID(),
      maskedIp: "127.0.0.x",
      userAgent: "vitest",
    });
    expect(
      await prisma.campaignRecipient.count({
        where: { campaignId: fixture.campaign.id, sendState: "CANCELLED" },
      })
    ).toBe(3);
    expect(provider.outbound).toHaveLength(0);
  });

  it("releases reserved quota when a temporary-failure retry is cancelled", async () => {
    const fixture = await createFixture(2, "SENDING");
    const claimed = await reserveAll(fixture);
    const provider = new FakeEmailProvider();
    provider.mode = "temporary";
    setEmailProviderForTest(provider);
    await executeReservedBatch(fixture.campaign.id, claimed.batchId);

    await transitionCampaign(fixture.campaign.id, "cancel", {
      userId: actorId,
      requestId: randomUUID(),
      maskedIp: "127.0.0.x",
      userAgent: "vitest",
    });

    const usage = await prisma.senderDailyUsage.findUniqueOrThrow({
      where: {
        senderProfileId_localDate: {
          senderProfileId: fixture.sender.id,
          localDate: localDate(new Date(), fixture.sender.timezone),
        },
      },
    });
    expect(usage).toMatchObject({ reservedCount: 0, releasedCount: 2 });
    expect(
      await prisma.campaignRecipient.count({
        where: { campaignId: fixture.campaign.id, sendState: "CANCELLED" },
      })
    ).toBe(2);
    expect(
      await prisma.sendBatch.findUniqueOrThrow({ where: { id: claimed.batchId } })
    ).toMatchObject({
      status: "PERMANENT_FAILED",
      lastErrorCode: "campaign_cancelled",
      failedCount: 2,
    });
  });
  describe("ACS campaign cutover with an in-memory provider", () => {
    class TestAzure extends FakeEmailProvider {
      override async sendBatch(
        messages: ProviderMessage[],
        options: { idempotencyKey: string }
      ): Promise<ProviderBatchResult> {
        this.outbound.push({ messages, idempotencyKey: options.idempotencyKey });
        if (this.mode === "permanent")
          return { items: [{ index: 0, accepted: false, code: "ACS_HTTP_403" }] };
        if (this.mode === "temporary")
          throw Object.assign(new Error("throttled"), {
            status: 429,
            code: "ACS_RATE_LIMIT",
            retryAfterSeconds: 300,
          });
        if (this.mode === "uncertain")
          throw Object.assign(new Error("connection lost"), {
            code: "ACS_UNCERTAIN",
            providerRequestId: `acs:${randomUUID()}`,
            timedOutAfterSubmit: true,
          });
        return { items: [{ index: 0, accepted: true, providerEmailId: `acs:${randomUUID()}` }] };
      }
    }

    const resetSlot = () => prisma.systemSetting.deleteMany({ where: { key: ACS_SLOT_KEY } });
    async function withAzure(run: (provider: TestAzure) => Promise<void>) {
      const original = { ...config };
      const provider = new TestAzure();
      setEmailProviderForTest(provider);
      try {
        Object.assign(config, {
          emailProvider: "acs",
          deliveryMode: "live",
          baseUrl: "https://marketing.homixny.com",
          acsCutoverAt: new Date(Date.now() - 60_000).toISOString(),
          acsSender: "donotreply@campaign.homixny.com",
        });
        await resetSlot();
        await run(provider);
      } finally {
        await resetSlot();
        Object.assign(config, original);
        setEmailProviderForTest(undefined);
      }
    }

    it("blocks disabled actions, legacy drafts, scheduled campaigns and retries", async () => {
      await withAzure(async (provider) => {
        const old = await createFixture(1, "SENDING");
        const campaignId = old.campaign.id;
        const { batchId } = await reserveAll(old);
        await prisma.sendBatch.update({
          where: { id: batchId },
          data: { status: "TEMPORARY_FAILED" },
        });
        await executeReservedBatch(campaignId, batchId);
        await prisma.campaign.update({ where: { id: campaignId }, data: { status: "SCHEDULED" } });
        await dispatchCampaign({ campaignId });
        await prisma.campaign.update({ where: { id: campaignId }, data: { status: "PAUSED" } });
        await expect(transitionCampaign(campaignId, "resume", testActor())).rejects.toMatchObject({
          code: "CAMPAIGN_PROVIDER_CHANGED",
        });
        const { campaign } = await createRenderableCampaign();
        const { id, version } = campaign;
        await prisma.campaign.update({
          where: { id },
          data: {
            createdAt: new Date(0),
            lastTestedVersion: version,
            lastSuccessfulTestAt: new Date(),
          },
        });
        const draft = await prisma.campaign.findUniqueOrThrow({
          where: { id },
          include: { senderProfile: true, testSends: latestSuccessfulTest() },
        });
        expect(campaignCheckoutAllowed(draft)).toBe(false);
        await expect(
          publishCampaign(id, testActor(), version, undefined, randomUUID())
        ).rejects.toMatchObject({ code: "CAMPAIGN_PROVIDER_CHANGED" });
        Object.assign(config, { deliveryMode: "disabled" });
        await expect(
          testSendCampaign(id, "integration@homixny.com", version, randomUUID(), testActor())
        ).rejects.toMatchObject({ code: "DELIVERY_DISABLED" });
        await expect(
          publishCampaign(id, testActor(), version, undefined, randomUUID())
        ).rejects.toMatchObject({ code: "DELIVERY_DISABLED" });
        await expect(queueCampaignSnapshot(id, testActor(), version)).rejects.toMatchObject({
          code: "DELIVERY_DISABLED",
        });
        await expect(snapshotCampaign(id, testActor(), version)).rejects.toMatchObject({
          code: "DELIVERY_DISABLED",
        });
        await expect(transitionCampaign(campaignId, "resume", testActor())).rejects.toMatchObject({
          code: "DELIVERY_DISABLED",
        });
        expect(provider.outbound).toHaveLength(0);
      });
    });

    it("requires a new self-test and freezes the ACS address without changing reply-to, consent or unsubscribe", async () => {
      await withAzure(async (provider) => {
        const { campaign, agent, contacts, sender } = await createRenderableCampaign();
        const { id, version } = campaign;
        const checkout = async () =>
          campaignCheckoutAllowed(
            await prisma.campaign.findUniqueOrThrow({
              where: { id },
              include: { senderProfile: true, testSends: latestSuccessfulTest() },
            })
          );
        await prisma.campaign.update({
          where: { id },
          data: { lastTestedVersion: version, lastSuccessfulTestAt: new Date() },
        });
        expect(await checkout()).toBe(false);
        const key = randomUUID();
        const test = () =>
          testSendCampaign(id, "integration@homixny.com", version, key, testActor());
        const results = await Promise.allSettled([test(), test()]);
        expect(results.some((result) => result.status === "fulfilled")).toBe(true);
        expect(provider.outbound).toHaveLength(1);
        await expect(test()).resolves.toMatchObject({ duplicate: true });
        expect(provider.outbound[0]?.messages[0]).toMatchObject({
          from: `Homix Listings <${config.acsSender}>`,
          replyTo: agent.email,
          headers: { "X-Homix-Test": "true" },
        });
        expect(await checkout()).toBe(true);
        Object.assign(config, { deliveryMode: "disabled" });
        expect(await checkout()).toBe(false);
        Object.assign(config, { deliveryMode: "live" });
        await publishCampaign(id, testActor(), version, undefined, key);
        const queued = await snapshotCampaign(id, testActor(), version, undefined, key);
        expect(queued).toMatchObject({
          eligibleCount: 1,
          suppressedCount: 3,
          contentSnapshot: {
            sender: { fromEmail: config.acsSender, replyTo: agent.email },
            ...providerStamp(),
          },
        });
        await prisma.senderProfile.update({
          where: { id: sender.id },
          data: { sendWindowEnd: "24:00" },
        });
        await prisma.systemSetting.update({
          where: { key: "GLOBAL_SEND_PAUSED" },
          data: { value: false },
        });
        await prisma.systemSetting.update({
          where: { key: "RECOVERY_GUARD" },
          data: { value: { required: false } },
        });
        try {
          await dispatchCampaign({ campaignId: id });
          const pending = await prisma.sendBatch.findFirstOrThrow({ where: { campaignId: id } });
          expect(pending).toMatchObject({ attemptCount: 0, status: "PREPARING" });
          expect(provider.outbound).toHaveLength(1);
          expect(
            await prisma.job.count({
              where: { uniqueKey: { startsWith: `DISPATCH_CAMPAIGN/${id}/acs-slot-` } },
            })
          ).toBe(1);
          await resetSlot();
          await executeReservedBatch(id, pending.id);
          await dispatchCampaign({ campaignId: id });
        } finally {
          await prisma.systemSetting.update({
            where: { key: "GLOBAL_SEND_PAUSED" },
            data: { value: true },
          });
          await prisma.systemSetting.update({
            where: { key: "RECOVERY_GUARD" },
            data: { value: { required: true } },
          });
        }
        expect(provider.outbound).toHaveLength(2);
        expect(provider.outbound[1]?.messages).toHaveLength(1);
        expect(provider.outbound[1]?.messages[0]).toMatchObject({
          from: `Homix Listings <${config.acsSender}>`,
          to: contacts[0]!.email,
          replyTo: agent.email,
          headers: {
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            "List-Unsubscribe": expect.stringContaining(
              "marketing.homixny.com/api/public/unsubscribe/one-click"
            ),
          },
        });
        expect(
          await prisma.sendBatch.findFirstOrThrow({ where: { campaignId: id } })
        ).toMatchObject({
          status: "ACCEPTED",
          trackingSnapshot: {
            provider: "acs",
            domain: "campaign.homixny.com",
            openTrackingEnabled: null,
            clickTrackingEnabled: null,
          },
        });
      });
    });

    it("shares a single slot between sender profiles and pauses identity failures without harming recipients", async () => {
      await withAzure(async (provider) => {
        provider.mode = "permanent";
        const tasks = await Promise.all(
          [1, 2].map(async () => {
            const { campaign, sender } = await createFixture(1, "SENDING");
            const campaignId = campaign.id;
            await prisma.campaign.update({
              where: { id: campaignId },
              data: {
                contentSnapshot: {
                  ...frozenContent,
                  ...providerStamp(),
                  sender: { ...frozenContent.sender, fromEmail: config.acsSender },
                },
              },
            });
            const { batchId } = (await reserveCampaignRecipients({
              campaignId,
              senderProfileId: sender.id,
              localDate: localDate(new Date(), sender.timezone),
              timezone: sender.timezone,
              effectiveLimit: 100,
              requested: 1,
              acsCutoverAt: new Date(config.acsCutoverAt),
            }))!;
            return { campaignId, batchId };
          })
        );
        const results = await Promise.all(
          tasks.map((t) => executeReservedBatch(t.campaignId, t.batchId))
        );
        expect(results.filter((r) => r === "deferred")).toHaveLength(1);
        expect(provider.outbound).toHaveLength(1);
        const first = tasks[results.findIndex((r) => r !== "deferred")]!;
        expect(
          await prisma.campaign.findUniqueOrThrow({ where: { id: first.campaignId } })
        ).toMatchObject({ status: "PAUSED", failedCount: 0 });
        expect(
          await prisma.campaignRecipient.findFirstOrThrow({
            where: { campaignId: first.campaignId },
          })
        ).toMatchObject({
          sendState: "PENDING",
          attemptCount: 0,
          sendBatchId: null,
          acceptedAt: null,
        });
        expect(
          await prisma.sendBatch.findUniqueOrThrow({ where: { id: first.batchId } })
        ).toMatchObject({ lastErrorCode: "ACS_HTTP_403", failedCount: 0 });
        const { campaign } = await createRenderableCampaign();
        await expect(
          testSendCampaign(
            campaign.id,
            "integration@homixny.com",
            campaign.version,
            randomUUID(),
            testActor()
          )
        ).rejects.toMatchObject({ code: "ACS_RATE_LIMIT", status: 429 });
        expect(await prisma.testSendRecord.count({ where: { campaignId: campaign.id } })).toBe(0);
      });
    });

    it("retries only explicit ACS throttles in place and quarantines lost acknowledgements", async () => {
      await withAzure(async (provider) => {
        const { campaign, sender } = await createFixture(1, "SENDING");
        const campaignId = campaign.id;
        await prisma.campaign.update({
          where: { id: campaignId },
          data: {
            contentSnapshot: {
              ...frozenContent,
              ...providerStamp(),
              sender: { ...frozenContent.sender, fromEmail: config.acsSender },
            },
          },
        });
        const reserve = () =>
          reserveCampaignRecipients({
            campaignId,
            senderProfileId: sender.id,
            localDate: localDate(new Date(), sender.timezone),
            timezone: sender.timezone,
            effectiveLimit: 100,
            requested: 1,
            acsCutoverAt: new Date(config.acsCutoverAt),
          });
        const { batchId } = (await reserve())!;
        const submit = () => executeReservedBatch(campaignId, batchId);
        Object.assign(config, { deliveryMode: "disabled" });
        await submit();
        expect(provider.outbound).toHaveLength(0);
        Object.assign(config, { deliveryMode: "live" });
        provider.mode = "temporary";
        await submit();
        expect(await reserve()).toBeNull();
        await submit();
        expect(provider.outbound).toHaveLength(1);
        await prisma.sendBatch.update({
          where: { id: batchId },
          data: { nextAttemptAt: new Date(0) },
        });
        const setting = await prisma.systemSetting.findUniqueOrThrow({
          where: { key: ACS_SLOT_KEY },
        });
        expect(Date.parse(String(setting.value))).toBeGreaterThan(Date.now() + 290000);
        await expect(submit()).resolves.toBe("deferred");
        expect(await prisma.sendAttempt.count({ where: { sendBatchId: batchId } })).toBe(1);
        await resetSlot();
        provider.mode = "uncertain";
        await Promise.all([submit(), submit()]);
        await submit();
        expect(provider.outbound).toHaveLength(2);
        expect(provider.outbound[1]?.idempotencyKey).toBe(provider.outbound[0]?.idempotencyKey);
        expect(await prisma.sendBatch.findUniqueOrThrow({ where: { id: batchId } })).toMatchObject({
          status: "MANUAL_REVIEW",
          lastErrorCode: "ACS_UNCERTAIN",
        });
        const uncertain = await prisma.sendAttempt.findFirstOrThrow({
          where: { sendBatchId: batchId, outcome: "UNCERTAIN" },
        });
        expect(uncertain.providerRequestId).toMatch(/^acs:/);
        expect(
          await prisma.campaignRecipient.findFirstOrThrow({ where: { sendBatchId: batchId } })
        ).toMatchObject({
          sendState: "MANUAL_REVIEW",
          acceptedAt: null,
          resendEmailId: uncertain.providerRequestId,
        });
        expect(
          await prisma.campaign.findUniqueOrThrow({ where: { id: campaignId } })
        ).toMatchObject({ status: "PAUSED" });
        await expect(transitionCampaign(campaignId, "resume", testActor())).rejects.toMatchObject({
          code: "CAMPAIGN_REVIEW_REQUIRED",
        });
        await expect(
          resolveManualReview(
            batchId,
            { action: "SAFE_RETRY", reason: "Unconfirmed provider outcome" },
            testActor()
          )
        ).rejects.toMatchObject({ code: "UNSAFE_PROVIDER_RETRY" });
        expect(await reserve()).toBeNull();
      });
    });
  });
});

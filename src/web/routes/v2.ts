import { Prisma, UserRole } from "@prisma/client";
import { Router, type Response } from "express";
import multer from "multer";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { config } from "../../config/index.js";
import { checkDatabase, prisma } from "../../db/prisma.js";
import { inTransaction } from "../../db/transactions.js";
import { sanitizeIntro } from "../../email/compliance.js";
import { createLocalSession } from "../../modules/auth/session.js";
import { resolveLocalUser } from "../../modules/auth/service.js";
import { dashboardSummary, recomputeCampaignStats } from "../../modules/analytics/service.js";
import { estimateAudience } from "../../modules/audiences/service.js";
import { processAndStoreAsset } from "../../modules/assets/service.js";
import { writeAudit } from "../../modules/audit/service.js";
import { campaignSenderEmail } from "../../modules/campaigns/cutover.js";
import { campaignInputSchema, testSendSchema } from "../../modules/campaigns/schemas.js";
import {
  createCampaign,
  listCampaigns,
  markCampaignReady,
  publishCampaign,
  previewCampaign,
  quickStartCampaign,
  queueCampaignSnapshot,
  testSendCampaign,
  transitionCampaign,
  updateCampaign,
} from "../../modules/campaigns/service.js";
import {
  archiveContact,
  countContactsForExport,
  createContact,
  iterateContactsForExport,
  listContacts,
  restoreContact,
  updateContact,
} from "../../modules/contacts/service.js";
import { createListing, listListings, updateListing } from "../../modules/listings/service.js";
import {
  listManualReviewBatches,
  manualReviewActions,
  resolveManualReview,
} from "../../modules/delivery/manualReview.js";
import {
  previewContactImport,
  queueContactImport,
  validateContactImport,
} from "../../modules/imports/service.js";
import { upsertSuppression } from "../../modules/suppressions/domain.js";
import { observeDomainTracking } from "../../modules/tracking/service.js";
import {
  getOneKeyListingReview,
  importOneKeyListing,
  importOneKeyRecipients,
  configureCampaignOneKeyRecipients,
  previewOneKeyRecipients,
  refreshOneKeyListing,
  searchOneKeyListings,
} from "../../modules/onekey/service.js";
import { getOneKeyProvider } from "../../integrations/onekey/index.js";
import {
  applyCampaignCopy,
  applyListingCopy,
  generateCampaignCopy,
  generateListingCopy,
} from "../../modules/ai/service.js";
import { DomainError } from "../../shared/errors.js";
import { escapeCsvCell, normalizeEmail, normalizeName } from "../../shared/normalize.js";
import {
  audienceFilterSchema,
  campaignActionSchema,
  paginationSchema,
} from "../../shared/schemas.js";
import { createAssetStorage } from "../../storage/index.js";
import { getPrivateObjectStorage } from "../../storage/PrivateObjectStorage.js";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { actorFromRequest } from "../middleware/actor.js";
import { requireRole } from "../middleware/auth.js";

const router = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
});
const uploadLimit = rateLimit({
  windowMs: 60 * 60_000,
  limit: 20,
  keyGenerator: (req) => req.user?.id ?? "unauthenticated",
  standardHeaders: true,
  legacyHeaders: false,
});
const aiLimit = rateLimit({
  windowMs: 60 * 60_000,
  limit: config.aiRateLimitPerHour,
  keyGenerator: (req) => req.user?.id ?? "unauthenticated",
  standardHeaders: true,
  legacyHeaders: false,
});
const assetStorage = createAssetStorage();
const idParam = z.object({ id: z.uuid() });
const recipientFilterSchema = z.object({
  sendState: z
    .enum([
      "PENDING",
      "RESERVED",
      "SENDING",
      "ACCEPTED",
      "TEMPORARY_FAILED",
      "PERMANENT_FAILED",
      "SUPPRESSED",
      "CANCELLED",
      "MANUAL_REVIEW",
    ])
    .optional(),
  deliveryState: z
    .enum(["UNKNOWN", "DELIVERED", "BOUNCED", "COMPLAINED", "PROVIDER_SUPPRESSED"])
    .optional(),
});

async function writeResponseChunk(res: Response, chunk: string): Promise<boolean> {
  if (res.destroyed) return false;
  if (res.write(chunk)) return true;
  await Promise.race([once(res, "drain"), once(res, "close")]);
  return !res.destroyed;
}

router.get("/auth/me", (req, res) => {
  res.json({ user: req.user });
});

const oneKeyRecipientSchema = z.object({
  nearbyZipCount: z.coerce.number().int().min(0).max(5).default(3),
  closedMonths: z.coerce.number().int().min(12).max(24).default(12),
  limit: z.coerce.number().int().min(1).max(5000).default(2000),
});
const aiToneSchema = z.enum(["professional", "warm", "concise", "luxury"]);
const idempotencyKeySchema = z.string().trim().min(8).max(200);
const productEventSchema = z.enum([
  "campaign_start",
  "property_search",
  "property_selected",
  "recipient_source_selected",
  "recipients_generated",
  "ai_draft_started",
  "ai_draft_generated",
  "ai_draft_completed",
  "ai_draft_failed",
  "autosave_success",
  "autosave_conflict",
  "test_send_completed",
  "test_send_started",
  "test_send_succeeded",
  "publish_started",
  "publish_succeeded",
  "publish_failed",
  "publish_confirmed",
  "composer_abandoned",
]);
const productEventMetadataKeys: Record<z.infer<typeof productEventSchema>, readonly string[]> = {
  campaign_start: [],
  property_search: ["queryLength"],
  property_selected: [],
  recipient_source_selected: ["eligible"],
  recipients_generated: ["eligible"],
  ai_draft_started: [],
  ai_draft_generated: [],
  ai_draft_completed: [],
  ai_draft_failed: [],
  autosave_success: ["version"],
  autosave_conflict: [],
  test_send_completed: [],
  test_send_started: [],
  test_send_succeeded: [],
  publish_started: ["scheduled"],
  publish_succeeded: [],
  publish_failed: [],
  publish_confirmed: [],
  composer_abandoned: [],
};

router.get("/ai/status", (_req, res) => {
  const testOnly = config.aiProvider === "fake";
  res.json({
    enabled: config.aiProvider !== "disabled",
    provider: config.aiProvider,
    model: testOnly ? "fake-deterministic-v1" : config.openAiModel,
    productionReady: ["openai", "azure-openai"].includes(config.aiProvider),
    mode: config.aiProvider === "disabled" ? "disabled" : testOnly ? "test" : "production",
  });
});
router.post(
  "/listings/:id/ai/generate",
  requireRole("ADMIN", "MARKETER"),
  aiLimit,
  async (req, res) => {
    const { id } = idParam.parse(req.params);
    const { tone } = z.object({ tone: aiToneSchema.default("professional") }).parse(req.body);
    res.json(await generateListingCopy(id, tone, actorFromRequest(req)));
  }
);
router.post("/listings/:id/ai/apply", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const input = z
    .object({
      generationId: z.uuid(),
      fields: z
        .array(z.enum(["title", "shortDescription", "longDescription", "highlights"]))
        .min(1),
    })
    .parse(req.body);
  res.json(await applyListingCopy(id, input.generationId, input.fields, actorFromRequest(req)));
});
router.post(
  "/campaigns/:id/ai/generate",
  requireRole("ADMIN", "MARKETER"),
  aiLimit,
  async (req, res) => {
    const { id } = idParam.parse(req.params);
    const { tone } = z.object({ tone: aiToneSchema.default("professional") }).parse(req.body);
    res.json(await generateCampaignCopy(id, tone, actorFromRequest(req)));
  }
);
router.post("/campaigns/:id/ai/apply", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const input = z
    .object({
      generationId: z.uuid(),
      variantIndex: z.number().int().min(0).max(2),
      fields: z.array(z.enum(["subject", "preheader", "introText", "ctaLabel"])).min(1),
      version: z.number().int().positive().optional(),
    })
    .parse(req.body);
  res.json(
    await applyCampaignCopy(
      id,
      input.generationId,
      input.variantIndex,
      input.fields,
      actorFromRequest(req),
      input.version
    )
  );
});

router.get("/onekey/status", requireRole("ADMIN"), async (_req, res) => {
  const [cursor, indexed, imported] = await Promise.all([
    prisma.externalSyncCursor.findFirst({ orderBy: { updatedAt: "desc" } }),
    prisma.oneKeyListingIndex.count(),
    prisma.listing.count({ where: { source: "ONEKEY" } }),
  ]);
  res.json({
    provider: config.oneKeyProvider,
    enabled: config.oneKeyProvider !== "disabled",
    syncEnabled: config.oneKeySyncEnabled,
    indexed,
    imported,
    cursor,
  });
});
router.post("/onekey/test", requireRole("ADMIN"), async (_req, res) => {
  res.json(await getOneKeyProvider().testConnection());
});
router.post("/onekey/sync/:kind", requireRole("ADMIN"), async (req, res) => {
  const kind = z.enum(["initial", "delta", "rebuild"]).parse(req.params.kind);
  const type = kind === "delta" ? "ONEKEY_DELTA_SYNC" : "ONEKEY_INITIAL_SYNC";
  const bucket = new Date().toISOString().slice(0, 13);
  const job = await prisma.job.upsert({
    where: { uniqueKey: `${type}/${bucket}` },
    create: { type, uniqueKey: `${type}/${bucket}`, payload: { requestedBy: req.user!.id, kind } },
    update: { status: "PENDING", runAt: new Date(), attempts: 0, lastError: null },
  });
  res.status(202).json(job);
});
router.get("/onekey/listings/search", async (req, res) => {
  const query = z
    .object({
      q: z.string().trim().min(2).max(200),
      limit: z.coerce.number().int().min(1).max(50).default(20),
    })
    .parse(req.query);
  res.json(await searchOneKeyListings(query.q, query.limit));
});
router.get("/onekey/listings/:sourceKey", async (req, res) => {
  const sourceKey = z.string().trim().min(1).max(255).parse(req.params.sourceKey);
  res.json(await getOneKeyListingReview(sourceKey));
});
router.post(
  "/onekey/listings/:sourceKey/import",
  requireRole("ADMIN", "MARKETER"),
  async (req, res) => {
    const sourceKey = z.string().trim().min(1).max(255).parse(req.params.sourceKey);
    const { agentId } = z.object({ agentId: z.uuid().optional() }).parse(req.body ?? {});
    const result = await importOneKeyListing(sourceKey, agentId, actorFromRequest(req));
    res.status(result.created ? 201 : 200).json(result);
  }
);
router.post("/listings/:id/onekey/refresh", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await refreshOneKeyListing(id, actorFromRequest(req)));
});
router.post(
  "/listings/:id/onekey/media/retry",
  requireRole("ADMIN", "MARKETER"),
  async (req, res) => {
    const { id } = idParam.parse(req.params);
    const job = await prisma.job.create({
      data: {
        type: "ONEKEY_MEDIA_IMPORT",
        uniqueKey: `ONEKEY_MEDIA_IMPORT/${id}/retry/${randomUUID()}`,
        payload: { listingId: id },
        maxAttempts: 5,
      },
    });
    res.status(202).json(job);
  }
);
router.get("/onekey/listings/:sourceKey/recipients", async (req, res) => {
  const sourceKey = z.string().trim().min(1).max(255).parse(req.params.sourceKey);
  res.json(await previewOneKeyRecipients(sourceKey, oneKeyRecipientSchema.parse(req.query)));
});
router.post(
  "/listings/:id/onekey/recipients/import",
  requireRole("ADMIN", "MARKETER"),
  async (req, res) => {
    const { id } = idParam.parse(req.params);
    const input = oneKeyRecipientSchema
      .extend({ audienceName: z.string().trim().min(1).max(200).optional() })
      .parse(req.body);
    res.status(201).json(await importOneKeyRecipients(id, input, actorFromRequest(req)));
  }
);
router.post("/auth/logout", (_req, res) => {
  res.clearCookie("homix_session", {
    httpOnly: true,
    sameSite: "lax",
    secure: config.nodeEnv === "production",
  });
  res.json({
    success: true,
    easyAuthLogoutUrl: config.authMode === "azure-easyauth" ? "/.auth/logout" : null,
  });
});

router.get("/users", requireRole("ADMIN"), async (_req, res) => {
  res.json({ items: await prisma.user.findMany({ orderBy: { createdAt: "desc" } }) });
});
router.post("/users", requireRole("ADMIN"), async (req, res) => {
  const input = z
    .object({
      email: z.email(),
      displayName: z.string().max(200).optional(),
      role: z.enum(UserRole).default("VIEWER"),
    })
    .parse(req.body);
  const emailNormalized = normalizeEmail(input.email);
  const user = await inTransaction(async (tx) => {
    const created = await tx.user.create({
      data: {
        email: input.email.trim(),
        emailNormalized,
        displayName: input.displayName,
        role: input.role,
      },
    });
    await writeAudit(tx, actorFromRequest(req), {
      action: "user.provision",
      entityType: "user",
      entityId: created.id,
      after: { emailNormalized, role: created.role },
    });
    return created;
  });
  res.status(201).json(user);
});
router.patch("/users/:id", requireRole("ADMIN"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const input = z
    .object({ role: z.enum(UserRole).optional(), isActive: z.boolean().optional() })
    .parse(req.body);
  const user = await inTransaction(async (tx) => {
    const before = await tx.user.findUniqueOrThrow({ where: { id } });
    const updated = await tx.user.update({ where: { id }, data: input });
    await writeAudit(tx, actorFromRequest(req), {
      action: "user.update",
      entityType: "user",
      entityId: id,
      before: { role: before.role, isActive: before.isActive },
      after: { role: updated.role, isActive: updated.isActive },
    });
    return updated;
  });
  res.json(user);
});

const agentSchema = z.object({
  firstName: z.string().trim().min(1),
  lastName: z.string().trim().min(1),
  displayName: z.string().trim().min(1),
  email: z.email(),
  phone: z.string().max(50).nullable().optional(),
  title: z.string().max(100).nullable().optional(),
  licenseNumber: z.string().max(100).nullable().optional(),
  headshotUrl: z.url().nullable().optional(),
  signatureHtml: z.string().max(5000).nullable().optional(),
  userId: z.uuid().nullable().optional(),
});
router.get("/agents", async (_req, res) => {
  res.json({ items: await prisma.agent.findMany({ orderBy: { displayName: "asc" } }) });
});
router.post("/agents", requireRole("ADMIN"), async (req, res) => {
  const input = agentSchema.parse(req.body);
  const agent = await inTransaction(async (tx) => {
    const created = await tx.agent.create({
      data: {
        ...input,
        emailNormalized: normalizeEmail(input.email),
        signatureHtml:
          input.signatureHtml == null ? input.signatureHtml : sanitizeIntro(input.signatureHtml),
      },
    });
    await writeAudit(tx, actorFromRequest(req), {
      action: "agent.create",
      entityType: "agent",
      entityId: created.id,
    });
    return created;
  });
  res.status(201).json(agent);
});
router.get("/agents/:id", async (req, res) => {
  const { id } = idParam.parse(req.params);
  const item = await prisma.agent.findUnique({ where: { id } });
  if (!item) throw new DomainError("AGENT_NOT_FOUND", "Agent not found.", 404);
  res.json(item);
});
router.patch("/agents/:id", requireRole("ADMIN"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const input = agentSchema.partial().parse(req.body);
  const item = await inTransaction(async (tx) => {
    const updated = await tx.agent.update({
      where: { id },
      data: {
        ...input,
        ...(input.email ? { emailNormalized: normalizeEmail(input.email) } : {}),
        ...(input.signatureHtml === undefined
          ? {}
          : {
              signatureHtml:
                input.signatureHtml === null ? null : sanitizeIntro(input.signatureHtml),
            }),
      },
    });
    await writeAudit(tx, actorFromRequest(req), {
      action: "agent.update",
      entityType: "agent",
      entityId: id,
    });
    return updated;
  });
  res.json(item);
});
router.delete("/agents/:id", requireRole("ADMIN"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const item = await inTransaction(async (tx) => {
    const updated = await tx.agent.update({ where: { id }, data: { isActive: false } });
    await writeAudit(tx, actorFromRequest(req), {
      action: "agent.deactivate",
      entityType: "agent",
      entityId: id,
    });
    return updated;
  });
  res.json(item);
});

router.get("/contacts", async (req, res) => {
  res.json(await listContacts(req.query));
});
router.post("/contacts", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  res.status(201).json(await createContact(req.body, actorFromRequest(req)));
});
router.get("/contacts/export", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const header = [
    "email",
    "name",
    "company",
    "contact_type",
    "permission_basis",
    "suppressed",
    "suppression_reason",
  ];
  const rowCount = await countContactsForExport(req.query);
  await prisma.auditLog.create({
    data: {
      actorUserId: req.user?.id,
      action: "contacts.export",
      entityType: "contact",
      requestId: String(req.id ?? "unknown"),
      after: { rowCount },
    },
  });
  res.type("text/csv").attachment("homix-contacts.csv");
  if (!(await writeResponseChunk(res, `${header.join(",")}\n`))) return;
  for await (const contact of iterateContactsForExport(req.query)) {
    const row = [
      contact.email,
      contact.displayName,
      contact.company,
      contact.contactType,
      contact.permissionBasis,
      contact.suppressed,
      contact.suppressionReason,
    ]
      .map(escapeCsvCell)
      .join(",");
    if (!(await writeResponseChunk(res, `${row}\n`))) return;
  }
  res.end();
});
router.post("/contacts/bulk-update", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const input = z
    .object({
      ids: z.array(z.uuid()).min(1).max(1000),
      status: z.enum(["ACTIVE", "INACTIVE", "ARCHIVED"]).optional(),
      relationshipMode: z.enum(["add", "remove", "replace"]).default("add"),
      tagIds: z.array(z.uuid()).max(100).optional(),
      marketIds: z.array(z.uuid()).max(100).optional(),
      propertyInterestIds: z.array(z.uuid()).max(100).optional(),
    })
    .refine(
      (value) =>
        Boolean(
          value.status ||
          value.tagIds?.length ||
          value.marketIds?.length ||
          value.propertyInterestIds?.length
        ),
      "Choose a status or relationship update"
    )
    .parse(req.body);
  const result = await inTransaction(async (tx) => {
    const updated = input.status
      ? await tx.contact.updateMany({
          where: { id: { in: input.ids } },
          data: {
            status: input.status,
            archivedAt: input.status === "ARCHIVED" ? new Date() : null,
          },
        })
      : { count: input.ids.length };
    const relationships = [
      {
        ids: input.tagIds,
        deleteMany: (ids: string[]) =>
          tx.contactTag.deleteMany({
            where: { contactId: { in: input.ids }, ...(ids.length ? { tagId: { in: ids } } : {}) },
          }),
        createMany: (ids: string[]) =>
          tx.contactTag.createMany({
            data: input.ids.flatMap((contactId) => ids.map((tagId) => ({ contactId, tagId }))),
            skipDuplicates: true,
          }),
      },
      {
        ids: input.marketIds,
        deleteMany: (ids: string[]) =>
          tx.contactMarket.deleteMany({
            where: {
              contactId: { in: input.ids },
              ...(ids.length ? { marketId: { in: ids } } : {}),
            },
          }),
        createMany: (ids: string[]) =>
          tx.contactMarket.createMany({
            data: input.ids.flatMap((contactId) =>
              ids.map((marketId) => ({ contactId, marketId }))
            ),
            skipDuplicates: true,
          }),
      },
      {
        ids: input.propertyInterestIds,
        deleteMany: (ids: string[]) =>
          tx.contactPropertyInterest.deleteMany({
            where: {
              contactId: { in: input.ids },
              ...(ids.length ? { propertyInterestId: { in: ids } } : {}),
            },
          }),
        createMany: (ids: string[]) =>
          tx.contactPropertyInterest.createMany({
            data: input.ids.flatMap((contactId) =>
              ids.map((propertyInterestId) => ({ contactId, propertyInterestId }))
            ),
            skipDuplicates: true,
          }),
      },
    ];
    for (const relationship of relationships) {
      if (!relationship.ids) continue;
      if (input.relationshipMode === "replace") await relationship.deleteMany([]);
      else if (input.relationshipMode === "remove") {
        await relationship.deleteMany(relationship.ids);
        continue;
      }
      if (relationship.ids.length) await relationship.createMany(relationship.ids);
    }
    await writeAudit(tx, actorFromRequest(req), {
      action: "contacts.bulk_update",
      entityType: "contact",
      after: {
        count: updated.count,
        status: input.status,
        relationshipMode: input.relationshipMode,
        tagCount: input.tagIds?.length ?? 0,
        marketCount: input.marketIds?.length ?? 0,
        propertyInterestCount: input.propertyInterestIds?.length ?? 0,
      },
    });
    return updated;
  });
  res.json(result);
});
router.get("/contacts/:id", async (req, res) => {
  const { id } = idParam.parse(req.params);
  const item = await prisma.contact.findUnique({
    where: { id },
    include: {
      tags: { include: { tag: true } },
      markets: { include: { market: true } },
      propertyInterests: { include: { propertyInterest: true } },
      campaignRecipients: {
        orderBy: { createdAt: "desc" },
        take: 50,
        include: { campaign: { select: { name: true, status: true } } },
      },
    },
  });
  if (!item) throw new DomainError("CONTACT_NOT_FOUND", "Contact not found.", 404);
  const suppression = await prisma.suppression.findUnique({
    where: { emailNormalized: item.emailNormalized },
  });
  res.json({ ...item, suppression });
});
router.patch("/contacts/:id", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await updateContact(id, req.body, actorFromRequest(req)));
});
router.delete("/contacts/:id", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await archiveContact(id, actorFromRequest(req)));
});
router.post("/contacts/:id/restore", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await restoreContact(id, actorFromRequest(req)));
});

router.post(
  "/contact-imports/upload",
  requireRole("ADMIN", "MARKETER"),
  uploadLimit,
  upload.single("file"),
  async (req, res) => {
    if (!req.file) throw new DomainError("FILE_REQUIRED", "CSV file is required.");
    if (req.file.size > 20 * 1024 * 1024)
      throw new DomainError("IMPORT_TOO_LARGE", "CSV exceeds 20 MB.", 413);
    if (!/^(text\/csv|application\/vnd\.ms-excel|text\/plain)$/.test(req.file.mimetype))
      throw new DomainError("IMPORT_TYPE_INVALID", "Import must be a CSV file.", 415);
    const metadata = z
      .object({
        sourceType: z.enum([
          "PAST_CLIENT",
          "OPEN_HOUSE",
          "WEBSITE",
          "BROKER_RELATIONSHIP",
          "EVENT",
          "CRM_IMPORT",
          "MANUAL",
          "REFERRAL",
          "LEGACY_EMAIL_SERVICE",
          "OTHER",
        ]),
        permissionBasis: z.enum(["OPT_IN", "EXISTING_RELATIONSHIP", "BUSINESS_CONTACT", "UNKNOWN"]),
        sourceDetail: z.string().max(500).optional(),
      })
      .parse(req.body);
    const blobName = `contact-imports/${randomUUID()}.csv`;
    await getPrivateObjectStorage().put(blobName, req.file.buffer, "text/csv");
    const item = await prisma.contactImport.create({
      data: {
        fileName: req.file.originalname.slice(0, 250),
        blobName,
        sourceMetadata: metadata,
        createdByUserId: req.user!.id,
      },
    });
    await prisma.auditLog.create({
      data: {
        actorUserId: req.user?.id,
        action: "contact_import.upload",
        entityType: "contact_import",
        entityId: item.id,
        requestId: String(req.id ?? "unknown"),
        after: {
          fileSize: req.file.size,
          sourceType: metadata.sourceType,
          permissionBasis: metadata.permissionBasis,
        },
      },
    });
    res.status(201).json({ ...item, inspection: await previewContactImport(item.id) });
  }
);
router.post("/contact-imports/:id/validate", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const input = z
    .object({ mapping: z.record(z.string(), z.string()).optional() })
    .parse(req.body ?? {});
  res.json(await validateContactImport(id, input.mapping));
});
router.post("/contact-imports/:id/apply", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const input = z
    .object({ confirmCreateUnknownReferences: z.boolean().default(false) })
    .parse(req.body ?? {});
  res.status(202).json(await queueContactImport(id, input.confirmCreateUnknownReferences));
});
router.get("/contact-imports/:id", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const item = await prisma.contactImport.findUnique({ where: { id } });
  if (!item) throw new DomainError("IMPORT_NOT_FOUND", "Import not found.", 404);
  res.json(item);
});
router.get(
  "/contact-imports/:id/errors.csv",
  requireRole("ADMIN", "MARKETER"),
  async (req, res) => {
    const { id } = idParam.parse(req.params);
    const item = await prisma.contactImport.findUniqueOrThrow({ where: { id } });
    if (!item.errorReportUrl)
      throw new DomainError("IMPORT_REPORT_NOT_READY", "Import error report is not ready.", 404);
    res
      .type("text/csv")
      .attachment(`import-${id}-errors.csv`)
      .send(await getPrivateObjectStorage().get(item.errorReportUrl));
  }
);

const refSchema = z.object({
  name: z.string().trim().min(1).max(100),
  color: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/)
    .optional(),
  type: z.enum(["REGION", "STATE", "COUNTY", "CITY", "NEIGHBORHOOD", "CUSTOM"]).optional(),
  parentId: z.uuid().nullable().optional(),
  stateCode: z.string().length(2).nullable().optional(),
  propertyType: z
    .enum([
      "OFFICE",
      "RETAIL",
      "INDUSTRIAL",
      "MULTIFAMILY",
      "LAND",
      "MIXED_USE",
      "HOSPITALITY",
      "SPECIAL_PURPOSE",
      "BUSINESS",
      "RESIDENTIAL",
      "OTHER",
    ])
    .nullable()
    .optional(),
});
router.get("/tags", async (_req, res) => {
  res.json({
    items: await prisma.tag.findMany({ where: { isActive: true }, orderBy: { name: "asc" } }),
  });
});
router.post("/tags", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const input = refSchema.parse(req.body);
  const item = await prisma.tag.create({
    data: { name: input.name, normalizedName: normalizeName(input.name), color: input.color },
  });
  res.status(201).json(item);
});
router.patch("/tags/:id", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const input = refSchema.partial().parse(req.body);
  res.json(
    await prisma.tag.update({
      where: { id },
      data: {
        name: input.name,
        normalizedName: input.name ? normalizeName(input.name) : undefined,
        color: input.color,
      },
    })
  );
});
router.delete("/tags/:id", requireRole("ADMIN"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await prisma.tag.update({ where: { id }, data: { isActive: false } }));
});
router.get("/markets", async (_req, res) => {
  res.json({
    items: await prisma.market.findMany({ where: { isActive: true }, orderBy: { name: "asc" } }),
  });
});
router.post("/markets", requireRole("ADMIN"), async (req, res) => {
  const input = refSchema.parse(req.body);
  const item = await prisma.market.create({
    data: {
      name: input.name,
      slug: normalizeName(input.name).replace(/[^a-z0-9]+/g, "-"),
      type: input.type ?? "CUSTOM",
      parentId: input.parentId,
      stateCode: input.stateCode,
    },
  });
  res.status(201).json(item);
});
router.patch("/markets/:id", requireRole("ADMIN"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const input = refSchema.partial().parse(req.body);
  res.json(
    await prisma.market.update({
      where: { id },
      data: {
        name: input.name,
        type: input.type,
        parentId: input.parentId,
        stateCode: input.stateCode,
      },
    })
  );
});
router.delete("/markets/:id", requireRole("ADMIN"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await prisma.market.update({ where: { id }, data: { isActive: false } }));
});
router.get("/property-interests", async (_req, res) => {
  res.json({
    items: await prisma.propertyInterest.findMany({
      where: { isActive: true },
      orderBy: { name: "asc" },
    }),
  });
});
router.post("/property-interests", requireRole("ADMIN"), async (req, res) => {
  const input = refSchema.parse(req.body);
  const item = await prisma.propertyInterest.create({
    data: {
      name: input.name,
      slug: normalizeName(input.name).replace(/[^a-z0-9]+/g, "-"),
      propertyType: input.propertyType,
    },
  });
  res.status(201).json(item);
});
router.patch("/property-interests/:id", requireRole("ADMIN"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const input = refSchema.partial().parse(req.body);
  res.json(
    await prisma.propertyInterest.update({
      where: { id },
      data: { name: input.name, propertyType: input.propertyType },
    })
  );
});
router.delete("/property-interests/:id", requireRole("ADMIN"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await prisma.propertyInterest.update({ where: { id }, data: { isActive: false } }));
});

router.get("/suppressions", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const page = paginationSchema.parse(req.query);
  const [items, total] = await prisma.$transaction([
    prisma.suppression.findMany({
      skip: (page.page - 1) * page.limit,
      take: page.limit,
      orderBy: { suppressedAt: "desc" },
    }),
    prisma.suppression.count(),
  ]);
  res.json({ items, total, page: page.page, limit: page.limit });
});
router.post("/suppressions/manual", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const input = z
    .object({ email: z.email(), details: z.string().min(3).max(1000) })
    .parse(req.body);
  const item = await inTransaction(async (tx) => {
    const suppression = await upsertSuppression(tx, {
      email: input.email,
      reason: "MANUAL",
      source: "ADMIN",
      details: { reason: input.details },
    });
    await writeAudit(tx, actorFromRequest(req), {
      action: "suppression.manual",
      entityType: "suppression",
      entityId: suppression.id,
    });
    return suppression;
  });
  res.status(201).json(item);
});
router.post("/suppressions/:id/release", requireRole("ADMIN"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const input = z.object({ reason: z.string().trim().min(10).max(1000) }).parse(req.body);
  const item = await inTransaction(async (tx) => {
    const before = await tx.suppression.findUniqueOrThrow({ where: { id } });
    const updated = await tx.suppression.update({
      where: { id },
      data: {
        isActive: false,
        releasedAt: new Date(),
        releasedByUserId: req.user?.id,
        releaseReason: input.reason,
      },
    });
    await writeAudit(tx, actorFromRequest(req), {
      action: "suppression.release",
      entityType: "suppression",
      entityId: id,
      before: { reason: before.reason, active: before.isActive },
      after: { active: false, releaseReason: input.reason },
    });
    return updated;
  });
  res.json(item);
});

router.get("/listings", async (req, res) => {
  res.json(await listListings(req.query));
});
router.post("/listings", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  res.status(201).json(await createListing(req.body, actorFromRequest(req)));
});
router.get("/listings/:id", async (req, res) => {
  const { id } = idParam.parse(req.params);
  const item = await prisma.listing.findUnique({
    where: { id },
    include: {
      agent: true,
      assets: { where: { deletedAt: null }, orderBy: { sortOrder: "asc" } },
      campaigns: { select: { id: true, name: true, status: true } },
    },
  });
  if (!item) throw new DomainError("LISTING_NOT_FOUND", "Listing not found.", 404);
  res.json(item);
});
router.patch("/listings/:id", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await updateListing(id, req.body, actorFromRequest(req)));
});
router.post("/listings/:id/archive", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(
    await prisma.listing.update({
      where: { id },
      data: { status: "ARCHIVED", updatedByUserId: req.user?.id },
    })
  );
});
router.post("/listings/:id/duplicate", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const source = await prisma.listing.findUniqueOrThrow({ where: { id } });
  const {
    id: _id,
    slug,
    createdAt: _created,
    updatedAt: _updated,
    publishedAt: _published,
    facts,
    sourceSnapshot: _sourceSnapshot,
    sourceWarnings: _sourceWarnings,
    sourceKey: _sourceKey,
    sourceListingId: _sourceListingId,
    sourceSystem: _sourceSystem,
    sourceModifiedAt: _sourceModifiedAt,
    sourceSyncedAt: _sourceSyncedAt,
    sourceSyncStatus: _sourceSyncStatus,
    source: _source,
    ...copy
  } = source;
  const duplicate = await prisma.listing.create({
    data: {
      ...copy,
      facts: facts === null ? Prisma.JsonNull : (facts as Prisma.InputJsonValue),
      source: "MANUAL",
      slug: `${slug}-copy-${Date.now()}`,
      internalName: `${copy.internalName} (Copy)`,
      title: `${copy.title} (Copy)`,
      status: "DRAFT",
      createdByUserId: req.user!.id,
      updatedByUserId: req.user!.id,
    },
  });
  res.status(201).json(duplicate);
});
router.post(
  "/listings/:id/assets",
  requireRole("ADMIN", "MARKETER"),
  uploadLimit,
  upload.single("file"),
  async (req, res) => {
    const { id } = idParam.parse(req.params);
    if (!req.file) throw new DomainError("FILE_REQUIRED", "Asset file is required.");
    const kind = z
      .enum(["HERO", "GALLERY", "FLOORPLAN", "BROCHURE", "LOGO", "OTHER"])
      .parse(req.body.kind ?? "GALLERY");
    const stored = await processAndStoreAsset(assetStorage, {
      buffer: req.file.buffer,
      originalName: req.file.originalname,
      declaredMime: req.file.mimetype,
    });
    const item = await prisma.listingAsset.create({
      data: {
        listingId: id,
        kind,
        blobName: stored.blobName,
        publicUrl: stored.publicUrl,
        thumbnailUrl: stored.thumbnailUrl,
        mimeType: stored.mimeType,
        byteSize: stored.byteSize,
        width: stored.width,
        height: stored.height,
        altText: String(req.body.altText ?? "").slice(0, 250) || null,
        isEmailSafe: stored.isEmailSafe,
        originalFileName: req.file.originalname.slice(0, 250),
      },
    });
    res.status(201).json(item);
  }
);
router.patch("/listings/:id/assets/reorder", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const input = z
    .object({
      assets: z
        .array(
          z.object({
            id: z.uuid(),
            sortOrder: z.number().int().min(0),
            kind: z.enum(["HERO", "GALLERY", "FLOORPLAN", "BROCHURE", "LOGO", "OTHER"]).optional(),
          })
        )
        .max(100),
    })
    .parse(req.body);
  await prisma.$transaction(
    input.assets.map((asset) =>
      prisma.listingAsset.update({
        where: { id: asset.id, listingId: id },
        data: { sortOrder: asset.sortOrder, kind: asset.kind },
      })
    )
  );
  res.json({ success: true });
});
router.delete(
  "/listings/:id/assets/:assetId",
  requireRole("ADMIN", "MARKETER"),
  async (req, res) => {
    const input = z.object({ id: z.uuid(), assetId: z.uuid() }).parse(req.params);
    const asset = await prisma.listingAsset.update({
      where: { id: input.assetId, listingId: input.id },
      data: { deletedAt: new Date() },
    });
    res.json(asset);
  }
);

router.post("/audiences/estimate", requireRole("ADMIN", "MARKETER", "VIEWER"), async (req, res) => {
  res.json(await estimateAudience(req.body, req.user?.role !== "VIEWER"));
});
router.get("/audiences", async (_req, res) => {
  res.json({ items: await prisma.savedAudience.findMany({ orderBy: { updatedAt: "desc" } }) });
});
router.post("/audiences", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const input = z
    .object({
      name: z.string().min(1).max(200),
      description: z.string().max(1000).nullable().optional(),
      filter: audienceFilterSchema,
    })
    .parse(req.body);
  const item = await prisma.savedAudience.create({
    data: { ...input, createdByUserId: req.user!.id, updatedByUserId: req.user!.id },
  });
  res.status(201).json(item);
});
router.get("/audiences/:id", async (req, res) => {
  const { id } = idParam.parse(req.params);
  const item = await prisma.savedAudience.findUnique({ where: { id } });
  if (!item) throw new DomainError("AUDIENCE_NOT_FOUND", "Audience not found.", 404);
  res.json(item);
});
router.patch("/audiences/:id", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const input = z
    .object({
      name: z.string().min(1).max(200).optional(),
      description: z.string().max(1000).nullable().optional(),
      filter: audienceFilterSchema.optional(),
    })
    .parse(req.body);
  res.json(
    await prisma.savedAudience.update({
      where: { id },
      data: { ...input, updatedByUserId: req.user!.id },
    })
  );
});
router.post("/audiences/:id/duplicate", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const source = await prisma.savedAudience.findUniqueOrThrow({ where: { id } });
  res.status(201).json(
    await prisma.savedAudience.create({
      data: {
        name: `${source.name} (Copy)`,
        description: source.description,
        filter: source.filter as Prisma.InputJsonValue,
        createdByUserId: req.user!.id,
        updatedByUserId: req.user!.id,
      },
    })
  );
});
router.delete("/audiences/:id", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  await prisma.savedAudience.delete({ where: { id } });
  res.status(204).end();
});

const senderSchema = z.object({
  name: z.string().min(1),
  fromName: z.string().min(1),
  fromEmail: z.email(),
  domain: z.string().min(3),
  fixedReplyToEmail: z.email().nullable().optional(),
  dailyLimit: z.number().int().positive().nullable(),
  batchSize: z.number().int().min(1).max(100),
  minBatchIntervalSeconds: z.number().int().min(1),
  timezone: z.string(),
  sendWindowStart: z.string().regex(/^\d{2}:\d{2}$/),
  sendWindowEnd: z.string().regex(/^\d{2}:\d{2}$/),
  allowedWeekdays: z.array(z.number().int().min(0).max(6)).min(1),
  warmupEnabled: z.boolean().optional(),
  warmupStartDate: z.coerce.date().nullable().optional(),
  warmupSchedule: z
    .array(z.object({ day: z.number().int().positive(), limit: z.number().int().positive() }))
    .optional(),
  openTrackingEnabled: z.boolean().optional(),
  clickTrackingEnabled: z.boolean().optional(),
  isActive: z.boolean().optional(),
  isDefault: z.boolean().optional(),
});
router.get("/sender-profiles", async (_req, res) => {
  const senders = await prisma.senderProfile.findMany({ orderBy: { name: "asc" } });
  const observations = new Map<string, ReturnType<typeof observeDomainTracking>>();
  const items = await Promise.all(
    senders.map(async (sender) => {
      const domain =
        config.emailProvider === "acs"
          ? "campaign.homixny.com"
          : sender.fromEmailNormalized.split("@").at(-1)!;
      const provider = config.emailProvider === "acs" ? "acs" : sender.provider;
      const key = `${provider}:${domain}`;
      if (!observations.has(key)) observations.set(key, observeDomainTracking(provider, domain));
      const tracking = await observations.get(key)!;
      return {
        ...sender,
        ...(config.emailProvider === "acs"
          ? {
              fromEmail: config.acsSender,
              fromEmailNormalized: config.acsSender,
              domain,
              provider,
              batchSize: 1,
            }
          : {}),
        openTrackingEnabled: tracking.openTrackingEnabled,
        clickTrackingEnabled: tracking.clickTrackingEnabled,
        tracking: { ...tracking, managedBy: "provider-domain" },
      };
    })
  );
  res.json({ items });
});
function assertProviderManagedTracking(input: {
  openTrackingEnabled?: boolean;
  clickTrackingEnabled?: boolean;
}) {
  if (input.openTrackingEnabled !== undefined || input.clickTrackingEnabled !== undefined)
    throw new DomainError(
      "TRACKING_MANAGED_BY_PROVIDER_DOMAIN",
      "Configure tracking on the sending domain with the mail provider, then refresh its verified status.",
      409
    );
}
router.post("/sender-profiles", requireRole("ADMIN"), async (req, res) => {
  const input = senderSchema.parse(req.body);
  assertProviderManagedTracking(input);
  const item = await inTransaction(async (tx) => {
    if (input.isDefault) await tx.senderProfile.updateMany({ data: { isDefault: false } });
    return tx.senderProfile.create({
      data: {
        ...input,
        fromEmailNormalized: normalizeEmail(input.fromEmail),
        warmupSchedule: input.warmupSchedule,
      },
    });
  });
  res.status(201).json(item);
});
router.patch("/sender-profiles/:id", requireRole("ADMIN"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const input = senderSchema.partial().parse(req.body);
  assertProviderManagedTracking(input);
  const item = await inTransaction(async (tx) => {
    if (input.isDefault)
      await tx.senderProfile.updateMany({ where: { id: { not: id } }, data: { isDefault: false } });
    return tx.senderProfile.update({
      where: { id },
      data: {
        ...input,
        ...(input.fromEmail ? { fromEmailNormalized: normalizeEmail(input.fromEmail) } : {}),
      },
    });
  });
  res.json(item);
});
router.post("/sender-profiles/:id/tracking/refresh", requireRole("ADMIN"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const sender = await prisma.senderProfile.findUniqueOrThrow({ where: { id } });
  const domain =
    config.emailProvider === "acs"
      ? "campaign.homixny.com"
      : sender.fromEmailNormalized.split("@").at(-1)!;
  const provider = config.emailProvider === "acs" ? "acs" : sender.provider;
  const tracking = await observeDomainTracking(provider, domain, true);
  res.json({ tracking: { ...tracking, managedBy: "provider-domain" } });
});
router.post("/sender-profiles/:id/verify", requireRole("ADMIN"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const input = z
    .object({
      confirmation: z.literal(
        config.emailProvider === "acs" ? "ACS_DOMAIN_VERIFIED" : "RESEND_DOMAIN_VERIFIED"
      ),
    })
    .parse(req.body);
  void input;
  const sender = await inTransaction(async (tx) => {
    const updated = await tx.senderProfile.update({
      where: { id },
      data: { verificationStatus: "VERIFIED", verifiedAt: new Date() },
    });
    const alert = await tx.systemSetting.findUnique({ where: { key: "DELIVERABILITY_ALERT" } });
    if (
      alert?.value &&
      typeof alert.value === "object" &&
      !Array.isArray(alert.value) &&
      "senderProfileId" in alert.value &&
      alert.value.senderProfileId === id
    )
      await tx.systemSetting.update({
        where: { key: "DELIVERABILITY_ALERT" },
        data: {
          value: {
            ...alert.value,
            actionRequired: false,
            acknowledgedAt: new Date().toISOString(),
          },
        },
      });
    return updated;
  });
  res.json(sender);
});
router.post("/sender-profiles/:id/suspend", requireRole("ADMIN"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  z.object({ confirmation: z.literal("SUSPEND_SENDER"), reason: z.string().min(5).max(500) }).parse(
    req.body
  );
  res.json(
    await prisma.senderProfile.update({
      where: { id },
      data: { verificationStatus: "SUSPENDED", isActive: false },
    })
  );
});
router.post("/sender-profiles/:id/reactivate", requireRole("ADMIN"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  z.object({ confirmation: z.literal("REACTIVATE_SENDER") }).parse(req.body);
  res.json(
    await prisma.senderProfile.update({
      where: { id },
      data: { verificationStatus: "VERIFIED", isActive: true, verifiedAt: new Date() },
    })
  );
});
router.post("/sender-profiles/:id/default", requireRole("ADMIN"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  z.object({ confirmation: z.literal("SET_DEFAULT_SENDER") }).parse(req.body);
  res.json(
    await inTransaction(async (tx) => {
      await tx.senderProfile.updateMany({ where: { id: { not: id } }, data: { isDefault: false } });
      return tx.senderProfile.update({ where: { id }, data: { isDefault: true } });
    })
  );
});
router.delete("/sender-profiles/:id", requireRole("ADMIN"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const confirmation = z.literal("DELETE_UNREFERENCED_SENDER").parse(req.query.confirmation);
  void confirmation;
  const campaigns = await prisma.campaign.count({ where: { senderProfileId: id } });
  if (campaigns)
    throw new DomainError(
      "SENDER_IN_USE",
      "Sender profiles used by campaigns cannot be deleted; suspend them instead.",
      409
    );
  await prisma.senderProfile.delete({ where: { id } });
  res.status(204).end();
});
router.get("/sender-profiles/:id/quota", async (req, res) => {
  const { id } = idParam.parse(req.params);
  const sender = await prisma.senderProfile.findUniqueOrThrow({ where: { id } });
  const usage = await prisma.senderDailyUsage.findMany({
    where: { senderProfileId: id },
    orderBy: { localDate: "desc" },
    take: 7,
  });
  res.json({ dailyLimit: sender.dailyLimit, usage });
});

router.get("/operations/manual-review", requireRole("ADMIN"), async (_req, res) => {
  res.json({ items: await listManualReviewBatches() });
});
router.post("/operations/manual-review/:id/resolve", requireRole("ADMIN"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const input = z
    .object({
      action: z.enum(manualReviewActions),
      confirmation: z.enum(manualReviewActions),
      reason: z.string().trim().min(5).max(500),
      providerEmailId: z.string().trim().min(3).max(300).optional(),
      recipientId: z.uuid().optional(),
    })
    .refine((value) => value.action === value.confirmation, {
      path: ["confirmation"],
      message: "Confirmation must exactly match the action",
    })
    .parse(req.body);
  res.json(await resolveManualReview(id, input, actorFromRequest(req)));
});

router.get("/operations/webhooks", requireRole("ADMIN"), async (req, res) => {
  const query = z
    .object({
      status: z
        .enum(["RECEIVED", "MATCHED", "RETRY_PENDING", "PROCESSED", "DEAD_LETTER"])
        .optional(),
      limit: z.coerce.number().int().min(1).max(200).default(100),
    })
    .parse(req.query);
  const items = await prisma.emailEvent.findMany({
    where: query.status
      ? { reconciliationStatus: query.status }
      : { reconciliationStatus: { in: ["RECEIVED", "RETRY_PENDING", "DEAD_LETTER"] } },
    orderBy: { createdAt: "desc" },
    take: query.limit,
  });
  res.json({ items });
});

router.get("/campaigns", async (req, res) => {
  res.json(await listCampaigns(req.query));
});
router.post("/campaigns/quick-start", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { listingId } = z.object({ listingId: z.uuid() }).parse(req.body);
  idempotencyKeySchema.parse(req.get("idempotency-key"));
  const result = await quickStartCampaign(listingId, actorFromRequest(req));
  res.status(result.created ? 201 : 200).json(result);
});
router.post("/campaigns", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  campaignInputSchema.parse(req.body);
  res.status(201).json(await createCampaign(req.body, actorFromRequest(req)));
});
router.get("/campaigns/:id", async (req, res) => {
  const { id } = idParam.parse(req.params);
  const item = await prisma.campaign.findUnique({
    where: { id },
    include: {
      listing: {
        include: {
          agent: true,
          assets: { where: { deletedAt: null }, orderBy: { sortOrder: "asc" } },
        },
      },
      senderProfile: true,
      replyToAgent: true,
      savedAudience: true,
    },
  });
  if (!item) throw new DomainError("CAMPAIGN_NOT_FOUND", "Campaign not found.", 404);
  if (config.emailProvider === "acs" && campaignSenderEmail(item) === config.acsSender) {
    Object.assign(item.senderProfile, {
      fromEmail: config.acsSender,
      fromEmailNormalized: config.acsSender,
      domain: "campaign.homixny.com",
      provider: "acs",
      batchSize: 1,
    });
  }
  res.json(item);
});
router.patch("/campaigns/:id", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const version = z.coerce
    .number()
    .int()
    .positive()
    .parse(req.get("if-match") ?? req.body.version);
  res.json(await updateCampaign(id, req.body, version, actorFromRequest(req)));
});
router.post("/campaigns/:id/duplicate", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const source = await prisma.campaign.findUniqueOrThrow({
    where: { id },
    include: { listing: { select: { agentId: true } } },
  });
  const duplicate = await prisma.campaign.create({
    data: {
      name: `${source.name} (Copy)`,
      type: source.type === "LEGACY_ARCHIVE" ? "LISTING" : source.type,
      status: "DRAFT",
      listingId: source.type === "LEGACY_ARCHIVE" ? null : source.listingId,
      senderProfileId: source.senderProfileId,
      replyToAgentId: source.listing?.agentId ?? null,
      savedAudienceId: source.savedAudienceId,
      templateKey: source.templateKey,
      subject: source.subject,
      preheader: source.preheader,
      introHtml: source.introHtml,
      introText: source.introText,
      ctaLabel: source.ctaLabel,
      ctaUrl: source.ctaUrl,
      audienceFilter: source.audienceFilter as Prisma.InputJsonValue,
      timezone: source.timezone,
      createdByUserId: req.user!.id,
      updatedByUserId: req.user!.id,
    },
  });
  res.status(201).json(duplicate);
});
router.post("/campaigns/:id/preview", async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(
    await previewCampaign(
      id,
      z
        .object({
          firstName: z.string().optional(),
          fullName: z.string().optional(),
          company: z.string().optional(),
        })
        .parse(req.body)
    )
  );
});
router.post("/campaigns/:id/test-send", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const input = testSendSchema.parse(req.body);
  res.json(
    await testSendCampaign(
      id,
      input.email,
      input.version,
      input.clientRequestId,
      actorFromRequest(req)
    )
  );
});
router.post(
  "/campaigns/:id/recipients/onekey-nearby",
  requireRole("ADMIN", "MARKETER"),
  async (req, res) => {
    const { id } = idParam.parse(req.params);
    const input = oneKeyRecipientSchema
      .extend({
        version: z.number().int().positive(),
        excludeEmailedWithinDays: z.number().int().min(1).max(365).default(14),
      })
      .parse(req.body);
    res.json(await configureCampaignOneKeyRecipients(id, input, actorFromRequest(req)));
  }
);
router.post("/campaigns/:id/publish", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const input = campaignActionSchema.parse(req.body);
  const key = idempotencyKeySchema.parse(req.get("idempotency-key"));
  res
    .status(202)
    .json(
      await publishCampaign(
        id,
        actorFromRequest(req),
        input.version,
        input.scheduledAt ? new Date(input.scheduledAt) : undefined,
        key
      )
    );
});
router.post("/campaigns/:id/mark-ready", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await markCampaignReady(id, actorFromRequest(req)));
});
router.post("/campaigns/:id/schedule", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const input = campaignActionSchema.parse(req.body);
  if (!input.scheduledAt) throw new DomainError("SCHEDULE_REQUIRED", "scheduledAt is required.");
  res
    .status(202)
    .json(
      await queueCampaignSnapshot(
        id,
        actorFromRequest(req),
        input.version,
        new Date(input.scheduledAt),
        req.get("idempotency-key") ?? undefined
      )
    );
});
router.post("/campaigns/:id/send-now", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const input = campaignActionSchema.parse(req.body);
  res
    .status(202)
    .json(
      await queueCampaignSnapshot(
        id,
        actorFromRequest(req),
        input.version,
        undefined,
        req.get("idempotency-key") ?? undefined
      )
    );
});
for (const action of ["pause", "resume", "cancel"] as const)
  router.post(`/campaigns/:id/${action}`, requireRole("ADMIN", "MARKETER"), async (req, res) => {
    const { id } = idParam.parse(req.params);
    res.json(await transitionCampaign(id, action, actorFromRequest(req)));
  });

router.post("/product-events", async (req, res) => {
  const input = z
    .object({
      event: productEventSchema,
      campaignId: z.uuid().optional(),
      metadata: z
        .record(
          z.string().max(40),
          z.union([z.string().max(120), z.number().finite(), z.boolean(), z.null()])
        )
        .refine((value) => Object.keys(value).length <= 6, "Too many metadata fields")
        .optional(),
    })
    .parse(req.body);
  const allowedKeys = new Set(productEventMetadataKeys[input.event]);
  if (Object.keys(input.metadata ?? {}).some((key) => !allowedKeys.has(key)))
    throw new DomainError(
      "PRODUCT_EVENT_METADATA_INVALID",
      "Product event metadata contains an unsupported field.",
      400
    );
  await prisma.auditLog.create({
    data: {
      actorUserId: req.user?.id,
      action: `product.${input.event}`,
      entityType: input.campaignId ? "campaign" : "product",
      entityId: input.campaignId,
      requestId: String(req.id ?? "unknown"),
      after: (input.metadata ?? {}) as Prisma.InputJsonValue,
    },
  });
  res.status(204).end();
});
router.get("/campaigns/:id/stats", async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json(await recomputeCampaignStats(id));
});
router.get("/campaigns/:id/recipients", async (req, res) => {
  const { id } = idParam.parse(req.params);
  const page = paginationSchema.parse(req.query);
  const filter = recipientFilterSchema.parse(req.query);
  const where = { campaignId: id, ...filter };
  const [items, total] = await prisma.$transaction([
    prisma.campaignRecipient.findMany({
      where,
      skip: (page.page - 1) * page.limit,
      take: page.limit,
      orderBy: { createdAt: "asc" },
    }),
    prisma.campaignRecipient.count({ where }),
  ]);
  res.json({ items, total, page: page.page, limit: page.limit });
});
router.get("/campaigns/:id/recipients/:recipientId", async (req, res) => {
  const input = z.object({ id: z.uuid(), recipientId: z.uuid() }).parse(req.params);
  const item = await prisma.campaignRecipient.findUnique({
    where: { id: input.recipientId },
    include: {
      sendBatch: { include: { attempts: true } },
      emailEvents: { orderBy: { eventCreatedAt: "asc" } },
    },
  });
  if (!item || item.campaignId !== input.id)
    throw new DomainError("RECIPIENT_NOT_FOUND", "Campaign recipient not found.", 404);
  res.json(item);
});
router.get("/campaigns/:id/events", async (req, res) => {
  const { id } = idParam.parse(req.params);
  res.json({
    items: await prisma.emailEvent.findMany({
      where: { campaignRecipient: { campaignId: id } },
      orderBy: { eventCreatedAt: "desc" },
      take: 500,
    }),
  });
});
router.get("/campaigns/:id/export.csv", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const { id } = idParam.parse(req.params);
  const filter = recipientFilterSchema.parse(req.query);
  const where = { campaignId: id, ...filter };
  const rowCount = await prisma.campaignRecipient.count({ where });
  await prisma.auditLog.create({
    data: {
      actorUserId: req.user?.id,
      action: "campaign_recipients.export",
      entityType: "campaign",
      entityId: id,
      requestId: String(req.id ?? "unknown"),
      after: { rowCount },
    },
  });
  res.type("text/csv").attachment(`campaign-${id}.csv`);
  if (
    !(await writeResponseChunk(
      res,
      "email,name,company,send_state,delivery_state,attempts,last_error\n"
    ))
  )
    return;
  let cursor: string | undefined;
  while (true) {
    const items = await prisma.campaignRecipient.findMany({
      where,
      orderBy: { id: "asc" },
      cursor: cursor ? { id: cursor } : undefined,
      skip: cursor ? 1 : 0,
      take: 500,
      select: {
        id: true,
        email: true,
        displayName: true,
        company: true,
        sendState: true,
        deliveryState: true,
        attemptCount: true,
        lastErrorMessage: true,
      },
    });
    if (items.length === 0) break;
    for (const item of items) {
      const row = [
        item.email,
        item.displayName,
        item.company,
        item.sendState,
        item.deliveryState,
        item.attemptCount,
        item.lastErrorMessage,
      ]
        .map(escapeCsvCell)
        .join(",");
      if (!(await writeResponseChunk(res, `${row}\n`))) return;
    }
    if (items.length < 500) break;
    cursor = items.at(-1)?.id;
  }
  res.end();
});

router.get("/dashboard/summary", async (_req, res) => {
  res.json(await dashboardSummary());
});
router.get("/dashboard/recent-campaigns", async (_req, res) => {
  res.json({
    items: await prisma.campaign.findMany({
      where: { deletedAt: null },
      orderBy: { updatedAt: "desc" },
      take: 10,
      include: { listing: { select: { title: true } } },
    }),
  });
});
router.get("/audit-logs", requireRole("ADMIN", "MARKETER"), async (req, res) => {
  const page = paginationSchema.parse(req.query);
  res.json({
    items: await prisma.auditLog.findMany({
      where: req.user?.role === "MARKETER" ? { actorUserId: req.user.id } : undefined,
      skip: (page.page - 1) * page.limit,
      take: page.limit,
      orderBy: { createdAt: "desc" },
      include: { actor: { select: { email: true, displayName: true } } },
    }),
  });
});
router.get("/system/readiness", requireRole("ADMIN"), async (_req, res) => {
  await checkDatabase();
  const [heartbeat, paused, recoveryGuard, deliverabilityAlert, sender, migrations] =
    await Promise.all([
      prisma.systemSetting.findUnique({ where: { key: "WORKER_HEARTBEAT" } }),
      prisma.systemSetting.findUnique({ where: { key: "GLOBAL_SEND_PAUSED" } }),
      prisma.systemSetting.findUnique({ where: { key: "RECOVERY_GUARD" } }),
      prisma.systemSetting.findUnique({ where: { key: "DELIVERABILITY_ALERT" } }),
      prisma.senderProfile.findFirst({ where: { isDefault: true } }),
      prisma.$queryRaw<
        Array<{ migration_name: string }>
      >`SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 1`,
    ]);
  res.json({
    database: "ready",
    migration: migrations[0]?.migration_name ?? null,
    storage: config.storageProvider,
    deliveryMode: config.deliveryMode,
    companyAddressConfigured: !/REQUIRED|PLACEHOLDER/i.test(config.companyPostalAddress),
    defaultSenderVerified: sender?.verificationStatus === "VERIFIED",
    globalSendPaused: paused?.value ?? true,
    recoveryGuard: recoveryGuard?.value ?? { required: true },
    deliverabilityAlert: deliverabilityAlert?.value ?? { actionRequired: false },
    workerHeartbeat: heartbeat?.value ?? null,
  });
});
for (const [action, paused] of [
  ["pause", true],
  ["resume", false],
] as const) {
  router.post(`/system/sending/${action}`, requireRole("ADMIN"), async (req, res) => {
    const input = z
      .object({
        reason: z.string().trim().min(5).max(500),
        recoveryReconciled: z.boolean().default(false),
      })
      .parse(req.body);
    if (action === "resume") {
      const guard = await prisma.systemSetting.findUnique({ where: { key: "RECOVERY_GUARD" } });
      const required =
        guard?.value &&
        typeof guard.value === "object" &&
        !Array.isArray(guard.value) &&
        "required" in guard.value &&
        guard.value.required === true;
      if (required && !input.recoveryReconciled)
        throw new DomainError(
          "RECOVERY_RECONCILIATION_REQUIRED",
          "Confirm database recovery reconciliation before resuming delivery.",
          409
        );
    }
    const setting = await inTransaction(async (tx) => {
      const updated = await tx.systemSetting.upsert({
        where: { key: "GLOBAL_SEND_PAUSED" },
        create: { key: "GLOBAL_SEND_PAUSED", value: paused },
        update: { value: paused },
      });
      if (action === "resume" && input.recoveryReconciled) {
        await tx.systemSetting.upsert({
          where: { key: "RECOVERY_GUARD" },
          create: {
            key: "RECOVERY_GUARD",
            value: { required: false, reconciledAt: new Date().toISOString() },
          },
          update: { value: { required: false, reconciledAt: new Date().toISOString() } },
        });
      }
      await writeAudit(tx, actorFromRequest(req), {
        action: `system.sending_${action}`,
        entityType: "system_setting",
        entityId: updated.key,
        after: { paused, reason: input.reason, recoveryReconciled: input.recoveryReconciled },
      });
      return updated;
    });
    res.json({ globalSendPaused: setting.value });
  });
}

export { router as v2Router, assetStorage };

export const localDevLoginRouter = Router();
localDevLoginRouter.post("/auth/dev-login", async (req, res) => {
  const input = z.object({ email: z.email() }).parse(req.body);
  const user = await resolveLocalUser(input.email);
  const token = createLocalSession(user.emailNormalized, config.sessionSecret);
  res.cookie("homix_session", token, {
    httpOnly: true,
    sameSite: "lax",
    secure: config.nodeEnv === "production",
    maxAge: 43_200_000,
    path: "/",
  });
  res.json({
    user: { id: user.id, email: user.email, displayName: user.displayName, role: user.role },
  });
});

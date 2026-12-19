import type { Hono } from "hono";

import { readNotices } from "../../query/inbox.ts";
import {
  assignLicense,
  confirmLicense,
  createLicense,
  getLicense,
  listLicenses,
  requestLicenseCopy,
  savePersonCopy,
} from "../../query/license-admin.ts";
import { editLicense } from "../../query/license-edit.ts";
import { listPackDocuments, NO_DOCUMENTS } from "../../query/pack-documents.ts";
import type { RouteOptions } from "../app.ts";
import {
  assignLicenseRequestSchema,
  type Confirmed,
  type Created,
  confirmLicenseRequestSchema,
  createLicenseRequestSchema,
  editLicenseRequestSchema,
  type LicenseDetailsView,
  type Licenses,
  noBodySchema,
  noQuerySchema,
  type SavedCopy,
  saveCopyRequestSchema,
} from "../contract.ts";
import { readBody, readEdit, readId, readQuery } from "../requests.ts";

export function addLicenseRoutes(
  api: Hono,
  { config, reading, writing, onQueued }: RouteOptions,
): void {
  api.get("/licenses", async (c) => {
    readQuery(c, noQuerySchema);
    const notices = await readNotices(reading);
    const items = (await listLicenses(reading)).map((license) => ({
      ...license,
      notices: notices.ofLicense(license.id).length,
    }));
    return c.json({ items } satisfies Licenses);
  });

  api.get("/licenses/:id", async (c) => {
    readQuery(c, noQuerySchema);
    const license = await getLicense(reading, readId(c));
    const documents = await listPackDocuments(
      reading,
      license.uses.map((use) => use.packId),
    );
    const uses = license.uses.map((use) => ({
      ...use,
      ...(documents.get(use.packId) ?? NO_DOCUMENTS),
    }));
    const notices = (await readNotices(reading)).ofLicense(license.id);
    return c.json({ ...license, uses, notices } satisfies LicenseDetailsView);
  });

  api.post("/licenses", async (c) => {
    const id = await createLicense(writing, await readBody(c, createLicenseRequestSchema));
    return c.json({ id } satisfies Created, 201);
  });

  // A curated license is not changed itself, so the answer says which license has the edit now.
  api.patch("/licenses/:id", async (c) => {
    const licenseId = readId(c);
    const edit = await readEdit(c, editLicenseRequestSchema);
    const id = await editLicense(writing, { licenseId, ...edit }, config);
    onQueued();
    return c.json({ id } satisfies Created);
  });

  api.post("/licenses/:id/confirmations", async (c) => {
    const licenseId = readId(c);
    const shown = await readBody(c, confirmLicenseRequestSchema);
    const result = await confirmLicense(writing, { licenseId, ...shown });
    return c.json(result satisfies Confirmed);
  });

  api.post("/licenses/:id/copies", async (c) => {
    const licenseId = readId(c);
    const { text, url } = await readBody(c, saveCopyRequestSchema);
    const copy = await savePersonCopy(writing, { licenseId, text, url });
    return c.json(copy satisfies SavedCopy, copy.isNew ? 201 : 200);
  });

  api.post("/licenses/:id/check", async (c) => {
    const licenseId = readId(c);
    await readBody(c, noBodySchema);
    await requestLicenseCopy(writing, licenseId, config);
    onQueued();
    return c.body(null, 202);
  });

  api.post("/packs/license", async (c) => {
    const { packIds, licenseId, seenLicenseId } = await readBody(c, assignLicenseRequestSchema);
    await assignLicense(writing, packIds, licenseId, config, seenLicenseId);
    onQueued();
    return c.body(null, 204);
  });
}

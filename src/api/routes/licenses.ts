import type { Hono } from "hono";

import {
  assignLicense,
  confirmLicense,
  createLicense,
  editLicenseTerms,
  getLicense,
  listLicenses,
} from "../../query/license-admin.ts";
import { listPackDocuments, NO_DOCUMENTS } from "../../query/pack-documents.ts";
import type { RouteOptions } from "../app.ts";
import {
  assignLicenseRequestSchema,
  type Confirmed,
  type Created,
  confirmLicenseRequestSchema,
  createLicenseRequestSchema,
  editTermsRequestSchema,
  type LicenseDetailsView,
  type Licenses,
  noQuerySchema,
} from "../contract.ts";
import { readBody, readId, readQuery } from "../requests.ts";

export function addLicenseRoutes(api: Hono, { reading, writing }: RouteOptions): void {
  api.get("/licenses", async (c) => {
    readQuery(c, noQuerySchema);
    return c.json({ items: await listLicenses(reading) } satisfies Licenses);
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
    return c.json({ ...license, uses } satisfies LicenseDetailsView);
  });

  api.post("/licenses", async (c) => {
    const id = await createLicense(writing, await readBody(c, createLicenseRequestSchema));
    return c.json({ id } satisfies Created, 201);
  });

  // A curated license is not changed itself, so the answer says which license has the terms now.
  api.patch("/licenses/:id/terms", async (c) => {
    const licenseId = readId(c);
    const { revision, terms } = await readBody(c, editTermsRequestSchema);
    const id = await editLicenseTerms(writing, { licenseId, revision, terms });
    return c.json({ id } satisfies Created);
  });

  api.post("/licenses/:id/confirmations", async (c) => {
    const licenseId = readId(c);
    const shown = await readBody(c, confirmLicenseRequestSchema);
    const result = await confirmLicense(writing, { licenseId, ...shown });
    return c.json(result satisfies Confirmed);
  });

  api.post("/packs/license", async (c) => {
    const { packIds, licenseId } = await readBody(c, assignLicenseRequestSchema);
    await assignLicense(writing, packIds, licenseId);
    return c.body(null, 204);
  });
}

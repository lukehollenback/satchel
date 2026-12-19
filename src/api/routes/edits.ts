import type { Hono } from "hono";

import { getCollection, renameCollection } from "../../query/collections.ts";
import { checkAssetFields, editAsset } from "../../query/edit-asset.ts";
import { checkPackFields, editPack } from "../../query/edit-pack.ts";
import { suggestValues } from "../../query/suggestions.ts";
import { getTagNamed, removeTag, renameTag } from "../../query/tag-edits.ts";
import type { RouteOptions } from "../app.ts";
import {
  type Created,
  editAssetRequestSchema,
  editPackRequestSchema,
  type NamedGroup,
  noQuerySchema,
  removeTagQuerySchema,
  renameRequestSchema,
  type Suggestions,
  suggestionsQuerySchema,
  tagNamedQuerySchema,
} from "../contract.ts";
import { readEdit, readId, readQuery } from "../requests.ts";

/** What a person edits about the library (spec §3.1), apart from licenses. */
export function addEditRoutes(
  api: Hono,
  { config, reading, writing, onQueued }: RouteOptions,
): void {
  api.patch("/assets/:id", async (c) => {
    const assetId = readId(c);
    const edit = await readEdit(c, editAssetRequestSchema, ({ fields }) =>
      checkAssetFields(reading, assetId, fields),
    );
    const id = await editAsset(writing, { assetId, ...edit }, config);
    onQueued();
    return c.json({ id } satisfies Created);
  });

  api.patch("/packs/:id", async (c) => {
    const packId = readId(c);
    const edit = await readEdit(c, editPackRequestSchema, ({ fields }) =>
      checkPackFields(reading, packId, fields),
    );
    const id = await editPack(writing, { packId, ...edit }, config);
    onQueued();
    return c.json({ id } satisfies Created);
  });

  api.get("/collections/:id", async (c) => {
    readQuery(c, noQuerySchema);
    return c.json((await getCollection(reading, readId(c))) satisfies NamedGroup);
  });

  api.patch("/collections/:id", async (c) => {
    const id = readId(c);
    const renaming = await readEdit(c, renameRequestSchema);
    return c.json({ id: await renameCollection(writing, { id, ...renaming }) } satisfies Created);
  });

  // By its name, because that is what the pages know of a tag.
  api.get("/tags/named", async (c) => {
    const { name } = readQuery(c, tagNamedQuerySchema);
    return c.json((await getTagNamed(reading, name)) satisfies NamedGroup);
  });

  api.patch("/tags/:id", async (c) => {
    const id = readId(c);
    const renaming = await readEdit(c, renameRequestSchema);
    return c.json({ id: await renameTag(writing, { id, ...renaming }) } satisfies Created);
  });

  api.delete("/tags/:id", async (c) => {
    const id = readId(c);
    await removeTag(writing, { id, ...readQuery(c, removeTagQuerySchema) });
    return c.body(null, 204);
  });

  api.get("/suggestions", async (c) => {
    const { field, query } = readQuery(c, suggestionsQuerySchema);
    return c.json({ items: await suggestValues(reading, field, query) } satisfies Suggestions);
  });
}

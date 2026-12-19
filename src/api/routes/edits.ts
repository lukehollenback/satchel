import type { Hono } from "hono";

import { checkAssetFields, editAsset } from "../../query/edit-asset.ts";
import { checkPackFields, editPack } from "../../query/edit-pack.ts";
import {
  getPackGroup,
  PACK_GROUP_KINDS,
  PACK_GROUP_TABLES,
  renamePackGroup,
} from "../../query/pack-groups.ts";
import { suggestNamed, suggestValues } from "../../query/suggestions.ts";
import { getTagNamed, removeTag, renameTag } from "../../query/tag-edits.ts";
import type { RouteOptions } from "../app.ts";
import {
  type Created,
  editAssetRequestSchema,
  editPackRequestSchema,
  type NamedGroup,
  type NamedSuggestions,
  noQuerySchema,
  type PackGroup,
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

  for (const kind of PACK_GROUP_KINDS) {
    const path = `/${PACK_GROUP_TABLES[kind]}/:id` as const;
    api.get(path, async (c) => {
      readQuery(c, noQuerySchema);
      return c.json((await getPackGroup(reading, kind, readId(c))) satisfies PackGroup);
    });

    api.patch(path, async (c) => {
      const id = readId(c);
      const renaming = await readEdit(c, renameRequestSchema);
      const keptId = await renamePackGroup(writing, kind, { id, ...renaming });
      return c.json({ id: keptId } satisfies Created);
    });
  }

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
    if (field === "pack" || field === "license") {
      return c.json({
        items: await suggestNamed(reading, field, query),
      } satisfies NamedSuggestions);
    }
    return c.json({ items: await suggestValues(reading, field, query) } satisfies Suggestions);
  });
}

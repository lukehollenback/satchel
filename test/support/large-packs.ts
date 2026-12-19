import { sql } from "kysely";

import { auditStamp, type Context, IMPORTER, withActor } from "../../src/context.ts";
import { inTransaction } from "../../src/db/database.ts";
import { insertPackContents } from "../../src/query/assets.ts";
import { inChunks } from "../../src/query/chunks.ts";
import { refreshPackStatus } from "../../src/query/packs.ts";
import { refreshPackSearch } from "../../src/query/search-index.ts";
import { replaceTags } from "../../src/query/tags.ts";
import { sha256 } from "./licenses.ts";

/**
 * Adds that many assets to an imported pack, each described by an agent at a moment of its own and
 * with evidence of its own. Their files are not on the disk.
 */
export async function growPack(ctx: Context, packId: string, count: number): Promise<void> {
  await inTransaction(withActor(ctx, IMPORTER), async (tx) => {
    const paths = Array.from(
      { length: count },
      (_, index) => `Large Pack/Icons ${index % 50}/Stone Wall ${index % 7} Mossy ${index}.dat`,
    );
    await insertPackContents(
      tx,
      packId,
      paths.map((path, index) => {
        const members = [{ path, frameIndex: null, form: null }];
        return { name: `Wall ${index}`, kind: "icon", status: "analyzed", primary: path, members };
      }),
      paths.map((path) => ({
        path,
        sha256: sha256(path),
        size: path.length,
        mime: "application/octet-stream",
        width: null,
        height: null,
        durationMs: null,
        frameCount: null,
        references: [],
      })),
    );
    await sql`
      UPDATE assets SET style = 'pixel', description = 'A mossy wall of grey stone, number ' || name
      WHERE pack_id = ${packId} AND name LIKE 'Wall %'
    `.execute(tx.db);
    const assets = await tx.db
      .selectFrom("assets")
      .select("id")
      .where("pack_id", "=", packId)
      .where("name", "like", "Wall %")
      .orderBy("id")
      .execute();
    const start = Date.parse("2026-01-01T00:00:00.000Z");
    const stamp = auditStamp(tx);
    const records = assets.flatMap(({ id }, index) =>
      ["name", "kind", "description", "style"].map((field) => ({
        id: tx.newId(),
        entity: "asset",
        entity_id: id,
        field,
        source: "agent",
        actor: "indexer",
        confidence: (index % 100) / 100,
        evidence: `Seen on the sheet ${index % 50}.`,
        set_at: new Date(start + index * 1000).toISOString(),
        accepted_at: null,
        ...stamp,
      })),
    );
    for (const chunk of inChunks(records)) {
      await tx.db.insertInto("provenance").orReplace().values(chunk).execute();
    }
    await replaceTags(
      tx,
      "asset",
      assets.map(({ id }, index) => ({
        id,
        tags: ["stone", `wall ${index % 100}`, "moss"],
        source: "agent" as const,
        confidence: (index % 100) / 100,
      })),
    );
    await refreshPackStatus(tx, packId);
    await refreshPackSearch(tx, packId);
  });
}

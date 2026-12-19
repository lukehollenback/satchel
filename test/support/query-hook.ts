import { InsertQueryNode, type RootOperationNode, sql, TableNode, UpdateQueryNode } from "kysely";

import type { Context } from "../../src/context.ts";

export interface QueryHook {
  /** Runs before a query. Throwing makes the query fail. */
  readonly before?: (node: RootOperationNode) => void;
  /** Runs after a query. A promise that never settles stands in for a process that died there. */
  readonly after?: () => Promise<void>;
}

/** A context on the same connection that calls the hook, so production code needs no test seam. */
export function withQueryHook(ctx: Context, hook: QueryHook): Context {
  const db = ctx.db.withPlugin({
    transformQuery(args) {
      hook.before?.(args.node);
      return args.node;
    },
    async transformResult(args) {
      await hook.after?.();
      return args.result;
    },
  });
  return { ...ctx, db };
}

/** The table an insert or update writes to, or null for any other query. */
export function writtenTable(node: RootOperationNode): string | null {
  const target = InsertQueryNode.is(node)
    ? node.into
    : UpdateQueryNode.is(node)
      ? node.table
      : undefined;
  return target && TableNode.is(target) ? target.table.identifier.name : null;
}

/** The statements that `run` sends, as SQL. */
export async function recordStatements(ctx: Context, run: (ctx: Context) => Promise<unknown>) {
  const nodes: RootOperationNode[] = [];
  await run(withQueryHook(ctx, { before: (node) => nodes.push(node) }));
  const executor = ctx.db.getExecutor();
  return nodes.map((node) => executor.compileQuery(node, { queryId: "plan" }).sql);
}

/** How SQLite would answer each statement, one line for each step. */
export async function explain(ctx: Context, statements: readonly string[]): Promise<string[]> {
  const steps: string[] = [];
  for (const statement of statements.filter((text) => !text.trimStart().startsWith("PRAGMA"))) {
    const text = sql.raw(statement.replaceAll("?", "'x'"));
    const plan = await sql<{ detail: string }>`EXPLAIN QUERY PLAN ${text}`.execute(ctx.db);
    steps.push(...plan.rows.map((row) => row.detail));
  }
  return steps;
}

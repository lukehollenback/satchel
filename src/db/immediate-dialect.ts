import { setImmediate } from "node:timers/promises";

import {
  CompiledQuery,
  type DatabaseConnection,
  type DialectAdapter,
  type Driver,
  type QueryResult,
  SqliteAdapter,
  SqliteDialect,
  type SqliteDialectConfig,
  SqliteDriver,
  type TransactionSettings,
} from "kysely";

/**
 * Kysely's SQLite dialect, except that every transaction takes the write lock when it begins unless
 * it is said to be read only, and that migrations run in a transaction.
 *
 * Kysely starts one with a plain BEGIN, which takes the write lock at the first write. If another
 * process wrote after this transaction's first read, SQLite then refuses the write at once, since
 * waiting could not help: what was read is out of date. A transaction that begins with the lock
 * waits for it up to the busy timeout, and nothing it reads can change until it ends.
 *
 * Statements also give way to the rest of the process now and then, see `GivingWay`.
 */
export class ImmediateSqliteDialect extends SqliteDialect {
  readonly #config: SqliteDialectConfig;

  constructor(config: SqliteDialectConfig) {
    super(config);
    this.#config = config;
  }

  override createDriver(): Driver {
    return new ImmediateSqliteDriver(this.#config);
  }

  override createAdapter(): DialectAdapter {
    return new TransactionalDdlAdapter();
  }
}

/**
 * SQLite can roll back schema changes, but Kysely's adapter says that it cannot, and its migrator
 * then uses no transaction. A process that died inside a migration would leave tables without a
 * record of them, and every later start would fail on the first table that exists already.
 *
 * All pending migrations share one transaction, in which `PRAGMA foreign_keys` has no effect. A
 * migration that rebuilds a table that others refer to has to allow for that.
 */
class TransactionalDdlAdapter extends SqliteAdapter {
  override get supportsTransactionalDdl(): boolean {
    return true;
  }
}

/** How long statements may follow each other before other work of the process gets its turn. */
const MAX_TURN_MS = 10;

/**
 * A connection that lets the event loop go on between statements. SQLite runs them on the main
 * thread and has nothing to wait for, so the thousands of one import would otherwise follow each
 * other without a gap, and no request would be answered for seconds (AC-A18). Nobody else can use
 * the connection meanwhile, so a transaction stays as whole as before.
 */
class GivingWay implements DatabaseConnection {
  readonly #connection: DatabaseConnection;
  #turnBegan = 0;

  constructor(connection: DatabaseConnection) {
    this.#connection = connection;
  }

  async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
    if (performance.now() - this.#turnBegan > MAX_TURN_MS) {
      await setImmediate();
      this.#turnBegan = performance.now();
    }
    return this.#connection.executeQuery<R>(query);
  }

  streamQuery<R>(query: CompiledQuery, chunkSize: number): AsyncIterableIterator<QueryResult<R>> {
    return this.#connection.streamQuery<R>(query, chunkSize);
  }
}

class ImmediateSqliteDriver extends SqliteDriver {
  #connection: GivingWay | null = null;

  override async acquireConnection(): Promise<DatabaseConnection> {
    this.#connection ??= new GivingWay(await super.acquireConnection());
    return this.#connection;
  }

  override async beginTransaction(
    connection: DatabaseConnection,
    { accessMode }: TransactionSettings = {},
  ): Promise<void> {
    const begin = accessMode === "read only" ? "begin" : "begin immediate";
    await connection.executeQuery(CompiledQuery.raw(begin));
  }
}

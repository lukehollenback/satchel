import {
  CompiledQuery,
  type DatabaseConnection,
  type Driver,
  SqliteDialect,
  type SqliteDialectConfig,
  SqliteDriver,
} from "kysely";

/**
 * Kysely's SQLite dialect, except that every transaction takes the write lock when it begins.
 *
 * Kysely starts one with a plain BEGIN, which takes the write lock at the first write. If another
 * process wrote after this transaction's first read, SQLite then refuses the write at once, since
 * waiting could not help: what was read is out of date. A transaction that begins with the lock
 * waits for it up to the busy timeout, and nothing it reads can change until it ends.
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
}

class ImmediateSqliteDriver extends SqliteDriver {
  override async beginTransaction(connection: DatabaseConnection): Promise<void> {
    await connection.executeQuery(CompiledQuery.raw("begin immediate"));
  }
}

import type { RawAccess } from "rivetkit/db";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/chord/sqlite";

/** Adapt Pi's SQLite contract to the actor's own transactional, durable database.
 * Rivet owns connection lifecycle; closing Pi storage must not close the actor DB.
 */
export function actorSqlite(raw: RawAccess): SqliteDatabase {
  function executor(db: RawAccess): SqliteExecutor {
    const all = async <T extends object>(sql: string, ...params: SqliteValue[]) =>
      await db.execute(sql, ...params) as unknown as T[];
    return {
      async exec(sql) { await db.execute(sql); },
      async run(sql, ...params) { await db.execute(sql, ...params); },
      all,
      async get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> { return (await all<T>(sql,...params))[0]; },
      async runCounted(sql,...params) {
        await db.execute(sql,...params);
        return Number((await all<{changes:number}>("SELECT changes() AS changes"))[0].changes);
      },
    };
  }
  const transaction = <T>(callback:(tx:SqliteExecutor)=>Promise<T>) =>
    raw.transaction(tx => callback(executor(tx)));
  return {
    ...executor(raw),
    runCounted: (sql,...params) => transaction(tx=>tx.runCounted(sql,...params)),
    transaction,
    async close() {},
  };
}

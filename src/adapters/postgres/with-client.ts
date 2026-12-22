import type pg from "pg";

/**
 * Runs `work` on a client of its own, for whatever needs several statements on one connection. The pool listens only to
 * its idle clients: without a listener here, a connection that ends in the middle of the work (a restart, the limit on
 * idle transactions) would end the process. With one, the statement at hand or the next one fails, and the pool closes
 * the client instead of handing it out again.
 */
export async function withClient<T>(pool: Pick<pg.Pool, "connect">, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let lost: Error | undefined;
  const onError = (error: Error): void => {
    lost ??= error;
  };
  client.on("error", onError);
  try {
    return await work(client);
  } finally {
    client.off("error", onError);
    client.release(lost);
  }
}

/** Commits what `work` did on the client, or rolls all of it back. */
export async function inTransaction<T>(client: Pick<pg.PoolClient, "query">, work: () => Promise<T>): Promise<T> {
  try {
    await client.query("BEGIN");
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    // A failed rollback must not hide why the transaction failed.
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

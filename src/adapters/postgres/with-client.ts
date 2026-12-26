import type pg from "pg";
import { connectionSilent } from "./unavailable.js";

/** Clients whose transaction could not be ended: nobody knows what their next statement would be part of. */
const unfinished = new WeakSet<object>();

/** Whether a transaction on the client may still be open, so that nothing else belongs on it. */
export const transactionLeftOpen = (client: object): boolean => unfinished.has(client);

/**
 * Runs `work` on a client of its own, for whatever needs several statements on one connection. The pool listens only to
 * its idle clients: without a listener here, a connection that ends in the middle of the work (a restart, the limit on
 * idle transactions) would end the process. With one, the statement at hand or the next one fails, and the pool closes
 * the client instead of handing it out again. So it does with one whose server went silent, or whose rollback failed.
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
  } catch (error) {
    if (connectionSilent(error)) lost ??= error;
    throw error;
  } finally {
    client.off("error", onError);
    client.release(lost ?? (unfinished.has(client) ? new Error("The transaction could not be ended") : undefined));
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
    // A silent server would let the rollback wait as well; closing the connection rolls back too.
    if (connectionSilent(error)) unfinished.add(client);
    // A failed rollback must not hide why the transaction failed.
    else await client.query("ROLLBACK").catch(() => unfinished.add(client));
    throw error;
  }
}

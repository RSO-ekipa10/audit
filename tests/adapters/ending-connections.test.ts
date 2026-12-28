import { createServer } from "node:net";
import type { AddressInfo, Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createMigrationPool, createPool } from "../../src/adapters/postgres/postgres-store.js";
import { databaseUnavailable } from "../../src/adapters/postgres/unavailable.js";
import { withClient } from "../../src/adapters/postgres/with-client.js";

/** A message of the PostgreSQL protocol: its letter, its length, its body. */
function message(letter: string, body: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeInt32BE(body.length + 4);
  return Buffer.concat([Buffer.from(letter), length, body]);
}

const READY = Buffer.concat([message("R", Buffer.alloc(4)), message("Z", Buffer.from("I"))]);
const ENDED = message("E", Buffer.from("SFATAL\0VFATAL\0C57P01\0Mterminating connection due to administrator command\0\0"));

let server: Server;

/** A server that is ready and gone in the same packet, as one that is told to stop while a connection opens. */
async function endingServer(): Promise<string> {
  server = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", () => socket.end(Buffer.concat([READY, ENDED])));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `postgres://someone@127.0.0.1:${(server.address() as AddressInfo).port}/any`;
}

afterEach(() => new Promise((resolve) => server.close(resolve)));

describe("a connection that ends in the moment it opens", () => {
  // Without a listener the pool's client would throw here, outside every promise, and end the process.
  it.each([
    ["the service", (url: string) => createPool(url, 2)],
    ["the migrations", createMigrationPool],
  ])("fails the work of %s as a database that is away, and the pool lets go of it", async (_whose, open) => {
    const pool = open(await endingServer());
    try {
      const failure = await withClient(pool, (client) => client.query("SELECT 1")).then(() => null, (error: unknown) => error);
      expect(databaseUnavailable(failure)).toBe(true);
      expect(pool.totalCount).toBe(0);
    } finally {
      await pool.end();
    }
  });
});

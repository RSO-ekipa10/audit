import { randomInt } from "node:crypto";
import { createServer } from "node:net";
import type { Server } from "node:net";

const FIRST = 20_000;
const BLOCK = 8;

/** False when somebody else has the port. */
const listens = (server: Server, port: number): Promise<boolean> =>
  new Promise((resolve) => {
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => resolve(true));
  });

/**
 * Seven ports for the servers of one test file, its own also while nobody listens on them. A free port the system gave
 * out is anybody's once it is closed: the servers of two runs on one machine did end up on each other's. These are below
 * the range the system takes them from, and the one before them stays open, which keeps another run away.
 */
export async function ownPorts(): Promise<{ ports: number[]; release: () => Promise<void> }> {
  for (;;) {
    const guard = createServer();
    const first = FIRST + BLOCK * randomInt(1250);
    if (await listens(guard, first)) {
      return { ports: Array.from({ length: BLOCK - 1 }, (_, n) => first + 1 + n), release: () => new Promise((resolve) => guard.close(() => resolve())) };
    }
  }
}

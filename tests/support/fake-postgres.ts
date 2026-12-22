import { createServer } from "node:net";
import type { Server, Socket } from "node:net";

/** One message of PostgreSQL's protocol: a letter, the length of the rest, the rest. */
function message(letter: string, body: Buffer | string = ""): Buffer {
  const rest = Buffer.from(body);
  const head = Buffer.alloc(5);
  head.write(letter, 0, "latin1");
  head.writeInt32BE(rest.length + 4, 1);
  return Buffer.concat([head, rest]);
}
const READY = message("Z", "I");
const DONE = message("C", "SELECT 0\0");

/**
 * A PostgreSQL that can fail: "well" lets everyone in and answers each statement with no rows, "hung" lets them in and
 * then says nothing, "silent" takes the connection and not even that. What a real one does is for the integration
 * tests; here it is about a server that goes away or stops answering.
 */
export class FakePostgres {
  /** The run-time settings each connection asked for. */
  readonly settings: Record<string, string>[] = [];
  /** All that was sent after those, statements and their values. */
  received = "";
  private readonly sockets = new Set<Socket>();
  private server: Server | null = null;

  constructor(
    private readonly port: number,
    public condition: "well" | "hung" | "silent",
  ) {}

  get open(): number {
    return this.sockets.size;
  }

  /** Listens, and returns the connection string. */
  async up(): Promise<string> {
    const server = createServer((socket) => this.serve(socket));
    this.server = server;
    await new Promise<void>((resolve) => server.listen(this.port, "127.0.0.1", resolve));
    return `postgres://audit@127.0.0.1:${this.port}/audit`;
  }

  /** Gone, with every connection. */
  async down(): Promise<void> {
    const { server } = this;
    if (server === null) return;
    this.server = null;
    this.sockets.forEach((socket) => socket.destroy());
    await new Promise((resolve) => server.close(resolve));
  }

  private serve(socket: Socket): void {
    this.sockets.add(socket.on("error", () => undefined));
    socket.on("close", () => this.sockets.delete(socket));

    let greeted = false;
    let unread = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      unread = Buffer.concat([unread, chunk]);
      if (this.condition === "silent") return;
      if (!greeted) {
        // The first message has no letter: length, protocol version, then names and values, each ended by a zero.
        const size = unread.readInt32BE(0);
        const words = unread.toString("utf8", 8, size).split("\0");
        unread = unread.subarray(size);
        this.settings.push(Object.fromEntries(words.flatMap((word, index) => (index % 2 === 0 && word !== "" ? [[word, words[index + 1] ?? ""]] : []))));
        greeted = true;
        socket.write(Buffer.concat([message("R", Buffer.alloc(4)), READY]));
      }
      while (unread.length >= 5 && unread.length > unread.readInt32BE(1)) {
        const end = unread.readInt32BE(1) + 1;
        const letter = unread.toString("latin1", 0, 1);
        this.received += unread.toString("utf8", 5, end);
        unread = unread.subarray(end);
        if (this.condition !== "well") continue;
        // A statement with values comes in parts, and is answered when Sync ends them.
        if (letter === "Q") socket.write(Buffer.concat([DONE, READY]));
        else if (letter === "S") socket.write(Buffer.concat([message("1"), message("2"), message("n"), DONE, READY]));
      }
    });
  }
}

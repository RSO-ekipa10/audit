import { createServer } from "node:net";
import type { Server, Socket } from "node:net";

/** What the broker was told about one delivery. */
export interface Verdict {
  subject: string;
  /** 1 for the first delivery of the message. */
  delivery: number;
  /** "+ACK", "-NAK" or "+TERM". */
  kind: string;
  /** With -NAK: how long the broker is asked to wait. */
  delayMs: number | null;
}

interface Message {
  subject: string;
  /** The block of headers as it is on the wire; "" without any. */
  headers: string;
  body: string;
  deliveries: number;
}

/** A pull request: up to `left` messages go to the subscription it named; `send` is false once nobody listens there. */
interface Pull {
  left: number;
  send: (message: Message, reply: string) => boolean;
}

interface Consumer {
  config: Record<string, unknown>;
  /** Not delivered yet, or given back. */
  waiting: Message[];
  /** Delivered and not judged yet, by the number in the reply subject. */
  inHand: Map<string, Message>;
  pulls: Pull[];
}

interface Stream {
  messages: Message[];
  consumers: Map<string, Consumer>;
}

type Send = (to: string, body: string, message?: { subject: string; reply: string; headers: string }) => boolean;

const missing = (what: "stream" | "consumer") => ({ error: { code: 404, err_code: what === "stream" ? 10_059 : 10_014, description: `${what} not found` } });

/** Whether a subscription's pattern, whose last token may be "*" or ">", takes the subject. */
const takes = (pattern: string, subject: string): boolean => (/\.[*>]$/.test(pattern) ? subject.startsWith(pattern.slice(0, -1)) : pattern === subject);

/**
 * As much of a NATS server with JetStream as audit's consumers use, so that a test without a container can take the
 * broker away and bring it back: durable pull consumers with explicit acknowledgement. Whether the real one agrees is
 * for the integration tests. A message given back comes again at once; the wait asked for is in `verdicts`.
 */
export class FakeNats {
  readonly verdicts: Verdict[] = [];
  /** Set, it takes connections and says nothing more, like a process that hangs. */
  silent = false;
  /** Set, it refuses whoever connects, like one that does not know its users yet. */
  refusing = false;
  /** Set, it answers with this to whoever wants to make or change a consumer. */
  creationError: { code: number; err_code: number; description: string } | null = null;
  /** Called with the subject of each request, before its answer. */
  onRequest: (subject: string) => void = () => undefined;
  private readonly streams = new Map<string, Stream>();
  private readonly sockets = new Set<Socket>();
  private server: Server | null = null;
  private delivered = 0;

  constructor(private readonly port: number) {}

  get url(): string {
    return `nats://127.0.0.1:${this.port}`;
  }

  /** How many connections there are now. */
  get open(): number {
    return this.sockets.size;
  }

  addStream(name: string): void {
    this.streams.set(name, { messages: [], consumers: new Map() });
  }

  /** The configuration a consumer was made with; undefined while there is none. */
  configOf(stream: string, consumer: string): Record<string, unknown> | undefined {
    return this.streams.get(stream)?.consumers.get(consumer)?.config;
  }

  publish(streamName: string, subject: string, event: unknown, headers: Record<string, string> = {}): void {
    const stream = this.streams.get(streamName);
    if (stream === undefined) throw new Error(`There is no stream ${streamName}`);
    const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`);
    const message = { subject, headers: lines.length === 0 ? "" : `NATS/1.0\r\n${lines.join("")}\r\n`, body: JSON.stringify(event), deliveries: 0 };
    stream.messages.push(message);
    for (const [name, consumer] of stream.consumers) {
      consumer.waiting.push({ ...message });
      this.deliver(streamName, name, consumer);
    }
  }

  /** Listens, and returns the address. */
  async up(): Promise<string> {
    const server = createServer((socket) => this.serve(socket));
    this.server = server;
    await new Promise<void>((resolve) => server.listen(this.port, "127.0.0.1", resolve));
    return this.url;
  }

  /** Gone, with every connection. The streams and the consumers' positions stay, as on the broker's disk. */
  async down(): Promise<void> {
    const { server } = this;
    if (server === null) return;
    this.server = null;
    for (const { consumers } of this.streams.values()) for (const consumer of consumers.values()) consumer.pulls = [];
    this.sockets.forEach((socket) => socket.destroy());
    await new Promise((resolve) => server.close(resolve));
  }

  private serve(socket: Socket): void {
    this.sockets.add(socket.setNoDelay(true).on("error", () => undefined));
    socket.on("close", () => this.sockets.delete(socket));
    if (this.silent) return;
    const subscriptions = new Map<string, string>();
    const send: Send = (to, body, { subject, reply, headers } = { subject: to, reply: "", headers: "" }) => {
      const sid = [...subscriptions].find(([, pattern]) => takes(pattern, to))?.[0];
      if (sid === undefined) return false;
      // MSG <subject> <sid> [reply] <size>, HMSG <subject> <sid> [reply] <size of the headers> <size with them>
      const line = [headers ? "HMSG" : "MSG", subject, sid, ...(reply ? [reply] : []), ...(headers ? [Buffer.byteLength(headers)] : []), Buffer.byteLength(headers + body)];
      socket.write(`${line.join(" ")}\r\n${headers}${body}\r\n`);
      return true;
    };
    socket.write(`INFO ${JSON.stringify({ server_id: "FAKE", version: "2.15.2", proto: 1, headers: true, max_payload: 1_048_576, jetstream: true })}\r\n`);

    let unread = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      if (this.silent) return;
      unread = Buffer.concat([unread, chunk]);
      for (let end = unread.indexOf("\r\n"); end !== -1; end = unread.indexOf("\r\n")) {
        const [verb, ...words] = unread.toString("utf8", 0, end).split(" ");
        const start = end + 2;
        const size = verb === "PUB" ? Number(words.at(-1)) : null;
        if (size !== null && unread.length < start + size + 2) return;
        const body = size === null ? "" : unread.toString("utf8", start, start + size);
        unread = unread.subarray(size === null ? start : start + size + 2);

        const [first = "", second = ""] = words;
        if (this.refusing) socket.end("-ERR 'Authorization Violation'\r\n");
        else if (verb === "PING") socket.write("PONG\r\n");
        else if (verb === "SUB") subscriptions.set(words.at(-1) ?? "", first);
        else if (verb === "UNSUB" && second === "") subscriptions.delete(first);
        else if (verb === "PUB" && first.startsWith("$JS.ACK.")) this.judge(first, body);
        else if (verb === "PUB") this.answer(first, words.length === 3 ? second : "", body, send);
      }
    });
  }

  /** $JS.API.INFO, $JS.API.CONSUMER.{CREATE,INFO,MSG.NEXT}.<stream>.<consumer>. */
  private answer(subject: string, reply: string, body: string, send: Send): void {
    this.onRequest(subject);
    const say = (value: unknown): void => void send(reply, JSON.stringify(value));
    if (subject === "$JS.API.INFO") {
      say({ memory: 0, storage: 0, streams: 0, consumers: 0, limits: {}, api: { total: 0, errors: 0 } });
      return;
    }
    const [action, streamName = "", name = ""] = subject.replace("$JS.API.CONSUMER.", "").replace("MSG.NEXT", "NEXT").split(".");
    const stream = this.streams.get(streamName);
    if (stream === undefined) {
      say(missing("stream"));
      return;
    }
    if (action === "CREATE" && this.creationError !== null) {
      say({ error: this.creationError });
      return;
    }
    if (action === "CREATE" && !stream.consumers.has(name)) {
      const { config } = JSON.parse(body) as { config: Record<string, unknown> };
      const waiting = config["deliver_policy"] === "all" ? stream.messages.map((message) => ({ ...message })) : [];
      stream.consumers.set(name, { config, waiting, inHand: new Map(), pulls: [] });
    }
    const consumer = stream.consumers.get(name);
    if (consumer === undefined) {
      say(missing("consumer"));
      return;
    }
    if (action === "NEXT") {
      consumer.pulls.push({ left: (JSON.parse(body) as { batch: number }).batch, send: ({ subject: about, headers, body: event }, to) => send(reply, event, { subject: about, reply: to, headers }) });
      this.deliver(streamName, name, consumer);
      return;
    }
    const none = { consumer_seq: 0, stream_seq: 0 };
    say({ stream_name: streamName, name, created: new Date(0), config: consumer.config, delivered: none, ack_floor: none, num_ack_pending: 0, num_redelivered: 0, num_waiting: 0, num_pending: consumer.waiting.length });
  }

  private deliver(streamName: string, name: string, consumer: Consumer): void {
    for (let pull = consumer.pulls[0]; pull !== undefined && consumer.waiting.length > 0; pull = consumer.pulls[0]) {
      const message = consumer.waiting[0] as Message;
      const number = this.delivered + 1;
      if (!pull.send(message, `$JS.ACK.${streamName}.${name}.${message.deliveries + 1}.1.${number}.0.${consumer.waiting.length - 1}`)) {
        consumer.pulls.shift();
        continue;
      }
      consumer.waiting.shift();
      message.deliveries += 1;
      this.delivered = number;
      consumer.inHand.set(String(number), message);
      pull.left -= 1;
      if (pull.left <= 0) consumer.pulls.shift();
    }
  }

  private judge(reply: string, body: string): void {
    const [, , streamName = "", name = "", , , number = ""] = reply.split(".");
    const consumer = this.streams.get(streamName)?.consumers.get(name);
    const message = consumer?.inHand.get(number);
    if (consumer === undefined || message === undefined) return;
    consumer.inHand.delete(number);
    const [kind = "", options] = body.split(" ");
    const delay = kind === "-NAK" && options !== undefined ? (JSON.parse(options) as { delay: number }).delay / 1_000_000 : null;
    this.verdicts.push({ subject: message.subject, delivery: message.deliveries, kind, delayMs: delay });
    if (kind !== "-NAK") return;
    consumer.waiting.push(message);
    this.deliver(streamName, name, consumer);
  }
}

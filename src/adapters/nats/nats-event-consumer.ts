import { AckPolicy, DeliverPolicy, JetStreamApiCodes, JetStreamApiError, jetstream, jetstreamManager } from "@nats-io/jetstream";
import type { ConsumerMessages, JsMsg } from "@nats-io/jetstream";
import { connect, deadline, nanos } from "@nats-io/transport-node";
import type { NatsConnection } from "@nats-io/transport-node";
import type { ConsumedEventHandler, Logger } from "../../usecases/ports.js";
import { handleDelivery } from "../events/delivery.js";

/** A durable consumer: where it reads and what it does with an event. */
export interface ConsumerSpec {
  stream: string;
  /** The broker keeps the position under this name, across restarts. */
  durable: string;
  filterSubject: string;
  handler: ConsumedEventHandler;
}

export interface NatsEventConsumerOptions {
  /** The first wait after a failure, doubling up to maxRetryMs. */
  retryMs?: number;
  maxRetryMs?: number;
}

/** A message not acknowledged this long is delivered again: longer than a handler ever needs. */
export const ACK_WAIT_MS = 60_000;
// A broker that says nothing must not hold up a shutdown, which has 10 s for everything: the client itself waits 20 s for
// a connection, and for ever for the end of a drain.
const CONNECTION_WAIT_MS = 3000;
const CLOSE_WAIT_MS = 2000;

/**
 * A header of a message; null without one. The client reads the headers only when they are asked for, and throws over a
 * name that none may have. The event is as good as any other, and an error here would end the loop: the message would
 * come again for ever and hold up those behind it.
 */
function header(message: JsMsg, name: string): string | null {
  try {
    return message.headers?.get(name) || null;
  } catch {
    return null;
  }
}

const streamMissing = (error: unknown): boolean => error instanceof JetStreamApiError && error.apiError().err_code === JetStreamApiCodes.StreamNotFound;

/** The broker is there and does not take what this version asks for. With a 5xx it is only busy or still starting. */
const isRefusal = (error: unknown): boolean => error instanceof JetStreamApiError && !streamMissing(error) && error.apiError().code < 500;

/**
 * Durable JetStream consumers with an inbox behind them (ADR-053), one per stream audit reads. Each runs in a loop of its
 * own, so one that cannot start (its stream does not exist yet, the broker refuses) holds back neither the others nor
 * the service: it is logged and tried again after a growing wait. Messages are handled one at a time, in order, and
 * acknowledged once their handler resolved (delivery.ts). A new durable consumer starts at the stream's first message,
 * so events from before audit existed are recorded too.
 */
export class NatsEventConsumer {
  private connection: Promise<NatsConnection> | null = null;
  private stopping = false;
  private loops: Promise<void>[] = [];
  private readonly reading = new Set<ConsumerMessages>();
  private readonly outcomes = new Map<string, "read" | "refused">();
  private readonly sleepers = new Set<() => void>();

  constructor(
    private readonly url: string,
    private readonly logger: Logger,
    private readonly specs: readonly ConsumerSpec[],
    private readonly options: NatsEventConsumerOptions = {},
  ) {}

  /**
   * The durables that the broker has refused since the start and that have not read once: a fault of this version, which must not
   * take the place of one that reads. One that has read stays out of this, whatever comes later.
   */
  refused(): string[] {
    return this.specs.map(({ durable }) => durable).filter((durable) => this.outcomes.get(durable) === "refused");
  }

  /** Starts a loop per consumer and returns; it never throws. */
  start(): void {
    if (this.loops.length > 0) return;
    this.stopping = false;
    this.loops = this.specs.map((spec) => this.consume(spec));
  }

  /** Ends the loops after the message each is handling, gives the fetched ones back, then closes the connection. */
  async stop(): Promise<void> {
    this.stopping = true;
    for (const wake of this.sleepers) wake();
    for (const messages of this.reading) messages.stop();
    await Promise.all(this.loops);
    this.loops = [];
    const connection = this.connection;
    this.connection = null;
    const nc = await connection?.catch(() => null);
    if (nc && !nc.isClosed()) await deadline(nc.drain(), CLOSE_WAIT_MS).catch(() => nc.close());
  }

  /**
   * One connection for every loop. A failed attempt is forgotten, and so is a connection the client closed for good, as
   * it does when the broker turns it away twice; the next round then connects anew.
   */
  private connect(): Promise<NatsConnection> {
    if (this.connection !== null) return this.connection;
    const attempt: Promise<NatsConnection> = connect({ servers: this.url, name: "audit-consumers", maxReconnectAttempts: -1, timeout: CONNECTION_WAIT_MS }).then(
      (nc) => {
        void nc.closed().then(forget);
        return nc;
      },
      (error: unknown) => {
        forget();
        throw error;
      },
    );
    const forget = (): void => {
      if (this.connection === attempt) this.connection = null;
    };
    this.connection = attempt;
    return attempt;
  }

  private async consume(spec: ConsumerSpec): Promise<void> {
    let failures = 0;
    while (!this.stopping) {
      try {
        const nc = await this.connect();
        // Not add(): it refuses a durable that a version before this one made with other settings, and then nothing is read.
        await (await jetstreamManager(nc)).consumers.addOrUpdate(spec.stream, {
          durable_name: spec.durable,
          filter_subject: spec.filterSubject,
          ack_policy: AckPolicy.Explicit,
          deliver_policy: DeliverPolicy.All,
          ack_wait: nanos(ACK_WAIT_MS),
          max_deliver: -1,
          // No limit: at the usual 1000, the waiting events of one tenant that cannot be stored would stop all others.
          max_ack_pending: -1,
        });
        // abort_on_missing_resource: when the stream or the consumer is deleted underneath (its owner made the stream
        // again, an operator, lost broker storage), the iteration throws instead of waiting forever for a consumer nobody
        // creates; the next round creates it again.
        // Ten at a time: with fewer than three the client asks a consumer that is gone again and again without a pause, and
        // never finds out. This way it does after 45 s at most.
        const messages = await (await jetstream(nc).consumers.get(spec.stream, spec.durable)).consume({ max_messages: 10, abort_on_missing_resource: true });
        this.reading.add(messages);
        // stop() went through the readers before this one was among them.
        if (this.stopping) messages.stop();
        failures = 0;
        this.outcomes.set(spec.durable, "read");
        this.logger.info({ stream: spec.stream, durable: spec.durable, filter: spec.filterSubject }, "Consuming events");
        try {
          for await (const message of messages) {
            // After stop() the client still hands out what it had fetched. Given back, it goes to the next instance at once
            // and not only when its time for an acknowledgement is over.
            if (this.stopping) {
              message.nak();
              continue;
            }
            const delivery = {
              data: message.data,
              subject: message.subject,
              traceparent: header(message, "traceparent"),
              deliveryCount: message.info.deliveryCount,
              ack: () => message.ack(),
              nak: (delayMs?: number) => message.nak(delayMs),
              term: (reason?: string) => message.term(reason),
            };
            await handleDelivery(delivery, spec.handler, this.logger);
          }
        } finally {
          this.reading.delete(messages);
        }
      } catch (error) {
        failures += 1;
        if (isRefusal(error) && this.outcomes.get(spec.durable) !== "read") this.outcomes.set(spec.durable, "refused");
        // A stream that does not exist yet is normal while its owner has not started: no stack trace for that.
        const fields = { stream: spec.stream, durable: spec.durable, attempt: failures };
        if (streamMissing(error)) this.logger.warn(fields, "The stream of a consumer does not exist yet; trying again");
        else this.logger.warn({ ...fields, err: error }, "A consumer failed; trying again");
      }
      if (!this.stopping) await this.sleep(Math.min(this.options.maxRetryMs ?? 30_000, (this.options.retryMs ?? 2000) * 2 ** Math.min(Math.max(failures - 1, 0), 10)));
    }
  }

  /** A pause that stop() cuts short. */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        this.sleepers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.sleepers.add(wake);
    });
  }
}

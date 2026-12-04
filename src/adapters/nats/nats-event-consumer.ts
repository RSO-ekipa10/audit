import { AckPolicy, DeliverPolicy, JetStreamApiCodes, JetStreamApiError, jetstream, jetstreamManager } from "@nats-io/jetstream";
import type { ConsumerMessages } from "@nats-io/jetstream";
import { connect, nanos } from "@nats-io/transport-node";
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

// A message not acknowledged this long is delivered again: longer than a handler ever needs.
const ACK_WAIT_MS = 60_000;

const streamMissing = (error: unknown): boolean => error instanceof JetStreamApiError && error.apiError().err_code === JetStreamApiCodes.StreamNotFound;

/**
 * Durable JetStream consumers with an inbox behind them (ADR-053), one per stream audit reads. Each runs in a loop of its
 * own, so one that cannot start (its stream does not exist yet, the broker refuses) holds back neither the others nor
 * the service: it is logged and tried again after a growing wait. Messages are handled one at a time, in order, and acknowledged once their handler
 * resolved (delivery.ts). A new durable consumer starts at the stream's first message, so events from before audit
 * existed are recorded too.
 */
export class NatsEventConsumer {
  private connection: Promise<NatsConnection> | null = null;
  private stopping = false;
  private loops: Promise<void>[] = [];
  private readonly reading = new Set<ConsumerMessages>();
  private readonly sleepers = new Set<() => void>();

  constructor(
    private readonly url: string,
    private readonly logger: Logger,
    private readonly specs: readonly ConsumerSpec[],
    private readonly options: NatsEventConsumerOptions = {},
  ) {}

  /** Starts a loop per consumer and returns; it never throws. */
  start(): void {
    if (this.loops.length > 0) return;
    this.stopping = false;
    this.loops = this.specs.map((spec) => this.consume(spec));
  }

  /** Ends the loops after the message each is handling, then closes the connection. */
  async stop(): Promise<void> {
    this.stopping = true;
    for (const wake of this.sleepers) wake();
    for (const messages of this.reading) messages.stop();
    await Promise.all(this.loops);
    this.loops = [];
    const connection = this.connection;
    this.connection = null;
    const nc = await connection?.catch(() => null);
    if (nc && !nc.isClosed()) await nc.drain().catch(() => undefined);
  }

  /** One connection for every loop; a failed attempt is forgotten, so the next round connects anew. */
  private connect(): Promise<NatsConnection> {
    this.connection ??= connect({ servers: this.url, name: "audit-consumers", maxReconnectAttempts: -1 }).catch((error: unknown) => {
      this.connection = null;
      throw error;
    });
    return this.connection;
  }

  private async consume(spec: ConsumerSpec): Promise<void> {
    let failures = 0;
    while (!this.stopping) {
      try {
        const nc = await this.connect();
        await (await jetstreamManager(nc)).consumers.add(spec.stream, {
          durable_name: spec.durable,
          filter_subject: spec.filterSubject,
          ack_policy: AckPolicy.Explicit,
          deliver_policy: DeliverPolicy.All,
          ack_wait: nanos(ACK_WAIT_MS),
          max_deliver: -1,
        });
        // abort_on_missing_resource: when the stream or the consumer is deleted underneath (its owner made the stream
        // again, an operator, lost broker storage), the iteration throws instead of waiting forever for a consumer nobody
        // creates; the next round creates it again.
        const messages = await (await jetstream(nc).consumers.get(spec.stream, spec.durable)).consume({ max_messages: 10, abort_on_missing_resource: true });
        this.reading.add(messages);
        failures = 0;
        this.logger.info({ stream: spec.stream, durable: spec.durable, filter: spec.filterSubject }, "Consuming events");
        try {
          for await (const message of messages) {
            const delivery = {
              data: message.data,
              subject: message.subject,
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
        // A stream that does not exist yet is normal while its owner has not started: no stack trace for that.
        const fields = { stream: spec.stream, durable: spec.durable, attempt: failures };
        if (streamMissing(error)) this.logger.warn(fields, "The stream of a consumer does not exist yet; trying again");
        else this.logger.warn({ ...fields, err: error }, "A consumer failed; trying again");
      }
      if (!this.stopping) await this.sleep(Math.min(this.options.maxRetryMs ?? 30_000, (this.options.retryMs ?? 2000) * 2 ** Math.min(failures, 10)));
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

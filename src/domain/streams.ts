// One JetStream stream per publishing service (ADR-053), with one durable consumer of audit's on each. The same four
// are in contracts/asyncapi.yaml; tests/contracts compares the two.

export interface ConsumedStream {
  /** Created by its publisher, never by audit. */
  stream: string;
  /** chance.<service>.<Event>.<tenantId>. */
  subjects: string;
  /** The durable consumer's name, which is also the "consumer" of its inbox rows. */
  consumer: string;
}

export const CONSUMED_STREAMS: readonly ConsumedStream[] = [
  { stream: "TENANTS", subjects: "chance.tenants.>", consumer: "audit-tenants" },
  { stream: "PAYMENTS", subjects: "chance.payments.>", consumer: "audit-payments" },
  { stream: "MARKETS", subjects: "chance.markets.>", consumer: "audit-markets" },
  { stream: "TRADING", subjects: "chance.trading.>", consumer: "audit-trading" },
];

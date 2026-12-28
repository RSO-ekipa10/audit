# audit: contracts

`openapi.yaml` (OpenAPI 3.1) is the tenant admin's API, `asyncapi.yaml` (AsyncAPI 3.0) the channels audit reads. Both
came before the code, and `tests/contracts` holds the code to them. This page says what the log holds and how its hash
chain works, so that anyone can check a log without this service's code.

## What audit records

audit reads **every business event** of tenants, payments, markets and trading and keeps one **entry** per event in
the log of the event's tenant. It publishes nothing and no endpoint writes: events alone fill the log, away from any
request, so a slow or failing audit never holds up a trade or a deposit.

| Field | Meaning |
|---|---|
| `seq` | 1, 2, 3 ... per tenant without gaps, given when the entry is appended (under a lock per tenant) |
| `eventId` | The CloudEvent `id`, unique per tenant: an event the broker delivers twice is one entry |
| `eventType`, `source` | The CloudEvent `type` and `source`, whatever they are, a type audit never saw included |
| `subject` | The event's main id: the first of `marketId`, `depositId`, `withdrawalId`, `userId` and `tenantId` in its data, in this order; `userId` for `MemberJoined`; else the tenant id. Until 28 December 2026 a `MemberJoined` through a share link had the link's market here, and entries are never rewritten: the `actor` finds those joins |
| `actor` | Who did it: the first of `actorId`, `changedBy`, `closedBy`, `resolvedBy`, `userId` and `adminId` in the data; `creatorId` for `MarketOpened` and `MarketFunded`; else null. Until 26 December 2026 only `actorId`, `userId` and `adminId` counted, and entries are never rewritten: an older `MemberRoleChanged` names the member as the actor, `changedBy` in its `payload` is right |
| `occurredAt`, `recordedAt` | The CloudEvent `time` (the recording time for an event without one), and when audit stored it |
| `correlationId`, `causationId` | The CloudEvent extensions: they follow one business operation, such as a market's resolution and the payouts after it, across services |
| `payload` | The event's `data` as it arrived. Users are in it as ids, without a name or an e-mail address. It also holds three texts that people write, for good: the `question` of a market, the `name` of an organization and the `reason` of a suspension |
| `prevHash`, `hash` | The hash chain (below) |

A message that is no CloudEvent with `specversion` `1.0`, an `id`, a `type`, a `source` and a UUID `tenantid` is
logged and terminated, never recorded, and so is one whose data a database cannot keep (a NUL character in a text,
nesting deeper than 64 levels). A text of 256 characters or more never becomes a `subject`, `actor`, `correlationId`
or `causationId`; the data stays whole in `payload`.

### Consumed subjects

One JetStream stream per publisher (ADR-053), and on each one durable pull consumer `audit-<service>`:

| Stream | Subjects | Events audit knows (any other is recorded too) |
|---|---|---|
| `TENANTS` | `chance.tenants.>` | TenantCreated, TenantSuspended, TenantReactivated, MemberJoined, MemberRoleChanged |
| `PAYMENTS` | `chance.payments.>` | DepositSucceeded, DepositFailed, WithdrawalSucceeded, WithdrawalFailed |
| `MARKETS` | `chance.markets.>` | MarketOpened, MarketClosed, MarketResolved, ShareLinkCreated, ShareLinkRevoked |
| `TRADING` | `chance.trading.>` | MarketFunded, TradeExecuted, MarketSettled, WithdrawalRefunded |

A message is acknowledged once its entry is committed, and the event id is stored in that same transaction (an inbox),
so a redelivery changes nothing. A stream that is not there yet is logged and asked for again. `TenantCreated` makes
the tenant's schema and becomes its first entry; an event of a tenant without a schema is acknowledged negatively with
a delay and comes back after `TenantCreated` is done.

The inbox knows an event by the consumer and the event id, so publishers must keep ids unique across tenants, as the
UUIDv7 every service gives each event does: one id sent for two tenants on one stream would look like a redelivery, and
the second event would be lost. An id another stream's consumer recorded already is logged and skipped, not recorded
twice. The inbox keeps an id a day longer than the streams keep a message (`STREAM_MAX_AGE_DAYS`, 30 days); the entry
keeps it for good, so the same id is refused later too.

## Append-only

No entry is ever changed or deleted, and the log is never purged or shortened: there is no retention. That is the
point of an audit log. Its readers must be able to trust that it shows what happened, and a log its own service could
rewrite proves nothing. Three layers keep it so:

1. No code path changes or deletes an entry: the use cases append and read, nothing else.
2. The tenant migration installs a trigger that raises an error on `UPDATE`, `DELETE` and `TRUNCATE` of
   `audit_entries`, even for a statement that would touch no row. It stops every such statement while it is enabled,
   but it is no wall against the table's owner: the service's own login makes the table in its migrations, so it owns
   it and can disable or drop the trigger. An integration test against PostgreSQL proves the trigger.
3. The hash chain shows a change made anyway, e.g. by someone with the service's database login (its `DATABASE_URL`):
   the entries after it no longer chain. It cannot show a rewrite that also recomputes every later hash, which that
   login allows as well; to notice one, keep the newest entry's `hash` where the database cannot reach. A login that
   does not own the tables (the owner only migrating) would narrow this; the service has none yet.

## The hash chain

Each entry holds the previous entry's hash (`prevHash`) and its own (`hash`). Changing, removing, inserting or
reordering an entry breaks every hash from that point on.

**The rule.** Take the entry's fields except `hash` and `recordedAt`:

1. Put them into one JSON object under the names of their database columns: `actor`, `causation_id`,
   `correlation_id`, `event_id`, `event_type`, `occurred_at`, `payload`, `prev_hash`, `seq`, `source`, `subject`.
   `occurred_at` is the UTC time with milliseconds (`2026-11-01T09:00:00.000Z`), `seq` a JSON number, `prev_hash` the
   64 hex digits; `actor`, `correlation_id` and `causation_id` are `null` when absent, and `payload` is the event's data.
2. Write it as the **canonical text**: the keys of every object sorted by UTF-16 code unit (alphabetical for ASCII
   keys), no whitespace, strings and numbers as ECMAScript's `JSON.stringify` writes them, encoded as UTF-8.
3. `hash = SHA-256( prev_hash as 32 bytes || canonical text )`, as lower-case hex. Before `seq` 1 the previous hash is
   32 zero bytes (64 zeros in hex).

**A worked example**, a tenant's first entry. Its canonical text, on one line:

```
{"actor":null,"causation_id":"req-1","correlation_id":"corr-1","event_id":"018f3c1e-7a00-7000-8000-00000000e001","event_type":"si.chance.tenants.TenantCreated.v1","occurred_at":"2026-11-01T09:00:00.000Z","payload":{"createdAt":"2026-11-01T09:00:00.000Z","name":"Acme","slug":"acme","tenantId":"018f3c1e-7a00-7000-8000-0000000000aa"},"prev_hash":"0000000000000000000000000000000000000000000000000000000000000000","seq":1,"source":"/chance/tenants","subject":"018f3c1e-7a00-7000-8000-0000000000aa"}
```

hashes to `df5f8278c63623e014f9c0efd15bb3d97698f255aabbd7201e9a29160cb0dfed`. The same in Python, for any item of
`GET /v1/audit`:

```python
import hashlib, json

def entry_hash(entry):
    text = json.dumps({
        "actor": entry["actor"], "causation_id": entry["causationId"], "correlation_id": entry["correlationId"],
        "event_id": entry["eventId"], "event_type": entry["eventType"], "occurred_at": entry["occurredAt"],
        "payload": entry["payload"], "prev_hash": entry["prevHash"], "seq": entry["seq"],
        "source": entry["source"], "subject": entry["subject"],
    }, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(bytes.fromhex(entry["prevHash"]) + text.encode("utf-8")).hexdigest()
```

The API's `occurredAt` already is the UTC time with milliseconds. Python writes a few numbers differently from
JavaScript (`1e+21`, for one), but events carry ids, texts and small whole numbers, where both agree.

**Verifying.** `GET /v1/audit/verify` recomputes the caller's tenant's chain on the server and answers e.g.
`{"valid": true, "entries": 1042, "brokenAtSeq": null, "next": null}`. For a broken chain `valid` is false and
`brokenAtSeq` the first wrong entry: the changed entry itself, or after a removed one the entry behind the gap. A log of
more than 100 000 entries is checked in pieces: `next` is then `{"after": 100000, "hash": "..."}`, the parameters of the
request for the next piece, and the log holds when every piece does, up to the one with `"next": null`. To verify without
trusting the server, page through `GET /v1/audit` and check from the oldest entry up that `seq` grows by 1 from 1, that
each `prevHash` is the previous entry's `hash` (the first one 64 zeros), and that `entry_hash(entry) == hash`.

**What it cannot prove.** Entries cut off at the end leave a valid chain, and so does a change followed by new hashes
for everything after it. Now and then, keep the newest entry's `hash` and `seq` somewhere else (a ticket, a signed
message): a log that no longer has that hash at that `seq` was changed, which `verify` with the two as `hash` and `after`
tells. The recording time is left out of the hash so that clock skew can be corrected without breaking the chain; it
proves nothing about when an event occurred.

## The API

`GET /v1/audit` lists the caller's tenant's entries newest first, filtered by `type` (exact; repeated or comma-separated),
`from` and `to` (on `occurredAt`), `correlationId`, `actor` and `subject`, in pages of `limit` (1 to 500, 50 by default)
continued by `cursor`. `GET /v1/audit/verify` checks the chain. Both need the role `tenant-admin`, and the tenant
comes from the token alone, never from the request, so no filter reaches another tenant's log. `openapi.yaml` has the
full description.

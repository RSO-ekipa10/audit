-- The shared schema: what belongs to no single tenant. Each tenant's log lives in a schema of its own
-- (migrations/tenant). Times come from the service; the constraints are the last guard (DM-10), and foreign keys stay
-- inside this database (DM-02). The runner itself makes shared.schema_migrations before this file runs, and every
-- tenant schema gets one of its own. Audit publishes nothing, so there is no outbox.

CREATE SCHEMA IF NOT EXISTS shared;

-- The tenants with a schema. The row is written in the transaction that creates and migrates the schema (the
-- TenantCreated consumer), so a listed tenant always has its schema, and the start applies every tenant file to every
-- listed schema: the schemas cannot drift apart.
CREATE TABLE shared.tenant_registry (
    tenant_id   uuid        PRIMARY KEY,
    schema_name text        NOT NULL CONSTRAINT tenant_registry_schema_format CHECK (schema_name ~ '^tenant_[0-9a-f]{32}$'),
    created_at  timestamptz NOT NULL,
    CONSTRAINT tenant_registry_schema_key UNIQUE (schema_name),
    -- Nothing but the id decides the name.
    CONSTRAINT tenant_registry_schema_matches_id CHECK (schema_name = 'tenant_' || replace(tenant_id::text, '-', ''))
);

-- Consumed events (ADR-053): the id goes in with the entry it produced, so a redelivery changes nothing. Keyed by the
-- durable consumer of each stream too, since an event id is unique only within its publisher.
CREATE TABLE shared.inbox (
    consumer     text        NOT NULL CONSTRAINT inbox_consumer_length CHECK (char_length(consumer) BETWEEN 1 AND 100),
    event_id     text        NOT NULL CONSTRAINT inbox_event_id_length CHECK (char_length(event_id) BETWEEN 1 AND 255),
    event_type   text        NOT NULL,
    processed_at timestamptz NOT NULL,
    PRIMARY KEY (consumer, event_id)
);

CREATE INDEX inbox_processed_idx ON shared.inbox (processed_at);

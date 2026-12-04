-- One tenant's audit log. Runs once per tenant schema with that schema alone on the search path, so no name is
-- qualified. A row is written once, in the order audit recorded the events, and never changes. contracts/README.md
-- describes the fields and the exact hash rule.
--
--   seq        1, 2, 3 ... per tenant with no gaps: assigned in the appending transaction under a per-tenant advisory
--              lock, so two appends never share a number and a rollback leaves no hole.
--   event_id   the CloudEvent id; unique, so a redelivered event stays one entry.
--   subject    marketId, depositId, withdrawalId, userId or tenantId of the data, the first present.
--   actor      actorId, userId or adminId of the data, or null.
--   payload    the data as received. Events carry ids, never names or e-mail addresses (DM-14).
--   prev_hash  the previous entry's hash, 64 zeros for seq 1; hash covers it and every other column but recorded_at.
CREATE TABLE audit_entries (
    seq            bigint      PRIMARY KEY CONSTRAINT audit_entries_seq_positive CHECK (seq >= 1),
    event_id       text        NOT NULL CONSTRAINT audit_entries_event_id_key UNIQUE
                               CONSTRAINT audit_entries_event_id_length CHECK (char_length(event_id) BETWEEN 1 AND 255),
    event_type     text        NOT NULL CONSTRAINT audit_entries_event_type_length CHECK (char_length(event_type) BETWEEN 1 AND 255),
    source         text        NOT NULL CONSTRAINT audit_entries_source_length CHECK (char_length(source) BETWEEN 1 AND 255),
    subject        text        NOT NULL CONSTRAINT audit_entries_subject_length CHECK (char_length(subject) BETWEEN 1 AND 255),
    actor          text        CONSTRAINT audit_entries_actor_length CHECK (actor IS NULL OR char_length(actor) BETWEEN 1 AND 255),
    occurred_at    timestamptz NOT NULL,
    recorded_at    timestamptz NOT NULL,
    correlation_id text        CONSTRAINT audit_entries_correlation_id_length CHECK (correlation_id IS NULL OR char_length(correlation_id) BETWEEN 1 AND 255),
    causation_id   text        CONSTRAINT audit_entries_causation_id_length CHECK (causation_id IS NULL OR char_length(causation_id) BETWEEN 1 AND 255),
    payload        jsonb       NOT NULL,
    prev_hash      text        NOT NULL CONSTRAINT audit_entries_prev_hash_format CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
    hash           text        NOT NULL CONSTRAINT audit_entries_hash_format CHECK (hash ~ '^[0-9a-f]{64}$'),
    -- The zero hash belongs to seq 1 and to nothing else.
    CONSTRAINT audit_entries_genesis CHECK ((seq = 1) = (prev_hash = repeat('0', 64)))
);

-- One index per filter of GET /v1/audit, ending in seq DESC because the list is newest first. The primary key serves
-- the unfiltered list and the cursor.
CREATE INDEX audit_entries_type_idx        ON audit_entries (event_type, seq DESC);
CREATE INDEX audit_entries_subject_idx     ON audit_entries (subject, seq DESC);
CREATE INDEX audit_entries_actor_idx       ON audit_entries (actor, seq DESC) WHERE actor IS NOT NULL;
CREATE INDEX audit_entries_correlation_idx ON audit_entries (correlation_id, seq DESC) WHERE correlation_id IS NOT NULL;
CREATE INDEX audit_entries_occurred_idx    ON audit_entries (occurred_at, seq);

-- Append-only, for the service's own database user as well. The trigger fires per statement, so even a statement that
-- would touch no row is refused. No code path changes or deletes an entry (there is no retention job either); this is
-- the guard underneath, and the hash chain shows a change made by someone allowed to drop the trigger, unless they also
-- recompute every later hash.
CREATE FUNCTION audit_entries_refuse_change() RETURNS trigger
    LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'audit_entries is append-only: % is not allowed', TG_OP
        USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER audit_entries_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_entries
    FOR EACH STATEMENT EXECUTE FUNCTION audit_entries_refuse_change();

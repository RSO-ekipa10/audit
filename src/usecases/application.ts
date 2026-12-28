import { Unavailable } from "./errors.js";
import { listEntries } from "./list-entries.js";
import type { EntryPage, ListInput } from "./list-entries.js";
import type { UseCaseDeps } from "./ports.js";
import { verifyAuditChain } from "./verify-chain.js";
import type { VerifiedPiece, VerifyOptions } from "./verify-chain.js";

/** What the web layer calls. It knows nothing of ports, repositories or the broker, so HTTP stays in src/web alone. */
export interface UseCases {
  listEntries(tenantId: string, input: ListInput): Promise<EntryPage>;
  /** Checks a piece of the log, of verifyMaxEntries at most. */
  verifyChain(tenantId: string, options?: Pick<VerifyOptions, "after" | "signal">): Promise<VerifiedPiece>;
}

/** Verifications one process runs at a time. A check reads up to verifyMaxEntries, so more of them would crowd the consumers out of the pool. */
export const MAX_CONCURRENT_VERIFIES = 2;
/** Seconds a caller refused with verify_busy waits before asking again. */
export const VERIFY_BUSY_RETRY_SECONDS = 5;

export interface UseCaseOptions {
  /** MAX_CONCURRENT_VERIFIES unless given. */
  maxConcurrentVerifies?: number;
  /** VERIFY_MAX_ENTRIES unless given. */
  verifyMaxEntries?: number | undefined;
}

export function createUseCases(deps: UseCaseDeps, options: UseCaseOptions = {}): UseCases {
  const maxVerifies = options.maxConcurrentVerifies ?? MAX_CONCURRENT_VERIFIES;
  // The tenants with a check running, one check each: a second check of the same log would tell nothing new and only
  // take a place another tenant may need. Kept per process: with several Pods each has its own places and its own pool.
  const verifying = new Set<string>();

  return {
    listEntries: (tenantId, input) => listEntries(deps, tenantId, input),

    async verifyChain(tenantId, { after, signal } = {}) {
      if (verifying.has(tenantId)) {
        throw new Unavailable("verify_busy", "A check of this tenant's log is running already; try again once it is done", VERIFY_BUSY_RETRY_SECONDS);
      }
      if (verifying.size >= maxVerifies) {
        throw new Unavailable("verify_busy", "Too many verifications are running; try again shortly", VERIFY_BUSY_RETRY_SECONDS);
      }
      verifying.add(tenantId);
      try {
        return await verifyAuditChain(deps, tenantId, { after, signal, maxEntries: options.verifyMaxEntries });
      } finally {
        verifying.delete(tenantId);
      }
    },
  };
}

import { listEntries } from "./list-entries.js";
import type { EntryPage, ListInput } from "./list-entries.js";
import type { UseCaseDeps } from "./ports.js";

/** What the web layer calls. It knows nothing of ports, repositories or the broker (GP-6.28). */
export interface UseCases {
  listEntries(tenantId: string, input: ListInput): Promise<EntryPage>;
}

export function createUseCases(deps: UseCaseDeps): UseCases {
  return {
    listEntries: (tenantId, input) => listEntries(deps, tenantId, input),
  };
}

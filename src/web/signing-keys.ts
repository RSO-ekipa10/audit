import { createLocalJWKSet, createRemoteJWKSet, customFetch, errors, jwksCache } from "jose";
import type { JWKSCacheInput, JWTVerifyGetKey } from "jose";

export interface SigningKeySettings {
  /** One fetch of the key set. Default 3000. */
  timeoutMs?: number;
  /** How long after its fetch a key set may still be used when it cannot be fetched again. Default an hour. */
  keepMs?: number;
  /** The pause after a failed fetch while a key set is at hand, so an outage costs one timeout and not one per request. Default 10 s. */
  pauseMs?: number;
  /** Told of every failed fetch the last key set stood in for. */
  onStale?: (error: unknown) => void;
  fetch?: typeof fetch;
}

/**
 * Whether the resolver failed to get the key set, rather than finding the token wrong. jose's remote key set throws
 * JWKSTimeout, JWKSInvalid and its bare JOSEError (a status other than 200, a body that is no JSON); fetch throws a
 * TypeError when the network fails. A key id the set lacks, or holds twice, is a JOSEError subclass and the token's fault.
 */
export function failedToGetKeys(error: unknown): boolean {
  if (!(error instanceof errors.JOSEError)) return true;
  return error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid || error.constructor === errors.JOSEError;
}

/**
 * The identity provider's signing keys, fetched on first use and again after 10 minutes or for a key id the set lacks
 * (jose). When that fails, the last set stands in: a short outage or restart of the identity provider then rejects no
 * token it has signed. A key id the last set lacks stays the outage's fault, not the token's.
 */
export function signingKeys(url: URL, settings: SigningKeySettings = {}): JWTVerifyGetKey {
  const { timeoutMs = 3000, keepMs = 3_600_000, pauseMs = 10_000, onStale } = settings;
  // Filled by jose at every fetch: the set and when it came.
  const cache: JWKSCacheInput = {};
  const remote = createRemoteJWKSet(url, { timeoutDuration: timeoutMs, [jwksCache]: cache, ...(settings.fetch ? { [customFetch]: settings.fetch } : {}) });
  let last: { uat: number; get: JWTVerifyGetKey } | null = null;
  let failure: { at: number; error: unknown } | null = null;

  /** The last set while it is young enough; its imported keys are kept as long as it is the last one. */
  const lastSet = (): JWTVerifyGetKey | null => {
    const { jwks, uat } = cache;
    if (jwks === undefined || uat === undefined || Date.now() - uat > keepMs) return null;
    if (last?.uat !== uat) last = { uat, get: createLocalJWKSet(jwks) };
    return last.get;
  };

  return async (header, token) => {
    const known = lastSet();
    if (failure === null || known === null || Date.now() - failure.at >= pauseMs) {
      try {
        const key = await remote(header, token);
        failure = null;
        return key;
      } catch (error) {
        if (!failedToGetKeys(error)) throw error;
        failure = { at: Date.now(), error };
        if (known === null) throw error;
        onStale?.(error);
      }
    }
    const { error: cause } = failure;
    try {
      return await known(header, token);
    } catch (error) {
      throw error instanceof errors.JWKSNoMatchingKey ? cause : error;
    }
  };
}

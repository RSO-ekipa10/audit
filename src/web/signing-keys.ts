import { createLocalJWKSet, createRemoteJWKSet, customFetch, errors, jwksCache } from "jose";
import type { JWKSCacheInput, JWTVerifyGetKey } from "jose";

export interface SigningKeySettings {
  /** One fetch of the key set. Default 3000. */
  timeoutMs?: number;
  /** How long after its fetch a key set may still be used when it cannot be fetched again. Default an hour. */
  keepMs?: number;
  /** The pause after a failed fetch while a key set is at hand. Default 10 s. */
  pauseMs?: number;
  /** Told once of every failed fetch the last key set stands in for. */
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
 * (jose). A set at hand answers at once, also while it is fetched again or cannot be: a short outage, a restart or a
 * provider that hangs then neither rejects nor delays a token it has signed. Only a token whose key id the set lacks
 * waits for the fetch, and when that fails it is the outage's fault, not the token's.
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
  const pausing = (): boolean => failure !== null && Date.now() - failure.at < pauseMs;
  const failed = (error: unknown): void => {
    // Everyone who waited for the same fetch gets the same error.
    if (failure?.error === error) return;
    failure = { at: Date.now(), error };
    if (lastSet() !== null) onStale?.(error);
  };
  const succeeded = (): void => {
    failure = null;
  };

  return async (header, token) => {
    const known = lastSet();
    if (known !== null) {
      if (!remote.fresh && !remote.reloading && !pausing()) void remote.reload().then(succeeded, failed);
      try {
        return await known(header, token);
      } catch (error) {
        if (!(error instanceof errors.JWKSNoMatchingKey)) throw error;
        if (failure !== null && pausing()) throw failure.error;
      }
    }
    try {
      const key = await remote(header, token);
      succeeded();
      return key;
    } catch (error) {
      if (failedToGetKeys(error)) failed(error);
      throw error;
    }
  };
}

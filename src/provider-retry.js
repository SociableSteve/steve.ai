export const maxProviderCooldownMs = 60 * 60_000;
export const providerCooldownLimit = 2;

export function providerRetryTime(failure, now = Date.now()) {
  if (failure?.kind !== 'transient' || failure.httpStatus !== 429 || failure.code !== 'rate_limit_exceeded' ||
      failure.retryDeferred !== true || failure.rejectionUnclassified === true) return;

  const retryAt = Date.parse(failure.rateLimitRetryAt);
  const receivedAt = Date.parse(failure.receivedAt);
  const delay = retryAt - receivedAt;
  if (receivedAt <= now && delay > 0 && delay <= maxProviderCooldownMs) return retryAt;
}

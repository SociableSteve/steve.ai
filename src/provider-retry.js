export const maxProviderCooldownMs = 60 * 60_000;
export const providerCooldownLimit = 2;
export const providerWaitEvent = 'Product Owner reply waiting for the provider rate limit';

export function validProviderRetryBudget(budget) {
  return Number.isSafeInteger(budget?.calls) && budget.calls >= 0 &&
    Number.isSafeInteger(budget.remainingMs) && budget.remainingMs >= 0 &&
    Number.isSafeInteger(budget.cooldowns) && budget.cooldowns > 0 && budget.cooldowns <= providerCooldownLimit;
}

export function matchesSavedProviderWait(conversation, outcome) {
  return outcome.status === 'waiting-provider' && conversation?.status === 'waiting-provider' &&
    !conversation.activeReplyAttemptId && conversation.providerRetryAt === outcome.providerRetryAt &&
    conversation.messages?.at(-1)?.id === outcome.event.sourceMessageId;
}

export function providerRetryTime(failure, now = Date.now()) {
  if (failure?.kind !== 'transient' || failure.httpStatus !== 429 || failure.code !== 'rate_limit_exceeded' ||
      failure.retryDeferred !== true || failure.rejectionUnclassified === true) return;

  const retryAt = Date.parse(failure.rateLimitRetryAt);
  const receivedAt = Date.parse(failure.receivedAt);
  const delay = retryAt - receivedAt;
  if (receivedAt <= now && delay > 0 && delay <= maxProviderCooldownMs) return retryAt;
}

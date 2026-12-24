export const defaultModel = 'gpt-6-luna';
export const terraModel = 'gpt-6.1-terra';
export const isModelId = value => typeof value === 'string' && /^[\w][\w.:-]{0,127}$/.test(value);

// OpenAI Standard USD rates per million tokens, verified 2026-12-24.
const standardPrices = [
  [defaultModel, {
    input: 0.10, cachedInput: 0.01, output: 0.50,
    long: { input: 0.20, cachedInput: 0.02, output: 0.75 }
  }],
  [terraModel, {
    input: 1.00, cachedInput: 0.05, output: 5.00,
    long: { input: 2.00, cachedInput: 0.10, output: 7.50 }
  }]
];

const nonnegative = value => Number.isFinite(value) && value >= 0;

export function modelPrices(raw) {
  const value = raw === undefined ? {} : JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('FACTORY_MODEL_PRICES must be a JSON object keyed by model');
  }
  const prices = new Map(standardPrices);
  function normalized(rates) {
    if (!nonnegative(rates?.input) || !nonnegative(rates?.output) ||
        (rates.cachedInput !== undefined && !nonnegative(rates.cachedInput))) {
      throw new Error('Each model price needs nonnegative input and output rates, with optional cachedInput');
    }
    return { input: rates.input, cachedInput: rates.cachedInput ?? rates.input, output: rates.output };
  }
  for (const [model, rates] of Object.entries(value)) {
    if (!isModelId(model)) throw new Error('Invalid model ID in FACTORY_MODEL_PRICES');
    prices.set(model, { ...normalized(rates), ...(rates.long && { long: normalized(rates.long) }) });
  }
  return prices;
}

export function estimateModelCost(prices, requestedModel, reportedModel, usage) {
  const modelFamily = id => typeof id === 'string' ? id.replace(/-\d{4}-\d{2}-\d{2}$/, '') : undefined;
  const pricedModel = [reportedModel, modelFamily(reportedModel), requestedModel, modelFamily(requestedModel)]
    .find(id => prices.has(id));
  const card = prices.get(pricedModel);
  const input = usage?.prompt_tokens;
  const cached = usage?.cached_tokens ?? 0;
  const output = usage?.completion_tokens;
  const rates = card ? input > 272_000 && card.long ? card.long :
    { input: card.input, cachedInput: card.cachedInput, output: card.output } : undefined;
  if (!rates || ![input, cached, output].every(nonnegative) || cached > input) return;
  const amountUsd = ((input - cached) * rates.input + cached * rates.cachedInput + output * rates.output) / 1_000_000;
  if (Number.isFinite(amountUsd)) return { amountUsd, pricedModel, usdPerMillionTokens: rates };
}

const requestEvents = new Set(['Model response', 'Model request rejected',
  'Model transport failed', 'Model response could not be decoded', 'Model request interrupted']);
export const missionReplyEvidenceMessages = Object.freeze([
  ...requestEvents, 'Model output rejected', 'Model response has no message', 'Waiting to retry a temporary model service failure'
]);
const preRequestFailures = new Set(['ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_REVOKED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY']);

export function providerRequestPending({ message, evidence }) {
  if (message === 'Model request started') return true;
  if (['Model request rejected', 'Model response', 'Model response could not be decoded'].includes(message) ||
      (message === 'Model transport failed' && evidence?.stage === 'request' &&
        preRequestFailures.has(evidence.code))) return false;
}

export function accumulateModelTotals(totals, events) {
  const result = totals ?? { requests: 0, input: null, cached: null, output: null, tokens: null, usd: null };
  for (const event of events) {
    if (!requestEvents.has(event.message) || !event.evidence) continue;
    const { usage, cost } = event.evidence;
    const input = usage?.prompt_tokens;
    const output = usage?.completion_tokens;
    const values = {
      input, cached: usage?.cached_tokens ?? (nonnegative(input) ? 0 : undefined), output,
      tokens: nonnegative(input) && nonnegative(output) ? input + output : usage?.total_tokens,
      usd: cost?.amountUsd
    };
    result.requests++;
    for (const [key, value] of Object.entries(values)) {
      if (!nonnegative(value)) continue;
      const counter = result[key] ??= { count: 0, amount: 0 };
      counter.count++;
      counter.amount += value;
    }
  }
  return result;
}


export function accumulateAgentTotals(totals, events) {
  const result = totals ?? {};
  for (const event of events) {
    if (!requestEvents.has(event.message) || !event.evidence ||
        !['Product Owner', 'Mission Owner', 'Engineering', 'QA'].includes(event.role)) continue;
    const agent = accumulateModelTotals(result[event.role], [event]);
    const executions = agent.executionIds ??= [];
    const id = event.executionId ?? event.role;
    if (!executions.includes(id)) executions.push(id);
    result[event.role] = agent;
  }
  return result;
}

export const defaultModel = 'gpt-6-luna';
export const isModelId = value => typeof value === 'string' && /^[\w][\w.:-]{0,127}$/.test(value);

const nonnegative = value => Number.isFinite(value) && value >= 0;

export function modelPrices(raw) {
  const value = raw === undefined ? {} : JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('FACTORY_MODEL_PRICES must be a JSON object keyed by model');
  }
  return new Map(Object.entries(value).map(([model, rates]) => {
    if (!isModelId(model) || !nonnegative(rates?.input) || !nonnegative(rates?.output) ||
        (rates.cachedInput !== undefined && !nonnegative(rates.cachedInput))) {
      throw new Error('Each model price needs nonnegative input and output rates, with optional cachedInput');
    }
    return [model, { input: rates.input, cachedInput: rates.cachedInput ?? rates.input, output: rates.output }];
  }));
}

export function estimateModelCost(prices, requestedModel, reportedModel, usage) {
  const pricedModel = prices.has(reportedModel) ? reportedModel : requestedModel;
  const rates = prices.get(pricedModel);
  const input = usage?.prompt_tokens;
  const cached = usage?.cached_tokens ?? 0;
  const output = usage?.completion_tokens;
  if (!rates || ![input, cached, output].every(nonnegative) || cached > input) return;
  const amountUsd = ((input - cached) * rates.input + cached * rates.cachedInput + output * rates.output) / 1_000_000;
  if (Number.isFinite(amountUsd)) return { amountUsd, pricedModel, usdPerMillionTokens: rates };
}

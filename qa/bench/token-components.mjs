const count = value => Number.isSafeInteger(value) && value >= 0;
/** A normalized usage ledger, not raw provider input_tokens. Never infer
 * missing cache telemetry, invoice prices or subscription-quota weighting. */
export function tokenComponents(usage) {
  const totalKnown =
    usage?.unknownCalls === 0 &&
    count(usage.totalBudgetTokens) &&
    count(usage.outputTokens) &&
    usage.outputTokens <= usage.totalBudgetTokens;
  const input = totalKnown ? usage.totalBudgetTokens - usage.outputTokens : null;
  const read = usage?.cachedInputTokens,
    write = usage?.cacheWriteInputTokens;
  const cacheKnown =
    totalKnown &&
    usage.cacheTelemetryMissingCalls === 0 &&
    count(read) &&
    count(write) &&
    read <= input &&
    write <= input - read;
  return {
    totalInputTokens: input,
    outputTokens: totalKnown ? usage.outputTokens : null,
    uncachedInputTokens: cacheKnown ? input - read - write : null,
    cacheReadInputTokens: cacheKnown ? read : null,
    cacheWriteInputTokens: cacheKnown ? write : null,
    cacheAccountingStatus: cacheKnown ? 'complete' : 'unknown',
    scope:
      'Cache read/write are components of total input. Missing components remain unknown. No invoice cost or subscription-quota weighting is inferred.',
  };
}

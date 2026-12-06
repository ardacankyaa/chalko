import { runSteps } from '../scripts/runner.mjs';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function watchRun(options) {
  const now = options.now || Date.now;
  const wait = options.wait || sleep;
  while (['active', 'waiting_limit'].includes(options.state.status)) {
    await runSteps(options);
    if (options.state.status === 'waiting_limit') {
      const remaining = Math.max(0, Date.parse(options.state.retryAt) - now());
      if (remaining) await wait(Math.min(60000, remaining));
    } else if (options.state.status === 'active') await wait(100);
  }
  return options.state;
}

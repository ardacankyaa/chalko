import { runSupervisor } from './supervisor.mjs';
const root = process.argv[2];
runSupervisor(root, { processLifetimeOwned: true }).catch(() => {
  process.exitCode = 1;
});

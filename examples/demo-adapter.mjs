// Executable reference for the stdin/stdout transport. No network or model calls.
import { demoResult } from '../src/demo.mjs';
let input = '';
for await (const chunk of process.stdin) input += chunk;
const request = JSON.parse(input);
if (request.protocol !== 'chalko/v1') throw Error('Unsupported protocol');
console.log(
  JSON.stringify({
    ...demoResult(request.state, request.job),
    acceptedRoute: { model: request.route.model, effort: request.route.effort },
  }),
);

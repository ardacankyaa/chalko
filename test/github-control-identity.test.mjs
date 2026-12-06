import test from 'node:test';
import assert from 'node:assert/strict';
import { checkpointIdentity } from '../scripts/github-control.mjs';

test('demo checkpoint commits are attributed to the dispatching user, never to a fixed GitHub account', () => {
  const identity = checkpointIdentity({ GITHUB_ACTOR: 'octo-user', GITHUB_ACTOR_ID: '123456' });
  assert.deepEqual(identity, {
    GIT_AUTHOR_NAME: 'octo-user',
    GIT_AUTHOR_EMAIL: '123456+octo-user@users.noreply.github.com',
    GIT_COMMITTER_NAME: 'octo-user',
    GIT_COMMITTER_EMAIL: '123456+octo-user@users.noreply.github.com',
  });
  // Outside Actions, or with malformed values, the configured Git identity is left in place.
  for (const env of [
    {},
    { GITHUB_ACTOR: 'octo-user' },
    { GITHUB_ACTOR: 'a b', GITHUB_ACTOR_ID: '1' },
    { GITHUB_ACTOR: 'x', GITHUB_ACTOR_ID: '1e3' },
  ])
    assert.deepEqual(checkpointIdentity(env), {});
});

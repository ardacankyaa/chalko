import { createHash } from 'node:crypto';

/** A finding's key stays the same across rounds and runs for the same problem, so accepted findings and no-progress checks match. */
export const findingKey = (kind, subject) =>
  kind + ':' + createHash('sha256').update(String(subject)).digest('hex').slice(0, 16);

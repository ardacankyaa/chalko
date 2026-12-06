import { loadEvidenceKey, sealTaskEvidence } from '../../scripts/chalko/evidence-seal.mjs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hash } from '../../scripts/chalko/evidence.mjs';

/** A fixture standing in for a check the harness ran: sealed with the project's owner evidence key exactly as checkAll seals it
 * (a capture check also binds the packet it left). Hand-written evidence without this seal is treated as forged. */
export async function harnessCheckEvidence(
  state,
  record,
  { capture = !!state.manifest.visualReview && ['runtime-ui', 'chalko:ui'].includes(record.checkId) } = {},
) {
  const cwd = state.manifest.checks.find(check => check.id === record.checkId)?.cwd || state.root;
  const evidence = JSON.parse(
    JSON.stringify({
      cwdHash: hash(cwd),
      ...record,
      ...(capture
        ? { capturePacketHash: hash(await readFile(join(state.root, state.manifest.visualReview.packet))) }
        : {}),
    }),
  );
  return sealTaskEvidence(await loadEvidenceKey(state.root, { create: true }), state, evidence);
}

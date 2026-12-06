import { writeFile, lstat, realpath, unlink } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWrite as writeAtomic } from '../lib/atomic-write.mjs';
import { privateDirectory, discover } from './harness.mjs';
import { protectedValidationFiles, checkTargetFiles } from './protection.mjs';
import { isDependencyFile, validationHashes } from './dependency-files.mjs';
import { isSnapshotPath, TEST_FILE } from './gate-regression.mjs';
import { isOwnerRecordError, readOwnerRecord, writeOwnerRecord, withOwnerRecordLock } from './owner-records.mjs';
import { git } from './session-changes.mjs';
import { gateTarget, resolveMovedCheckout } from './worktree.mjs';
import { clip, field, within, policyFingerprint } from './gate-protocol.mjs';
import { collectPromptEvidence } from './prompt-evidence.mjs';

// Repair protection also covers application code imported beside a validator; naming it here would forbid the product fix.
// checkTargets (protection.mjs checkTargetFiles) adds the files npm scripts run: `npm run test` → checks/public.mjs.
export const JOURNEY_FILE = /^checks\/added\/[^/]+\.journey\.json$/;
// Pre-prompt snapshot: content hashes and validator identities from the review inventory, taken on UserPromptSubmit before the
// agent can edit (Claude Code and Codex). It holds hashes and identifiers, never the prompt text. One active snapshot per gated folder.
export const PROMPT_BASELINE_FILE = '.chalko/gate-baseline.json';

// A review finding asks for a journey only when it is about the rendered UI: a frontend file, or a UI/visual/accessibility category.
export const uiFinding = i =>
  /\.(?:html?|css|scss|sass|less|jsx|tsx|vue|svelte|astro)$/i.test(String(i.path ?? '')) ||
  /\b(?:ui|ux|visual|frontend|front-end|accessibility|a11y|interaction|layout|rendering)\b/i.test(
    String(i.category ?? ''),
  );

export function validatorPaths(paths, manifest, items = [], checkTargets = []) {
  const commands = new Set([
      ...(manifest?.checks ?? [])
        .flatMap(c => c.command ?? [])
        .map(a => String(a).replaceAll('\\', '/').replace(/^\.\//, '')),
      ...checkTargets,
      ...(manifest?.criteriaFiles ?? []),
    ]),
    targets = new Set(items.filter(i => i.type !== 'check' && i.type !== 'protected').map(i => i.path));
  return paths.filter(
    p =>
      !targets.has(p) &&
      (JOURNEY_FILE.test(p) ||
        commands.has(p) ||
        /(?:^|\/)(?:test|tests|__tests__|qa|spec)\/|\.(?:test|spec)\.|(?:^|\/)test_[^/]+\.py$|(?:^|\/)(?:AGENTS|CLAUDE|GEMINI|TASK|SKILL|ACCEPTANCE(?:-CRITERIA)?)\.md$|(?:package(?:-lock)?\.json|chalko\.config\.json|tsconfig[^/]*\.json)$|(?:eslint|prettier|vitest|jest|playwright|pytest|ruff)[^/]*$/i.test(
          p,
        ) ||
        isDependencyFile(p)),
  );
}

export async function validatorInventory(manifest) {
  const checkTargets = await checkTargetFiles(manifest),
    protectedFiles = await protectedValidationFiles(manifest),
    protectedInputs = new Set(manifest.checks?.flatMap(check => check.protectedInputs ?? []) ?? []);
  return {
    checkTargets,
    protectedFiles,
    protectedInputs,
    paths: validatorPaths(protectedFiles, manifest, [], checkTargets),
  };
}

export async function recordInstalledPolicy(root) {
  const manifest = await discover(root, { uiPending: true }),
    { paths, protectedInputs } = await validatorInventory(manifest);
  const hashes = installHashes(manifest);
  const validators = Object.fromEntries(
    paths
      .filter(path => (protectedInputs.has(path) || !TEST_FILE.test(path)) && Object.hasOwn(hashes, path))
      .map(path => [path, hashes[path]]),
  );
  // dependencies:1 marks a pin that includes dependency files of any size; an older pin cannot speak for them (editedValidators).
  await writeOwnerRecord(root, 'install-policy', {
    schema: 1,
    dependencies: 1,
    policyPin: await policyFingerprint(root),
    validators,
  });
}

/** The hashes an install pin records: line-ending-normalized review hashes, plus raw hashes of dependency files too large to review. */
export function installHashes(manifest) {
  return {
    ...(manifest.dependencyReviewHashes ?? manifest.dependencyHashes ?? {}),
    ...(manifest.fileReviewHashes ?? manifest.fileHashes),
  };
}

/** True when a complete pre-prompt snapshot matches the current inventory exactly: same files, same content hashes. */
export function snapshotUnchanged(snapshot, hashes) {
  if (!snapshot?.files || typeof snapshot.files !== 'object' || !hashes || typeof hashes !== 'object') return false;
  const now = Object.keys(hashes).filter(isSnapshotPath),
    before = Object.keys(snapshot.files);
  return now.length === before.length && now.every(path => snapshot.files[path] === hashes[path]);
}

export function editedValidators(paths, hashes, snapshot, changed, baseJourneys = null, protectedInputs = new Set()) {
  // Journeys that existed before are listed too, so a deleted or renamed one (no longer in paths) is still examined.
  const priorJourneys = snapshot?.files
    ? Object.keys(snapshot.files).filter(p => JOURNEY_FILE.test(p))
    : [...(baseJourneys ?? [])];
  return [...new Set([...paths, ...(snapshot?.validators ?? []), ...priorJourneys])]
    .filter(path => {
      if (
        (!protectedInputs.has(path) && TEST_FILE.test(path)) ||
        path === 'chalko.config.json' ||
        path === 'vyrun.config.json'
      )
        return false;
      // A journey that existed before the prompt is protected; one this session added stays editable. Without a pre-prompt snapshot,
      // Git decides: a journey present at the session's base commit that the session changed or removed.
      if (JOURNEY_FILE.test(path))
        return snapshot?.files
          ? Object.hasOwn(snapshot.files, path) && snapshot.files[path] !== hashes[path]
          : Boolean(baseJourneys?.has(path) && (changed?.has(path) || !Object.hasOwn(hashes, path)));
      // A snapshot or pin written before dependency files were protected says nothing about one it lacks: Git decides for that file.
      const known =
        snapshot?.dependencies === 1 || Object.hasOwn(snapshot?.files ?? {}, path) || !isDependencyFile(path);
      if (snapshot && known && (snapshot.validators || Object.hasOwn(snapshot.files, path)))
        return snapshot.files[path] !== hashes[path];
      return changed?.has(path);
    })
    .sort();
}

/** True when this session added the journey file: absent from the pre-prompt snapshot, or, without one, from the base commit. Unknown
 * (no snapshot and Git cannot say) is false, so a file that may predate the session is never treated as the agent's own. */
export function sessionAddedJourney(path, snapshot, baseJourneys) {
  if (!JOURNEY_FILE.test(path ?? '')) return false;
  // A snapshot whose discovery failed holds no file list, so it cannot show the file is new.
  if (snapshot?.validatorError) return false;
  if (snapshot?.files) return !Object.hasOwn(snapshot.files, path);
  return Boolean(baseJourneys && !baseJourneys.has(path));
}

/** Journey files committed at the session's base, or null when Git cannot say. */
export async function journeysAtBase(root, base) {
  if (!base) return null;
  try {
    return new Set(
      (await git(root, ['ls-tree', '-r', '--name-only', '-z', base, '--', 'checks/added']))
        .split('\0')
        .filter(p => JOURNEY_FILE.test(p)),
    );
  } catch {
    return null;
  }
}

export function matchPromptBaseline(baseline, event) {
  if (
    !baseline?.files ||
    baseline.schema !== 1 ||
    !event.sessionId ||
    baseline.harness !== event.harness ||
    baseline.sessionId !== event.sessionId ||
    (event.harness === 'codex' && (!event.turnId || baseline.turnId !== event.turnId)) ||
    typeof baseline.id !== 'string' ||
    !(baseline.policyPin === 'absent' || /^[a-f0-9]{64}$/.test(baseline.policyPin)) ||
    !baseline.files ||
    typeof baseline.files !== 'object' ||
    Array.isArray(baseline.files) ||
    Object.entries(baseline.files).some(
      ([path, digest]) => !isSnapshotPath(path) || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest),
    ) ||
    (baseline.revision !== undefined && !/^[a-f0-9]{64}$/.test(baseline.revision)) ||
    (baseline.journeysHash !== undefined && !/^[a-f0-9]{64}$/.test(baseline.journeysHash)) ||
    (baseline.validators !== undefined &&
      (!Array.isArray(baseline.validators) ||
        baseline.validators.some(path => !isSnapshotPath(path) || !Object.hasOwn(baseline.files, path)))) ||
    (baseline.validatorError !== undefined &&
      (typeof baseline.validatorError !== 'string' || !baseline.validatorError || baseline.validatorError.length > 300))
  )
    return null;
  return baseline;
}

export async function readPromptBaseline(root, event) {
  return matchPromptBaseline(await readOwnerRecord(root, 'prompt-baseline'), event);
}

export async function resolveGateRoot({ root, eventRoot, harness, allowBaseline = false }) {
  if (!root) return { installed: await realpath(resolve(eventRoot ?? process.cwd())), movedFrom: null };
  try {
    return { installed: await realpath(resolve(root)), movedFrom: null };
  } catch (error) {
    if (error?.code === 'ENOENT' && eventRoot) {
      const moved = await resolveMovedCheckout({ installedRoot: root, eventRoot, harness, allowBaseline });
      if (moved) return { installed: moved.target, movedFrom: moved.movedFrom };
    }
    throw error;
  }
}

/** UserPromptSubmit hook: snapshot the folder the next Stop will gate (the session's worktree when it runs in one). With `evidence`, it
 * then measures the current output with the built-in UI check (no project command, no model call) and returns { evidence } for the
 * agent's first round; a steering prompt inside the same Codex turn keeps its snapshot and gets no second measurement. */
export async function capturePromptBaseline(harness, root, input, deps = {}, { evidence = false } = {}) {
  if (input?.hook_event_name !== 'UserPromptSubmit') throw Error('Expected a UserPromptSubmit event');
  const cwd = field(input.cwd, 4096, 'cwd'),
    sessionId = field(input.session_id, 200, 'session_id');
  const turnId = harness === 'codex' ? field(input.turn_id, 200, 'turn_id') : null;
  if (!cwd || !isAbsolute(cwd) || !sessionId || (harness === 'codex' && !turnId))
    throw Error('Prompt baseline needs an absolute cwd and current session/turn identifiers');
  const eventRoot = await realpath(cwd);
  const { installed, movedFrom } = await (deps.resolveGateRoot ?? resolveGateRoot)({
    root,
    eventRoot: cwd,
    harness,
    allowBaseline: true,
  });
  const { target } =
    root && !movedFrom ? await (deps.gateTarget ?? gateTarget)(installed, eventRoot) : { target: installed };
  if (eventRoot !== target && !within(target, eventRoot)) throw Error('Prompt cwd is outside the installed project');
  const folder = join(target, '.chalko'),
    file = join(target, PROMPT_BASELINE_FILE);
  await privateDirectory(folder);
  try {
    await writeFile(join(folder, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  let measured = null,
    snapshotId = null;
  await withOwnerRecordLock(target, 'prompt-baseline', async ({ read, write }) => {
    // Codex may deliver steering prompts inside the active turn. Keep its original valid snapshot; recover from corrupt records.
    if (turnId) {
      let existing = null;
      try {
        existing = matchPromptBaseline(await read(), { harness, sessionId, turnId });
      } catch (error) {
        if (!isOwnerRecordError(error)) throw error;
      }
      if (existing) return;
    }
    // capturedAt marks the start of the request: host-agent tokens logged after it count against --max-agent-tokens.
    const record = { schema: 1, id: randomUUID(), harness, sessionId, turnId, files: null, capturedAt: Date.now() };
    snapshotId = record.id;
    // Invalidate the previous prompt before reading source, even if inventory fails.
    await write(record);
    await writeAtomic(file, JSON.stringify(record), { mode: 0o600 });
    const policyPin = await policyFingerprint(target);
    let files = {},
      validation;
    try {
      const manifest = await discover(target, { uiPending: true });
      measured = manifest;
      files = Object.fromEntries(Object.entries(validationHashes(manifest)).filter(([path]) => isSnapshotPath(path)));
      validation = {
        dependencies: 1,
        revision: manifest.revision,
        ...(manifest.journeysHash ? { journeysHash: manifest.journeysHash } : {}),
        validators: (await validatorInventory(manifest)).paths.filter(path => Object.hasOwn(files, path)),
      };
    } catch (error) {
      validation = { validatorError: clip(error.message, 300) || 'Unknown validation discovery error' };
    }
    const snapshot = { ...record, files, policyPin, ...validation };
    await write(snapshot);
    await writeAtomic(file, JSON.stringify(snapshot), { mode: 0o600 });
  });
  // Measured after the snapshot is written and the lock is released: a slow browser never delays or weakens the baseline.
  if (!evidence || !measured) return {};
  let result;
  try {
    result = await (deps.collectPromptEvidence ?? collectPromptEvidence)(measured);
  } catch (error) {
    return { evidence: { skipped: 'measurement failed: ' + (clip(error?.message, 200) || 'unknown error') } };
  }
  // The measurement joins the snapshot in the owner record (outside the project), so the Stop gate can tell problems that predate the
  // request from ones the agent introduced. It is added only to this prompt's own snapshot; a newer prompt's snapshot is left alone.
  if (result?.measurement)
    await withOwnerRecordLock(target, 'prompt-baseline', async ({ read, write }) => {
      let current = null;
      try {
        current = matchPromptBaseline(await read(), { harness, sessionId, turnId });
      } catch (error) {
        if (!isOwnerRecordError(error)) throw error;
      }
      if (current?.id === snapshotId) await write({ ...current, ui: result.measurement });
    });
  const { measurement, ...shown } = result ?? {};
  return { evidence: shown };
}

/** A terminal gate decision closes the prompt's snapshot, so a later stop cannot borrow it; a pause or quota wait keeps it. */
export async function closePromptBaseline(root, event, baseline) {
  if (!baseline) return;
  const file = join(root, PROMPT_BASELINE_FILE);
  try {
    await withOwnerRecordLock(root, 'prompt-baseline', async ({ read, remove }) => {
      let current = null;
      try {
        current = matchPromptBaseline(await read(), event);
      } catch (error) {
        if (isOwnerRecordError(error)) return;
        throw error;
      }
      if (current?.id === baseline.id) {
        await remove();
        try {
          await unlink(file);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
    });
  } catch (error) {
    if (!isOwnerRecordError(error)) throw error;
  }
}

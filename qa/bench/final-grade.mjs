import { readFile } from 'node:fs/promises';
import { bindUserTask } from './prompt-parity.mjs';
import { digest } from './fixture.mjs';
import { VISUAL_DEFECT_CONTRACT, visualDefectRule } from '../../scripts/chalko/acceptance-contract.mjs';
import { CAPTURE_METRICS, LAYOUT_METRICS, layoutEvidencePrompt } from '../../scripts/chalko/capture-metrics.mjs';

export const FINAL_GRADE_POLICY = 'independent-static-visual-v1';

export const FINAL_GRADE_POLICY_V2 = 'independent-static-visual-v2';
const V2_VIEWS = Object.freeze(['desktop', 'mobile', 'desktop-populated', 'mobile-populated']);
const V2_CLARIFICATION =
  'The original declared criteria remain authoritative across all five dimensions, including readability, hierarchy, mobile fit and distinct action targets. The preceding defect examples are non-exhaustive; they do not restrict findings to the listed examples. Any demonstrated violation of an original declared criterion is a finding, even if it concerns spacing, density, emphasis, wording, target size or another property excluded by the preceding general wording. Exclude only optional preferences that do not violate a declared criterion. Preserve useful UI/UX improvement inspection separately. These sampled layout metrics do not replace visual judgment or prove unmeasured criteria.';
const baseGradePrompt = (task, visualReview) =>
  bindUserTask(
    task,
    'Independent final static product grading. No repairs, tools or source inspection. Review every desktop/mobile image against unchanged declared criteria: ' +
      visualReview.criteria +
      ' Optional taste preferences are improvement opportunities, not demonstrated contract defects. Assess all five static dimensions and inspect useful UI/UX improvements; do not infer live behavior or comprehensive accessibility.',
  );
/** Explicit prospective registration. Historical v1 protocol/result bytes stay unchanged.
 * Required grading fails closed: without valid `independentFinalGrade` evidence the
 * pair stays ineligible. Separately, no in-repo executor currently produces that
 * evidence, so it must come from a caller-supplied executor. */
export async function finalGradeRegistration({ policy = FINAL_GRADE_POLICY, task, visualReview, profile }) {
  if (![FINAL_GRADE_POLICY, FINAL_GRADE_POLICY_V2].includes(policy))
    throw Error('Unknown independent final grade policy');
  if (policy === FINAL_GRADE_POLICY) return null;
  if (
    typeof task !== 'string' ||
    !task ||
    typeof visualReview?.criteria !== 'string' ||
    !visualReview.criteria ||
    !Array.isArray(visualReview.views) ||
    JSON.stringify(visualReview.views) !== JSON.stringify(V2_VIEWS)
  )
    throw Error('Invalid final grading criteria/views');
  const sources = [
    './final-grade.mjs',
    './experiment.mjs',
    './product-checks.mjs',
    '../../scripts/chalko/acceptance-contract.mjs',
    '../../scripts/chalko/capture-metrics.mjs',
    '../../scripts/chalko/visual-review.mjs',
    '../../scripts/chalko/vision-input.mjs',
    '../../scripts/chalko/agents.mjs',
    '../../scripts/chalko/usage.mjs',
    '../../scripts/chalko/repository.mjs',
  ];
  const sourceHashes = [];
  for (const source of sources)
    sourceHashes.push([source, digest(await readFile(new URL(source, import.meta.url), 'utf8'))]);
  return {
    schema: 1,
    policy,
    promptVariant: 'original-criteria-authoritative-nonexhaustive-examples-v1',
    calibrationQualification: 'component-evidence-only; prospective clarified variant has not been calibrated',
    promptContractHash: digest({
      base: baseGradePrompt(task, visualReview),
      defectRule: visualDefectRule(),
      clarification: V2_CLARIFICATION,
      layoutEvidencePrompt: layoutEvidencePrompt.toString(),
    }),
    acceptanceContract: { ...VISUAL_DEFECT_CONTRACT, clarification: V2_CLARIFICATION },
    metricMethod: {
      version: 'same-capture-layout-metrics-v1',
      metrics: CAPTURE_METRICS.filter(m => LAYOUT_METRICS.includes(m.name)),
      method:
        'registeredProductChecks: screenshot then measureCaptureMetricsWithExamples on the same page/state; layoutEvidencePrompt(images mapped id to metrics); no producer findings or expected labels',
    },
    criteriaHash: digest(visualReview),
    taskHash: digest(task),
    requiredImages: [...V2_VIEWS],
    profile: { adapter: profile?.adapter, model: profile?.model, effort: profile?.effort },
    node: process.versions.node,
    sourceHashes,
  };
}

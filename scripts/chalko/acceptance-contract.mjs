/** The visual acceptance contract shared by the workflow's orchestrator and any evaluator calibrated against it. It separates a shown state that looks broken or unfinished from a preference or a new behavior, so the same flaw is not
 * a defect in one review and a proposal in the next, and not every taste preference becomes a defect. */
export const VISUAL_DEFECT_CONTRACT = Object.freeze({
  version: 'visual-defect-contract-v1',
  defects:
    'an ordinary user would see the shown state as broken or unfinished: overlapping or clipped elements, stray empty or placeholder elements, controls in one row that do not line up, or text that contradicts what the view shows',
  notDefects: 'spacing, density, emphasis, wording preferences and new or changed behavior',
});
/** One sentence for prompts: when a visible issue is a finding. */
export const visualDefectRule = () =>
  'Count an issue as a finding only when ' +
  VISUAL_DEFECT_CONTRACT.defects +
  '. ' +
  VISUAL_DEFECT_CONTRACT.notDefects[0].toUpperCase() +
  VISUAL_DEFECT_CONTRACT.notDefects.slice(1) +
  ' are not findings.';

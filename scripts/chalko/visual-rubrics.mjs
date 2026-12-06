/** Built-in visual review rubric presets for CHALKO's static screenshot review. */

// Style is judged against the project's own stated intent, in both directions: a look that contradicts the tone the brief asks for is a
// defect even when every text is readable (native A/B: a "calm, trustworthy" deck with emoji headings, gradient text and glow passed a
// review that only checked readability), and a choice DESIGN.md records as deliberate is a requirement, not a defect.
const BRIEF_FIT =
  'Check whether the visual style fits the tone, audience and identity stated in the brief and in DESIGN.md. Report it as a finding when the look contradicts that stated intent, for example decorative emoji in headings, gradient-filled or glowing text, several unrelated typefaces or hype copy on a brief that asks for a calm, trustworthy or plain presentation. Treat every choice that DESIGN.md records as deliberate (for example lowercase type, a single monospace face, a restricted palette, square corners, an asymmetric layout or wordplay) as a requirement to keep, never as a defect or an opportunity to change. ';

export const DEFAULT_VISUAL_CRITERIA =
  'Judge the rendered screens as a user of this product would. Check layout and alignment, visual hierarchy, typography and readability, contrast, the size and spacing of touch and click targets, and consistency between screens and viewports. ' +
  'Use the available brief to identify the intended audience, the decision they need to make, and the requested primary action. Report it as a finding when the visible design obscures a requested primary task or makes the requested options difficult to compare. For example, a dominant illustration and a generic headline can make the requested offer and action hard to find even when the text is readable. ' +
  BRIEF_FIT +
  'For a finding about hierarchy or flow, identify the screen region, customer requirement, user impact, and proposed structural revision. Prioritize a change to composition, content order, or action prominence that addresses the evidence. Preserve the brief, requested content, and working interactions. Reserve matters of visual preference for optional opportunities, and derive requirements from the supplied project context.';

const STRUCTURAL_EVIDENCE_CONTRACT =
  'Prioritize at most 1-2 highest-impact structural issues per review round. For every finding or opportunity, name the exact screen region, the violated criterion, the concrete user impact, and a structural layout or flow revision rather than a minor cosmetic tweak. Never flag a color palette or typography choice solely for its aesthetic style; report a pattern only when visible screen evidence shows it weakens clarity, hierarchy, or user decision-making, or when it contradicts the tone the brief or DESIGN.md states. Never report a choice DESIGN.md records as deliberate.';

export const VISUAL_RUBRIC_PRESETS = Object.freeze({
  default: DEFAULT_VISUAL_CRITERIA,
  'service-page':
    'Evaluate the rendered service or product page as a first-time visitor trying to make a real decision. Check five criteria: ' +
    '(1) Primary decision flow: can a visitor compare options, inspect concrete details or pricing, and complete the main action without hunting across disconnected equal-weight blocks? ' +
    '(2) Visual hierarchy and pacing: is there a clear focal point and intentional spacing rhythm, or do repeated symmetric card grids, decorative badges, and uniform visual weight flatten the page into a generic template? ' +
    '(3) Copy specificity and plain language: does visible copy state concrete, domain-grounded facts in plain language rather than vague filler slogans or opaque jargon? ' +
    '(4) Cross-viewport consistency and readability: do desktop and mobile views preserve clarity, contrast, and clean alignment? ' +
    '(5) Brief and identity fit: ' +
    BRIEF_FIT +
    STRUCTURAL_EVIDENCE_CONTRACT,
  presentation:
    'Evaluate the rendered presentation slides as an audience member viewing the deck in sequence. Check five criteria: ' +
    '(1) One clear idea and brief alignment per slide: does each slide communicate and prove one concrete point for the stated brief or audience question rather than packing webpage-like card walls onto a single frame? ' +
    '(2) Narrative sequence across slides: when multiple slides are attached in order, does each slide logically advance the argument from opening through concrete examples to closing? ' +
    '(3) Readability, visuals, and breathing room: is typography scannable at presentation distance with generous whitespace, and do any charts or diagrams clearly answer a concrete question rather than adding decorative noise? ' +
    '(4) Deck cohesion: do cover, dense middle, closing, and mobile views feel like one coherent visual system without mechanical repetition? ' +
    '(5) Brief and identity fit: ' +
    BRIEF_FIT +
    STRUCTURAL_EVIDENCE_CONTRACT,
});

export const VISUAL_RUBRIC_PRESET_NAMES = Object.freeze(Object.keys(VISUAL_RUBRIC_PRESETS));

export const isStructuralPreset = preset => preset === 'service-page' || preset === 'presentation';

/** Resolves a preset name and optional extra criteria into a single bounded criteria string. */
export function resolveVisualCriteria({ preset, criteria } = {}) {
  if (preset !== undefined) {
    if (typeof preset !== 'string' || !Object.hasOwn(VISUAL_RUBRIC_PRESETS, preset))
      throw Error('Unknown visual review preset: ' + String(preset));
  }
  const hasCustom = criteria !== undefined;
  if (hasCustom && (typeof criteria !== 'string' || !criteria.trim())) throw Error('Invalid visual review criteria');
  const base = preset !== undefined ? VISUAL_RUBRIC_PRESETS[preset] : DEFAULT_VISUAL_CRITERIA;
  const combined =
    preset === undefined && hasCustom
      ? criteria
      : hasCustom
        ? base + '\n\nAdditional project criteria:\n' + criteria.trim()
        : base;
  if (combined.length > 8000) throw Error('Visual review criteria exceed 8000 characters');
  return combined;
}

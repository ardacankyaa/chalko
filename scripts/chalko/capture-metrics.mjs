/** Deterministic per-view measurements for runtime-ui capture producers. Names are stable; reviewers may only reference these in verification.check. */
export const CAPTURE_METRICS = Object.freeze([
  {
    name: 'contrast.min',
    unit: 'ratio',
    kind: 'value',
    method:
      'Lowest WCAG 2.x contrast ratio (floored to 2 decimals) among sampled visible text nodes; computed colors composited over solid ancestor backgrounds on white.',
  },
  {
    name: 'contrast.belowAA',
    unit: 'count',
    kind: 'count',
    method: 'Sampled text nodes below WCAG AA (4.5, or 3 for >=24px or >=18.66px bold text).',
  },
  {
    name: 'contrast.sampled',
    unit: 'count',
    kind: 'count',
    method: 'Text nodes with a measurable solid colour chain (coverage of the contrast metrics).',
  },
  {
    name: 'contrast.skipped',
    unit: 'count',
    kind: 'count',
    method:
      'Visible text nodes not measured: opacity<1, any background-image/gradient, or a colour not parsed as sRGB.',
  },
  {
    name: 'overlap.area',
    unit: 'px2',
    kind: 'value',
    method:
      'Summed intersection area of distinct visible interactive controls, excluding ancestor/descendant pairs. Boxes are clipped by ancestors that clip overflow; a pair where exactly one control sits in a fixed/sticky container is occlusion, counted in overlap.pinned instead.',
  },
  {
    name: 'overlap.pinned',
    unit: 'px2',
    kind: 'value',
    method:
      'Informational: area where scrollable content passes under a fixed/sticky control (for example a bottom tab bar). Not a threshold metric.',
  },
  {
    name: 'overlap.controls',
    unit: 'count',
    kind: 'count',
    method: 'Visible interactive controls considered for overlap (coverage).',
  },
  {
    name: 'targets.checked',
    unit: 'count',
    kind: 'count',
    method: 'Visible interactive controls measured for target size; inline text links are exempt.',
  },
  {
    name: 'targets.below24',
    unit: 'count',
    kind: 'count',
    method: 'Checked controls with width or height under 24 CSS px (WCAG 2.2 minimum).',
  },
  {
    name: 'targets.below44',
    unit: 'count',
    kind: 'count',
    method: 'Checked controls with width or height under 44 CSS px.',
  },
  {
    name: 'targets.minSize',
    unit: 'px',
    kind: 'value',
    method: 'Smallest of width/height over checked controls, rounded to 2 decimals.',
  },
  {
    name: 'overflow.horizontal',
    unit: 'px',
    kind: 'value',
    method: 'documentElement.scrollWidth minus clientWidth, never negative.',
  },
  {
    name: 'images.checked',
    unit: 'count',
    kind: 'count',
    method: 'Rendered img, input[type=image] and [role=img] elements considered (coverage).',
  },
  {
    name: 'images.missingAlt',
    unit: 'count',
    kind: 'count',
    method:
      'Checked images with no alt attribute (img/input) or no aria-label/labelledby/title (role=img); alt="" is decorative and accepted.',
  },
  {
    name: 'controls.checked',
    unit: 'count',
    kind: 'count',
    method: 'Visible interactive controls considered for accessible names (coverage).',
  },
  {
    name: 'controls.unnamed',
    unit: 'count',
    kind: 'count',
    method:
      'Controls with no name from aria-labelledby, aria-label, label, text, image alt, button value or title. Approximation of the accessible name; placeholder is not accepted.',
  },
  {
    name: 'focus.checked',
    unit: 'count',
    kind: 'count',
    method: 'Controls that received programmatic focus, up to 100 (coverage).',
  },
  {
    name: 'focus.noIndicator',
    unit: 'count',
    kind: 'count',
    method:
      'Focused controls whose computed outline, shadow, border, background, colour or text-decoration did not change.',
  },
  {
    name: 'layout.emptyBlocks',
    unit: 'count',
    kind: 'count',
    method:
      'Visible elements at least 8px tall with a border or background but no text, loaded image, control or other content (e.g. a stray empty row or empty bordered output); separators exempt. A visible >=8px <img> done loading with naturalWidth 0 (failed, missing or empty src) is itself one empty block, not counted again via its container. Lazy or loading images are unjudged; other media is unchecked.',
  },
  {
    name: 'layout.rowMisaligned',
    unit: 'count',
    kind: 'count',
    method:
      'Pairs of visible sibling controls placed side by side (some vertical overlap, no horizontal overlap) whose vertical centres differ by more than 4px.',
  },
  {
    name: 'layout.columnMisaligned',
    unit: 'count',
    kind: 'count',
    method:
      'Controls with the same visible label in repeated sibling rows of one list or table whose right edges differ by more than 4px from the first such control.',
  },
  {
    name: 'text.clipped',
    unit: 'count',
    kind: 'count',
    method:
      'Visible elements with their own text whose content is wider than their box while overflow hides it and no ellipsis is shown.',
  },
  {
    name: 'a11y.duplicateIds',
    unit: 'count',
    kind: 'count',
    method: 'Non-empty element id attribute values appearing more than once in the DOM (up to 5000 elements).',
  },
  {
    name: 'a11y.brokenAriaRefs',
    unit: 'count',
    kind: 'count',
    method:
      'Visible elements whose aria-labelledby or aria-describedby references at least one nonexistent element ID (up to 5000 elements).',
  },
]);
export const CAPTURE_METRIC_NAMES = Object.freeze(CAPTURE_METRICS.map(m => m.name));
export const COUNT_METRICS = Object.freeze(CAPTURE_METRICS.filter(m => m.kind === 'count').map(m => m.name));
/** sRGB rgb()/rgba()/color(srgb) strings as returned by getComputedStyle; anything else is null (reported as skipped, never guessed). */
export const parseCssColor = c => {
  const n = v => (v === undefined ? 1 : v.endsWith('%') ? parseFloat(v) / 100 : +v);
  let m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(c);
  if (m) return [+m[1], +m[2], +m[3], n(m[4])];
  m = /^color\(srgb\s+([\d.e-]+)\s+([\d.e-]+)\s+([\d.e-]+)(?:\s*\/\s*([\d.e-]+%?))?\s*\)$/.exec(c);
  return m ? [+m[1] * 255, +m[2] * 255, +m[3] * 255, n(m[4])] : null;
};
export const relativeLuminance = rgb =>
  rgb
    .slice(0, 3)
    .map(v => v / 255)
    .map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    .reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i], 0);
export const contrastRatio = (a, b) => {
  const l = rgb =>
      rgb
        .slice(0, 3)
        .map(v => v / 255)
        .map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
        .reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i], 0),
    x = l(a),
    y = l(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
/** Source-over compositing of an [r,g,b,a] colour on an opaque rgb background. */
export const blendOver = (fg, bg) => fg.slice(0, 3).map((v, i) => v * fg[3] + bg[i] * (1 - fg[3]));
export const overlapArea = (a, b) =>
  Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
  Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
/** Runs inside the page; only receives the helper object. Must stay self-contained. */
function measureInPage(H) {
  const MAX_TEXT = 3000,
    MAX_CONTROLS = 400,
    MAX_FOCUS = 100,
    MAX_TEXTS = 40,
    MAX_DISABLED_TEXTS = 12,
    r2 = v => Math.round(v * 100) / 100,
    f2 = v => Math.floor(v * 100) / 100;
  const CONTROLS =
    'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=menuitem],[role=option],[role=slider],[role=textbox],[role=combobox],[tabindex]:not([tabindex="-1"])';
  const shown = e => {
    const r = e.getBoundingClientRect();
    return (
      r.width > 1 &&
      r.height > 1 &&
      getComputedStyle(e).visibility === 'visible' &&
      !e.closest('[aria-hidden="true"],[inert]')
    );
  };
  const txt = n => (n?.textContent ?? '').replace(/\s+/g, ' ').trim(),
    attr = (e, k) => (e.getAttribute(k) || '').trim();
  const metrics = {},
    coverage = {},
    examples = {},
    // Every failing element (bounded), beside the three short examples: a fix needs the whole list, not a sample.
    failing = {},
    EX = 3,
    ELEMENTS = 24,
    desc = e => {
      let s = e.tagName.toLowerCase();
      if (e.id) s += '#' + e.id;
      else if (typeof e.className === 'string' && e.className.trim())
        s += '.' + e.className.trim().split(/\s+/).slice(0, 2).join('.');
      const t = (attr(e, 'aria-label') || txt(e) || attr(e, 'alt') || attr(e, 'src').slice(-40)).slice(0, 32);
      return t ? s + ' "' + t + '"' : s;
    },
    note = (k, v) => {
      (examples[k] ??= []).length < EX && examples[k].push(v);
      (failing[k] ??= []).length < ELEMENTS && failing[k].push(v);
    };
  // Contrast
  // Per-text ratios (lowest first) let the visual review be reconciled with what was measured. Labels of natively disabled
  // controls are exempt from WCAG 1.4.3 and stay out of the metrics, but their ratio is recorded so a model claim about them can be checked.
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT),
    texts = new Map();
  let node,
    sampled = 0,
    skipped = 0,
    below = 0,
    min = Infinity,
    scanned = 0,
    truncated = false,
    inactive = 0;
  while ((node = walker.nextNode())) {
    const el = node.parentElement;
    if (
      !el ||
      !/[\p{L}\p{N}]/u.test(node.textContent) ||
      el.closest('script,style,noscript,template,[aria-hidden="true"],[inert]')
    )
      continue;
    const off = !!el.closest(':disabled');
    if (off && ++inactive > 200) continue;
    const rect = el.getBoundingClientRect(),
      style = getComputedStyle(el);
    if (!rect.width || !rect.height || (rect.width <= 2 && rect.height <= 2) || style.visibility !== 'visible')
      continue;
    if (!off && ++scanned > MAX_TEXT) {
      truncated = true;
      break;
    }
    const fg = H.parseCssColor(style.color),
      chain = [];
    let bg = [255, 255, 255],
      ok = !!fg;
    for (let p = ok ? el : null; p; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.opacity !== '1' || s.backgroundImage !== 'none' || s.filter !== 'none') {
        ok = false;
        break;
      }
      chain.push(s.backgroundColor);
    }
    if (ok)
      for (const color of chain.reverse()) {
        const c = H.parseCssColor(color);
        if (!c) {
          ok = false;
          break;
        }
        bg = H.blendOver(c, bg);
      }
    if (!ok) {
      if (!off) skipped++;
      continue;
    }
    const actual = H.blendOver(fg, bg),
      ratio = Math.floor(H.contrastRatio(actual, bg) * 100) / 100,
      size = parseFloat(style.fontSize),
      need = size >= 24 || (size >= 18.6667 && +style.fontWeight >= 700) ? 3 : 4.5;
    const label = node.textContent.replace(/\s+/g, ' ').trim().slice(0, 60),
      disabled = off || el.closest('[aria-disabled="true"]') !== null,
      key = label + '|' + disabled,
      seen = texts.get(key);
    if (!seen || ratio < seen.ratio)
      texts.set(key, { text: label, ratio, need, ...(disabled ? { disabled: true } : {}) });
    if (off) continue;
    sampled++;
    min = Math.min(min, ratio);
    if (ratio < need) {
      below++;
      note('contrast.belowAA', desc(el) + ' ' + ratio + ':1 (needs ' + need + ')');
    }
  }
  const byRatio = [...texts.values()].sort(
    (a, b) => a.ratio - b.ratio || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0),
  );
  if (sampled) metrics['contrast.min'] = min;
  metrics['contrast.belowAA'] = below;
  metrics['contrast.sampled'] = sampled;
  metrics['contrast.skipped'] = skipped;
  coverage['contrast.min'] =
    coverage['contrast.belowAA'] =
    coverage['contrast.sampled'] =
    coverage['contrast.skipped'] =
      sampled +
      ' sampled, ' +
      skipped +
      ' skipped of ' +
      (sampled + skipped) +
      ' visible text nodes' +
      (truncated ? '; scan truncated at ' + MAX_TEXT : '') +
      (sampled ? '' : '; contrast.min omitted (nothing measurable)');
  // Controls
  const all = [...document.querySelectorAll(CONTROLS)].filter(e => !e.disabled && shown(e)),
    controls = all.slice(0, MAX_CONTROLS),
    cut =
      all.length > controls.length
        ? '; ' + (all.length - controls.length) + ' beyond the ' + MAX_CONTROLS + '-control cap not measured'
        : '';
  // Content scrolled inside a clipping container or under a fixed tab bar is not an overlap a user hits: clip, and separate pinned occlusion.
  const clipped = e => {
    let r = e.getBoundingClientRect(),
      b = { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
    for (let p = e.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.overflowX !== 'visible' || s.overflowY !== 'visible') {
        const c = p.getBoundingClientRect();
        b = {
          left: Math.max(b.left, c.left),
          top: Math.max(b.top, c.top),
          right: Math.min(b.right, c.right),
          bottom: Math.min(b.bottom, c.bottom),
        };
      }
      if (s.position === 'fixed') break;
    }
    return b;
  };
  const pinned = e => {
    for (let p = e; p && p !== document.documentElement; p = p.parentElement) {
      const s = getComputedStyle(p).position;
      if (s === 'fixed' || s === 'sticky') return true;
    }
    return false;
  };
  let area = 0,
    occluded = 0;
  const rects = controls.map(clipped),
    pins = controls.map(pinned);
  for (let i = 0; i < controls.length; i++)
    for (let j = i + 1; j < controls.length; j++)
      if (!controls[i].contains(controls[j]) && !controls[j].contains(controls[i])) {
        const a = H.overlapArea(rects[i], rects[j]);
        if (a <= 0) continue;
        if (pins[i] !== pins[j]) {
          occluded += a;
          note('overlap.pinned', desc(controls[i]) + ' x ' + desc(controls[j]) + ' ' + r2(a) + 'px2');
        } else {
          area += a;
          note('overlap.area', desc(controls[i]) + ' x ' + desc(controls[j]) + ' ' + r2(a) + 'px2');
        }
      }
  metrics['overlap.area'] = r2(area);
  metrics['overlap.pinned'] = r2(occluded);
  metrics['overlap.controls'] = controls.length;
  coverage['overlap.pinned'] = controls.length + ' controls; informational, not thresholded';
  coverage['overlap.area'] = coverage['overlap.controls'] =
    controls.length + ' controls; bounding boxes only, so rounded or clipped shapes can differ' + cut;
  const sized = controls.filter((e, i) => !(e.tagName === 'A' && getComputedStyle(e).display === 'inline')),
    dims = sized.map(e => {
      const r = e.getBoundingClientRect();
      return r2(Math.min(r.width, r.height));
    });
  sized.forEach((e, i) => {
    if (dims[i] < 24) note('targets.below24', desc(e) + ' ' + dims[i] + 'px');
    if (dims[i] < 44) note('targets.below44', desc(e) + ' ' + dims[i] + 'px');
  });
  metrics['targets.checked'] = sized.length;
  metrics['targets.below24'] = dims.filter(v => v < 24).length;
  metrics['targets.below44'] = dims.filter(v => v < 44).length;
  if (dims.length) metrics['targets.minSize'] = Math.min(...dims);
  coverage['targets.checked'] =
    coverage['targets.below24'] =
    coverage['targets.below44'] =
    coverage['targets.minSize'] =
      sized.length +
      ' controls; ' +
      (controls.length - sized.length) +
      ' inline text links exempt' +
      cut +
      (dims.length ? '' : '; targets.minSize omitted (no controls)');
  const named = e => {
    const lb = attr(e, 'aria-labelledby'),
      tag = e.tagName,
      type = attr(e, 'type').toLowerCase(),
      field = ['INPUT', 'SELECT', 'TEXTAREA'].includes(tag);
    if (lb && lb.split(/\s+/).some(id => txt(document.getElementById(id)))) return true;
    if (attr(e, 'aria-label') || attr(e, 'title')) return true;
    if (tag === 'INPUT' && ['submit', 'reset'].includes(type)) return true;
    if (tag === 'INPUT' && type === 'button' && (e.value || '').trim()) return true;
    if (tag === 'INPUT' && type === 'image' && attr(e, 'alt')) return true;
    if (e.labels && [...e.labels].some(l => txt(l))) return true;
    return (
      !field && !!(txt(e) || e.querySelector('img[alt]:not([alt=""]),[aria-label]:not([aria-label=""]),svg title'))
    );
  };
  metrics['controls.checked'] = controls.length;
  metrics['controls.unnamed'] = controls.filter(e => !named(e) && (note('controls.unnamed', desc(e)), true)).length;
  coverage['controls.checked'] = coverage['controls.unnamed'] = controls.length + ' controls' + cut;
  const images = [...document.querySelectorAll('img,input[type=image],[role=img]')].filter(
    e =>
      !e.closest('[aria-hidden="true"],[inert]') &&
      !['presentation', 'none'].includes(attr(e, 'role')) &&
      e.getBoundingClientRect().width > 0,
  );
  metrics['images.checked'] = images.length;
  metrics['images.missingAlt'] = images.filter(
    e =>
      (e.matches('img,input[type=image]')
        ? !e.hasAttribute('alt') && !attr(e, 'aria-label') && !attr(e, 'aria-labelledby')
        : !(attr(e, 'aria-label') || attr(e, 'aria-labelledby') || attr(e, 'title'))) &&
      (note('images.missingAlt', desc(e)), true),
  ).length;
  coverage['images.checked'] = coverage['images.missingAlt'] =
    images.length + ' rendered images; alt text quality is not judged';
  metrics['overflow.horizontal'] = Math.max(
    0,
    r2(document.documentElement.scrollWidth - document.documentElement.clientWidth),
  );
  coverage['overflow.horizontal'] = 'Document level only; clipped inner scrollers are not measured';
  // Focus indicators: programmatic focus after keyboard modality was established by the driver.
  const keys = [
      'outlineStyle',
      'outlineWidth',
      'outlineColor',
      'boxShadow',
      'borderTopColor',
      'borderRightColor',
      'borderBottomColor',
      'borderLeftColor',
      'backgroundColor',
      'color',
      'textDecorationLine',
      'textDecorationColor',
      'filter',
    ],
    snap = e => {
      const s = getComputedStyle(e);
      return keys.map(k => s[k]).join('|');
    };
  const previous = document.activeElement,
    guard = new CSSStyleSheet(),
    adopted = document.adoptedStyleSheets;
  guard.replaceSync('*,*::before,*::after{transition:none!important;animation:none!important}');
  document.adoptedStyleSheets = [...adopted, guard]; // Constructable sheet: allowed under strict style-src CSP, removed afterwards.
  let focused = 0,
    missing = 0;
  try {
    for (const e of controls.slice(0, MAX_FOCUS)) {
      if (typeof e.focus !== 'function') continue;
      if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
      const before = snap(e);
      e.focus({ preventScroll: true });
      if (document.activeElement !== e) continue;
      focused++;
      if (snap(e) === before) {
        missing++;
        note('focus.noIndicator', desc(e));
      }
      e.blur();
    }
  } finally {
    document.adoptedStyleSheets = adopted;
    if (previous && previous !== document.body && previous.focus) previous.focus({ preventScroll: true });
    else document.activeElement?.blur?.();
  }
  metrics['focus.checked'] = focused;
  metrics['focus.noIndicator'] = missing;
  coverage['focus.checked'] = coverage['focus.noIndicator'] =
    focused +
    ' of ' +
    controls.length +
    ' controls took focus (cap ' +
    MAX_FOCUS +
    '); pseudo-element or ::after indicators on other elements are not detected';
  // Layout signals : measured flaws a reviewer would otherwise judge from pixels alone.
  const MAX_LAYOUT = 5000,
    elements = [...document.body.querySelectorAll('*')].slice(0, MAX_LAYOUT),
    layoutCut =
      document.body.querySelectorAll('*').length > MAX_LAYOUT ? '; scan capped at ' + MAX_LAYOUT + ' elements' : '';
  const CONTENT =
    'img,svg,canvas,video,iframe,object,embed,picture,input,select,textarea,button,meter,progress,' + CONTROLS;
  const painted = s =>
    ['Top', 'Right', 'Bottom', 'Left'].some(
      k =>
        parseFloat(s['border' + k + 'Width']) > 0 &&
        s['border' + k + 'Style'] !== 'none' &&
        s['border' + k + 'Style'] !== 'hidden',
    ) ||
    (H.parseCssColor(s.backgroundColor)?.[3] ?? 0) > 0 ||
    s.backgroundImage !== 'none' ||
    s.boxShadow !== 'none';
  // A finished <img> without image data (for example a blank hero box) draws empty space, not content. Incomplete images are lazy
  // and not yet requested or still loading after the producer's load wait; they are left unjudged rather than guessed.
  const imgs = [...document.images],
    brokenList = imgs.filter(i => i.complete && i.naturalWidth === 0),
    broken = new Set(brokenList),
    pendingList = imgs.filter(i => !i.complete),
    pending = pendingList.length,
    counted = [],
    brokenContainerCounted = new Set();
  const source = i => {
      const v = i.currentSrc || attr(i, 'src');
      return v.startsWith('data:') ? v.slice(0, 40) : v.slice(-60);
    },
    hasContent = e =>
      broken.size
        ? [...e.querySelectorAll(CONTENT)].some(c => !broken.has(c) && c.tagName !== 'PICTURE')
        : !!e.querySelector(CONTENT);
  let blocks = 0,
    blockScanned = 0;
  for (const i of broken) {
    // No aria-hidden/inert skip: they hide nothing visually, and a decorative broken image still draws a blank box.
    const r = i.getBoundingClientRect();
    if (r.height < 8 || r.width < 8 || getComputedStyle(i).visibility !== 'visible') continue;
    counted.push(i);
    blocks++;
    note(
      'layout.emptyBlocks',
      'img' +
        (i.id ? '#' + i.id : '') +
        '[src="' +
        source(i) +
        '"] ' +
        (attr(i, 'src') || attr(i, 'srcset') ? 'broken image' : 'image without a source') +
        ' ' +
        r2(r.width) +
        'x' +
        r2(r.height) +
        'px',
    );
  }
  for (const e of elements) {
    if (e.matches('hr,[role=separator],script,style,template,' + CONTENT) || e.closest('[aria-hidden="true"],[inert]'))
      continue;
    const r = e.getBoundingClientRect(),
      s = getComputedStyle(e);
    if (r.height < 8 || r.width < 8 || s.visibility !== 'visible' || s.display === 'none') continue;
    blockScanned++;
    if (txt(e) || hasContent(e) || !painted(s) || counted.some(i => e.contains(i))) continue;
    if (
      [...e.querySelectorAll('*')].some(c => {
        const b = c.getBoundingClientRect();
        return b.width > 1 && b.height > 1 && painted(getComputedStyle(c));
      })
    )
      continue;
    const parent = e.parentElement;
    if (parent && parent !== document.body && !txt(parent) && !parent.querySelector(CONTENT)) continue;
    blocks++;
    note('layout.emptyBlocks', desc(e) + ' ' + r2(r.width) + 'x' + r2(r.height) + 'px');
    if (broken.size) for (const i of broken) if (e.contains(i)) brokenContainerCounted.add(i);
  }
  metrics['layout.emptyBlocks'] = blocks;
  coverage['layout.emptyBlocks'] =
    blockScanned +
    ' visible elements at least 8px tall' +
    (broken.size ? '; ' + broken.size + ' broken <img> found, ' + counted.length + ' counted' : '') +
    (pending ? '; ' + pending + ' incomplete <img> (lazy or still loading) not judged' : '') +
    layoutCut;
  const mediaSrc = i => String(attr(i, 'src') || i.currentSrc || '').slice(0, 140),
    brokenReported = new Set([...counted, ...brokenContainerCounted]);
  const media = {
    totalImages: imgs.length,
    loadedImages: imgs.length - brokenList.length - pendingList.length,
    brokenImages: brokenList.length,
    brokenLayoutImages: brokenReported.size,
    brokenSources: brokenList.slice(0, 10).map(mediaSrc),
    incompleteImages: pendingList.length,
    incompleteSources: pendingList.slice(0, 10).map(mediaSrc),
    unloadedImages: pendingList.length,
    unloadedSources: pendingList.slice(0, 10).map(mediaSrc),
  };
  let rowPairs = 0,
    misRow = 0;
  for (let i = 0; i < controls.length; i++)
    for (let j = i + 1; j < controls.length; j++) {
      const a = controls[i],
        b = controls[j];
      if (a.parentElement !== b.parentElement) continue;
      const x = a.getBoundingClientRect(),
        y = b.getBoundingClientRect(),
        shared = Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top);
      if (shared <= 0 || Math.min(x.right, y.right) > Math.max(x.left, y.left)) continue;
      rowPairs++;
      const d = Math.abs((x.top + x.bottom) / 2 - (y.top + y.bottom) / 2);
      if (d > 4) {
        misRow++;
        note('layout.rowMisaligned', desc(a) + ' / ' + desc(b) + ' centres ' + r2(d) + 'px apart');
      }
    }
  metrics['layout.rowMisaligned'] = misRow;
  coverage['layout.rowMisaligned'] = rowPairs + ' same-row sibling control pairs' + cut;
  const ROW = 'li,tr,[role=row],[role=listitem]';
  let columnGroups = 0,
    misColumn = 0;
  const groups = new Map();
  for (const e of controls) {
    const row = e.closest(ROW);
    if (!row || !row.parentElement) continue;
    const label = (attr(e, 'aria-label').replace(/,.*$/, '') || txt(e)).slice(0, 40);
    if (!label) continue;
    const k = label;
    let byList = groups.get(row.parentElement);
    if (!byList) groups.set(row.parentElement, (byList = new Map()));
    if (!byList.has(k)) byList.set(k, []);
    const list = byList.get(k);
    if (!list.some(x => x.row === row)) list.push({ row, e });
  }
  for (const byList of groups.values())
    for (const [label, list] of byList) {
      if (list.length < 2) continue;
      columnGroups++;
      const edge = list[0].e.getBoundingClientRect().right;
      for (const { e } of list.slice(1)) {
        const d = Math.abs(e.getBoundingClientRect().right - edge);
        if (d > 4) {
          misColumn++;
          note('layout.columnMisaligned', desc(e) + ' "' + label + '" right edge ' + r2(d) + 'px off');
        }
      }
    }
  metrics['layout.columnMisaligned'] = misColumn;
  coverage['layout.columnMisaligned'] = columnGroups + ' repeated control labels in list or table rows' + cut;
  let clippedTexts = 0,
    textBoxes = 0;
  for (const e of elements) {
    if (e.closest('script,style,template,[aria-hidden="true"],[inert]')) continue;
    const own = [...e.childNodes].some(n => n.nodeType === 3 && /[\p{L}\p{N}]/u.test(n.textContent));
    if (!own) continue;
    const s = getComputedStyle(e);
    if (s.visibility !== 'visible' || s.display === 'none' || e.clientWidth < 1) continue;
    textBoxes++;
    const hides = ['hidden', 'clip'].includes(s.overflowX) || ['hidden', 'clip'].includes(s.overflow);
    if (hides && e.scrollWidth > e.clientWidth + 1 && s.textOverflow !== 'ellipsis') {
      clippedTexts++;
      note('text.clipped', desc(e) + ' ' + e.scrollWidth + 'px of text in ' + e.clientWidth + 'px');
    }
  }
  metrics['text.clipped'] = clippedTexts;
  coverage['text.clipped'] = textBoxes + ' visible elements with their own text' + layoutCut;
  // Structural DOM accessibility hygiene: duplicate IDs and dangling ARIA references.
  const idCounts = new Map();
  for (const e of [...document.body.querySelectorAll('[id]')].slice(0, MAX_LAYOUT)) {
    const idVal = attr(e, 'id');
    if (!idVal) continue;
    idCounts.set(idVal, (idCounts.get(idVal) || 0) + 1);
  }
  let duplicateIds = 0;
  for (const [idVal, cnt] of idCounts)
    if (cnt > 1) {
      duplicateIds++;
      note('a11y.duplicateIds', '#' + idVal + ' (' + cnt + 'x)');
    }
  metrics['a11y.duplicateIds'] = duplicateIds;
  coverage['a11y.duplicateIds'] = idCounts.size + ' distinct non-empty ids checked' + layoutCut;
  const ariaRefs = [...document.body.querySelectorAll('[aria-labelledby],[aria-describedby]')].slice(0, MAX_LAYOUT);
  let brokenAriaRefs = 0,
    ariaChecked = 0;
  for (const e of ariaRefs) {
    if (
      !e.getClientRects().length ||
      getComputedStyle(e).visibility !== 'visible' ||
      e.closest('[aria-hidden="true"],[inert]')
    )
      continue;
    ariaChecked++;
    const refs = [...attr(e, 'aria-labelledby').split(/\s+/), ...attr(e, 'aria-describedby').split(/\s+/)].filter(
      Boolean,
    );
    const missingId = refs.find(idRef => !document.getElementById(idRef));
    if (missingId) {
      brokenAriaRefs++;
      note('a11y.brokenAriaRefs', desc(e) + ' -> #' + missingId);
    }
  }
  metrics['a11y.brokenAriaRefs'] = brokenAriaRefs;
  coverage['a11y.brokenAriaRefs'] = ariaChecked + ' visible ARIA-referenced elements checked' + layoutCut;
  // Neutral structural DOM/typography signals (context for visual reviewers, never hard check failures).
  const headings = [...document.body.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"][aria-level]')]
    .slice(0, 120)
    .filter(
      e =>
        e.getClientRects().length &&
        getComputedStyle(e).visibility !== 'hidden' &&
        getComputedStyle(e).display !== 'none',
    );
  let h1Count = 0,
    headingSkips = 0,
    prevLevel = 0,
    maxH1Size = 0;
  for (const h of headings) {
    const level = /^H([1-6])$/.test(h.tagName) ? Number(h.tagName[1]) : Number(attr(h, 'aria-level'));
    if (!Number.isInteger(level) || level < 1 || level > 6) continue;
    if (level === 1) {
      h1Count++;
      const fs = parseFloat(getComputedStyle(h).fontSize) || 0;
      if (fs > maxH1Size) maxH1Size = fs;
    }
    if (prevLevel > 0 && level > prevLevel + 1) headingSkips++;
    prevLevel = level;
  }
  const bodyFs = parseFloat(getComputedStyle(document.body).fontSize) || 16;
  const h1BodyRatio = maxH1Size > 0 && bodyFs > 0 ? Math.round((maxH1Size / bodyFs) * 100) / 100 : null;
  const fontSet = new Set();
  for (const e of elements.slice(0, 120)) {
    if (!txt(e) || !e.getClientRects().length) continue;
    const fam = getComputedStyle(e).fontFamily?.split(',')[0]?.replace(/["']/g, '').trim();
    if (fam) fontSet.add(fam);
  }
  let repeatedCardGroups = 0;
  for (const e of elements.slice(0, 400)) {
    const s = getComputedStyle(e);
    if (!['grid', 'inline-grid', 'flex', 'inline-flex'].includes(s.display)) continue;
    const kids = [...e.children].filter(k => {
      const r = k.getBoundingClientRect();
      return r.width >= 80 && r.height >= 60 && getComputedStyle(k).display !== 'none';
    });
    if (kids.length < 3) continue;
    const tag0 = kids[0].tagName,
      r0 = kids[0].getBoundingClientRect();
    const similar = kids.filter(k => {
      if (k.tagName !== tag0) return false;
      const r = k.getBoundingClientRect();
      return Math.abs(r.width - r0.width) <= r0.width * 0.2 && Math.abs(r.height - r0.height) <= r0.height * 0.2;
    });
    if (similar.length >= 3) repeatedCardGroups++;
  }
  const structure = {
    h1Count,
    headingSkips,
    fontFamilies: fontSet.size,
    h1BodyRatio,
    repeatedCardGroups,
  };
  return {
    metrics,
    coverage,
    examples,
    elements: failing,
    media,
    structure,
    texts: [
      ...byRatio.filter(t => t.disabled).slice(0, MAX_DISABLED_TEXTS),
      ...byRatio.filter(t => !t.disabled).slice(0, MAX_TEXTS),
    ].sort((a, b) => a.ratio - b.ratio || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0)),
  };
}
const helpersSource = () =>
  '{' + [parseCssColor, contrastRatio, blendOver, overlapArea].map(f => f.name + ':' + f.toString()).join(',') + '}';
/** Bounded per-view image state breakdown separating finished broken images from still-loading/lazy images. */
export function parseMediaSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const count = k => (Number.isSafeInteger(raw[k]) && raw[k] >= 0 ? raw[k] : null);
  const sources = k => (Array.isArray(raw[k]) ? raw[k].slice(0, 10).map(v => String(v ?? '').slice(0, 140)) : null);
  const incomplete = count('incompleteImages') ?? count('unloadedImages') ?? 0;
  const incompleteSrc = sources('incompleteSources') ?? sources('unloadedSources') ?? [];
  return {
    totalImages: count('totalImages') ?? 0,
    loadedImages: count('loadedImages') ?? 0,
    brokenImages: count('brokenImages') ?? 0,
    brokenLayoutImages: count('brokenLayoutImages') ?? 0,
    brokenSources: sources('brokenSources') ?? [],
    incompleteImages: incomplete,
    incompleteSources: incompleteSrc,
    unloadedImages: incomplete,
    unloadedSources: incompleteSrc,
  };
}
/** Bounded neutral DOM structural/typography context per view, never enforced as hard threshold failures. */
export function parseStructureSummary(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const intOr = (k, max = 1000) => (Number.isSafeInteger(raw[k]) && raw[k] >= 0 && raw[k] <= max ? raw[k] : null);
  const h1BodyRatio =
    typeof raw.h1BodyRatio === 'number' &&
    Number.isFinite(raw.h1BodyRatio) &&
    raw.h1BodyRatio >= 0 &&
    raw.h1BodyRatio <= 50
      ? Math.round(raw.h1BodyRatio * 100) / 100
      : null;
  return {
    h1Count: intOr('h1Count') ?? 0,
    headingSkips: intOr('headingSkips') ?? 0,
    fontFamilies: intOr('fontFamilies', 100) ?? 0,
    h1BodyRatio,
    repeatedCardGroups: intOr('repeatedCardGroups') ?? 0,
  };
}
/** Packet form: finite number metrics plus {unit,method,coverage} per metric. */
export function buildMetricRecord(raw) {
  const metrics = {},
    info = {};
  for (const def of CAPTURE_METRICS) {
    const value = raw?.metrics?.[def.name];
    if (value === undefined) continue;
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value < 0 ||
      (def.kind === 'count' && !Number.isInteger(value))
    )
      throw Error('Invalid measured value for ' + def.name);
    metrics[def.name] = value;
    info[def.name] = {
      unit: def.unit,
      method: def.method,
      coverage: String(raw.coverage?.[def.name] ?? 'not reported').slice(0, 300),
    };
  }
  return { metrics, metricInfo: info };
}
/** Per-text contrast samples ({text, ratio, need, disabled?}, lowest ratio first). Anything malformed yields [], so a reader never
 * reconciles a model finding against samples it cannot trust. */
export function parseTextSamples(value) {
  if (!Array.isArray(value) || value.length > 60) return [];
  const ok = value.every(
    t =>
      t &&
      typeof t === 'object' &&
      !Array.isArray(t) &&
      Object.keys(t).every(k => ['text', 'ratio', 'need', 'disabled'].includes(k)) &&
      typeof t.text === 'string' &&
      t.text.trim() &&
      t.text.length <= 80 &&
      typeof t.ratio === 'number' &&
      Number.isFinite(t.ratio) &&
      t.ratio >= 1 &&
      t.ratio <= 21 &&
      (t.need === 3 || t.need === 4.5) &&
      (t.disabled === undefined || t.disabled === true),
  );
  return ok
    ? value.map(t => ({ text: t.text, ratio: t.ratio, need: t.need, ...(t.disabled ? { disabled: true } : {}) }))
    : [];
}
/** Measures the live page in place. Presses Tab first so :focus-visible styles apply to programmatic focus, then leaves no focus behind. */
export async function measureCaptureMetrics(page) {
  await page.keyboard.press('Tab');
  try {
    return buildMetricRecord(await page.evaluate('(' + measureInPage + ')(' + helpersSource() + ')'));
  } finally {
    await page.evaluate(() => {
      document.activeElement?.blur?.();
      scrollTo(0, 0);
    });
  }
}
/** Same measurement plus up to 3 short element descriptors per failing metric, as deterministic fix hints, and up to 24 (elements). */
export async function measureCaptureMetricsWithExamples(page) {
  await page.keyboard.press('Tab');
  try {
    const raw = await page.evaluate('(' + measureInPage + ')(' + helpersSource() + ')');
    return {
      ...buildMetricRecord(raw),
      examples: Object.fromEntries(
        Object.entries(raw?.examples ?? {}).map(([k, v]) => [
          k,
          (Array.isArray(v) ? v : []).slice(0, 3).map(x => String(x).slice(0, 200)),
        ]),
      ),
      elements: Object.fromEntries(
        Object.entries(raw?.elements ?? {}).map(([k, v]) => [
          k,
          (Array.isArray(v) ? v : []).slice(0, 24).map(x => String(x).slice(0, 200)),
        ]),
      ),
      texts: parseTextSamples(raw?.texts),
      media: parseMediaSummary(raw?.media),
      structure: parseStructureSummary(raw?.structure),
    };
  } finally {
    await page.evaluate(() => {
      document.activeElement?.blur?.();
      scrollTo(0, 0);
    });
  }
}
/** Prompt block listing host-measured values. Empty metrics keep the previous prompt byte-identical. */
export function metricsPrompt(metrics, metricInfo = {}) {
  const views = Object.entries(metrics ?? {}).filter(([, m]) => m && Object.keys(m).length);
  if (!views.length)
    return (
      '\nOpt-in UI/UX application is enabled. Add verification.check {"metric":"name","op":">=|<=|>|<|==","value":number or boolean} to an opportunity only when one of these host-measured capture metrics decides its criterion: ' +
      JSON.stringify(metrics) +
      '; otherwise omit it. Do not propose changes whose criterion these metrics already satisfy. Mark optional taste-only opportunities with "taste":true.'
    );
  const def = new Map(CAPTURE_METRICS.map(m => [m.name, m])),
    seen = new Map();
  const lines = views.map(
    ([id, m]) =>
      id +
      ':\n' +
      Object.entries(m)
        .map(([k, v]) => {
          const i = metricInfo?.[id]?.[k] ?? {},
            unit = i.unit ?? def.get(k)?.unit;
          if (!seen.has(k)) seen.set(k, i.method ?? def.get(k)?.method ?? '');
          return (
            ' - ' +
            k +
            ' = ' +
            JSON.stringify(v) +
            (unit ? ' ' + unit : '') +
            (i.coverage ? ' [' + i.coverage + ']' : '')
          );
        })
        .join('\n'),
  );
  return (
    '\nOpt-in UI/UX application is enabled. Host-measured capture metrics per view (deterministic, current values):\n' +
    lines.join('\n') +
    '\nMetric methods:\n' +
    [...seen]
      .filter(([, m]) => m)
      .map(([k, m]) => ' - ' + k + ': ' + m)
      .join('\n') +
    '\nAdd verification.check {"metric":"name","op":">=|<=|>|<|==","value":number or boolean} to an opportunity only with a metric listed above for that opportunity\'s own view, where op and value express the intended pass criterion. Otherwise omit check. If the current value already satisfies the intended criterion, do not propose that opportunity. These metrics are sampled measurements, not design judgment; absent metrics were not measured. Mark optional taste-only opportunities with "taste":true.'
  );
}
/** The layout signals: measured flaws a reviewer would otherwise judge from pixels alone. */
export const LAYOUT_METRICS = Object.freeze([
  'layout.emptyBlocks',
  'layout.rowMisaligned',
  'layout.columnMisaligned',
  'text.clipped',
]);
/** Up to three short element descriptors per documented metric; anything malformed is dropped rather than trusted. */
export function parseMetricExamples(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .filter(([k, v]) => CAPTURE_METRIC_NAMES.includes(k) && Array.isArray(v))
      .map(([k, v]) => [
        k,
        v
          .filter(x => typeof x === 'string' && x.trim())
          .slice(0, 3)
          .map(x => x.slice(0, 120)),
      ]),
  );
}
/** Prompt block with the host-measured layout signals and optional neutral DOM structure context per view. Empty when neither is present. */
export function layoutEvidencePrompt(metrics, examples = {}, structure = {}) {
  const views = Object.entries(metrics ?? {}).filter(
    ([, m]) => m && LAYOUT_METRICS.some(k => typeof m[k] === 'number'),
  );
  const structEntries = Object.entries(structure ?? {}).filter(([, s]) => s && typeof s === 'object');
  if (!views.length && !structEntries.length) return '';
  const def = new Map(CAPTURE_METRICS.map(m => [m.name, m.method]));
  const parts = [];
  if (views.length) {
    const lines = views.map(
      ([id, m]) =>
        id +
        ': ' +
        LAYOUT_METRICS.filter(k => typeof m[k] === 'number')
          .map(
            k =>
              k +
              ' = ' +
              m[k] +
              (m[k] > 0 && examples?.[id]?.[k]?.length ? ' (' + examples[id][k].join('; ') + ')' : ''),
          )
          .join(', '),
    );
    parts.push(
      '\nHost-measured layout signals from the page DOM (deterministic, current capture):\n' +
        lines.join('\n') +
        '\nSignal methods:\n' +
        LAYOUT_METRICS.map(k => ' - ' + k + ': ' + def.get(k)).join('\n') +
        '\nA count above zero is measured evidence of a visible flaw on that view: report it as a finding unless the image clearly contradicts the measurement. Zero means none was measured; it does not prove the view is clean.',
    );
  }
  if (structEntries.length) {
    const sLines = structEntries.map(
      ([id, s]) =>
        id +
        ': h1Count=' +
        s.h1Count +
        ', headingSkips=' +
        s.headingSkips +
        ', fontFamilies=' +
        s.fontFamilies +
        (s.h1BodyRatio !== null ? ', h1BodyRatio=' + s.h1BodyRatio : '') +
        ', repeatedCardGroups=' +
        s.repeatedCardGroups,
    );
    parts.push(
      '\nNeutral DOM structural & typographic context (judge against the brief and screenshots, not as standalone defects):\n' +
        sLines.join('\n'),
    );
  }
  return parts.join('');
}

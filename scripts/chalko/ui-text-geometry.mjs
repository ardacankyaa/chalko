import { evaluateWithSelector } from './ui-rendered-findings.mjs';

// Browser-side measurement shared by HTML report labels and captured presentation frames.
export function textGeometry(text, frame) {
  const element = text.parentElement;
  if (!element) return null;
  const style = getComputedStyle(element);
  let boxOwner = element;
  while (boxOwner && getComputedStyle(boxOwner).display === 'contents') boxOwner = boxOwner.parentElement;
  if (
    style.visibility !== 'visible' ||
    !boxOwner?.checkVisibility({ opacityProperty: true, contentVisibilityAuto: true })
  )
    return null;
  const color = style.webkitTextFillColor;
  if (/^rgba\([^)]*,\s*0(?:\.0+)?\)$/.test(color)) return null;
  const range = document.createRange();
  range.selectNodeContents(text);
  const lines = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
  if (!lines.length) return null;
  const edge = frame?.getBoundingClientRect();
  let left = edge?.left ?? -Infinity,
    right = edge?.right ?? Infinity,
    top = edge?.top ?? -Infinity,
    bottom = edge?.bottom ?? Infinity;
  for (let parent = element; parent && parent !== document.documentElement; parent = parent.parentElement) {
    const { overflowX, overflowY, display, clipPath, maskImage } = getComputedStyle(parent);
    if (clipPath !== 'none' || maskImage !== 'none') return { unsupported: 'CSS clip-path or mask' };
    if (parent === document.body || display === 'inline' || display === 'contents') continue;
    if (overflowX === 'visible' && overflowY === 'visible') continue;
    const box = parent.getBoundingClientRect();
    const xScale = parent.offsetWidth ? box.width / parent.offsetWidth : 1;
    const yScale = parent.offsetHeight ? box.height / parent.offsetHeight : 1;
    const innerLeft = box.left + parent.clientLeft * xScale;
    const innerTop = box.top + parent.clientTop * yScale;
    if (overflowX !== 'visible') {
      left = Math.max(left, innerLeft);
      right = Math.min(right, innerLeft + (parent.offsetWidth ? parent.clientWidth * xScale : box.width));
    }
    if (overflowY !== 'visible') {
      top = Math.max(top, innerTop);
      bottom = Math.min(bottom, innerTop + (parent.offsetHeight ? parent.clientHeight * yScale : box.height));
    }
  }
  // Rendered font size: the computed size times the vertical scale of every transform, scale and zoom on the way to the screen (a
  // scaled slide renders smaller text). Not a box ratio: offsetHeight is rounded to whole pixels, so an unscaled 14px Georgia line
  // (15.81px box over offsetHeight 16) measured 13.7px and correct fixes kept failing (2026-12-05 slide-fit v2 A/B).
  let scale = 1;
  for (let e = boxOwner; e && e !== document.documentElement; e = e.parentElement) {
    const cs = getComputedStyle(e);
    if (cs.transform && cs.transform !== 'none') {
      const m = new DOMMatrixReadOnly(cs.transform);
      scale *= Math.hypot(m.c, m.d);
    }
    if (cs.scale && cs.scale !== 'none') {
      const [x, y = x] = cs.scale.split(/\s+/).map(parseFloat);
      if (Number.isFinite(y)) scale *= Math.abs(y);
    }
    const zoom = parseFloat(cs.zoom);
    if (Number.isFinite(zoom) && zoom > 0) scale *= zoom;
  }
  return {
    font: parseFloat(style.fontSize) * scale,
    height: Math.min(...lines.map(line => line.height)),
    clipped: Math.max(
      0,
      ...lines.map(line => Math.max(left - line.left, line.right - right, top - line.top, line.bottom - bottom)),
    ),
  };
}

function slideText(select, { section, url }, measure) {
  const unmeasured = detail => [{ key: 'slides.fitCoverage', selector: section.selector, detail }];
  if (location.href !== new URL(url).href) return unmeasured('the browser left the declared slide route');
  const frames = document.querySelectorAll(section.selector);
  if (frames.length !== 1) return unmeasured('slide fit requires one frame, found ' + frames.length);
  const frame = frames[0];
  const animated = animations => animations.some(a => a.pending || a.playState === 'running');
  if (animated(frame.getAnimations({ subtree: true }))) return unmeasured('slide text fit requires a stable frame');
  for (let node = frame.parentElement; node; node = node.parentElement)
    if (animated(node.getAnimations())) return unmeasured('slide text fit requires a stable frame');
  const findings = new Map();
  const add = (key, selector, detail) => {
    if (findings.size < 12) findings.set(key + ' ' + selector, { key, selector, detail });
  };
  const walker = document.createTreeWalker(frame, NodeFilter.SHOW_TEXT);
  // Slides are read from a distance: rendered font size (not line height, which let 8px text pass) must reach 14px.
  const minFont = 14;
  let measured = 0;
  for (let i = 0, text = walker.nextNode(); text; text = walker.nextNode(), i++) {
    if (i === 1500) {
      add('slides.fitCoverage', section.selector, 'slide fit reached its 1500-node measurement limit');
      break;
    }
    if (
      !/[\p{L}\p{N}]/u.test(text.data) ||
      text.parentElement?.closest('script,style,template,[aria-hidden="true"],[inert]')
    )
      continue;
    const geometry = measure(text, frame);
    if (!geometry) continue;
    measured++;
    if (geometry.unsupported) {
      add('slides.fitCoverage', select(text.parentElement), 'slide fit could not measure ' + geometry.unsupported);
      continue;
    }
    if (geometry.clipped > 1)
      add(
        'slides.clippedText',
        select(text.parentElement),
        Math.floor(geometry.clipped * 10) / 10 + 'px of text outside slide ' + section.id + ' or a clipping container',
      );
    if (geometry.font < minFont - 0.05)
      add(
        'slides.smallText',
        select(text.parentElement),
        'rendered slide font size is ' + Math.floor(geometry.font * 10) / 10 + 'px; minimum ' + minFont + 'px',
      );
  }
  if (!measured) add('slides.fitCoverage', section.selector, 'slide has no measurable text');
  return [...findings.values()];
}

export function inspectSlideText(page, section, url) {
  return evaluateWithSelector(page, slideText, { section, url }, [textGeometry]);
}

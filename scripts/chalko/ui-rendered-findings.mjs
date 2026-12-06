// Runs in the target document. Selectors are unique within the measured DOM, including repeated tags.
function selectorFor(element) {
  const parts = [];
  for (let node = element; node; node = node.parentElement) {
    if (node.id) {
      const id = '#' + CSS.escape(node.id);
      if (document.querySelectorAll(id).length === 1) return [id, ...parts].join(' > ');
    }
    const tag = CSS.escape(node.localName);
    const siblings = Array.from(node.parentElement?.children ?? []).filter(child => child.localName === node.localName);
    parts.unshift(siblings.length > 1 ? tag + ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')' : tag);
  }
  return parts.join(' > ');
}

async function renderedFindings(select, { mobile, staticPreview }) {
  const findings = [];
  const add = (key, element, detail) => {
    if (findings.length < 60) findings.push({ key, selector: select(element), detail });
  };
  const visible = element =>
    element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    !element.closest('[aria-hidden="true"],[inert]');
  const px = value => Math.round(value * 10) / 10;

  if (mobile)
    for (const text of document.querySelectorAll('svg text')) {
      if (!text.textContent.trim() || !visible(text)) continue;
      const { height, width } = text.getBoundingClientRect();
      if (width > 0 && height > 0 && height < 9)
        add('svg.textHeight', text, 'rendered SVG text ' + px(height) + 'px high; minimum 9px');
    }

  const products = new Map();
  const backgroundChecks = [];
  const recordImage = (element, title, src, style) => {
    const first = products.get(src);
    if (first && first.title !== title)
      add(
        'products.reusedImage',
        element,
        'same rendered image URL as ' +
          select(first.element) +
          (style && first.position !== style.backgroundPosition ? ' (different background positions)' : '') +
          ' across distinct products',
      );
    else if (!first) products.set(src, { title, element, position: style?.backgroundPosition });
  };
  const checkCrop = (element, width, height, naturalWidth, naturalHeight, mode) => {
    if (width <= 0 || height <= 0) return;
    const scale =
      mode === 'auto 100%' ? height / naturalHeight : Math.max(width / naturalWidth, height / naturalHeight);
    const retained =
      (Math.min(naturalWidth * scale, width) * Math.min(naturalHeight * scale, height)) /
      (naturalWidth * naturalHeight * scale ** 2);
    if (retained < 0.4)
      add('products.croppedImage', element, mode + ' retains ' + px(retained * 100) + '% of the image; minimum 40%');
  };
  for (const card of document.querySelectorAll(
    '[data-product-card],.product-card,[itemtype$="/Product"],.product-grid > article,[data-product-grid] > article',
  )) {
    const title = (card.querySelector('[itemprop="name"],h2,h3,h4')?.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!title) continue;
    const img = Array.from(card.querySelectorAll('img')).find(visible);
    if (!img) {
      const element = [card, ...card.querySelectorAll('.product-image,[data-product-image]')].find(
        node => visible(node) && getComputedStyle(node).backgroundImage !== 'none',
      );
      if (!element) continue;
      const style = getComputedStyle(element);
      const src = style.backgroundImage.match(/^url\("(.*)"\)$/)?.[1];
      if (!src) continue;
      recordImage(element, title, src, style);
      if (staticPreview && backgroundChecks.length < 16 && URL.parse(src)?.origin === location.origin)
        backgroundChecks.push({
          element,
          src,
          mode: style.backgroundSize,
          origin: style.backgroundOrigin,
          inlinePadding: parseFloat(style.paddingLeft) + parseFloat(style.paddingRight),
          blockPadding: parseFloat(style.paddingTop) + parseFloat(style.paddingBottom),
        });
      continue;
    }
    if (!img.complete) continue;
    const src = img.currentSrc || img.src;
    if (!src) continue;
    if (!img.naturalWidth) {
      add('products.brokenImage', img, 'loaded image has naturalWidth 0px');
      continue;
    }
    recordImage(img, title, src);

    const style = getComputedStyle(img);
    if (style.objectFit !== 'cover') continue;
    const width = img.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const height = img.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    checkCrop(img, width, height, img.naturalWidth, img.naturalHeight, 'object-fit: cover');
  }
  if (backgroundChecks.length) {
    const resources = new Map();
    for (const { src } of backgroundChecks) {
      if (resources.has(src)) continue;
      const image = new Image();
      image.src = src;
      resources.set(src, image);
    }
    let timer;
    try {
      await Promise.race([
        Promise.allSettled([...resources.values()].map(image => image.decode())),
        new Promise(resolve => {
          timer = setTimeout(resolve, 350);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    for (const { element, src, mode, origin, inlinePadding, blockPadding } of backgroundChecks) {
      const image = resources.get(src);
      if (!image.complete) continue;
      if (!image.naturalWidth) {
        add('products.brokenImage', element, 'loaded CSS background has naturalWidth 0px');
        continue;
      }
      if (!['cover', 'auto 100%'].includes(mode)) continue;
      const width =
        origin === 'border-box'
          ? element.offsetWidth
          : element.clientWidth - (origin === 'content-box' ? inlinePadding : 0);
      const height =
        origin === 'border-box'
          ? element.offsetHeight
          : element.clientHeight - (origin === 'content-box' ? blockPadding : 0);
      checkCrop(
        element,
        width,
        height,
        image.naturalWidth,
        image.naturalHeight,
        mode === 'cover' ? 'background-size: cover' : mode,
      );
    }
  }

  for (const el of document.querySelectorAll('body *')) {
    if (el.scrollHeight <= el.clientHeight + 1 || !visible(el)) continue;
    const style = getComputedStyle(el);
    const relevantAxis =
      style.display.includes('grid') || (style.display.includes('flex') && style.flexDirection.startsWith('row'));
    if (
      !relevantAxis ||
      style.alignItems !== 'center' ||
      !/^(auto|scroll)$/.test(style.overflowY) ||
      !style.writingMode.startsWith('horizontal') ||
      el.scrollTop !== 0
    )
      continue;
    const top = el.getBoundingClientRect().top + el.clientTop;
    const start = Math.min(
      top,
      ...Array.from(el.children)
        .filter(child => visible(child) && !/^(absolute|fixed)$/.test(getComputedStyle(child).position))
        .map(child => child.getBoundingClientRect().top),
    );
    if (top - start > 1)
      add('scroll.centerClipping', el, px(top - start) + 'px of content above scrollTop=0 with align-items:center');
  }

  const headers = Array.from(document.querySelectorAll('header,[role="banner"],nav')).filter(header => {
    const style = getComputedStyle(header);
    return visible(header) && style.position === 'sticky' && style.top !== 'auto';
  });
  const ids = new Set();
  const initialScroll = [window.scrollX, window.scrollY];
  try {
    for (const link of headers.length ? document.querySelectorAll('a[href*="#"]') : []) {
      const url = URL.parse(link.getAttribute('href'), location.href);
      if (
        !url?.hash ||
        url.origin !== location.origin ||
        url.pathname !== location.pathname ||
        url.search !== location.search ||
        ids.has(url.hash)
      )
        continue;
      let id;
      try {
        id = decodeURIComponent(url.hash.slice(1));
      } catch {
        continue;
      }
      const target = document.getElementById(id);
      if (!target || !visible(target) || headers.some(header => header.contains(target))) continue;
      ids.add(url.hash);
      if (ids.size > 30) break;
      const scrollers = [];
      for (
        let parent = target.parentElement;
        parent && parent !== document.scrollingElement;
        parent = parent.parentElement
      )
        if (parent.scrollHeight > parent.clientHeight || parent.scrollWidth > parent.clientWidth)
          scrollers.push([parent, parent.scrollLeft, parent.scrollTop]);
      try {
        target.scrollIntoView({ behavior: 'instant', block: 'start', inline: 'nearest' });
        const rect = target.getBoundingClientRect();
        // A target already scrolled above the viewport is not evidence of header occlusion.
        if (rect.top < -1 || rect.bottom <= 0 || rect.width <= 0) continue;
        for (const header of headers) {
          const box = header.getBoundingClientRect();
          const top = parseFloat(getComputedStyle(header).top);
          if (
            Math.abs(box.top - top) > 1 ||
            box.bottom <= rect.top + 1 ||
            box.top > rect.top + 1 ||
            Math.min(box.right, rect.right) <= Math.max(box.left, rect.left)
          )
            continue;
          const x = (Math.max(box.left, rect.left, 0) + Math.min(box.right, rect.right, innerWidth)) / 2;
          if (!header.contains(document.elementFromPoint(x, Math.max(0, rect.top + 1)))) continue;
          add(
            'anchors.stickyOverlap',
            target,
            'top covered by ' +
              select(header) +
              ' for ' +
              px(Math.min(box.bottom, rect.bottom) - rect.top) +
              'px after hash alignment',
          );
          break;
        }
      } finally {
        for (const [parent, left, top] of scrollers) parent.scrollTo({ left, top, behavior: 'instant' });
      }
    }
  } finally {
    window.scrollTo({ left: initialScroll[0], top: initialScroll[1], behavior: 'instant' });
  }
  return findings;
}

export function evaluateWithSelector(page, inspect, argument, helpers = []) {
  return page.evaluate(
    '(' + inspect + ')(' + [selectorFor, JSON.stringify(argument ?? null), ...helpers].join(', ') + ')',
  );
}

export function inspectRenderedFindings(page, mobile, staticPreview) {
  return evaluateWithSelector(page, renderedFindings, { mobile, staticPreview });
}

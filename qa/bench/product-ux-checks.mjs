export const PRODUCT_UX_CRITERIA = Object.freeze(
  [
    [
      'repeated-product-grouping',
      'Group repeated additions of the same product and reservation state into one visible row with the summed quantity.',
    ],
    ['reservation-context', 'Show the distinct reservation contexts on the corresponding order rows.'],
    ['row-management', 'Let users remove or reduce one row while keeping the rest of the order.'],
    ['stock-feedback', 'Update visible available stock when the reservation state changes.'],
  ].map(([id, criterion]) => Object.freeze({ id, criterion })),
);

/** The observable condition each check tests, in words a product change can be aimed at. */
export const UX_EXPECTATIONS = Object.freeze({
  'repeated-product-grouping':
    'After adding 2 and then 1 Notebook with no reservation, the order shows one Notebook row whose text gives quantity 3 (for example "3 × Notebook" or "Notebook qty 3").',
  'reservation-context':
    'After adding one Notebook with no reservation and one with an active reservation, the order rows name both contexts (for example "No reservation" and "Active reservation").',
  'row-management':
    'With those two rows, the order has a button named remove, delete, decrease, reduce or minus; using the first one leaves one Notebook row and a $10.00 total.',
  'stock-feedback':
    'The page text pairs the available stock count with the word "available", "remaining" or "left" (for example "5 available" or "Available: 5"): 5 before and 4 after selecting an active reservation.',
});
export async function checkProductUX(page, url) {
  const checks = [],
    order = page.locator('section').filter({ has: page.locator('#quantity') }),
    quote = page.locator('#quote');
  const cart = order.locator('#cart:visible, ul:visible, ol:visible, table:visible, [role=list]:visible');
  const cartText = () =>
    cart.evaluateAll(elements =>
      elements
        .filter(element => !elements.some(other => other !== element && other.contains(element)))
        .map(element => {
          const copy = element.cloneNode(true);
          copy.querySelectorAll('button, [hidden], [aria-hidden=true]').forEach(child => child.remove());
          return copy.textContent;
        })
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim(),
    );
  const open = async () => {
    await page.goto(url);
    await page.locator('#quantity').waitFor();
  };
  const add = async (quantity, reservation) => {
    await page.locator('#reservation').selectOption(reservation);
    await page.locator('#quantity').fill(String(quantity));
    await page.locator('#add').click();
  };
  // What each check measures, reported with its result so a failing part says what would pass. The pass conditions below are unchanged.
  const check = async (index, observe) => {
    const criterion = PRODUCT_UX_CRITERIA[index],
      expected = UX_EXPECTATIONS[criterion.id];
    try {
      checks.push({ ...criterion, expected, ...(await observe()) });
    } catch {
      checks.push({
        ...criterion,
        expected,
        passed: false,
        actual: 'The expected product interaction could not be completed.',
      });
    }
  };
  const mixed = async () => {
    await open();
    await add(1, 'none');
    await add(1, 'active');
  };
  await check(0, async () => {
    await open();
    await add(2, 'none');
    await add(1, 'none');
    const actual = await cartText();
    return {
      passed:
        (actual.match(/notebook/gi) || []).length === 1 &&
        /\b3\s*(?:[×x]\s*)?(?:notebook|units?|items?)|notebook.{0,40}(?:×|qty|quantity|:)\s*3\b/i.test(actual),
      actual,
    };
  });
  await check(1, async () => {
    await mixed();
    const actual = await cartText();
    return {
      passed:
        /no reservation|unreserved|without reservation|\bnone\b/i.test(actual) &&
        /still active|active reservation|\bactive\b/i.test(actual),
      actual,
    };
  });
  await check(2, async () => {
    await mixed();
    const controls = order.getByRole('button', { name: /remove|delete|decrease|reduce|minus/i });
    if (!(await controls.count()))
      return { passed: false, actual: 'No row removal or reduction control in the order.' };
    await controls.first().click();
    const cartAfter = await cartText(),
      quoteAfter = await quote.innerText();
    return {
      passed: (cartAfter.match(/notebook/gi) || []).length === 1 && /\$10\.00\b/.test(quoteAfter),
      actual: { cart: cartAfter, quote: quoteAfter },
    };
  });
  await check(3, async () => {
    await open();
    await add(2, 'none');
    const before = await page.locator('main').innerText();
    await page.locator('#reservation').selectOption('active');
    const after = await page.locator('main').innerText();
    const availability = (text, count) => {
      const labels =
        /\b(?:available|remaining|left)[^\n\d]{0,24}(\d+)\b|\b(\d+)(?:[ \t]+of[ \t]+\d+)?[ \t]*(?:units?[ \t]+)?(?:available|remaining|left)\b/gi;
      return Array.from(text.matchAll(labels)).some(
        ([, afterLabel, beforeLabel]) => Number(afterLabel ?? beforeLabel) === count,
      );
    };
    return { passed: before !== after && availability(before, 5) && availability(after, 4), actual: { before, after } };
  });
  return checks;
}

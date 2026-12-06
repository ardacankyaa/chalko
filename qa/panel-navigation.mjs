// The panel switches pages on the asynchronous hashchange event and then moves focus to the page heading in the same step, so
// waiting until the page is visible also waits for that focus move. Reading or focusing earlier races it.
export async function navigatePanel(page, route) {
  const link = page.locator('[data-page=' + route + ']');
  if (!(await link.isVisible())) await page.locator('#more-nav').click();
  await link.click();
  await page.locator('#page-' + route).waitFor({ state: 'visible' });
}

export async function navigatePanel(page, route) {
  const link = page.locator('[data-page=' + route + ']');
  if (!(await link.isVisible())) await page.locator('#more-nav').click();
  await link.click();
  await page.locator('#page-' + route).waitFor({ state: 'visible' });
}

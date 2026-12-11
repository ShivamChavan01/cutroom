export async function openProjectTool(page, name) {
  const trigger = page.getByRole('navigation', { name: 'Project tools' }).getByRole('button', { name, exact: true });
  if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click();
}

export async function openProjectMenu(page) {
  if (!await page.locator('#project-menu').isVisible()) {
    await page.getByRole('button', { name: 'Project menu', exact: true }).click();
  }
}

export async function openSampleGuide(page) {
  if (!await page.locator('#sample-guide').isVisible()) {
    await openProjectMenu(page);
    await page.getByRole('button', { name: 'Sample guide', exact: true }).click();
  }
}

/** The app asks, prompts and reports errors in its own dialog, never the browser's. */
export async function answerInApp(page, button, text) {
  const dialog = page.locator('dialog.confirm-dialog[open]');
  await dialog.waitFor();
  if (text !== undefined) await dialog.getByRole('textbox').fill(text);
  await dialog.getByRole('button', { name: button, exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });
}

/** The open in-app dialog's title and message, for assertions. */
export async function readInApp(page) {
  const dialog = page.locator('dialog.confirm-dialog[open]');
  await dialog.waitFor();
  return `${await dialog.locator('h2').innerText()}\n${await dialog.locator('p').innerText()}`;
}

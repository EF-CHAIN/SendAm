import { test, expect } from '@playwright/test';

const RUN_REAL_API = process.env.E2E_REAL_API === '1';
const BOOTSTRAP_EMAIL = process.env.ADMIN_BOOTSTRAP_EMAIL || 'admin@sendam.local';
const BOOTSTRAP_PASSWORD = process.env.ADMIN_PASSWORD || 'BootstrapPass123!';
const NEW_PASSWORD = process.env.E2E_NEW_PASSWORD || 'Stronger!Passphrase#2026';

test.describe('admin console against real local API', () => {
  test.skip(!RUN_REAL_API, 'Set E2E_REAL_API=1 to run against a real local API and Postgres.');

  test('logs in, handles password rotation, inspects dashboard and transactions, and logs out', async ({ page }) => {
    const notFoundUrls = [];
    page.on('response', (res) => {
      if (res.url().includes('/api/admin/') && res.status() === 404) {
        notFoundUrls.push(res.url());
      }
    });

    await page.goto('/login');
    await page.getByLabel(/email/i).fill(BOOTSTRAP_EMAIL);
    await page.getByLabel('Password', { exact: true }).fill(BOOTSTRAP_PASSWORD);
    await page.getByRole('button', { name: /sign in|log in/i }).click();

    await page.waitForURL(/\/(set-password)?$/);

    if (page.url().includes('/set-password')) {
      await page.getByLabel(/current password/i).fill(BOOTSTRAP_PASSWORD);
      await page.getByLabel(/^new password/i).fill(NEW_PASSWORD);
      await page.getByLabel(/confirm/i).fill(NEW_PASSWORD);
      await page.getByRole('button', { name: /set password|save|update|change password/i }).click();
      await page.waitForURL(/\/$/);
    }

    await expect(page.getByRole('heading', { name: 'Dashboard Overview' })).toBeVisible();
    await expect(page.getByTestId('demo-data-banner')).toHaveCount(0);

    await page.getByRole('link', { name: 'Transactions' }).click();
    await expect(page.getByRole('heading', { name: 'Transactions' })).toBeVisible();
    await expect(page.getByRole('table')).toBeVisible();

    const firstDataRow = page.locator('tbody tr').first();
    await expect(firstDataRow).toBeVisible();
    await firstDataRow.click();
    await expect(page.getByRole('heading', { name: 'Transaction Detail' })).toBeVisible();

    await page.getByRole('button', { name: /logout/i }).click();
    await page.waitForURL(/\/login$/);

    expect(notFoundUrls, `Unexpected 404s on admin API: ${notFoundUrls.join(', ')}`).toEqual([]);
  });
});

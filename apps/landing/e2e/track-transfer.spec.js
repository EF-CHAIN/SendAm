import { test, expect } from '@playwright/test';

test('track transfer page renders mocked receipt details', async ({ page }) => {
  await page.route('**/api/receipts/SDA-test', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'completed',
        amount: '42.00',
        asset: 'USDC',
        transactionHash: 'abc123def456',
        sender: '+234***1000',
        recipient: '+234***2000',
        timestamp: '2026-12-16T10:00:00Z',
        metadata: { network: 'testnet' },
      }),
    });
  });

  await page.goto('/receipt/SDA-test');
  await expect(page.getByRole('heading', { name: /track transfer/i })).toBeVisible();
  await expect(page.getByText('42 USDC')).toBeVisible();
  await expect(page.getByText('Settled')).toBeVisible();
  await expect(page.getByRole('link', { name: /view on stellar explorer/i })).toBeVisible();
});

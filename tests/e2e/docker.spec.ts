import { test, expect } from '@playwright/test';

test.skip(process.env.E2E_DOCKER !== 'true', 'Requires the Docker production build and a synthetic Hebrew audio fixture.');

test('hosted Docker build transcribes Hebrew and analyzes locally with Ollama', async ({ page }) => {
  test.setTimeout(900_000);
  const engineRequests: string[] = [];
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (/\/v1\/(jobs|analyze)/.test(request.url())) {
      engineRequests.push(request.url());
      expect(new URL(request.url()).origin).toBe('http://localhost:8787');
      expect(request.headers().authorization).toBeUndefined();
      expect(request.headers()['x-guest-token']).toBeUndefined();
      if (request.url().endsWith('/v1/analyze')) expect(request.postDataJSON().provider).toBe('ollama');
    }
  });
  await page.goto('/settings');
  await expect(page.getByText('Engine is reachable', { exact: true })).toBeVisible({ timeout: 20_000 });
  await page.goto('/new?mode=upload');
  await page.getByLabel('Title', { exact: true }).fill('Hebrew Docker validation');
  await expect(page.getByLabel('Language', { exact: true })).toHaveValue('he');
  await page.locator('input[type=file]').setInputFiles(process.env.E2E_AUDIO_FIXTURE || '.audit/hebrew-validation.mp3');
  await page.locator('.form-actions button.button-primary').click();
  await expect(page).toHaveURL(/\/transcriptions\//);
  await expect(page.locator('.transcription-segment')).not.toHaveCount(0, { timeout: 120_000 });
  await expect(page.locator('.transcription-segment').first()).toContainText(/[\u0590-\u05ff]/);
  await page.getByRole('button', { name: 'Analyze with Ollama', exact: true }).first().click();
  await expect(page.locator('.transcription-summary-card')).toBeVisible({ timeout: 720_000 });
  await expect(page.locator('.transcription-summary-card')).toContainText(/[\u0590-\u05ff]/);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Hebrew Docker validation', exact: true })).toBeVisible();
  await expect(page.locator('.transcription-summary-card')).toBeVisible();
  expect(engineRequests.some(url => url.endsWith('/v1/jobs'))).toBe(true);
  expect(engineRequests.some(url => url.endsWith('/v1/analyze'))).toBe(true);
  expect(errors).toEqual([]);
  await page.screenshot({ path: 'test-results/hebrew-docker.png', fullPage: true });
});

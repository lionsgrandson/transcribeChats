import { test, expect } from '@playwright/test';

test.skip(process.env.E2E_ONLINE_TRANSCRIPTION !== 'true', 'Requires the hosted production build and a synthetic Hebrew fixture.');

test('another device transcribes Hebrew through the hosted API without localhost or analysis', async ({ page }) => {
  test.setTimeout(120_000);
  const localRequests: string[] = [];
  const transcriptionRequests: string[] = [];
  const analysisRequests: string[] = [];
  await page.route(/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::|\/)/, async route => {
    localRequests.push(route.request().url());
    await route.abort();
  });
  page.on('request', request => {
    if (request.url().endsWith('/v1/transcribe')) transcriptionRequests.push(request.url());
    if (/\/v1\/analyze/.test(request.url())) analysisRequests.push(request.url());
  });
  await page.goto('/settings');
  await expect(page.getByText('Engine is reachable', { exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText('Hosted Cloudflare Whisper API', { exact: true })).toBeVisible();
  await page.goto('/new?mode=upload');
  await page.getByLabel('Title', { exact: true }).fill('Online Hebrew transcription validation');
  await page.getByLabel('Language', { exact: true }).selectOption('he');
  await page.locator('input[type=file]').setInputFiles(process.env.E2E_AUDIO_FIXTURE || '.audit/hebrew-validation.mp3');
  await page.locator('.form-actions button.button-primary').click();
  await expect(page).toHaveURL(/\/transcriptions\//);
  await expect(page.locator('.transcription-segment')).not.toHaveCount(0, { timeout: 80_000 });
  await expect(page.locator('.transcription-segment').first()).toContainText(/[\u0590-\u05ff]/);
  await expect(page.getByRole('button', { name: /Analyze with Ollama|Analyze with Gemini/ })).toHaveCount(0);
  const url = page.url();
  await page.reload();
  await expect(page).toHaveURL(url);
  await expect(page.locator('.transcription-segment')).not.toHaveCount(0);
  expect(transcriptionRequests).toEqual(['https://transcribechats-unified.mosheschwartzberg.workers.dev/v1/transcribe']);
  expect(localRequests).toEqual([]);
  expect(analysisRequests).toEqual([]);
  await page.screenshot({ path: '.audit/online-hebrew-transcription.png', fullPage: true });
});

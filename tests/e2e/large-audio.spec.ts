import { test, expect } from '@playwright/test';
import { statSync } from 'node:fs';

const fixture = process.env.E2E_LARGE_AUDIO;
const live = process.env.E2E_LARGE_AUDIO_LIVE === 'true';
test.skip(!fixture, 'Provide a 60–120 second spoken WAV larger than 8 MiB using E2E_LARGE_AUDIO.');
test.use({ serviceWorkers: 'block' });

test('large WAV checkpoints a transcribed chunk and resumes after closing the tab', async ({ page, context }) => {
  test.setTimeout(240_000);
  expect(statSync(fixture!).size).toBeGreaterThan(8 * 1024 * 1024);
  const calls: number[] = [];
  const statuses: number[] = [];
  let markInterrupted!: () => void;
  const interrupted = new Promise<void>(resolve => { markInterrupted = resolve; });
  await context.route('**/v1/transcribe', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const body = route.request().postDataBuffer();
    expect(body).not.toBeNull();
    expect(body!.length).toBeLessThan(8 * 1024 * 1024);
    const part = Number(/filename="part-(\d+)\.wav"/.exec(body!.toString('latin1'))?.[1]);
    expect(part).toBeGreaterThan(0);
    calls.push(part);
    if (calls.length === 2) {
      // The first result has been saved; stop the second request before reaching the provider.
      markInterrupted();
      return;
    }
    if (live) {
      const response = await route.fetch({ timeout: 90000 });
      statuses.push(response.status());
      console.log('Hosted part %d: HTTP %d', part, response.status());
      const payload = await response.json().catch(() => ({}));
      expect(response.status(), String(payload.error || '')).toBe(200);
      expect(payload.segments?.length).toBeGreaterThan(0);
      return route.fulfill({ response });
    }
    return route.fulfill({ json: {
      detected_languages: ['en'],
      segments: [{ sequence_no: 0, start_ms: 1500, end_ms: 2900, text: 'Synthetic meeting recording', language: 'en' }],
    }});
  });
  await page.goto('/new?mode=upload');
  await page.locator('select:has(option[value="mixed"])').selectOption('en');
  await page.locator('input[type=file]').setInputFiles(fixture!);
  await expect(page.locator('.selected-file')).toBeVisible();
  await page.locator('.form-actions button.button-primary').click();
  await expect(page).toHaveURL(/\/transcriptions\//);
  const transcriptUrl = page.url();
  await Promise.race([
    interrupted,
    page.getByRole('alert').first().waitFor({ state: 'visible', timeout: 120_000 }).then(async () => {
      throw new Error((await page.getByRole('alert').first().textContent()) ?? 'Upload failed');
    }),
  ]);
  expect(calls).toEqual([1, 2]);
  await page.close();
  const reopened = await context.newPage();
  await reopened.goto(transcriptUrl);
  const segments = reopened.locator('.transcription-segment');
  await expect(segments.first()).toBeVisible({ timeout: 115_000 });
  await expect(segments.filter({ hasText: /synthetic meeting|green apple|blue bicycle/i }).first()).toBeVisible();
  const timestamps = await segments.locator('.timestamp-button').allTextContents();
  const seconds = timestamps.map(value => value.trim().split(':').reduce((n, part) => n * 60 + Number(part), 0));
  expect(seconds.some(n => n < 60)).toBe(true);
  expect(seconds.some(n => n >= 60)).toBe(true);
  expect(seconds).toEqual([...seconds].sort((a, b) => a - b));
  expect(calls).toEqual([1, 2, 2]);
  if (live) expect(statuses).toEqual([200, 200]);
  console.log('Two completed parts; interrupted part alone retried; %d rendered segments.', seconds.length);
});

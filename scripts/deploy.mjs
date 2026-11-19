import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { verifyBuild } from './verify-build.mjs';

const localEngine = process.env.VITE_TRANSCRIPTION_ENGINE === 'local-worker';
const required = localEngine ? ['VITE_WORKER_URL'] : ['VITE_CLOUD_TRANSCRIBE_URL'];
if (required.some((name) => !process.env[name]?.trim())) throw new Error('Set public hosted build configuration: ' + required.join(', '));
if (localEngine) {
  const worker = new URL(process.env.VITE_WORKER_URL);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(worker.hostname) || worker.protocol !== 'http:') throw new Error('The Docker website must use a local HTTP loopback worker.');
}
for (const name of ['VITE_SUPABASE_URL', 'VITE_CLOUD_TRANSCRIBE_URL'].filter((name) => process.env[name])) {
  const url = new URL(process.env[name]);
  if (url.protocol !== 'https:' || url.origin !== process.env[name].replace(/\/$/, '')) throw new Error(name + ' must be an HTTPS origin.');
}
const key = process.env.VITE_SUPABASE_PUBLISHABLE_KEY || '';
if (key.startsWith('sb_secret_')) throw new Error('A secret Supabase key must never be bundled.');
if (key.split('.').length === 3) {
  const claims = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString());
  if (claims.role !== 'anon') throw new Error('Only a publishable or legacy anon key is allowed.');
}
if (!process.env.npm_execpath) throw new Error('Run this guarded publisher with npm run deploy.');
const runNode = (args) => execFileSync(process.execPath, args, { stdio: 'inherit', env: process.env });
const npm = (args) => runNode([process.env.npm_execpath, ...args]);
const wrangler = (args) => runNode([resolve('node_modules/wrangler/bin/wrangler.js'), ...args]);
const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).trim();
const cloudflare = execFileSync('git', ['ls-remote', 'origin', 'refs/heads/cloudflare'], { encoding: 'utf8' }).split(/\s/)[0];
if (branch !== 'cloudflare' || head !== cloudflare) throw new Error('Publish only the committed origin/cloudflare release from the cloudflare branch. main is the localhost application.');
if (execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }).trim()) throw new Error('Tracked changes must be committed before publishing.');
npm(['ci']);
npm(['run', 'check']);
npm(['audit', '--audit-level=moderate']);
verifyBuild();
if (!localEngine) wrangler(['deploy', '--config', 'wrangler.transcribe.jsonc', '--keep-vars']);
const response = await fetch((localEngine ? process.env.VITE_WORKER_URL : process.env.VITE_CLOUD_TRANSCRIBE_URL).replace(/\/$/, '') + '/health/ready', {
  headers: localEngine ? { Origin: 'https://transcribe-chats.pages.dev' } : {},
  signal: AbortSignal.timeout(15000),
});
const health = await response.json();
if (!response.ok || health.status !== 'ready') throw new Error('The selected transcription engine must be ready before Pages publication.');
if (localEngine && response.headers.get('access-control-allow-origin') !== 'https://transcribe-chats.pages.dev') throw new Error('Docker must allow the production website origin before publishing.');
if (!localEngine && health.guestAccess !== true) throw new Error('Guest transcription must be ready before Pages publication.');
if (!localEngine && process.env.VITE_ENABLE_HOSTED_ANALYSIS !== 'false' && health.gemini !== true) throw new Error('Enabled hosted analysis must be ready before Pages publication.');
wrangler(['pages', 'deploy', 'dist', '--project-name', 'transcribe-chats', '--branch', 'cloudflare', '--commit-hash', head]);
runNode(['scripts/verify-deployment.mjs']);

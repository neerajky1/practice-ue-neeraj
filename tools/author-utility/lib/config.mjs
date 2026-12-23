/*
 * Settings of the author utility, read once from the repo's .env (never printed, never sent
 * to the browser).
 * Values pasted on the Start tab are kept in tools/author-utility/.secrets.env (git-ignored)
 * and win over the repo .env.
 *   AEM_LOCAL_TOKEN   AEM author developer token (Developer Console > Local token), 24 h
 *   ANTHROPIC_API_KEY optional: enables the Claude panel (or sign in with `ant auth login`)
 *   STAGE_USER / STAGE_PASS basic auth of the stage site, for the read-only stage checks
 *   AEM_AUTHOR, STAGE_HOST, LIVE_HOST, CONTENT_ROOT, LOCALE_PREFIX, BACKUP_DAM_FOLDER
 *   override the defaults
 */
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/* ---- Constants ------------------------------------------------------------------------------- */

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const APP_DIR = path.resolve(HERE, '..');
export const REPO_DIR = path.resolve(APP_DIR, '..', '..');
const ENV_FILE = path.join(REPO_DIR, '.env');
// values pasted in the UI; git-ignored (the repo's .env is tracked by git, so no keys go there)
const SECRETS_FILE = path.join(APP_DIR, '.secrets.env');
const SECRET_NAMES = new Set(['AEM_LOCAL_TOKEN', 'ANTHROPIC_API_KEY']);

/* ---- Config ---------------------------------------------------------------------------------- */

/** Reads KEY=value lines of .env into process.env, without overriding what is set. */
function loadEnvFile(file) {
  if (!existsSync(file)) return;
  readFileSync(file, 'utf8').split(/\r?\n/).forEach((line) => {
    const eq = line.indexOf('=');
    if (eq < 1 || line.trim().startsWith('#')) return;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Z0-9_]+$/.test(key) || process.env[key]) return;
    process.env[key] = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
  });
}

/** Loads the pasted values first (they win), then the repo's .env. */
function loadAll() {
  loadEnvFile(SECRETS_FILE);
  loadEnvFile(ENV_FILE);
}

loadAll();

/** Reads the files again (after the author refreshes the token) and returns the token. */
export function reloadToken() {
  delete process.env.AEM_LOCAL_TOKEN;
  loadAll();
  return process.env.AEM_LOCAL_TOKEN || '';
}

/** Saves a value pasted in the UI to .secrets.env (git-ignored) and sets it for this process. */
export function saveSecret(name, value) {
  if (!SECRET_NAMES.has(name)) throw new Error('Unknown setting');
  const clean = String(value || '').trim();
  if (!clean || /\s/.test(clean)) throw new Error('Paste the value as one line without spaces.');
  if (name === 'ANTHROPIC_API_KEY' && !clean.startsWith('sk-ant-')) throw new Error('A Claude API key starts with sk-ant-');
  const lines = existsSync(SECRETS_FILE) ? readFileSync(SECRETS_FILE, 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith(`${name}=`)) : [];
  lines.push(`${name}=${clean}`);
  writeFileSync(SECRETS_FILE, `${lines.join('\n')}\n`);
  process.env[name] = clean;
}

export const config = {
  port: Number(process.env.UTILITY_PORT || 4600),
  author: process.env.AEM_AUTHOR || 'https://author-p226493-e2312904.adobeaemcloud.com',
  stageHost: process.env.STAGE_HOST || 'https://stagenew.tata.cars',
  liveHost: process.env.LIVE_HOST || 'https://tata.cars',
  contentRoot: process.env.CONTENT_ROOT || '/content/tata-motor-pv-ev/in/en',
  localePrefix: process.env.LOCALE_PREFIX || '/en-in',
  backupFolder: process.env.BACKUP_DAM_FOLDER || '/content/dam/dtin-tm-website-eds/auto-test',
  packageGroup: 'author-utility',
  localBackupDir: path.join(APP_DIR, 'backups'),
  model: process.env.CLAUDE_MODEL || 'claude-opus-5-5',
};

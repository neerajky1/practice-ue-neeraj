/*
 * Backups and the change journal ("memory") of a session.
 * Before ANY write the old state is saved: the full page copy on disk
 * (tools/author-utility/backups/<session>/), the change record (old and new values, small) in DAM
 * (<BACKUP_DAM_FOLDER>/<session>/). The write does not start when either copy fails.
 * journal.json in both places lists every change with its before/after values, so each change
 * can be undone, and so a new session (or Claude) can read what was done.
 */
import {
  mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync,
} from 'node:fs';
import path from 'node:path';
import { config } from './config.mjs';
import { ensureDamFolder, uploadToDam } from './aem.mjs';

/* ---- State ----------------------------------------------------------------------------------- */

/** The current session: id, who, when, and the journal entries. */
let session = null;

/* ---- Logic ----------------------------------------------------------------------------------- */

const pad = (n) => String(n).padStart(2, '0');

/** Session id from the time: 20261223-153012. */
function newId() {
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** Local folder of the current session. */
const localDir = () => path.join(config.localBackupDir, session.id);

/** DAM folder of the current session. */
export const damDir = () => `${config.backupFolder}/${session.id}`;

/** File-name-safe slug of a repository path. */
const slugOf = (p) => p.replace(config.contentRoot, '').replace(/^\/|\/$/g, '').replace(/[^a-z0-9]+/gi, '_').slice(-80) || 'root';

/** Writes journal.json locally and to DAM. */
async function saveJournal() {
  const text = JSON.stringify(session, null, 2);
  writeFileSync(path.join(localDir(), 'journal.json'), text);
  await uploadToDam(damDir(), 'journal.json', text);
}

/** Starts a session (or returns the open one). */
export async function startSession(user) {
  if (session && !session.finished) return session;
  session = {
    id: newId(), user, started: new Date().toISOString(), finished: '', damFolder: '', entries: [],
  };
  session.damFolder = damDir();
  mkdirSync(localDir(), { recursive: true });
  await ensureDamFolder(config.backupFolder, 'Auto Test');
  await ensureDamFolder(damDir(), `Author utility session ${session.id}`);
  await saveJournal();
  return session;
}

/** The current session or null. */
export const currentSession = () => session;

/**
 * Saves the backup of one change before it runs. `before` holds what undo needs; `snapshot`
 * (optional) is the full content tree of the page, kept on this machine only. DAM gets the small
 * change record. Throws, and so stops the change, when either copy cannot be written.
 */
export async function backup(kind, target, before, snapshot, note = '') {
  if (!session) throw new Error('No session: press "Start session" first.');
  const n = session.entries.length + 1;
  const file = `${String(n).padStart(3, '0')}-${kind}-${slugOf(target)}.json`;
  const entry = {
    n, kind, target, note, file, at: new Date().toISOString(), status: 'backed-up', before, after: null, error: '', undoneBy: 0,
  };
  // full page copy on this machine only; DAM keeps the small change record
  const full = JSON.stringify({ entry, snapshot: snapshot || null }, null, 2);
  writeFileSync(path.join(localDir(), file), full);
  try {
    await uploadToDam(damDir(), file, JSON.stringify({ entry }, null, 2));
  } catch (error) {
    throw new Error(`Backup to DAM failed, nothing was changed: ${error.message}`);
  }
  session.entries.push(entry);
  await saveJournal();
  return entry;
}

/** Marks a change done (with its new values), failed, or unconfirmed (read-back differs). */
export async function finishEntry(entry, after, error = '', status = '') {
  Object.assign(entry, { after: after ?? null, status: status || (error ? 'failed' : 'done'), error });
  await saveJournal();
}

/** Marks an entry as undone by another entry. */
export async function markUndone(entry, byN) {
  Object.assign(entry, { undoneBy: byN });
  await saveJournal();
}

/** Local folder of the current session (packages are saved there). */
export const sessionDir = () => localDir();

/** Closes the session after the final package. */
export async function closeSession(packageFile) {
  Object.assign(session, { finished: new Date().toISOString(), package: packageFile });
  await saveJournal();
  return session;
}

/** Repository paths to put in the final package: the content of every changed page. */
export function changedRoots() {
  const roots = new Set();
  session.entries.filter((e) => ['done', 'unconfirmed'].includes(e.status)).forEach((e) => {
    if (e.kind === 'props') roots.add(e.target);
    if (e.kind === 'move') roots.add(e.after?.path || e.target);
  });
  return [...roots];
}

/** Sessions saved on this machine, newest first (for the history list). */
export function localSessions() {
  if (!existsSync(config.localBackupDir)) return [];
  return readdirSync(config.localBackupDir)
    .filter((d) => existsSync(path.join(config.localBackupDir, d, 'journal.json')))
    .sort().reverse()
    .map((d) => {
      const j = JSON.parse(readFileSync(path.join(config.localBackupDir, d, 'journal.json'), 'utf8'));
      return {
        id: j.id, started: j.started, finished: j.finished, changes: j.entries.filter((e) => e.status === 'done').length,
      };
    });
}

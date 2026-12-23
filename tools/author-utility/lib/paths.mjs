/*
 * Address mapping. Authors paste whatever they have: a stage, live or author URL, a site path
 * (/en-in/investors/x) or a repository path (/content/tata-motor-pv-ev/in/en/investors/x).
 * Everything becomes the repository path; the stage and live URLs are derived from it.
 */
import { config } from './config.mjs';

/* ---- Logic ----------------------------------------------------------------------------------- */

/** Strips the query, hash, .html and trailing slash of a path. */
function cleanPath(p) {
  let out = p.split(/[?#]/)[0].trim();
  if (out.endsWith('.html')) out = out.slice(0, -5);
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

/** Turns any pasted page address into its repository path, or '' when it is not one of ours. */
export function toRepoPath(input) {
  let value = String(input || '').trim();
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) {
    const url = new URL(value);
    value = url.pathname;
    // author editor URLs: /editor.html/content/... or /ui#/aem/editor.html/content/...
    const inEditor = `${url.pathname}${url.hash}`.match(/(\/content\/[^?#]+)/);
    if (inEditor) [, value] = inEditor;
  }
  value = cleanPath(value);
  if (value.startsWith(config.contentRoot)) return value;
  if (value.startsWith('/content/')) return value;
  if (value === config.localePrefix) return config.contentRoot;
  if (value.startsWith(`${config.localePrefix}/`)) return config.contentRoot + value.slice(config.localePrefix.length);
  return '';
}

/** Site path of a repository path (/content/.../in/en/x -> /en-in/x). */
export function toSitePath(repoPath) {
  if (repoPath === config.contentRoot) return config.localePrefix;
  if (repoPath.startsWith(`${config.contentRoot}/`)) return config.localePrefix + repoPath.slice(config.contentRoot.length);
  return repoPath;
}

/** Live URL (used inside JSON-LD), for example https://tata.cars/en-in/investors. */
export const toLiveUrl = (repoPath) => config.liveHost + toSitePath(repoPath);

/** Stage URL, for the read-only checks. */
export const toStageUrl = (repoPath) => config.stageHost + toSitePath(repoPath);

/** Splits a pasted list into unique repository paths, plus the entries it could not read. */
export function parsePageList(text) {
  const paths = [];
  const unknown = [];
  String(text || '').split(/[\n,\s]+/).map((s) => s.trim()).filter(Boolean)
    .forEach((item) => {
      const p = toRepoPath(item);
      if (!p) unknown.push(item);
      else if (!paths.includes(p)) paths.push(p);
    });
  return { paths, unknown };
}

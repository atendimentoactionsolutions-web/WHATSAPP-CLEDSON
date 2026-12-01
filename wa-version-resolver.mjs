import fs from 'node:fs';
import path from 'node:path';

// Modern known-good fallback in case live WA Web fetch fails on first boot.
export const FALLBACK_WA_VERSION = [2, 3000, 1056670190];

export function isValidWaVersion(v) {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    v.every((n) => Number.isInteger(n) && n >= 0) &&
    v[0] >= 2 &&
    v[2] > 0
  );
}

export function compareWaVersions(a, b) {
  if (!isValidWaVersion(a) && !isValidWaVersion(b)) return 0;
  if (!isValidWaVersion(a)) return -1;
  if (!isValidWaVersion(b)) return 1;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function pickNewestWaVersion(...candidates) {
  let best = null;
  for (const c of candidates) {
    if (!isValidWaVersion(c)) continue;
    if (!best || compareWaVersions(c, best) > 0) best = [...c];
  }
  return best || [...FALLBACK_WA_VERSION];
}

function readCachedVersion(cacheFile) {
  if (!cacheFile) return null;
  try {
    if (!fs.existsSync(cacheFile)) return null;
    const data = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (isValidWaVersion(data?.version)) return data.version;
  } catch {}
  return null;
}

function writeCachedVersion(cacheFile, version, source) {
  if (!cacheFile || !isValidWaVersion(version)) return;
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const tmp = `${cacheFile}.tmp.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify({ version, source, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
    fs.renameSync(tmp, cacheFile);
  } catch {}
}

export async function resolveWhatsAppVersion({
  fetchWaWeb = null,
  fetchBaileys = null,
  cacheFile = null,
  fallbackVersion = FALLBACK_WA_VERSION,
  timeoutMs = 8000,
  logger = null,
} = {}) {
  const cached = readCachedVersion(cacheFile);

  const withTimeout = (fn) =>
    Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => setTimeout(() => reject(new Error('WA version fetch timeout')), timeoutMs).unref()),
    ]);

  let liveWaWeb = null;
  if (typeof fetchWaWeb === 'function') {
    try {
      const res = await withTimeout(() => fetchWaWeb({}));
      if (isValidWaVersion(res?.version)) {
        liveWaWeb = res.version;
      }
    } catch (err) {
      logger?.warn?.({ err: err?.message }, 'fetchLatestWaWebVersion failed');
    }
  }

  let liveBaileys = null;
  if (!liveWaWeb && typeof fetchBaileys === 'function') {
    try {
      const res = await withTimeout(() => fetchBaileys());
      if (isValidWaVersion(res?.version)) {
        liveBaileys = res.version;
      }
    } catch (err) {
      logger?.warn?.({ err: err?.message }, 'fetchLatestBaileysVersion failed');
    }
  }

  const chosen = pickNewestWaVersion(liveWaWeb, liveBaileys, cached, fallbackVersion);
  const source =
    liveWaWeb && compareWaVersions(chosen, liveWaWeb) === 0
      ? 'wa-web-live'
      : liveBaileys && compareWaVersions(chosen, liveBaileys) === 0
        ? 'baileys-github'
        : cached && compareWaVersions(chosen, cached) === 0
          ? 'disk-cache'
          : 'fallback';

  if (source === 'wa-web-live' || source === 'baileys-github') {
    writeCachedVersion(cacheFile, chosen, source);
  }

  return { version: chosen, source };
}

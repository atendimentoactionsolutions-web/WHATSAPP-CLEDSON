import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FALLBACK_WA_VERSION,
  isValidWaVersion,
  compareWaVersions,
  pickNewestWaVersion,
  resolveWhatsAppVersion,
} from '../wa-version-resolver.mjs';

test('prefers live WA Web version over outdated bundled/fallback versions and caches it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-ver-test-'));
  const cacheFile = path.join(dir, 'wa_version_cache.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const res = await resolveWhatsAppVersion({
    fetchWaWeb: async () => ({ version: [2, 3000, 1099999999], isLatest: true }),
    fetchBaileys: async () => ({ version: [2, 3000, 1043857760], isLatest: true }),
    cacheFile,
    fallbackVersion: [2, 3000, 1043857760],
  });

  assert.deepEqual(res.version, [2, 3000, 1099999999]);
  assert.equal(res.source, 'wa-web-live');

  // Subsequent offline boot uses disk cache instead of older fallback
  const offline = await resolveWhatsAppVersion({
    fetchWaWeb: async () => { throw new Error('network down'); },
    fetchBaileys: async () => ({ version: [2, 3000, 1043857760], isLatest: true }),
    cacheFile,
    fallbackVersion: [2, 3000, 1043857760],
  });
  assert.deepEqual(offline.version, [2, 3000, 1099999999]);
  assert.equal(offline.source, 'disk-cache');
});

test('never downgrades to stale fetchLatestBaileysVersion when fallback is newer', async () => {
  const res = await resolveWhatsAppVersion({
    fetchWaWeb: async () => { throw new Error('offline'); },
    fetchBaileys: async () => ({ version: [2, 3000, 1043857760], isLatest: true }),
    fallbackVersion: FALLBACK_WA_VERSION,
  });
  assert.deepEqual(res.version, FALLBACK_WA_VERSION);
  assert.equal(res.source, 'fallback');
});

test('validates and compares WA version tuples accurately', () => {
  assert.equal(isValidWaVersion([2, 3000, 1056670190]), true);
  assert.equal(isValidWaVersion([1, 0, 0]), false);
  assert.equal(isValidWaVersion(null), false);
  assert.ok(compareWaVersions([2, 3000, 1056670190], [2, 3000, 1043857760]) > 0);
  assert.deepEqual(pickNewestWaVersion([2, 3000, 1043857760], [2, 3000, 1056670190]), [2, 3000, 1056670190]);
});

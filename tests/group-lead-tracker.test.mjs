import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GroupLeadTracker } from '../group-lead-tracker.mjs';
import { GroupMetadataCache } from '../send-safety-guard.mjs';

function createTracker(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cledson-leads-'));
  const file = path.join(dir, 'leads.sqlite');
  const tracker = new GroupLeadTracker(file);
  t.after(() => {
    if (tracker.db.open) tracker.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return tracker;
}

test('attributes private reply directly to quoted group JID and deduplicates unique leads', (t) => {
  const tracker = createTracker(t);
  const cache = new GroupMetadataCache();

  const msg1 = {
    key: { fromMe: false, remoteJid: '5511999990001@s.whatsapp.net', id: 'm1' },
    message: { extendedTextMessage: { text: 'Tenho interesse', contextInfo: { remoteJid: '111@g.us' } } },
  };
  const msg2 = {
    key: { fromMe: false, remoteJid: '5511999990001@s.whatsapp.net', id: 'm2' },
    message: { extendedTextMessage: { text: 'Qual o valor?', contextInfo: { remoteJid: '111@g.us' } } },
  };

  const r1 = tracker.recordIncomingPrivateMessage(msg1, cache, 1000);
  const r2 = tracker.recordIncomingPrivateMessage(msg2, cache, 2000);
  assert.equal(r1.groupJid, '111@g.us');
  assert.equal(r1.attribution, 'quoted_group');
  assert.equal(r2.groupJid, '111@g.us');

  const ranking = tracker.getRanking({
    groups: [
      { id: '111@g.us', subject: 'Grupo Bom', size: 100 },
      { id: '222@g.us', subject: 'Grupo Parado', size: 80 },
    ],
    sort: 'most',
  });
  assert.equal(ranking.summary.totalUniqueLeads, 1);
  assert.equal(ranking.summary.zeroLeadGroups, 1);
  assert.equal(ranking.items[0].jid, '111@g.us');
  assert.equal(ranking.items[0].uniqueLeads, 1);
  assert.equal(ranking.items[0].totalMessages, 2);
});

test('attributes DM via cached group membership preferring most recently broadcast group and ranks least-performing first', (t) => {
  const tracker = createTracker(t);
  const cache = new GroupMetadataCache();

  cache.set('g_old@g.us', {
    id: 'g_old@g.us',
    subject: 'Grupo Antigo',
    participants: [{ id: '5511888887777@s.whatsapp.net' }],
  });
  cache.set('g_recent@g.us', {
    id: 'g_recent@g.us',
    subject: 'Grupo Recente',
    participants: [{ id: '5511888887777@s.whatsapp.net' }],
  });
  cache.set('g_dead@g.us', {
    id: 'g_dead@g.us',
    subject: 'Grupo Sem Retorno',
    participants: [{ id: '5511000000000@s.whatsapp.net' }],
  });

  tracker.recordGroupSend('g_old@g.us', 1000);
  tracker.recordGroupSend('g_recent@g.us', 5000);
  tracker.recordGroupSend('g_dead@g.us', 4000);
  tracker.recordGroupSend('g_dead@g.us', 6000);

  const dm = {
    key: { fromMe: false, remoteJid: '5511888887777@s.whatsapp.net', id: 'dm1' },
    message: { conversation: 'Oi, vi seu anuncio do iPhone' },
  };
  const res = tracker.recordIncomingPrivateMessage(dm, cache, 7000);
  assert.equal(res.groupJid, 'g_recent@g.us');
  assert.equal(res.attribution, 'recent_broadcast');

  // 'least' ranking puts 0-lead groups with MOST sends at the very top
  const least = tracker.getRanking({
    groups: [
      { id: 'g_old@g.us', subject: 'Grupo Antigo', size: 50 },
      { id: 'g_recent@g.us', subject: 'Grupo Recente', size: 60 },
      { id: 'g_dead@g.us', subject: 'Grupo Sem Retorno', size: 70 },
    ],
    sort: 'least',
  });

  assert.equal(least.items[0].jid, 'g_dead@g.us');
  assert.equal(least.items[0].uniqueLeads, 0);
  assert.equal(least.items[0].sendsCount, 2);
  assert.equal(least.items[1].jid, 'g_old@g.us');
  assert.equal(least.items[1].uniqueLeads, 0);
  assert.equal(least.items[2].jid, 'g_recent@g.us');
  assert.equal(least.items[2].uniqueLeads, 1);
});

import Database from 'better-sqlite3';
import fs from 'node:fs';

function extractJidUser(jid) {
  if (typeof jid !== 'string' || !jid) return '';
  const at = jid.indexOf('@');
  const left = at >= 0 ? jid.slice(0, at) : jid;
  const colon = left.indexOf(':');
  return colon >= 0 ? left.slice(0, colon) : left;
}

export function extractQuotedGroupJid(message) {
  if (!message || typeof message !== 'object') return null;
  const candidates = [
    message.extendedTextMessage?.contextInfo,
    message.imageMessage?.contextInfo,
    message.videoMessage?.contextInfo,
    message.audioMessage?.contextInfo,
    message.documentMessage?.contextInfo,
    message.stickerMessage?.contextInfo,
    message.buttonsResponseMessage?.contextInfo,
    message.listResponseMessage?.contextInfo,
    message.ephemeralMessage?.message?.extendedTextMessage?.contextInfo,
    message.viewOnceMessage?.message?.extendedTextMessage?.contextInfo,
  ];
  for (const ctx of candidates) {
    if (typeof ctx?.remoteJid === 'string' && ctx.remoteJid.endsWith('@g.us')) {
      return ctx.remoteJid;
    }
  }
  return null;
}

export class GroupLeadTracker {
  constructor(filename) {
    this.db = new Database(filename);
    try { fs.chmodSync(filename, 0o600); } catch {}
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('busy_timeout = 3000');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS group_sends (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        jid TEXT NOT NULL,
        sent_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_group_sends_jid_time ON group_sends(jid, sent_at DESC);

      CREATE TABLE IF NOT EXISTS leads (
        sender_id TEXT NOT NULL,
        group_jid TEXT NOT NULL,
        first_contact_at INTEGER NOT NULL,
        last_contact_at INTEGER NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 1,
        attribution TEXT NOT NULL DEFAULT 'recent_broadcast',
        PRIMARY KEY(sender_id, group_jid)
      );
      CREATE INDEX IF NOT EXISTS idx_leads_group ON leads(group_jid);
    `);
  }

  recordGroupSend(jid, now = Date.now()) {
    if (!jid || !String(jid).endsWith('@g.us')) return;
    this.db.prepare('INSERT INTO group_sends(jid, sent_at) VALUES(?, ?)').run(jid, now);
  }

  _getLastSendAt(jid) {
    const row = this.db
      .prepare('SELECT MAX(sent_at) AS lastSent FROM group_sends WHERE jid = ?')
      .get(jid);
    return Number(row?.lastSent || 0);
  }

  recordLead({ senderId, groupJid, attribution = 'recent_broadcast', now = Date.now() }) {
    if (!senderId || !groupJid || !String(groupJid).endsWith('@g.us')) return false;
    this.db
      .prepare(
        `INSERT INTO leads(sender_id, group_jid, first_contact_at, last_contact_at, message_count, attribution)
         VALUES(?, ?, ?, ?, 1, ?)
         ON CONFLICT(sender_id, group_jid) DO UPDATE SET
           last_contact_at = MAX(leads.last_contact_at, excluded.last_contact_at),
           message_count = leads.message_count + 1`
      )
      .run(senderId, groupJid, now, now, attribution);
    return true;
  }

  // Attributes an incoming 1-on-1 message to a group using ZERO network calls:
  // 1. Exact quoted group JID (when customer clicks "Reply Privately" on a group ad)
  // 2. Cached group membership matched against the most recently broadcast group
  recordIncomingPrivateMessage(msg, groupMetadataCache, now = Date.now()) {
    if (!msg?.key || msg.key.fromMe || !msg.message) return null;
    const remoteJid = msg.key.remoteJid || '';
    if (!remoteJid || remoteJid.endsWith('@g.us') || remoteJid.includes('broadcast') || remoteJid.endsWith('@newsletter')) {
      return null;
    }

    const senderIds = Array.from(
      new Set(
        [remoteJid, msg.key.remoteJidAlt, msg.key.participant, msg.key.participantAlt]
          .map(extractJidUser)
          .filter(Boolean)
      )
    );
    if (senderIds.length === 0) return null;
    const primarySender = senderIds[0];

    // 1. Exact attribution if the customer replied privately to a group message
    const quotedGroup = extractQuotedGroupJid(msg.message);
    if (quotedGroup) {
      this.recordLead({ senderId: primarySender, groupJid: quotedGroup, attribution: 'quoted_group', now });
      return { senderId: primarySender, groupJid: quotedGroup, attribution: 'quoted_group' };
    }

    // 2. Match sender against cached group participants
    if (!groupMetadataCache || !groupMetadataCache.map) return null;
    const senderSet = new Set(senderIds);
    const matchedGroups = [];

    for (const [jid, entry] of groupMetadataCache.map.entries()) {
      const participants = Array.isArray(entry?.meta?.participants) ? entry.meta.participants : [];
      let found = false;
      for (const p of participants) {
        if (!p) continue;
        const pIds = [p.id, p.jid, p.phoneNumber, p.lid].map(extractJidUser).filter(Boolean);
        for (const pid of pIds) {
          if (senderSet.has(pid)) {
            found = true;
            break;
          }
        }
        if (found) break;
      }
      if (found) {
        matchedGroups.push({ jid, lastSentAt: this._getLastSendAt(jid) });
      }
    }

    if (matchedGroups.length === 0) return null;

    // Prefer the group with the most recent broadcast send
    matchedGroups.sort((a, b) => b.lastSentAt - a.lastSentAt);
    const chosen = matchedGroups[0];
    const attribution = chosen.lastSentAt > 0 ? 'recent_broadcast' : 'group_member';
    this.recordLead({ senderId: primarySender, groupJid: chosen.jid, attribution, now });
    return { senderId: primarySender, groupJid: chosen.jid, attribution };
  }

  getRanking({ groups = [], hiddenIds = [], sort = 'least' } = {}) {
    const hiddenSet = new Set(Array.isArray(hiddenIds) ? hiddenIds : []);

    const leadRows = this.db
      .prepare(
        `SELECT group_jid,
                COUNT(DISTINCT sender_id) AS uniqueLeads,
                COALESCE(SUM(message_count), 0) AS totalMessages,
                MAX(last_contact_at) AS lastLeadAt
         FROM leads
         GROUP BY group_jid`
      )
      .all();
    const leadMap = new Map(leadRows.map((r) => [r.group_jid, r]));

    const sendRows = this.db
      .prepare(
        `SELECT jid,
                COUNT(*) AS sendsCount,
                MAX(sent_at) AS lastSentAt
         FROM group_sends
         GROUP BY jid`
      )
      .all();
    const sendMap = new Map(sendRows.map((r) => [r.jid, r]));

    const groupById = new Map();
    for (const g of groups) {
      if (g?.id) groupById.set(g.id, g);
    }
    // Include groups that exist in leads/sends even if not currently in cachedGroups
    for (const jid of new Set([...leadMap.keys(), ...sendMap.keys()])) {
      if (!groupById.has(jid)) {
        groupById.set(jid, { id: jid, subject: jid, size: 0 });
      }
    }

    const items = [];
    let totalUniqueLeads = 0;
    let zeroLeadGroups = 0;

    for (const g of groupById.values()) {
      const l = leadMap.get(g.id);
      const s = sendMap.get(g.id);
      const uniqueLeads = Number(l?.uniqueLeads || 0);
      const totalMessages = Number(l?.totalMessages || 0);
      const sendsCount = Number(s?.sendsCount || 0);
      const hidden = hiddenSet.has(g.id);

      totalUniqueLeads += uniqueLeads;
      if (!hidden && uniqueLeads === 0) zeroLeadGroups++;

      items.push({
        jid: g.id,
        subject: g.subject || g.id,
        size: Number(g.size || 0),
        hidden,
        uniqueLeads,
        totalMessages,
        sendsCount,
        lastLeadAt: l?.lastLeadAt ? new Date(l.lastLeadAt).toISOString() : null,
        lastSentAt: s?.lastSentAt ? new Date(s.lastSentAt).toISOString() : null,
      });
    }

    if (sort === 'most') {
      items.sort((a, b) => b.uniqueLeads - a.uniqueLeads || b.totalMessages - a.totalMessages || a.subject.localeCompare(b.subject, 'pt-BR'));
    } else {
      // 'least': fewest leads first; tie-break by MOST sends (worst ROI groups on top!)
      items.sort((a, b) => a.uniqueLeads - b.uniqueLeads || b.sendsCount - a.sendsCount || a.subject.localeCompare(b.subject, 'pt-BR'));
    }

    const bestGroup = items.reduce((best, cur) => (!best || cur.uniqueLeads > best.uniqueLeads ? cur : best), null);

    return {
      summary: {
        totalGroups: items.length,
        totalUniqueLeads,
        zeroLeadGroups,
        bestGroup: bestGroup && bestGroup.uniqueLeads > 0 ? { subject: bestGroup.subject, uniqueLeads: bestGroup.uniqueLeads } : null,
      },
      items,
    };
  }

  close() {
    this.db.close();
  }
}

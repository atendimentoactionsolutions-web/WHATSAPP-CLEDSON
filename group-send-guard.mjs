// Guard to verify in real time whether a WhatsApp group allows sending messages
// before attempting typing/relay. If the group is closed ("only admins can send")
// and our account is not an admin — or we lack access — the broadcast skips it
// immediately and never queues or retries it later.

function extractJidUser(jid) {
  if (typeof jid !== 'string' || !jid) return '';
  const at = jid.indexOf('@');
  const left = at >= 0 ? jid.slice(0, at) : jid;
  const colon = left.indexOf(':');
  return colon >= 0 ? left.slice(0, colon) : left;
}

export function isSameIdentity(a, b) {
  const ua = extractJidUser(a);
  const ub = extractJidUser(b);
  return Boolean(ua && ub && ua === ub);
}

export function isUserGroupAdmin(meta, user) {
  if (!meta || !user) return false;
  const myIds = [user.id, user.lid].filter(Boolean);
  if (myIds.length === 0) return false;

  const participants = Array.isArray(meta.participants) ? meta.participants : [];
  for (const p of participants) {
    if (!p) continue;
    const role = p.admin;
    if (role !== 'admin' && role !== 'superadmin') continue;
    const pIds = [p.id, p.jid, p.phoneNumber, p.lid].filter(Boolean);
    for (const me of myIds) {
      for (const pid of pIds) {
        if (isSameIdentity(me, pid)) return true;
      }
    }
  }

  // Fallback: owner fields when participant list is omitted
  if (participants.length === 0) {
    const owners = [meta.owner, meta.ownerPn, meta.ownerLid].filter(Boolean);
    for (const me of myIds) {
      for (const owner of owners) {
        if (isSameIdentity(me, owner)) return true;
      }
    }
  }

  return false;
}

export function isGroupAccessDeniedError(err) {
  if (!err) return false;
  const status = Number(err.data ?? err.status ?? err.output?.statusCode ?? 0);
  if (status === 403 || status === 404) return true;
  const msg = String(err.message || err || '').toLowerCase();
  return (
    msg.includes('forbidden') ||
    msg.includes('not-authorized') ||
    msg.includes('item-not-found') ||
    msg.includes('not a participant')
  );
}

export async function checkGroupSendPermission({ socket, jid, cachedGroup = null, isConnectionError = null }) {
  if (!jid || !String(jid).endsWith('@g.us')) {
    return { allowed: true, code: null, reason: null, meta: null };
  }

  const me = socket?.user || socket?.authState?.creds?.me || null;
  let meta = null;

  if (socket && typeof socket.groupMetadata === 'function') {
    try {
      meta = await socket.groupMetadata(jid);
    } catch (err) {
      if (isGroupAccessDeniedError(err)) {
        return {
          allowed: false,
          code: 'GROUP_FORBIDDEN',
          reason: 'Sem permissão ou fora do grupo — pulado (não será reenviado)',
          meta: null,
        };
      }
      if (typeof isConnectionError === 'function' && isConnectionError(err)) {
        throw err;
      }
      // Transient metadata failure (e.g. 429): use cached announce flag if known closed
      if (cachedGroup?.announce === true) {
        return {
          allowed: false,
          code: 'GROUP_CLOSED_CACHED',
          reason: 'Grupo fechado (somente admins) — pulado (não será reenviado)',
          meta: null,
        };
      }
      return { allowed: true, code: null, reason: null, meta: null };
    }
  } else if (cachedGroup?.announce === true) {
    return {
      allowed: false,
      code: 'GROUP_CLOSED_CACHED',
      reason: 'Grupo fechado (somente admins) — pulado (não será reenviado)',
      meta: null,
    };
  }

  const isClosed = Boolean(meta?.announce || meta?.isCommunityAnnounce);
  if (isClosed && !isUserGroupAdmin(meta, me)) {
    return {
      allowed: false,
      code: 'GROUP_CLOSED',
      reason: 'Grupo fechado (somente admins) — pulado (não será reenviado)',
      meta,
    };
  }

  return { allowed: true, code: null, reason: null, meta };
}

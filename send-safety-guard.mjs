import fs from 'node:fs';
import path from 'node:path';

export const SAFE_LIMITS = {
  MIN_DELAY_FLOOR_SEC: 15,
  DEFAULT_MIN_DELAY_SEC: 25,
  DEFAULT_MAX_DELAY_SEC: 55,
  DEFAULT_BATCH_SIZE: 0,
  DEFAULT_BATCH_PAUSE_MIN_SEC: 180,
  DEFAULT_BATCH_PAUSE_MAX_SEC: 300,
  DEFAULT_MAX_PER_HOUR: 0,
  DEFAULT_MAX_PER_DAY: 0,
  DEFAULT_GROUP_COOLDOWN_HOURS: 0,
  DEFAULT_QUIET_START_HOUR: 21,
  DEFAULT_QUIET_END_HOUR: 8,
  DEFAULT_META_TTL_MS: 20 * 60 * 1000,
};

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function sanitizeSafetyConfig(raw = {}) {
  const minDelaySec = clampInt(
    raw.minDelaySec,
    SAFE_LIMITS.MIN_DELAY_FLOOR_SEC,
    600,
    SAFE_LIMITS.DEFAULT_MIN_DELAY_SEC
  );
  const maxDelaySec = clampInt(
    raw.maxDelaySec,
    minDelaySec,
    900,
    Math.max(minDelaySec, SAFE_LIMITS.DEFAULT_MAX_DELAY_SEC)
  );
  const batchSize = clampInt(raw.batchSize, 0, 100, SAFE_LIMITS.DEFAULT_BATCH_SIZE);
  const batchPauseMinSec = clampInt(
    raw.batchPauseMinSec,
    30,
    1800,
    SAFE_LIMITS.DEFAULT_BATCH_PAUSE_MIN_SEC
  );
  const batchPauseMaxSec = clampInt(
    raw.batchPauseMaxSec,
    batchPauseMinSec,
    3600,
    Math.max(batchPauseMinSec, SAFE_LIMITS.DEFAULT_BATCH_PAUSE_MAX_SEC)
  );
  const maxPerHour = clampInt(raw.maxPerHour, 0, 200, SAFE_LIMITS.DEFAULT_MAX_PER_HOUR);
  const maxPerDay = clampInt(raw.maxPerDay, 0, 1000, SAFE_LIMITS.DEFAULT_MAX_PER_DAY);
  const groupCooldownHours = clampInt(
    raw.groupCooldownHours,
    0,
    72,
    SAFE_LIMITS.DEFAULT_GROUP_COOLDOWN_HOURS
  );

  return {
    minDelaySec,
    maxDelaySec,
    batchSize,
    batchPauseMinSec,
    batchPauseMaxSec,
    maxPerHour,
    maxPerDay,
    groupCooldownHours,
  };
}

// Triangular/curved distribution between min and max with natural variance
// instead of flat uniform or constant intervals.
export function computeNaturalDelaySec(minSec, maxSec, rng = Math.random) {
  const lo = Math.max(SAFE_LIMITS.MIN_DELAY_FLOOR_SEC, Math.round(Number(minSec) || SAFE_LIMITS.DEFAULT_MIN_DELAY_SEC));
  const hi = Math.max(lo, Math.round(Number(maxSec) || SAFE_LIMITS.DEFAULT_MAX_DELAY_SEC));
  if (lo === hi) return lo;
  // Average of two random values produces a more human bell-like spread
  const u = (rng() + rng()) / 2;
  let result = Math.round(lo + u * (hi - lo));
  // Occasional small natural hesitation (+10% to +25%) ~15% of the time
  if (rng() < 0.15) {
    result += Math.max(2, Math.round((hi - lo) * (0.1 + rng() * 0.15)));
  }
  return Math.max(lo, result);
}

// Slight jitter around configured batch size so breaks don't happen on exact multiples.
export function computeNextBatchSize(baseBatchSize, rng = Math.random) {
  const base = Math.round(Number(baseBatchSize) || 0);
  if (base <= 0) return 0;
  const spread = Math.max(1, Math.round(base * 0.2));
  const offset = Math.floor(rng() * (spread * 2 + 1)) - spread;
  return Math.max(3, base + offset);
}

export function computeBatchPauseSec(minPauseSec, maxPauseSec, rng = Math.random) {
  const lo = Math.max(30, Math.round(Number(minPauseSec) || SAFE_LIMITS.DEFAULT_BATCH_PAUSE_MIN_SEC));
  const hi = Math.max(lo, Math.round(Number(maxPauseSec) || SAFE_LIMITS.DEFAULT_BATCH_PAUSE_MAX_SEC));
  const u = (rng() + rng()) / 2;
  return Math.round(lo + u * (hi - lo));
}

// Interleaved human typing simulation: alternates naturally (~55% typing, ~45% direct send)
// and scales lightly with caption length + natural post-typing hesitation before sending.
export function computeTypingPlan(enabled, captionLength = 0, rng = Math.random) {
  if (!enabled) return { shouldType: false, durationSec: 0, postPauseMs: 0 };
  if (rng() > 0.55) return { shouldType: false, durationSec: 0, postPauseMs: Math.round(400 + rng() * 900) };
  const len = Math.max(0, Number(captionLength) || 0);
  const baseMin = len > 250 ? 4 : len > 80 ? 3 : 2;
  const baseMax = len > 250 ? 9 : len > 80 ? 7 : 5;
  const durationSec = Math.round(baseMin + ((rng() + rng()) / 2) * (baseMax - baseMin));
  const postPauseMs = Math.round(600 + rng() * 1200);
  return { shouldType: true, durationSec, postPauseMs };
}

// Gentle warm-up multiplier for the first 5 sends of a campaign so traffic ramps up organically.
export function applyWarmupDelay(delaySec, sentInSession = 0) {
  const base = Math.max(SAFE_LIMITS.MIN_DELAY_FLOOR_SEC, Math.round(Number(delaySec) || SAFE_LIMITS.DEFAULT_MIN_DELAY_SEC));
  if (sentInSession < 3) return Math.round(base * 1.35);
  if (sentInSession < 5) return Math.round(base * 1.15);
  return base;
}

// Business/waking hours guard (America/Sao_Paulo) so campaigns never blast groups at 3 AM.
export function isWithinHumanHours({
  enabled = true,
  startHour = SAFE_LIMITS.DEFAULT_QUIET_END_HOUR,
  endHour = SAFE_LIMITS.DEFAULT_QUIET_START_HOUR,
  now = new Date(),
} = {}) {
  if (!enabled) return { allowed: true, currentHour: null };
  const brHourStr = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo',
    hour: 'numeric',
    hour12: false,
  }).format(now);
  const currentHour = Number(brHourStr) % 24;
  const allowed = currentHour >= startHour && currentHour < endHour;
  return { allowed, currentHour, startHour, endHour };
}

// Picks next ad without repeating the exact same ad back-to-back when 2+ ads are active.
export function pickHumanAd(activeAds, { rotationMode = 'round_robin', adIndex = 0, lastAdId = null, rng = Math.random } = {}) {
  if (!Array.isArray(activeAds) || activeAds.length === 0) return { ad: null, nextAdIndex: adIndex };
  if (activeAds.length === 1) return { ad: activeAds[0], nextAdIndex: adIndex + 1 };
  if (rotationMode === 'random') {
    const candidates = lastAdId ? activeAds.filter((a) => a.id !== lastAdId) : activeAds;
    const pool = candidates.length > 0 ? candidates : activeAds;
    const chosen = pool[Math.floor(rng() * pool.length)];
    return { ad: chosen, nextAdIndex: adIndex };
  }
  const chosen = activeAds[adIndex % activeAds.length];
  return { ad: chosen, nextAdIndex: adIndex + 1 };
}

// Bounded in-memory GroupMetadata cache so Baileys relayMessage and checkGroupSendPermission
// reuse fresh metadata instead of firing duplicate groupMetadata IQ storms on every send.
export class GroupMetadataCache {
  constructor({ ttlMs = SAFE_LIMITS.DEFAULT_META_TTL_MS, maxSize = 2000 } = {}) {
    this.ttlMs = ttlMs;
    this.maxSize = maxSize;
    this.map = new Map(); // jid -> { meta, updatedAt }
  }

  get(jid, now = Date.now()) {
    return this.getFresh(jid, this.ttlMs, now);
  }

  getFresh(jid, maxAgeMs = this.ttlMs, now = Date.now()) {
    if (!jid) return undefined;
    const entry = this.map.get(jid);
    if (!entry) return undefined;
    if (maxAgeMs > 0 && now - entry.updatedAt > maxAgeMs) {
      this.map.delete(jid);
      return undefined;
    }
    return entry.meta;
  }

  set(jid, meta, now = Date.now()) {
    if (!jid || !meta || typeof meta !== 'object') return;
    this.map.delete(jid);
    this.map.set(jid, { meta, updatedAt: now });
    if (this.map.size > this.maxSize) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey !== undefined) this.map.delete(oldestKey);
    }
  }

  seedFromParticipating(allGroupsObj, now = Date.now()) {
    if (!allGroupsObj || typeof allGroupsObj !== 'object') return 0;
    let count = 0;
    for (const meta of Object.values(allGroupsObj)) {
      if (meta && typeof meta.id === 'string' && meta.id.endsWith('@g.us')) {
        this.set(meta.id, meta, now);
        count++;
      }
    }
    return count;
  }

  applyGroupUpdate(update, now = Date.now()) {
    if (!update || !update.id) return false;
    const entry = this.map.get(update.id);
    if (!entry) return false;
    const merged = { ...entry.meta };
    if (typeof update.subject === 'string' && update.subject.trim()) {
      merged.subject = update.subject.trim();
    }
    if (typeof update.announce === 'boolean') merged.announce = update.announce;
    if (typeof update.restrict === 'boolean') merged.restrict = update.restrict;
    if (typeof update.isCommunityAnnounce === 'boolean') {
      merged.isCommunityAnnounce = update.isCommunityAnnounce;
    }
    this.map.set(update.id, { meta: merged, updatedAt: now });
    return true;
  }

  invalidate(jid) {
    if (!jid) return false;
    return this.map.delete(jid);
  }

  clear() {
    this.map.clear();
  }

  size() {
    return this.map.size;
  }
}

// Persistent rolling 1h / 24h quota + per-group cooldown tracker.
export class SendRateTracker {
  constructor(filePath = null) {
    this.filePath = filePath;
    this.events = []; // [{ jid, at, campaignId }]
    this.lastSentByGroup = {}; // jid -> ms timestamp
    this._load();
  }

  _load() {
    if (!this.filePath) return;
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (Array.isArray(parsed?.events)) {
        this.events = parsed.events.filter(
          (e) => e && typeof e.jid === 'string' && Number.isFinite(Number(e.at))
        );
      }
      if (parsed?.lastSentByGroup && typeof parsed.lastSentByGroup === 'object') {
        this.lastSentByGroup = { ...parsed.lastSentByGroup };
      }
      this.prune();
    } catch {}
  }

  _save() {
    if (!this.filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp.${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({ events: this.events, lastSentByGroup: this.lastSentByGroup }, null, 2),
        'utf8'
      );
      fs.renameSync(tmp, this.filePath);
    } catch {}
  }

  prune(now = Date.now()) {
    const dayCutoff = now - 24 * 3600 * 1000;
    const cooldownCutoff = now - 72 * 3600 * 1000;
    this.events = this.events.filter((e) => e.at >= dayCutoff);
    for (const [jid, ts] of Object.entries(this.lastSentByGroup)) {
      if (!Number.isFinite(Number(ts)) || Number(ts) < cooldownCutoff) {
        delete this.lastSentByGroup[jid];
      }
    }
  }

  recordSend(jid, campaignId = null, now = Date.now()) {
    if (!jid) return;
    this.prune(now);
    this.events.push({ jid, at: now, campaignId });
    this.lastSentByGroup[jid] = now;
    this._save();
  }

  getStats(now = Date.now()) {
    this.prune(now);
    const hourCutoff = now - 3600 * 1000;
    const hourEvents = this.events.filter((e) => e.at >= hourCutoff);
    const oldestInHour = hourEvents.length > 0 ? hourEvents[0].at : null;
    const oldestInDay = this.events.length > 0 ? this.events[0].at : null;

    return {
      lastHourCount: hourEvents.length,
      last24hCount: this.events.length,
      trackedGroups: Object.keys(this.lastSentByGroup).length,
      nextHourSlotInSec: oldestInHour ? Math.max(1, Math.ceil((oldestInHour + 3600 * 1000 - now) / 1000)) : 0,
      nextDaySlotInSec: oldestInDay ? Math.max(1, Math.ceil((oldestInDay + 24 * 3600 * 1000 - now) / 1000)) : 0,
    };
  }

  getGroupCooldownRemainingSec(jid, cooldownHours = SAFE_LIMITS.DEFAULT_GROUP_COOLDOWN_HOURS, now = Date.now()) {
    const hrs = Number(cooldownHours) || 0;
    if (hrs <= 0 || !jid) return 0;
    const last = Number(this.lastSentByGroup[jid] || 0);
    if (!last) return 0;
    const remainingMs = last + hrs * 3600 * 1000 - now;
    return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
  }

  checkQuota({ maxPerHour = SAFE_LIMITS.DEFAULT_MAX_PER_HOUR, maxPerDay = SAFE_LIMITS.DEFAULT_MAX_PER_DAY } = {}, now = Date.now()) {
    const stats = this.getStats(now);
    if (maxPerDay > 0 && stats.last24hCount >= maxPerDay) {
      return {
        allowed: false,
        code: 'DAILY_LIMIT',
        waitSec: stats.nextDaySlotInSec,
        reason: `Limite diário de segurança atingido (${stats.last24hCount}/${maxPerDay} envios nas últimas 24h).`,
        stats,
      };
    }
    if (maxPerHour > 0 && stats.lastHourCount >= maxPerHour) {
      return {
        allowed: false,
        code: 'HOURLY_LIMIT',
        waitSec: stats.nextHourSlotInSec,
        reason: `Limite horário de segurança atingido (${stats.lastHourCount}/${maxPerHour} envios na última hora).`,
        stats,
      };
    }
    return { allowed: true, code: null, waitSec: 0, reason: null, stats };
  }
}

export function classifySendError(err) {
  if (!err) return 'OTHER';
  const status = Number(err.data ?? err.status ?? err.output?.statusCode ?? 0);
  const msg = String(err.message || err || '').toLowerCase();

  if (
    status === 429 ||
    msg.includes('rate-overlimit') ||
    msg.includes('rate limit') ||
    msg.includes('too many requests') ||
    msg.includes('resource-constraint')
  ) {
    return 'RATE_LIMIT';
  }

  if (
    msg.includes('banned') ||
    msg.includes('temporarily blocked') ||
    msg.includes('account restricted') ||
    msg.includes('spam') ||
    status === 406
  ) {
    return 'BAN_OR_RESTRICTED';
  }

  if (
    status === 403 ||
    status === 404 ||
    msg.includes('forbidden') ||
    msg.includes('not-authorized') ||
    msg.includes('item-not-found') ||
    msg.includes('not a participant')
  ) {
    return 'GROUP_DENIED';
  }

  if (
    msg.includes('connection closed') ||
    msg.includes('connection lost') ||
    msg.includes('timed out') ||
    msg.includes('precondition') ||
    msg.includes('internal-server-error') ||
    msg.includes('socket') ||
    msg.includes('stream')
  ) {
    return 'CONNECTION';
  }

  return 'OTHER';
}

export function classifyDisconnect(code, err = null, attempt = 1, rng = Math.random) {
  const numCode = Number(code || 0);
  const msg = String(err?.message || '').toLowerCase();

  // 401 = loggedOut (unpaired or logged out by WhatsApp)
  if (numCode === 401) {
    return {
      shouldReconnect: false,
      resetSession: true,
      isDanger: true,
      code: numCode,
      reason: 'Sessão encerrada pelo WhatsApp (código 401). Verifique o aparelho antes de reconectar.',
      backoffMs: 0,
    };
  }

  // 403 / 406 / explicit ban text = STOP hammering reconnect!
  if (
    numCode === 403 ||
    numCode === 406 ||
    msg.includes('banned') ||
    msg.includes('restricted')
  ) {
    return {
      shouldReconnect: false,
      resetSession: false,
      isDanger: true,
      code: numCode,
      reason: `WhatsApp bloqueou ou restringiu a conexão (código ${numCode || 'alerta'}). Reconexão automática pausada para proteger sua conta — aguarde e verifique o WhatsApp no celular.`,
      backoffMs: 0,
    };
  }

  // 440 = connection replaced / conflict (another session active)
  if (numCode === 440) {
    const base = Math.min(120000, 15000 * Math.pow(2, Math.min(attempt - 1, 3)));
    const jitter = Math.round(base * (0.85 + rng() * 0.3));
    return {
      shouldReconnect: true,
      resetSession: false,
      isDanger: false,
      code: numCode,
      reason: 'Conflito de sessão (440). Aguardando com backoff para evitar loop de reconexão.',
      backoffMs: jitter,
    };
  }

  // 405 = WA version rejected
  if (numCode === 405) {
    const base = Math.min(60000, 5000 * Math.max(1, attempt));
    return {
      shouldReconnect: true,
      resetSession: false,
      isDanger: false,
      code: numCode,
      reason: 'Versão do WhatsApp Web rejeitada (405). Atualizando versão antes de reconectar.',
      backoffMs: base,
    };
  }

  // Transient disconnect: exponential backoff with jitter (4s -> 8s -> 16s -> 32s -> 60s max)
  const exp = Math.min(60000, 4000 * Math.pow(2, Math.min(Math.max(0, attempt - 1), 4)));
  const jitter = Math.round(exp * (0.85 + rng() * 0.3));
  return {
    shouldReconnect: true,
    resetSession: false,
    isDanger: false,
    code: numCode,
    reason: `Conexão encerrada (código ${numCode || 'desconhecido'}).`,
    backoffMs: jitter,
  };
}

export function createCampaignCircuitBreaker({
  maxConsecutiveFailures = 3,
  maxConsecutiveUncertain = 2,
  maxServerRejections = 3,
} = {}) {
  let consecutiveFailures = 0;
  let consecutiveUncertain = 0;
  let rateLimitHits = 0;
  let serverRejections = 0;

  return {
    recordSuccess() {
      consecutiveFailures = 0;
      consecutiveUncertain = 0;
    },
    recordFailure(err) {
      const kind = classifySendError(err);
      if (kind === 'BAN_OR_RESTRICTED') {
        return {
          trip: true,
          severity: 'STOP',
          kind,
          reason: `Alerta crítico do WhatsApp (${err?.message || 'restrição detectada'}). Disparo interrompido imediatamente para proteger a conta.`,
        };
      }
      if (kind === 'RATE_LIMIT') {
        rateLimitHits += 1;
        return {
          trip: true,
          severity: 'PAUSE',
          kind,
          reason: `WhatsApp sinalizou limite de taxa (429 / rate-overlimit). Disparo pausado automaticamente para resfriar a conta.`,
        };
      }
      if (err?.deliveryUncertain) {
        consecutiveUncertain += 1;
        if (consecutiveUncertain >= maxConsecutiveUncertain) {
          return {
            trip: true,
            severity: 'PAUSE',
            kind: 'UNCERTAIN_STREAK',
            reason: `${consecutiveUncertain} envios seguidos sem confirmação de submissão. Disparo pausado para evitar duplicação ou bloqueio.`,
          };
        }
        return { trip: false, severity: null, kind: 'UNCERTAIN', reason: null };
      }

      consecutiveFailures += 1;
      if (consecutiveFailures >= maxConsecutiveFailures) {
        return {
          trip: true,
          severity: 'PAUSE',
          kind: 'FAILURE_STREAK',
          reason: `${consecutiveFailures} falhas consecutivas de envio. Disparo pausado automaticamente por segurança.`,
        };
      }
      return { trip: false, severity: null, kind, reason: null };
    },
    recordServerRejection(jid) {
      serverRejections += 1;
      if (serverRejections >= maxServerRejections) {
        return {
          trip: true,
          severity: 'PAUSE',
          kind: 'SERVER_REJECTED',
          reason: `O WhatsApp rejeitou ${serverRejections} mensagens nesta campanha (última: ${jid || 'grupo'}). Disparo pausado automaticamente por segurança.`,
        };
      }
      return { trip: false, severity: null, kind: 'SERVER_REJECTED_SINGLE', reason: null };
    },
    resetStreaks() {
      consecutiveFailures = 0;
      consecutiveUncertain = 0;
      serverRejections = 0;
    },
    getState() {
      return { consecutiveFailures, consecutiveUncertain, rateLimitHits };
    },
  };
}

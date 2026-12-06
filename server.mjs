import "./signal-session-guard.mjs";
import express from "express";
import makeWASocket, {
  Browsers,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
  generateWAMessage,
  generateMessageIDV2,
  areJidsSameUser,
  makeCacheableSignalKeyStore,
  downloadMediaMessage,
  delay,
} from "@whiskeysockets/baileys";
import pino from "pino";
import { fileURLToPath } from "url";
import path from "path";
import fs from "fs";
import QRCode from "qrcode";
import { DeliveryStore } from "./delivery-store.mjs";
import { reliableSend } from "./reliable-send.mjs";
import { createRetryGuardCache, createNoopPlaceholderCache, attachBaileysStabilityGuard } from "./baileys-stability-guard.mjs";
import { checkGroupSendPermission, isGroupAccessDeniedError } from "./group-send-guard.mjs";
import { resolveWhatsAppVersion } from "./wa-version-resolver.mjs";
import { GroupLeadTracker } from "./group-lead-tracker.mjs";
import {
  SAFE_LIMITS,
  sanitizeSafetyConfig,
  computeNaturalDelaySec,
  computeNextBatchSize,
  computeBatchPauseSec,
  computeTypingPlan,
  applyWarmupDelay,
  isWithinHumanHours,
  pickHumanAd,
  GroupMetadataCache,
  SendRateTracker,
  classifyDisconnect,
  createCampaignCircuitBreaker,
} from "./send-safety-guard.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SESSION_DIR = path.join(__dirname, ".wa-session");
const DATA_DIR = path.join(__dirname, "data");
const CONFIG_FILE = path.join(DATA_DIR, "config.json");
const ADS_FILE = path.join(DATA_DIR, "ads.json");
const WA_VERSION_CACHE_FILE = path.join(DATA_DIR, "wa_version_cache.json");
const PORT = process.env.PORT || 3010;
const API_SECRET = process.env.WA_API_SECRET || "cledson2026";

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const logger = pino({ level: "warn" });

// ─── Persistência de Configuração e Anúncios Múltiplos ───
const defaultConfig = {
  selectedGroups: [],
  hiddenGroups: [],
  minDelaySec: SAFE_LIMITS.DEFAULT_MIN_DELAY_SEC,
  maxDelaySec: SAFE_LIMITS.DEFAULT_MAX_DELAY_SEC,
  batchSize: SAFE_LIMITS.DEFAULT_BATCH_SIZE,
  batchPauseMinSec: SAFE_LIMITS.DEFAULT_BATCH_PAUSE_MIN_SEC,
  batchPauseMaxSec: SAFE_LIMITS.DEFAULT_BATCH_PAUSE_MAX_SEC,
  maxPerHour: SAFE_LIMITS.DEFAULT_MAX_PER_HOUR,
  maxPerDay: SAFE_LIMITS.DEFAULT_MAX_PER_DAY,
  groupCooldownHours: SAFE_LIMITS.DEFAULT_GROUP_COOLDOWN_HOURS,
  respectHumanHours: false,
  shuffleGroups: true,
  simulateTyping: true,
  rotationMode: "round_robin", // "round_robin" (alterna 1, 2, 3...) ou "random" (sorteia)
  history: [],
};

const defaultAds = [
  {
    id: "ad_1",
    name: "Anúncio 1 - iPhone 17E",
    enabled: true,
    caption: `📱 iPhone 17E 256GB

Valor: R$ 4.250,00

 • Novo, lacrado
 • Garantia de 1 ano Apple
 • À pronta entrega
 • Emitimos nota fiscal
 • Parcelamos em até 18x no cartão

📍 Loja física

Aceitamos seu iPhone usado como parte do pagamento mediante avaliação.`,
    imageBase64: null,
  },
  {
    id: "ad_2",
    name: "Anúncio 2",
    enabled: true,
    caption: "",
    imageBase64: null,
  },
  {
    id: "ad_3",
    name: "Anúncio 3",
    enabled: true,
    caption: "",
    imageBase64: null,
  },
];

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf-8"));
      const cfg = {
        ...defaultConfig,
        ...parsed,
        ...sanitizeSafetyConfig({ ...defaultConfig, ...parsed }),
        batchSize: 0,
        maxPerHour: 0,
        maxPerDay: 0,
        groupCooldownHours: 0,
        respectHumanHours: false,
      };
      if (!Array.isArray(cfg.hiddenGroups)) cfg.hiddenGroups = [];
      if (!Array.isArray(cfg.selectedGroups)) cfg.selectedGroups = [];
      const hiddenSet = new Set(cfg.hiddenGroups);
      cfg.selectedGroups = cfg.selectedGroups.filter((id) => !hiddenSet.has(id));
      return cfg;
    }
  } catch (e) {
    console.error("Erro ao carregar config.json:", e);
  }
  return { ...defaultConfig };
}

function loadAds() {
  try {
    if (fs.existsSync(ADS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(ADS_FILE, "utf-8"));
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch (e) {
    console.error("Erro ao carregar ads.json:", e);
  }
  return JSON.parse(JSON.stringify(defaultAds));
}

let appConfig = loadConfig();
let appAds = loadAds();

function safeWriteJson(filePath, data) {
  try {
    const tempPath = `${filePath}.tmp.${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const jsonStr = JSON.stringify(data, null, 2);
    fs.writeFileSync(tempPath, jsonStr, "utf-8");
    fs.renameSync(tempPath, filePath);
  } catch (e) {
    console.error(`Erro ao salvar ${filePath} de forma atômica:`, e);
    try {
      fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf-8");
    } catch (fallbackErr) {
      console.error(`Falha no fallback de escrita de ${filePath}:`, fallbackErr);
    }
  }
}

function saveConfig() {
  safeWriteJson(CONFIG_FILE, appConfig);
}

function saveAds() {
  safeWriteJson(ADS_FILE, appAds);
}

// Persistent, bounded recovery storage; credentials remain in their existing session.
const deliveryStore = new DeliveryStore(path.join(DATA_DIR, "delivery.sqlite"));
deliveryStore.prune();
setInterval(() => deliveryStore.prune(), 3600000).unref();
function saveMessageToStore(msg) { deliveryStore.save(msg); }

const groupMetadataCache = new GroupMetadataCache({ ttlMs: SAFE_LIMITS.DEFAULT_META_TTL_MS });
const sendRateTracker = new SendRateTracker(path.join(DATA_DIR, "send_rate_state.json"));
const groupLeadTracker = new GroupLeadTracker(path.join(DATA_DIR, "leads.sqlite"));

async function sendTrackedMessage(socket, jid, content, campaign = null) {
  return reliableSend({
    socket, store: deliveryStore, jid, content, campaign,
    generate: (target, payload) => generateWAMessage(target, payload, {
      userJid: socket.user.id, upload: socket.waUploadToServer, logger,
      messageId: generateMessageIDV2(socket.user.id),
    }),
    useUserDevicesCache: true,
    useCachedGroupMetadata: true,
  });
}

const msgRetryCounterCache = createRetryGuardCache({ maxRetries: 2, maxSize: 5000, maxExhausted: 2000 });
const placeholderResendCache = createNoopPlaceholderCache();
let activeSocketGuard = null;
let activeCircuitBreaker = null;

// ─── Estado Global WhatsApp & Grupos ─────────────────────────────────────────
let waSocket = null;
let waStatus = "DISCONNECTED";
let waQrCode = null;
let waQrRaw = null;
let waUser = null;
let waName = null;
let waInitPromise = null;
let reconnectTimer = null;
let consecutive405Count = 0;
let reconnectAttemptCount = 0;
let accountAlert = null;
let lastGroupRefreshAt = 0;
const recentGroupMetaLookup = new Map();
let cachedGroups = [];

// ─── Estado do Disparador Anti-Ban (Fila Humana com Rotação) ────────────────
let campaignState = {
  isRunning: false,
  isPaused: false,
  shouldStop: false,
  id: null,
  startedAt: null,
  finishedAt: null,
  totalGroups: 0,
  sentCount: 0,
  failedCount: 0,
  skippedCount: 0,
  currentGroupName: null,
  currentAdName: null,
  nextActionInSec: 0,
  statusText: "Pronto para disparar",
  logs: [],
};

function addCampaignLog(groupName, status, detail) {
  const time = new Date().toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo" });
  campaignState.logs.unshift({ time, groupName, status, detail });
  if (campaignState.logs.length > 150) campaignState.logs.pop();
}

function acknowledgeSafetyPause() {
  campaignState.safetyReason = null;
  if (activeCircuitBreaker) activeCircuitBreaker.resetStreaks();
}

function triggerSafetyPause(reason, stopImmediately = false) {
  if (!campaignState.isRunning) return;
  campaignState.safetyReason = reason;
  if (stopImmediately) {
    campaignState.shouldStop = true;
    addCampaignLog("Sistema", "ERROR", `🛑 ${reason}`);
  } else {
    campaignState.isPaused = true;
    addCampaignLog("Sistema", "WARN", `🛡️ Pausa automática de proteção: ${reason}`);
  }
  saveCampaignQueue();
}

function formatDurationShort(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return m > 0 ? `${m}m ${String(rem).padStart(2, "0")}s` : `${rem}s`;
}

// Retorna o texto original sem qualquer alteração ou inserção de caracteres
function humanizeText(baseText) {
  return typeof baseText === "string" ? baseText : "";
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function randomInt(min, max) {
  const a = Math.min(min, max);
  const b = Math.max(min, max);
  return Math.floor(Math.random() * (b - a + 1)) + a;
}

// Converte dataURL/base64 em Buffer de forma segura e validada
function parseImageData(dataUrl) {
  if (!dataUrl || typeof dataUrl !== "string") return null;
  if (dataUrl.startsWith("/") || dataUrl.startsWith("http")) return null;
  const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (match) {
    try {
      const buf = Buffer.from(match[2], "base64");
      return buf.length > 0 ? { mime: match[1], buffer: buf } : null;
    } catch (e) {
      return null;
    }
  }
  try {
    const buf = Buffer.from(dataUrl, "base64");
    return buf.length > 64 ? { mime: "image/jpeg", buffer: buf } : null;
  } catch (e) {
    return null;
  }
}

// Converte objeto de grupo do Baileys para o formato padrão do sistema (com filtros anti-fantasma rigorosos)
function formatGroupObject(g) {
  if (!g || !g.id || !g.id.endsWith("@g.us")) return null;

  const subject = (g.subject || "").trim();
  // Regra 1: Nome obrigatório e não pode ser genérico "Grupo sem nome"
  if (!subject || subject.toLowerCase() === "grupo sem nome") return null;

  const parts = Array.isArray(g.participants) ? g.participants : [];
  const size = parts.length || g.size || 0;
  // Regra 2: Deve ter pelo menos 2 membros reais (evita subgrupos vazios/fantasmas de comunidade)
  if (size < 2) return null;

  let ddd11Count = 0;
  let knownPhoneCount = 0;
  for (const p of parts) {
    const jidStr = p.phoneNumber || p.jid || p.id || "";
    const num = jidStr.split("@")[0].split(":")[0].replace(/\D/g, "");
    if (num.startsWith("55") && num.length >= 12) {
      knownPhoneCount++;
      if (num.slice(2, 4) === "11") ddd11Count++;
    }
  }
  const ddd11Pct = knownPhoneCount > 0 ? Math.round((ddd11Count / knownPhoneCount) * 100) : null;

  return {
    id: g.id,
    subject,
    size,
    ddd11Count,
    knownPhoneCount,
    ddd11Pct,
    announce: !!g.announce,
    restrict: !!g.restrict,
  };
}

// Cache persistente de metadados de grupos para nunca perder nomes resolvidos
const GROUP_META_CACHE_FILE = path.join(DATA_DIR, "group_meta_cache.json");
let groupMetaCache = {};
try {
  if (fs.existsSync(GROUP_META_CACHE_FILE)) {
    groupMetaCache = JSON.parse(fs.readFileSync(GROUP_META_CACHE_FILE, "utf-8"));
  }
} catch (e) {
  groupMetaCache = {};
}

function saveGroupMetaCache() {
  safeWriteJson(GROUP_META_CACHE_FILE, groupMetaCache);
}

let isResolvingMeta = false;

// Resolver metadados dos grupos que o WhatsApp não entregou o nome de primeira (com proteção contra rate-limit)
async function resolveMissingGroupMetadata(groupsList) {
  if (isResolvingMeta || !waSocket || waStatus !== "CONNECTED") return;
  isResolvingMeta = true;

  try {
    const missing = groupsList.filter((g) => !g.subject && g.id);
    if (missing.length === 0) return;

    // Limita a no máximo 25 grupos por ciclo para prevenir bloqueio por requisições em massa
    const toResolve = missing.slice(0, 25);
    console.log(`🔍 [METADATA] Resolvendo nomes de ${toResolve.length} grupos em segundo plano...`);
    let updatedCount = 0;

    for (const item of toResolve) {
      if (groupMetaCache[item.id]?.subject) {
        item.subject = groupMetaCache[item.id].subject;
        item.size = groupMetaCache[item.id].size || item.size;
        updatedCount++;
        continue;
      }

      try {
        const meta = await waSocket.groupMetadata(item.id);
        if (meta && meta.subject) {
          item.subject = meta.subject.trim();
          item.size = meta.size || (Array.isArray(meta.participants) ? meta.participants.length : item.size);
          item.announce = !!meta.announce;
          item.restrict = !!meta.restrict;

          groupMetaCache[item.id] = {
            subject: item.subject,
            size: item.size,
            announce: item.announce,
          };
          updatedCount++;
        }
        await delay(400);
      } catch (err) {
        if (err?.data === 429 || err?.status === 429) {
          console.warn("⚠️ [METADATA] Rate limit temporário do WhatsApp atingido, pausando resolução.");
          break;
        }
      }
    }

    if (updatedCount > 0) {
      saveGroupMetaCache();
      console.log(`✅ [METADATA] ${updatedCount} nomes de grupos resolvidos com sucesso!`);
    }
  } catch (e) {
    console.error("Erro ao resolver metadados:", e);
  } finally {
    isResolvingMeta = false;
  }
}

// Buscar todos os grupos em que o número conectado participa (100% dos grupos resolvidos)
async function refreshGroups(force = false) {
  if (!waSocket || waStatus !== "CONNECTED") return cachedGroups;
  const now = Date.now();
  if (!force && cachedGroups.length > 0 && now - lastGroupRefreshAt < 60000) {
    return cachedGroups;
  }
  try {
    const all = await waSocket.groupFetchAllParticipating();
    lastGroupRefreshAt = Date.now();
    groupMetadataCache.seedFromParticipating(all);
    const map = new Map();
    const rawList = Object.values(all || {});

    // 1. Aplica cache salvo de nomes para grupos que vieram sem subject
    for (const g of rawList) {
      if (!g.subject && groupMetaCache[g.id]?.subject) {
        g.subject = groupMetaCache[g.id].subject;
        g.size = groupMetaCache[g.id].size || g.size;
        g.announce = groupMetaCache[g.id].announce ?? g.announce;
      }
      const formatted = formatGroupObject(g);
      if (formatted) map.set(formatted.id, formatted);
    }

    const list = Array.from(map.values());
    list.sort((a, b) => a.subject.localeCompare(b.subject, "pt-BR"));
    cachedGroups = list;

    // 2. Dispara resolução em background dos que ainda faltam nome
    const stillMissing = rawList.filter((g) => !g.subject);
    if (stillMissing.length > 0) {
      resolveMissingGroupMetadata(stillMissing).then(() => {
        for (const g of stillMissing) {
          if (g.subject) {
            const fmt = formatGroupObject(g);
            if (fmt) map.set(fmt.id, fmt);
          }
        }
        cachedGroups = Array.from(map.values());
        cachedGroups.sort((a, b) => a.subject.localeCompare(b.subject, "pt-BR"));
      });
    }

    return cachedGroups;
  } catch (err) {
    console.error("Erro ao buscar grupos:", err.message);
    return cachedGroups;
  }
}

// ─── Fila Persistente do Disparo (sobrevive a quedas e reinícios do servidor) ─
const CAMPAIGN_QUEUE_FILE = path.join(DATA_DIR, "campaign_queue.json");
let campaignQueue = null; // { id, orderedIds, nextIndex, adIndex, sentCount, failedCount, startedAt, source, logs }

function saveCampaignQueue() {
  if (!campaignQueue) return;
  campaignQueue.sentCount = campaignState.sentCount;
  campaignQueue.failedCount = campaignState.failedCount;
  campaignQueue.skippedCount = campaignState.skippedCount || 0;
  campaignQueue.logs = (campaignState.logs || []).slice(0, 60);
  campaignQueue.isPaused = !!campaignState.isPaused;
  campaignQueue.safetyReason = campaignState.safetyReason || null;
  safeWriteJson(CAMPAIGN_QUEUE_FILE, campaignQueue);
}

function clearCampaignQueue() {
  campaignQueue = null;
  try { fs.rmSync(CAMPAIGN_QUEUE_FILE, { force: true }); } catch (e) {}
}

function loadPendingCampaignQueue() {
  try {
    if (!fs.existsSync(CAMPAIGN_QUEUE_FILE)) return null;
    const q = JSON.parse(fs.readFileSync(CAMPAIGN_QUEUE_FILE, "utf-8"));
    if (q && Array.isArray(q.orderedIds) && q.nextIndex < q.orderedIds.length) return q;
  } catch (e) {
    console.error("Erro ao ler fila de disparo pendente:", e.message);
  }
  return null;
}

// Aguarda o WhatsApp voltar a ficar conectado (até maxWaitSec). Retorna true se conectou.
async function waitForConnection(maxWaitSec = 600, label = "") {
  let waited = 0;
  while ((!waSocket || waStatus !== "CONNECTED") && waited < maxWaitSec) {
    if (campaignState.shouldStop) return false;
    campaignState.statusText = `⏳ WhatsApp reconectando... o disparo continua automaticamente (${waited}s)${label}`;
    await delay(1000);
    waited++;
  }
  if (waSocket && waStatus === "CONNECTED" && waited > 0) {
    await delay(3000); // dá um respiro para a sessão estabilizar
  }
  return !!(waSocket && waStatus === "CONNECTED");
}

function isConnectionError(err) {
  const msg = String(err?.message || err || "").toLowerCase();
  return (
    !waSocket ||
    waStatus !== "CONNECTED" ||
    msg.includes("connection closed") ||
    msg.includes("connection lost") ||
    msg.includes("timed out") ||
    msg.includes("precondition") ||
    msg.includes("internal-server-error") ||
    msg.includes("socket") ||
    msg.includes("stream")
  );
}

// Ao iniciar o servidor, recupera um disparo que estava em andamento
{
  const pending = loadPendingCampaignQueue();
  if (pending) {
    campaignQueue = pending;
    campaignState.id = pending.id;
    campaignState.safetyReason = pending.safetyReason || null;
    campaignState.totalGroups = pending.orderedIds.length;
    campaignState.sentCount = Number(pending.sentCount) || 0;
    campaignState.failedCount = Number(pending.failedCount) || 0;
    campaignState.skippedCount = Number(pending.skippedCount) || 0;
    campaignState.logs = Array.isArray(pending.logs) ? pending.logs : [];
    campaignState.statusText = `🔁 Disparo interrompido em ${campaignState.sentCount}/${campaignState.totalGroups}. Fila pendente. Use Parar para descartá-la antes de iniciar outra campanha.`;
    console.log(`📦 [DISPARO] Fila pendente encontrada (${pending.nextIndex}/${pending.orderedIds.length}). Aguardando cancelamento no painel.`);
  }
}
// Ao receber sinal de parada (pm2 restart/stop), salva a fila antes de sair
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    try { saveCampaignQueue(); } catch (e) {}
    process.exit(0);
  });
}
process.on("unhandledRejection", (r) => console.error("⚠️ unhandledRejection:", r?.message || r));
process.on("uncaughtException", (e) => {
  console.error("⚠️ uncaughtException:", e?.message || e);
  try { saveCampaignQueue(); } catch (_) {}
});

// ─── Motor de Disparo Humano Anti-Ban com Mesclagem de Anúncios ─────────────
async function startHumanBroadcast({ targetGroupIds, source = "Painel Web", resume = null }) {
  if (campaignState.isRunning) {
    throw new Error("Já existe um disparo em andamento. Aguarde terminar ou pause o atual.");
  }
  if (!waSocket || waStatus !== "CONNECTED") {
    throw new Error("WhatsApp não está conectado no momento.");
  }
  // Um novo disparo manual substitui qualquer fila pendente antiga
  if (!resume) clearCampaignQueue();

  // BLINDAGEM MÁXIMA: Garante que grupos ocultos NUNCA recebam mensagens e remove duplicados
  const hiddenSet = new Set(appConfig.hiddenGroups || []);
  const uniqueTargetIds = Array.from(new Set(targetGroupIds || []));
  const safeTargetGroupIds = uniqueTargetIds.filter((id) => id && !hiddenSet.has(id));

  if (!safeTargetGroupIds || safeTargetGroupIds.length === 0) {
    throw new Error("Selecione pelo menos 1 grupo ativo para disparar (grupos ocultos nunca recebem anúncios).");
  }

  // Filtra apenas anúncios ativos que tenham texto ou foto
  const activeAds = (appAds || []).filter(
    (ad) => ad && ad.enabled && (ad.caption?.trim() || ad.imageBase64)
  );

  if (activeAds.length === 0) {
    throw new Error("Cadastre e ative pelo menos 1 anúncio com foto ou descrição para disparar.");
  }

  if (cachedGroups.length === 0) {
    await refreshGroups().catch(() => {});
  }
  const groupMap = new Map(cachedGroups.map((g) => [g.id, g.subject]));
  const groupObjMap = new Map(cachedGroups.map((g) => [g.id, g]));

  const orderedIds = resume
    ? [...resume.orderedIds]
    : (appConfig.shuffleGroups ? shuffleArray(safeTargetGroupIds) : [...safeTargetGroupIds]);
  const startIndex = resume ? Math.max(0, Number(resume.nextIndex) || 0) : 0;

  const ignoredHiddenCount = resume ? 0 : (targetGroupIds || []).length - safeTargetGroupIds.length;
  campaignState = {
    isRunning: true,
    isPaused: resume ? !!resume.isPaused : false,
    safetyReason: resume?.safetyReason || null,
    shouldStop: false,
    id: resume ? resume.id : "camp_" + Date.now(),
    startedAt: resume ? resume.startedAt : new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" }),
    finishedAt: null,
    totalGroups: orderedIds.length,
    sentCount: resume ? Number(resume.sentCount) || 0 : 0,
    failedCount: resume ? Number(resume.failedCount) || 0 : 0,
    skippedCount: resume ? Number(resume.skippedCount) || 0 : 0,
    currentGroupName: null,
    currentAdName: null,
    nextActionInSec: 0,
    statusText: resume
      ? `Retomando disparo do grupo ${startIndex + 1}/${orderedIds.length}...`
      : `Iniciando disparo mesclado entre ${activeAds.length} anúncios...`,
    logs: resume && Array.isArray(resume.logs) ? resume.logs : [],
  };

  campaignQueue = {
    id: campaignState.id,
    orderedIds,
    nextIndex: startIndex,
    adIndex: resume ? Number(resume.adIndex) || 0 : 0,
    startedAt: campaignState.startedAt,
    source,
  };
  saveCampaignQueue();

  if (resume) {
    addCampaignLog(
      "Sistema",
      "INFO",
      `🔁 Disparo retomado automaticamente a partir do grupo ${startIndex + 1}/${orderedIds.length} (nada foi perdido).`
    );
  } else {
    addCampaignLog(
      "Sistema",
      "INFO",
      `Disparo iniciado (${orderedIds.length} grupos)` +
        (ignoredHiddenCount > 0 ? ` [${ignoredHiddenCount} ocultos protegidos]` : "") +
        ` • Mesclando ${activeAds.length} anúncio(s) [${activeAds.map((a) => a.name).join(", ")}]`
    );
  }

  // Executa em segundo plano
  (async () => {
    let adIndex = campaignQueue.adIndex || 0;
    let abortedForConnection = false;
    activeCircuitBreaker = createCampaignCircuitBreaker({
      maxConsecutiveFailures: 3,
      maxConsecutiveUncertain: 2,
    });
    let batchSentCount = 0;
    let sessionSentCount = 0;
    let lastAdId = null;
    let currentBatchTarget = computeNextBatchSize(appConfig.batchSize);

    const setAccountPresence = async (presence) => {
      try {
        if (waSocket && waStatus === "CONNECTED") {
          await waSocket.sendPresenceUpdate(presence);
        }
      } catch {}
    };

    await setAccountPresence("available");

    try {
      for (let i = startIndex; i < orderedIds.length; i++) {
        if (campaignState.shouldStop) {
          campaignState.statusText = "Disparo interrompido manualmente pelo usuário.";
          addCampaignLog("Sistema", "WARN", "Disparo cancelado manualmente.");
          break;
        }

        // Aguarda enquanto estiver pausado (manual ou pausa de segurança)
        while (campaignState.isPaused && !campaignState.shouldStop) {
          campaignState.statusText = campaignState.safetyReason
            ? `Pausado por segurança: ${campaignState.safetyReason}`
            : `Disparo pausado temporariamente (${campaignState.sentCount}/${orderedIds.length} enviados)...`;
          await delay(1000);
        }
        if (campaignState.shouldStop) break;

        // Janela de horário humano (desativada por padrão conforme preferência do usuário)
        while (!campaignState.shouldStop && appConfig.respectHumanHours === true) {
          const hrs = isWithinHumanHours({ enabled: true });
          if (hrs.allowed) break;
          await setAccountPresence("unavailable");
          campaignState.statusText = `Fora do horário humano (${hrs.startHour}h às ${hrs.endHour}h). Aguardando janela segura...`;
          await delay(15000);
        }
        if (campaignState.shouldStop) break;

        const jid = orderedIds[i];
        const groupName = groupMap.get(jid) || jid;
        campaignState.currentGroupName = groupName;

        // Segurança: se o grupo foi ocultado depois do início, nunca envia
        if ((appConfig.hiddenGroups || []).includes(jid)) {
          campaignQueue.nextIndex = i + 1;
          saveCampaignQueue();
          continue;
        }

        // Proteção anti-spam por grupo: pula se o mesmo grupo recebeu oferta recentemente
        const cooldownLeftSec = sendRateTracker.getGroupCooldownRemainingSec(
          jid,
          appConfig.groupCooldownHours
        );
        if (cooldownLeftSec > 0) {
          campaignState.skippedCount = (campaignState.skippedCount || 0) + 1;
          addCampaignLog(
            groupName,
            "WARN",
            `Já recebeu oferta recentemente (aguardar ${formatDurationShort(cooldownLeftSec)}) — pulado para evitar denúncia de spam (${i + 1}/${orderedIds.length})`
          );
          campaignQueue.nextIndex = i + 1;
          saveCampaignQueue();
          if (i < orderedIds.length - 1 && !campaignState.shouldStop) await delay(300);
          continue;
        }

        // Proteção de volume: respeita limites seguros por hora e por dia (24h)
        while (!campaignState.shouldStop) {
          const quota = sendRateTracker.checkQuota({
            maxPerHour: appConfig.maxPerHour,
            maxPerDay: appConfig.maxPerDay,
          });
          if (quota.allowed) break;

          if (quota.code === "DAILY_LIMIT") {
            triggerSafetyPause(quota.reason, false);
            while (campaignState.isPaused && !campaignState.shouldStop) {
              campaignState.statusText = `🛡️ ${quota.reason}`;
              await delay(1000);
            }
            break;
          }

          if (quota.code === "HOURLY_LIMIT") {
            const waitSec = Math.max(5, Math.min(quota.waitSec, 3600));
            addCampaignLog(
              "Sistema",
              "WARN",
              `⏳ ${quota.reason} Aguardando ${formatDurationShort(waitSec)} para continuar com segurança.`
            );
            for (let rem = waitSec; rem > 0 && !campaignState.shouldStop; rem--) {
              while (campaignState.isPaused && !campaignState.shouldStop) {
                campaignState.statusText = `Disparo pausado temporariamente (${campaignState.sentCount}/${orderedIds.length} enviados)...`;
                await delay(1000);
              }
              if (campaignState.shouldStop) break;
              campaignState.nextActionInSec = rem;
              campaignState.statusText = `⏳ Limite horário atingido (${quota.stats.lastHourCount}/${appConfig.maxPerHour}). Retomando em ${formatDurationShort(rem)}...`;
              await delay(1000);
            }
            campaignState.nextActionInSec = 0;
            continue;
          }
          break;
        }
        if (campaignState.shouldStop) break;

        // Escolhe o anúncio da rodada (nunca repete o mesmo anúncio em grupos consecutivos se houver 2+)
        const picked = pickHumanAd(activeAds, {
          rotationMode: appConfig.rotationMode,
          adIndex,
          lastAdId,
        });
        const chosenAd = picked.ad || activeAds[0];
        adIndex = picked.nextAdIndex;
        if (!chosenAd) {
          throw new Error("Nenhum anúncio ativo encontrado para este disparo.");
        }
        lastAdId = chosenAd.id;
        campaignState.currentAdName = chosenAd.name || "Anúncio";

        // Se o WhatsApp caiu, espera reconectar em vez de perder o grupo
        if (!(await waitForConnection(900, ` • próximo: "${groupName}"`))) {
          if (campaignState.shouldStop) break;
          abortedForConnection = true;
          addCampaignLog("Sistema", "WARN", `WhatsApp ficou desconectado por muito tempo. Disparo salvo no grupo ${i + 1}/${orderedIds.length} e aguardando ação no painel.`);
          break;
        }

        // Verifica permissão do grupo reutilizando cache fresco (evita duplicar IQ de groupMetadata)
        let groupPermission = { allowed: true, reason: null, meta: null, rateLimited: false };
        for (let permAttempt = 1; permAttempt <= 2 && !campaignState.shouldStop; permAttempt++) {
          try {
            groupPermission = await checkGroupSendPermission({
              socket: waSocket,
              jid,
              cachedGroup: groupObjMap.get(jid) || null,
              freshMeta: groupMetadataCache.getFresh(jid, 15 * 60 * 1000),
              onMetadataFetched: (id, meta) => groupMetadataCache.set(id, meta),
              isConnectionError,
            });
            break;
          } catch (permErr) {
            if (isConnectionError(permErr) && permAttempt < 2) {
              await delay(2000);
              const ok = await waitForConnection(900, ` • verificando "${groupName}"`);
              if (!ok) {
                abortedForConnection = true;
                break;
              }
            } else if (isConnectionError(permErr)) {
              abortedForConnection = true;
              break;
            } else {
              break;
            }
          }
        }
        if (campaignState.shouldStop || abortedForConnection) break;

        if (groupPermission.rateLimited) {
          triggerSafetyPause("WhatsApp retornou limite de taxa (429) ao consultar metadados do grupo. Aguarde alguns minutos antes de retomar.");
          i--; // reavalia este grupo quando o usuário retomar
          continue;
        }

        if (groupPermission.meta) {
          const cachedObj = groupObjMap.get(jid);
          if (cachedObj) {
            cachedObj.announce = Boolean(groupPermission.meta.announce || groupPermission.meta.isCommunityAnnounce);
            if (groupPermission.meta.subject) cachedObj.subject = groupPermission.meta.subject.trim();
          }
        }

        if (!groupPermission.allowed) {
          campaignState.skippedCount = (campaignState.skippedCount || 0) + 1;
          addCampaignLog(groupName, "WARN", `${groupPermission.reason} (${i + 1}/${orderedIds.length})`);
          console.log(`⏭️ [DISPARO PULADO ${i + 1}/${orderedIds.length}] ${groupName}: ${groupPermission.reason}`);
          campaignQueue.nextIndex = i + 1;
          campaignQueue.adIndex = adIndex;
          saveCampaignQueue();
          if (i < orderedIds.length - 1 && !campaignState.shouldStop) await delay(500);
          continue;
        }

        // Até 2 tentativas por grupo quando o erro for puramente de conexão antes do envio
        let delivered = false;
        let skippedByAccess = false;
        let lastErr = null;
        for (let attempt = 1; attempt <= 2 && !delivered && !campaignState.shouldStop; attempt++) {
          try {
            // 1. Pausa orgânica ao abrir o grupo + digitação proporcional ao tamanho do texto
            const finalCaption = typeof chosenAd.caption === "string" ? chosenAd.caption : "";
            const imgParsed = parseImageData(chosenAd.imageBase64);

            // Validação anti-envio vazio: se não há texto nem imagem, não envia bolha vazia
            if (!finalCaption && (!imgParsed || !imgParsed.buffer)) {
              console.warn(`⚠️ Anúncio "${chosenAd.name}" sem conteúdo válido. Pulando envio.`);
              lastErr = new Error(`Anúncio [${chosenAd.name}] sem texto nem imagem válidos.`);
              break;
            }

            if (attempt === 1) {
              await delay(randomInt(450, 1300));
            }
            if (campaignState.shouldStop) break;

            const typingPlan = attempt === 1
              ? computeTypingPlan(appConfig.simulateTyping, finalCaption.length)
              : { shouldType: false, durationSec: 0, postPauseMs: 0 };
            if (typingPlan.shouldType) {
              campaignState.statusText = `Digitando no grupo "${groupName}" (${i + 1}/${orderedIds.length}) usando [${chosenAd.name}]...`;
              try {
                await waSocket.sendPresenceUpdate("composing", jid);
              } catch (e) {}

              for (let s = typingPlan.durationSec; s > 0; s--) {
                if (campaignState.shouldStop) break;
                campaignState.nextActionInSec = s;
                await delay(1000);
              }

              try {
                await waSocket?.sendPresenceUpdate("paused", jid);
              } catch (e) {}
            }

            // Pequena hesitação natural antes de apertar Enviar (evita disparo no mesmo ms do "paused")
            if (typingPlan.postPauseMs > 0 && !campaignState.shouldStop) {
              await delay(typingPlan.postPauseMs);
            }

            if (campaignState.shouldStop) break;

            if (!waSocket || waStatus !== "CONNECTED") {
              throw new Error("Connection Closed");
            }

            // 3. Enviar imagem ou texto (usando cache de dispositivos e metadados padrão do WhatsApp)
            campaignState.statusText = `Enviando para "${groupName}" (${i + 1}/${orderedIds.length}) • ${chosenAd.name}${attempt > 1 ? ` (tentativa ${attempt})` : ""}...`;
            let sentMsg;
            if (imgParsed && imgParsed.buffer) {
              sentMsg = await sendTrackedMessage(waSocket, jid, {
                image: imgParsed.buffer,
                mimetype: imgParsed.mime || "image/jpeg",
                caption: finalCaption,
              }, campaignState.id);
            } else {
              sentMsg = await sendTrackedMessage(waSocket, jid, {
                text: finalCaption,
              }, campaignState.id);
            }
            saveMessageToStore(sentMsg);
            delivered = true;
          } catch (sendErr) {
            const rawErr = sendErr.originalError || sendErr.cause || sendErr;
            lastErr = sendErr;
            if (isGroupAccessDeniedError(rawErr)) {
              skippedByAccess = true;
              groupMetadataCache.invalidate(jid);
              break;
            }
            if (sendErr.deliveryUncertain || sendErr.storageFailure) {
              break;
            } else if (attempt < 2 && isConnectionError(rawErr)) {
              console.warn(`⚠️ [DISPARO] Falha de conexão em "${groupName}" (tentativa ${attempt}). Aguardando reconectar...`);
              await delay(3000);
              const ok = await waitForConnection(900, ` • reenviando "${groupName}"`);
              if (!ok) break;
            } else {
              break;
            }
          }
        }

        if (delivered) {
          campaignState.sentCount++;
          batchSentCount++;
          sessionSentCount++;
          sendRateTracker.recordSend(jid, campaignState.id);
          groupLeadTracker.recordGroupSend(jid);
          activeCircuitBreaker.recordSuccess();
          addCampaignLog(
            groupName,
            "INFO",
            `Submetido ao WhatsApp; recebimento pendente [${chosenAd.name}] (${campaignState.sentCount}/${orderedIds.length})`
          );
          console.log(`✅ [DISPARO ${campaignState.sentCount}/${orderedIds.length}] Enviado para ${groupName} com ${chosenAd.name}`);
        } else if (skippedByAccess) {
          campaignState.skippedCount = (campaignState.skippedCount || 0) + 1;
          addCampaignLog(groupName, "WARN", `Grupo fechado ou sem permissão no envio — pulado (${i + 1}/${orderedIds.length})`);
        } else if (!campaignState.shouldStop) {
          const rawErr = lastErr?.originalError || lastErr?.cause || lastErr;
          if (lastErr && !lastErr.deliveryUncertain && isConnectionError(rawErr) && (!waSocket || waStatus !== "CONNECTED")) {
            // Não conta como falha: mantém o grupo na fila para ação do usuário
            abortedForConnection = true;
            addCampaignLog("Sistema", "WARN", `Conexão perdida. Disparo salvo no grupo ${i + 1}/${orderedIds.length} e aguardando ação no painel.`);
            break;
          }
          campaignState.failedCount++;
          addCampaignLog(groupName, "ERROR", `Falha: ${rawErr?.message || lastErr?.message || "erro desconhecido"}`);
          console.error(`❌ [ERRO DISPARO] ${groupName}:`, rawErr?.message || lastErr?.message);

          // Em caso de 429 (rate-limit), faz um respiro automático de 90s em vez de travar a campanha.
          // Só interrompe em alerta explícito de restrição/banimento.
          const cb = activeCircuitBreaker.recordFailure(rawErr || lastErr);
          if (cb.trip && cb.severity === "STOP") {
            accountAlert = {
              level: "danger",
              code: rawErr?.data || rawErr?.status || 0,
              message: cb.reason,
              at: new Date().toISOString(),
            };
            triggerSafetyPause(cb.reason, true);
            break;
          } else if (cb.kind === "RATE_LIMIT") {
            addCampaignLog("Sistema", "WARN", "Limite temporário (429) detectado. Aguardando 90s para resfriar e continuar automaticamente.");
            for (let cool = 90; cool > 0 && !campaignState.shouldStop; cool--) {
              campaignState.nextActionInSec = cool;
              campaignState.statusText = `Resfriando conexão (${cool}s) antes de continuar...`;
              await delay(1000);
            }
          }
        }

        if (campaignState.shouldStop && !delivered) break;

        // Salva o progresso após cada grupo (sobrevive a reinícios)
        campaignQueue.nextIndex = i + 1;
        campaignQueue.adIndex = adIndex;
        saveCampaignQueue();

        // 4. Pausa de Lote ("descanso humano") ou intervalo natural entre grupos
        if (i < orderedIds.length - 1 && !campaignState.shouldStop) {
          const nextName = groupMap.get(orderedIds[i + 1]) || orderedIds[i + 1];

          if (delivered && currentBatchTarget > 0 && batchSentCount >= currentBatchTarget) {
            const batchPauseSec = computeBatchPauseSec(
              appConfig.batchPauseMinSec,
              appConfig.batchPauseMaxSec
            );
            addCampaignLog(
              "Sistema",
              "INFO",
              `☕ Pausa de segurança do lote (${batchSentCount} envios concluídos): descansando ${formatDurationShort(batchPauseSec)} para manter ritmo humano.`
            );
            batchSentCount = 0;
            currentBatchTarget = computeNextBatchSize(appConfig.batchSize);

            await setAccountPresence("unavailable");
            for (let remaining = batchPauseSec; remaining > 0; remaining--) {
              if (campaignState.shouldStop) break;
              while (campaignState.isPaused && !campaignState.shouldStop) {
                campaignState.statusText = campaignState.safetyReason
                  ? `Pausado por segurança: ${campaignState.safetyReason}`
                  : `Disparo pausado temporariamente (${campaignState.sentCount}/${orderedIds.length} enviados)...`;
                await delay(1000);
              }
              if (campaignState.shouldStop) break;
              campaignState.nextActionInSec = remaining;
              campaignState.statusText = `Descanso de lote (${formatDurationShort(remaining)}) antes do próximo grupo ("${nextName}")...`;
              await delay(1000);
            }
            if (!campaignState.shouldStop) await setAccountPresence("available");
          } else {
            const rawWaitSec = computeNaturalDelaySec(appConfig.minDelaySec, appConfig.maxDelaySec);
            const waitSec = applyWarmupDelay(rawWaitSec, sessionSentCount);

            for (let remaining = waitSec; remaining > 0; remaining--) {
              if (campaignState.shouldStop) break;

              while (campaignState.isPaused && !campaignState.shouldStop) {
                campaignState.statusText = campaignState.safetyReason
                  ? `🛡️ Pausado por segurança: ${campaignState.safetyReason}`
                  : `Disparo pausado temporariamente (${campaignState.sentCount}/${orderedIds.length} enviados)...`;
                await delay(1000);
              }
              if (campaignState.shouldStop) break;

              campaignState.nextActionInSec = remaining;
              campaignState.statusText = `Intervalo seguro entre envios (${formatDurationShort(remaining)}) antes do próximo ("${nextName}")...`;
              await delay(1000);
            }
          }
        }
      }
    } catch (loopErr) {
      console.error("❌ [DISPARO] Erro inesperado no loop:", loopErr?.message || loopErr);
      addCampaignLog("Sistema", "ERROR", `Erro inesperado: ${loopErr?.message || loopErr}. Progresso salvo.`);
      abortedForConnection = true;
    } finally {
      await setAccountPresence("unavailable");
      activeCircuitBreaker = null;
      campaignState.isRunning = false;
      campaignState.nextActionInSec = 0;
      campaignState.currentGroupName = null;
      campaignState.currentAdName = null;

      if (abortedForConnection && !campaignState.shouldStop) {
        // Mantém a fila salva disponível para retomada manual ou cancelamento
        saveCampaignQueue();
        campaignState.statusText = `⏸️ Disparo salvo em ${campaignState.sentCount}/${orderedIds.length}. Use "Retomar Fila" ou "Parar" no painel.`;
        return;
      }
      campaignState.isPaused = false;
      clearCampaignQueue();
      campaignState.finishedAt = new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });

      if (!campaignState.shouldStop) {
        const skippedNote = campaignState.skippedCount > 0 ? `, ${campaignState.skippedCount} fechado(s) pulado(s)` : "";
        campaignState.statusText = `Envios encerrados: ${campaignState.sentCount} submetidos ao WhatsApp${skippedNote}, ${campaignState.failedCount} erros de envio. Consulte as confirmações de recebimento.`;
        addCampaignLog(
          "Sistema",
          "DONE",
          `Finalizado: ${campaignState.sentCount} submissões${skippedNote}, ${campaignState.failedCount} erros. Recebimento acompanhado separadamente.`
        );
      }

      appConfig.history.unshift({
        id: campaignState.id,
        startedAt: campaignState.startedAt,
        finishedAt: campaignState.finishedAt,
        totalGroups: campaignState.totalGroups,
        sentCount: campaignState.sentCount,
        failedCount: campaignState.failedCount,
        skippedCount: campaignState.skippedCount || 0,
        adsUsed: activeAds.map((a) => a.name),
        source,
      });
      if (appConfig.history.length > 30) appConfig.history.pop();
      saveConfig();
    }
  })();

  return campaignState;
}

// ─── Init WhatsApp ───────────────────────────────────────────────────────────
async function initWhatsApp(forceReset = false) {
  if (forceReset) {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (waSocket) {
      try { waSocket.end(undefined); } catch (e) {}
    }
    waSocket = null;
    waInitPromise = null;
    waStatus = "DISCONNECTED";
    waQrCode = null;
    waQrRaw = null;
    waUser = null;
    waName = null;
    try {
      if (fs.existsSync(SESSION_DIR)) fs.rmSync(SESSION_DIR, { recursive: true, force: true });
    } catch (e) {}
  }

  if (waSocket && waStatus === "CONNECTED") return waSocket;
  if (waInitPromise) return waInitPromise;

  waInitPromise = (async () => {
    try {
      if (!fs.existsSync(SESSION_DIR)) fs.mkdirSync(SESSION_DIR, { recursive: true });

      waStatus = "CONNECTING";
      const { version: waVersion, source: waVersionSource } = await resolveWhatsAppVersion({
        fetchWaWeb: fetchLatestWaWebVersion,
        fetchBaileys: fetchLatestBaileysVersion,
        cacheFile: WA_VERSION_CACHE_FILE,
        logger,
      });
      console.log(`🔄 [WHATSAPP CLEDSON] Conectando ao WhatsApp (versão ${waVersion.join(".")} via ${waVersionSource})...`);

      const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);
      const sock = makeWASocket({
        version: waVersion,
        logger,
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, logger),
        },
        msgRetryCounterCache,
        maxMsgRetryCount: 2,
        placeholderResendCache,
        shouldIgnoreJid: (jid) => jid === "status@broadcast" || String(jid || "").endsWith("@newsletter"),
        browser: Browsers.ubuntu("Chrome"),
        countryCode: "BR",
        syncFullHistory: false,
        markOnlineOnConnect: false,
        generateHighQualityLinkPreview: true,
        cachedGroupMetadata: async (jid) => groupMetadataCache.get(jid),
        getMessage: async (key) => deliveryStore.get(key, true),
      });

      waSocket = sock;
      if (activeSocketGuard) activeSocketGuard.stop();
      activeSocketGuard = attachBaileysStabilityGuard({
        sock,
        retryCache: msgRetryCounterCache,
        logger,
      });
      sock.ev.on("creds.update", saveCreds);
      sock.ev.on("messages.update", (updates) => {
        for (const { key, update } of updates) {
          deliveryStore.update(key, update.status);
        }
      });
      sock.ev.on("message-receipt.update", (updates) => {
        deliveryStore.db.transaction(() => {
        for (const { key, receipt } of updates) {
          // A receipt from our own linked phone does not prove customer delivery.
          if ([sock.user?.id, sock.user?.lid].filter(Boolean).some(id => areJidsSameUser(id, receipt.userJid || ''))) continue;
          deliveryStore.receipt(key, receipt);
        }
        })();
      });

      // ─── Detecção Automática de Novos Grupos (com throttle para evitar tempestades de IQ) ───
      const canLookupGroupMeta = (jid) => {
        const now = Date.now();
        const prev = recentGroupMetaLookup.get(jid) || 0;
        if (now - prev < 10 * 60 * 1000) return false;
        recentGroupMetaLookup.set(jid, now);
        if (recentGroupMetaLookup.size > 1000) {
          const oldest = recentGroupMetaLookup.keys().next().value;
          if (oldest !== undefined) recentGroupMetaLookup.delete(oldest);
        }
        return true;
      };

      // 1. Quando participantes mudam: invalida cache do grupo e só busca metadados quando NÓS entramos
      sock.ev.on("group-participants.update", async (event) => {
        try {
          const { id, action, participants } = event;
          if (!id) return;
          groupMetadataCache.invalidate(id);
          const myJid = waSocket?.user?.id?.split(":")[0];
          const myLid = waSocket?.user?.lid?.split(":")[0];
          const addedMe =
            Array.isArray(participants) &&
            participants.some((p) => {
              const str = String(p || "");
              return (myJid && str.includes(myJid)) || (myLid && str.includes(myLid));
            });
          if (action === "add" && addedMe && canLookupGroupMeta(id)) {
            console.log(`🔔 [AUTO-SYNC] Novo grupo detectado via evento de participantes: ${id}`);
            await delay(1500);
            try {
              const meta = await waSocket.groupMetadata(id);
              groupMetadataCache.set(id, meta);
              const formatted = formatGroupObject(meta);
              if (formatted) {
                cachedGroups = cachedGroups.filter((g) => g.id !== formatted.id);
                cachedGroups.push(formatted);
                cachedGroups.sort((a, b) => a.subject.localeCompare(b.subject, "pt-BR"));
                console.log(`✅ [AUTO-SYNC] Grupo adicionado automaticamente ao sistema: "${formatted.subject}" (${formatted.size} membros)`);
              }
            } catch (metaErr) {
              await refreshGroups(false).catch(() => {});
            }
          }
        } catch (e) {
          console.error("Erro no listener group-participants.update:", e);
        }
      });

      // 2. Quando um novo chat aparece (evita burst de groupMetadata em lotes de sincronização)
      sock.ev.on("chats.upsert", async (newChats) => {
        try {
          if (!Array.isArray(newChats) || newChats.length === 0 || newChats.length > 3) return;
          for (const chat of newChats) {
            const jid = chat.id;
            if (!jid) continue;
            if (jid.endsWith("@g.us") && !cachedGroups.some((g) => g.id === jid) && canLookupGroupMeta(jid)) {
              console.log(`🔔 [AUTO-SYNC] Novo chat de grupo detectado: ${jid}`);
              await delay(1200);
              try {
                const meta = await waSocket.groupMetadata(jid);
                groupMetadataCache.set(jid, meta);
                const formatted = formatGroupObject(meta);
                if (formatted) {
                  cachedGroups = cachedGroups.filter((g) => g.id !== formatted.id);
                  cachedGroups.push(formatted);
                  cachedGroups.sort((a, b) => a.subject.localeCompare(b.subject, "pt-BR"));
                  console.log(`✅ [AUTO-SYNC] Grupo sincronizado automaticamente: "${formatted.subject}"`);
                }
              } catch (metaErr) {
                // Evita disparar groupFetchAllParticipating em massa
              }
            }
          }
        } catch (e) {
          console.error("Erro no listener chats.upsert:", e);
        }
      });

      // 3. Atualização de assunto/nome e status de grupo fechado (announce)
      sock.ev.on("groups.update", async (updates) => {
        try {
          if (!Array.isArray(updates)) return;
          for (const u of updates) {
            if (!u.id) continue;
            groupMetadataCache.applyGroupUpdate(u);
            const existing = cachedGroups.find((g) => g.id === u.id);
            if (!existing) continue;
            if (u.subject) {
              existing.subject = u.subject.trim();
              cachedGroups.sort((a, b) => a.subject.localeCompare(b.subject, "pt-BR"));
            }
            if (typeof u.announce === "boolean") {
              existing.announce = u.announce;
            }
          }
        } catch (e) {}
      });

      // Comandos pelo próprio celular + rastreamento de clientes que chamam no privado
      sock.ev.on("messages.upsert", async ({ messages, type }) => {
        if (!Array.isArray(messages)) return;
        for (const m of messages) {
          saveMessageToStore(m);
          if (type === "notify" && m.key && !m.key.fromMe && m.message) {
            try {
              groupLeadTracker.recordIncomingPrivateMessage(m, groupMetadataCache);
            } catch {}
            continue;
          }
          if (type !== "notify" || !m.key?.fromMe || !m.message) continue;
          const remoteJid = m.key.remoteJid || "";
          if (remoteJid.endsWith("@g.us") || remoteJid.includes("broadcast")) continue;

          const text =
            m.message.conversation ||
            m.message.extendedTextMessage?.text ||
            m.message.imageMessage?.caption ||
            "";

          if (!text) continue;
          const trimmed = text.trim();

          if (/^#pausar$/i.test(trimmed)) {
            if (campaignState.isRunning) {
              campaignState.isPaused = true;
              await sock.sendMessage(remoteJid, { text: "⏸️ Disparo pausado! Envie *#continuar* para retomar ou *#parar* para cancelar." });
            } else {
              await sock.sendMessage(remoteJid, { text: "ℹ️ Nenhum disparo em andamento no momento." });
            }
            continue;
          }

          if (/^#continuar$/i.test(trimmed)) {
            if (campaignState.isRunning && campaignState.isPaused) {
              campaignState.isPaused = false;
              acknowledgeSafetyPause();
              saveCampaignQueue();
              await sock.sendMessage(remoteJid, { text: "▶️ Disparo retomado com sucesso!" });
            } else {
              await sock.sendMessage(remoteJid, { text: "ℹ️ O disparo não está pausado." });
            }
            continue;
          }

          if (/^#parar$/i.test(trimmed)) {
            if (campaignState.isRunning) {
              campaignState.shouldStop = true;
              await sock.sendMessage(remoteJid, { text: "🛑 Parando disparo nos grupos imediatamente!" });
            } else {
              await sock.sendMessage(remoteJid, { text: "ℹ️ Nenhum disparo em andamento no momento." });
            }
            continue;
          }

          if (/^#disparar\b/i.test(trimmed)) {
            const hiddenSet = new Set(appConfig.hiddenGroups || []);
            const validGroups = (appConfig.selectedGroups || []).filter((id) => !hiddenSet.has(id));

            if (validGroups.length === 0) {
              await sock.sendMessage(remoteJid, {
                text: "⚠️ Nenhum grupo de vendas ativo selecionado! Acesse o Painel Web da VPS para marcar os grupos.",
              });
              continue;
            }

            try {
              await startHumanBroadcast({
                targetGroupIds: validGroups,
                source: "Comando WhatsApp (#disparar)",
              });
              await sock.sendMessage(remoteJid, {
                text: `🚀 *Disparo Humano Mesclado Iniciado!*\n\n📦 *Grupos ativos:* ${validGroups.length}\n🎯 *Modo de rotação:* ${appConfig.rotationMode}\n⏱️ *Intervalo entre envios:* ${appConfig.minDelaySec}s a ${appConfig.maxDelaySec}s\n🔒 *Grupos ocultos:* ${appConfig.hiddenGroups?.length || 0} (blindados contra disparos)\n\n_(Envie *#parar* a qualquer momento para cancelar)_`,
              });
            } catch (err) {
              await sock.sendMessage(remoteJid, { text: `❌ Erro ao iniciar disparo: ${err.message}` });
            }
          }
        }
      });

      sock.ev.on("connection.update", async (update) => {
        if (waSocket !== sock) return; // Ignore events from a replaced socket.
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          try {
            waQrRaw = qr;
            waQrCode = await QRCode.toDataURL(qr, { margin: 2, width: 380 });
            waStatus = "SCAN_QR";
            await QRCode.toFile(path.join(__dirname, "qrcode.png"), qr, { margin: 2, width: 400 });
          } catch (e) {}
        }

        if (connection === "close") {
          const code = lastDisconnect?.error?.output?.statusCode;
          reconnectAttemptCount++;
          const decision = classifyDisconnect(code, lastDisconnect?.error, reconnectAttemptCount);
          waSocket = null;
          waInitPromise = null;
          waStatus = "DISCONNECTED";
          waQrCode = null;
          waQrRaw = null;
          waUser = null;
          waName = null;

          if (reconnectTimer) clearTimeout(reconnectTimer);

          if (decision.isDanger) {
            accountAlert = {
              level: "danger",
              code: decision.code,
              message: decision.reason,
              at: new Date().toISOString(),
            };
            if (campaignState.isRunning) {
              triggerSafetyPause(decision.reason, false);
            }
          }

          if (decision.shouldReconnect) {
            if (code === 405) {
              consecutive405Count++;
            } else {
              consecutive405Count = 0;
            }
            const waitSec = Math.max(1, Math.round(decision.backoffMs / 1000));
            console.log(`⚠️ [WHATSAPP] ${decision.reason} Reconectando em ${waitSec}s (tentativa ${reconnectAttemptCount})...`);
            reconnectTimer = setTimeout(() => {
              reconnectTimer = null;
              initWhatsApp().catch((err) => console.error("Erro na reconexão:", err));
            }, decision.backoffMs);
          } else if (decision.resetSession) {
            consecutive405Count = 0;
            console.log(`⚠️ [WHATSAPP] ${decision.reason} Resetando sessão para novo pareamento...`);
            try { fs.rmSync(SESSION_DIR, { recursive: true, force: true }); } catch (e) {}
            reconnectTimer = setTimeout(() => {
              reconnectTimer = null;
              initWhatsApp().catch((err) => console.error("Erro ao reiniciar após logout:", err));
            }, 4000);
          } else {
            consecutive405Count = 0;
            console.error(`🛑 [WHATSAPP ALERTA] ${decision.reason}`);
          }
        } else if (connection === "open") {
          consecutive405Count = 0;
          reconnectAttemptCount = 0;
          accountAlert = null;
          if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
          }
          waStatus = "CONNECTED";
          waQrCode = null;
          waQrRaw = null;
          waUser = (sock.user?.id || "").split(":")[0];
          waName = sock.user?.name || "Cledson";
          console.log("✅ [WHATSAPP CLEDSON] Conectado:", waUser, waName);
          setTimeout(() => refreshGroups(true).catch(() => {}), 2000);
        }
      });

      return sock;
    } catch (err) {
      console.error("Erro init WhatsApp:", err);
      waStatus = "DISCONNECTED";
      waInitPromise = null;
      throw err;
    }
  })();

  return waInitPromise;
}

initWhatsApp().catch(() => {});

// ─── Express App ─────────────────────────────────────────────────────────────
const app = express();
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

// Helpers para evitar tráfego de megabytes de Base64 a cada segundo no navegador/celular
function getClientAds() {
  return (appAds || []).map((ad) => ({
    ...ad,
    imageBase64: ad.imageBase64
      ? "/ad-image/" + encodeURIComponent(ad.id) + "?v=" + String(ad.imageBase64.length)
      : null,
  }));
}

function mergeIncomingAds(incomingAds) {
  if (!Array.isArray(incomingAds)) return appAds;
  const existingMap = new Map((appAds || []).map((a) => [a.id, a]));
  return incomingAds.map((ad) => {
    const prev = existingMap.get(ad.id);
    let finalImg = ad.imageBase64 || null;
    if (typeof finalImg === "string" && finalImg.startsWith("/ad-image/")) {
      finalImg = prev ? prev.imageBase64 : null;
    }
    return {
      ...ad,
      imageBase64: finalImg,
    };
  });
}

// GET /ad-image/:id — serve a foto do anúncio diretamente em binário com cache HTTP
app.get("/ad-image/:id", (req, res) => {
  const ad = (appAds || []).find((a) => a && a.id === req.params.id);
  if (!ad || !ad.imageBase64) return res.status(404).end();
  const parsed = parseImageData(ad.imageBase64);
  if (!parsed || !parsed.buffer) return res.status(404).end();
  res.setHeader("Content-Type", parsed.mime || "image/jpeg");
  res.setHeader("Cache-Control", "public, max-age=86400");
  res.send(parsed.buffer);
});

// GET /status
app.get("/status", (req, res) => {
  const includeInit = req.query.init === "1";
  const rateStats = sendRateTracker.getStats();
  const payload = {
    status: waStatus,
    user: waUser,
    name: waName,
    hasQr: !!waQrCode,
    qrCodeDataUrl: waQrCode,
    accountAlert,
    safety: {
      ...rateStats,
      maxPerHour: appConfig.maxPerHour,
      maxPerDay: appConfig.maxPerDay,
      batchSize: appConfig.batchSize,
      batchPauseMinSec: appConfig.batchPauseMinSec,
      batchPauseMaxSec: appConfig.batchPauseMaxSec,
      groupCooldownHours: appConfig.groupCooldownHours,
    },
    delivery: deliveryStore.summary(campaignState.id || appConfig.history[0]?.id),
    recovery: deliveryStore.diagnostics(),
    campaign: { ...campaignState, hasPending: !campaignState.isRunning && !!campaignQueue },
  };
  if (includeInit) {
    payload.config = {
      minDelaySec: appConfig.minDelaySec,
      maxDelaySec: appConfig.maxDelaySec,
      batchSize: appConfig.batchSize,
      batchPauseMinSec: appConfig.batchPauseMinSec,
      batchPauseMaxSec: appConfig.batchPauseMaxSec,
      maxPerHour: appConfig.maxPerHour,
      maxPerDay: appConfig.maxPerDay,
      groupCooldownHours: appConfig.groupCooldownHours,
      respectHumanHours: appConfig.respectHumanHours !== false,
      shuffleGroups: appConfig.shuffleGroups,
      simulateTyping: appConfig.simulateTyping,
      rotationMode: appConfig.rotationMode,
    };
    payload.ads = getClientAds();
  }
  res.json(payload);
});

// Auditoria interna (somente TI via chave de API; nunca envia mensagens nem aparece no painel)
app.get("/audit/delivery", (req, res) => {
  const key = req.headers["x-api-key"] || req.query.key;
  if (key !== API_SECRET) return res.status(401).json({ error: "Unauthorized" });
  const groupMap = new Map(cachedGroups.map(g => [g.id, g]));
  const result = deliveryStore.audit({
    campaign: typeof req.query.campaign === "string" && req.query.campaign.trim() ? req.query.campaign.trim() : null,
    limit: req.query.limit,
  });
  res.json({
    protocolNote: "deliveredParticipants confirma que os aparelhos descriptografaram o protobuf (incluindo imagem/legenda); readParticipants confirma abertura do chat. Em grupos de Avisos de Comunidade, o WhatsApp pode suprimir recibos individuais.",
    diagnostics: result.diagnostics,
    stability: {
      evBuffering: !!waSocket?.ev?.isBuffering?.(),
      ...(activeSocketGuard?.stats || {}),
    },
    items: result.items.map(item => {
      const g = groupMap.get(item.jid);
      return {
        ...item,
        groupName: g?.subject || null,
        groupSize: g?.size || null,
      };
    }),
  });
});

// GET /test-fetch-meta
app.get("/test-fetch-meta", async (req, res) => {
  if (!waSocket || waStatus !== "CONNECTED") return res.status(503).json({ error: "WA offline" });
  try {
    const all = await waSocket.groupFetchAllParticipating();
    const withoutSubj = Object.values(all || {}).filter(g => !g.subject);
    const results = [];
    for (const g of withoutSubj.slice(0, 5)) {
      try {
        const meta = await waSocket.groupMetadata(g.id);
        results.push({ id: g.id, fetchedSubject: meta.subject, size: meta.size || meta.participants?.length });
      } catch (e) {
        results.push({ id: g.id, error: e.message });
      }
    }
    res.json({ totalWithoutSubj: withoutSubj.length, sampleResolved: results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /groups
app.get("/groups", async (req, res) => {
  const force = req.query.refresh === "1";
  if (force || cachedGroups.length === 0) {
    await refreshGroups(force);
  }
  res.json({
    groups: cachedGroups,
    selectedGroups: appConfig.selectedGroups || [],
    hiddenGroups: appConfig.hiddenGroups || [],
  });
});

// GET /leads/ranking — ranking de grupos por número de pessoas que chamaram no privado
app.get("/leads/ranking", async (req, res) => {
  if (cachedGroups.length === 0 && waStatus === "CONNECTED") {
    await refreshGroups(false).catch(() => {});
  }
  const sort = req.query.sort === "most" ? "most" : "least";
  const ranking = groupLeadTracker.getRanking({
    groups: cachedGroups,
    hiddenIds: appConfig.hiddenGroups || [],
    sort,
  });
  res.json({ success: true, sort, ...ranking });
});

// POST /groups/leave
app.post("/groups/leave", async (req, res) => {
  const { groupIds } = req.body;
  if (!Array.isArray(groupIds) || groupIds.length === 0) {
    return res.status(400).json({ success: false, error: "groupIds deve ser uma lista" });
  }
  if (!waSocket || waStatus !== "CONNECTED") {
    return res.status(503).json({ success: false, error: "WhatsApp não conectado" });
  }

  if (groupIds.some(id => typeof id !== "string" || !/^[0-9]+(?:-[0-9]+)?@g\.us$/.test(id))) {
    return res.status(400).json({ success: false, error: "Identificador de grupo inválido" });
  }
  const socket = waSocket;
  const results = [];
  for (const jid of new Set(groupIds)) {
    const name = cachedGroups.find(g => g.id === jid)?.subject || jid;
    let error = null;
    try {
      await socket.groupLeave(jid);
    } catch (err) {
      error = err.message || "Falha ao solicitar saída";
    }
    results.push({ jid, name, leftOk: false, deletedOk: false, error });
    await delay(1000);
  }

  let participating;
  try {
    participating = await socket.groupFetchAllParticipating();
  } catch {
    // A consulta pode falhar mesmo quando o pedido de saída foi recebido.
  }
  const verified = participating && typeof participating === "object" &&
    !Array.isArray(participating) && socket === waSocket && waStatus === "CONNECTED";
  for (const result of results) {
    if (!verified) {
      result.status = "unconfirmed";
      result.error ||= "Não foi possível confirmar a participação no WhatsApp";
    } else if (Object.hasOwn(participating, result.jid)) {
      result.status = "still_member";
      result.error ||= "O WhatsApp ainda lista a conta neste grupo";
    } else {
      result.status = "no_longer_member";
      result.leftOk = true;
      result.error = null;
    }
  }

  const absent = new Set(results.filter(r => r.leftOk).map(r => r.jid));
  if (absent.size) {
    cachedGroups = cachedGroups.filter(g => !absent.has(g.id));
    appConfig.selectedGroups = (appConfig.selectedGroups || []).filter(id => !absent.has(id));
    appConfig.hiddenGroups = (appConfig.hiddenGroups || []).filter(id => !absent.has(id));
    saveConfig();
  }
  res.json({ success: results.every(r => r.leftOk), results, remainingGroups: cachedGroups.length });
});

function applyIncomingConfig(body = {}) {
  const {
    selectedGroups,
    hiddenGroups,
    minDelaySec,
    maxDelaySec,
    batchSize,
    batchPauseMinSec,
    batchPauseMaxSec,
    maxPerHour,
    maxPerDay,
    groupCooldownHours,
    shuffleGroups,
    simulateTyping,
    rotationMode,
  } = body;

  if (Array.isArray(hiddenGroups)) {
    appConfig.hiddenGroups = hiddenGroups;
  }
  if (Array.isArray(selectedGroups)) {
    const hiddenSet = new Set(appConfig.hiddenGroups || []);
    appConfig.selectedGroups = selectedGroups.filter((id) => !hiddenSet.has(id));
  }
  const mergedSafety = sanitizeSafetyConfig({
    minDelaySec: minDelaySec !== undefined ? minDelaySec : appConfig.minDelaySec,
    maxDelaySec: maxDelaySec !== undefined ? maxDelaySec : appConfig.maxDelaySec,
    batchSize: batchSize !== undefined ? batchSize : appConfig.batchSize,
    batchPauseMinSec: batchPauseMinSec !== undefined ? batchPauseMinSec : appConfig.batchPauseMinSec,
    batchPauseMaxSec: batchPauseMaxSec !== undefined ? batchPauseMaxSec : appConfig.batchPauseMaxSec,
    maxPerHour: maxPerHour !== undefined ? maxPerHour : appConfig.maxPerHour,
    maxPerDay: maxPerDay !== undefined ? maxPerDay : appConfig.maxPerDay,
    groupCooldownHours: groupCooldownHours !== undefined ? groupCooldownHours : appConfig.groupCooldownHours,
  });
  Object.assign(appConfig, mergedSafety);
  if (typeof body.respectHumanHours === "boolean") appConfig.respectHumanHours = body.respectHumanHours;
  if (typeof shuffleGroups === "boolean") appConfig.shuffleGroups = shuffleGroups;
  if (typeof simulateTyping === "boolean") appConfig.simulateTyping = simulateTyping;
  if (rotationMode === "round_robin" || rotationMode === "random") appConfig.rotationMode = rotationMode;
}

// POST /config
app.post("/config", (req, res) => {
  applyIncomingConfig(req.body || {});
  saveConfig();
  res.json({ success: true, config: appConfig });
});

// POST /ads — salva os anúncios (fotos e legendas)
app.post("/ads", (req, res) => {
  const { ads } = req.body;
  if (Array.isArray(ads)) {
    appAds = mergeIncomingAds(ads);
    saveAds();
    return res.json({ success: true, ads: getClientAds() });
  }
  res.status(400).json({ success: false, error: "ads deve ser um array" });
});

// POST /broadcast — dispara a rotação mesclada nos grupos
app.post("/broadcast", async (req, res) => {
  try {
    const { ads } = req.body || {};

    if (Array.isArray(ads)) {
      appAds = mergeIncomingAds(ads);
      saveAds();
    }
    applyIncomingConfig(req.body || {});
    saveConfig();

    const state = await startHumanBroadcast({
      targetGroupIds: appConfig.selectedGroups,
      source: "Painel Web",
    });

    res.json({ success: true, campaign: state });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// POST /broadcast/resume-pending — retomada manual explícita de uma fila interrompida
app.post("/broadcast/resume-pending", async (req, res) => {
  try {
    if (campaignState.isRunning) {
      return res.status(400).json({ success: false, error: "Já existe um disparo em andamento." });
    }
    const q = loadPendingCampaignQueue();
    if (!q) {
      return res.status(404).json({ success: false, error: "Nenhuma fila pendente encontrada." });
    }
    const state = await startHumanBroadcast({
      targetGroupIds: q.orderedIds,
      source: q.source || "Retomada Manual",
      resume: { ...q, isPaused: false, safetyReason: null },
    });
    res.json({ success: true, campaign: state });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// POST /broadcast/pause — pausa ou retoma o disparo
app.post("/broadcast/pause", (req, res) => {
  if (!campaignState.isRunning) {
    return res.json({ success: false, message: "Nenhum disparo em andamento." });
  }
  campaignState.isPaused = !campaignState.isPaused;
  if (!campaignState.isPaused) acknowledgeSafetyPause();
  saveCampaignQueue();
  const statusMsg = campaignState.isPaused ? "Disparo pausado." : "Disparo retomado.";
  addCampaignLog("Sistema", "INFO", statusMsg);
  res.json({ success: true, isPaused: campaignState.isPaused, message: statusMsg });
});

// POST /broadcast/stop
app.post("/broadcast/stop", (req, res) => {
  if (campaignState.isRunning) {
    campaignState.shouldStop = true;
    return res.json({ success: true, message: "Parando disparo..." });
  }
  // Parar também cancela qualquer disparo salvo aguardando retomada
  if (loadPendingCampaignQueue()) {
    clearCampaignQueue();
    campaignState.statusText = "Disparo pendente cancelado.";
    return res.json({ success: true, message: "Disparo pendente cancelado." });
  }
  res.json({ success: true, message: "Nenhum disparo rodando." });
});

// POST /reset
app.post("/reset", async (req, res) => {
  accountAlert = null;
  reconnectAttemptCount = 0;
  await initWhatsApp(true).catch(() => {});
  res.json({ success: true, message: "Sessão reiniciada." });
});

// GET /qr.png
app.get("/qr.png", async (req, res) => {
  if (!waQrRaw) return res.status(404).send("QR não disponível");
  try {
    const buf = await QRCode.toBuffer(waQrRaw, { margin: 2, width: 400 });
    res.setHeader("Content-Type", "image/png");
    res.send(buf);
  } catch (err) {
    res.status(500).send("Erro ao gerar PNG");
  }
});

// GET / e /qr — Painel com Sistema Multi-Anúncios Mesclados Anti-Ban
app.get(["/", "/qr"], async (req, res) => {
  if (!waQrCode && waStatus !== "CONNECTED") initWhatsApp().catch(() => {});

  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.send(`<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="format-detection" content="telephone=no" />
  <title>iSend — Console de Disparos</title>
  <style>
    :root {
      --bg: #000000;
      --surface: #111113;
      --surface-elevated: #18181b;
      --surface-hover: #1f1f23;
      --glass: rgba(18, 18, 20, 0.72);
      --border: rgba(255, 255, 255, 0.08);
      --border-strong: rgba(255, 255, 255, 0.14);
      --text: #f5f5f7;
      --text-secondary: #a1a1a6;
      --text-tertiary: #6e6e73;
      --accent: #f5f5f7;
      --accent-ink: #000000;
      --blue: #0a84ff;
      --green: #30d158;
      --amber: #ff9f0a;
      --red: #ff453a;
      --radius-lg: 20px;
      --radius-md: 14px;
      --radius-sm: 10px;
      --radius-pill: 999px;
      --shadow-card: 0 24px 48px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.05);
    }

    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
      -webkit-tap-highlight-color: transparent;
    }

    html {
      -webkit-text-size-adjust: 100%;
      text-size-adjust: 100%;
      color-scheme: dark;
    }

    body {
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "Helvetica Neue", Helvetica, Arial, sans-serif;
      background-color: var(--bg);
      background-image: radial-gradient(ellipse 80% 50% at 50% -15%, rgba(255, 255, 255, 0.065), transparent 65%);
      background-attachment: fixed;
      color: var(--text);
      min-height: 100vh;
      line-height: 1.47;
      letter-spacing: -0.008em;
      -webkit-font-smoothing: antialiased;
      -moz-osx-font-smoothing: grayscale;
      padding: 20px 24px 48px;
    }

    .container {
      max-width: 1240px;
      margin: 0 auto;
      width: 100%;
    }

    /* Translucent Apple Top Bar */
    header {
      position: sticky;
      top: 16px;
      z-index: 40;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      background: var(--glass);
      backdrop-filter: blur(24px) saturate(180%);
      -webkit-backdrop-filter: blur(24px) saturate(180%);
      border: 1px solid var(--border);
      box-shadow: 0 12px 36px rgba(0, 0, 0, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.06);
      padding: 14px 20px;
      border-radius: var(--radius-lg);
      margin-bottom: 24px;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 14px;
      min-width: 0;
    }

    .brand-mark {
      width: 40px;
      height: 40px;
      border-radius: 12px;
      background: linear-gradient(180deg, rgba(255, 255, 255, 0.12), rgba(255, 255, 255, 0.04));
      border: 1px solid var(--border-strong);
      display: flex;
      align-items: center;
      justify-content: center;
      color: var(--text);
      flex-shrink: 0;
    }

    .brand h1 {
      font-size: 17px;
      font-weight: 600;
      letter-spacing: -0.022em;
      color: var(--text);
      line-height: 1.2;
    }

    .brand p {
      font-size: 12.5px;
      color: var(--text-secondary);
      margin-top: 2px;
      letter-spacing: -0.005em;
    }

    .header-right {
      display: flex;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
    }

    /* Apple Segmented Control */
    .segmented-nav {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid var(--border);
      padding: 3px;
      border-radius: 12px;
    }

    .nav-tab {
      background: transparent;
      color: var(--text-secondary);
      border: none;
      padding: 7px 14px;
      border-radius: 9px;
      font-family: inherit;
      font-size: 13px;
      font-weight: 500;
      letter-spacing: -0.01em;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: background 180ms ease, color 180ms ease, transform 100ms ease-out;
    }

    .nav-tab:hover {
      color: var(--text);
    }

    .nav-tab:active {
      transform: scale(0.97);
    }

    .nav-tab.active {
      background: rgba(255, 255, 255, 0.12);
      color: var(--text);
      box-shadow: 0 1px 4px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.08);
    }

    .nav-count {
      font-size: 11px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      padding: 1px 7px;
      border-radius: var(--radius-pill);
      background: rgba(255, 255, 255, 0.1);
      color: var(--text);
    }

    .header-status-box {
      display: flex;
      align-items: center;
      gap: 10px;
    }

    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 7px 14px;
      border-radius: var(--radius-pill);
      font-size: 12.5px;
      font-weight: 500;
      font-variant-numeric: tabular-nums;
      border: 1px solid var(--border);
      background: rgba(255, 255, 255, 0.04);
      color: var(--text-secondary);
    }

    .status-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--amber);
      flex-shrink: 0;
    }

    .status-pill.connected {
      color: var(--text);
      border-color: rgba(48, 209, 88, 0.28);
      background: rgba(48, 209, 88, 0.08);
    }

    .status-pill.connected .status-dot {
      background: var(--green);
      box-shadow: 0 0 10px rgba(48, 209, 88, 0.7);
    }

    /* Buttons */
    .btn {
      appearance: none;
      font-family: inherit;
      font-size: 13px;
      font-weight: 500;
      letter-spacing: -0.01em;
      color: var(--text);
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid var(--border);
      padding: 8px 14px;
      border-radius: var(--radius-sm);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      transition: background 160ms ease, border-color 160ms ease, transform 100ms ease-out, opacity 160ms ease;
    }

    .btn:hover:not(:disabled) {
      background: rgba(255, 255, 255, 0.11);
      border-color: var(--border-strong);
    }

    .btn:active:not(:disabled) {
      transform: scale(0.97);
    }

    .btn:disabled {
      opacity: 0.42;
      cursor: not-allowed;
    }

    .btn-primary {
      appearance: none;
      width: 100%;
      font-family: inherit;
      font-size: 14.5px;
      font-weight: 600;
      letter-spacing: -0.014em;
      color: var(--accent-ink);
      background: var(--accent);
      border: none;
      padding: 13px 20px;
      border-radius: var(--radius-md);
      cursor: pointer;
      box-shadow: 0 8px 24px rgba(255, 255, 255, 0.12);
      transition: opacity 160ms ease, transform 100ms ease-out, box-shadow 160ms ease;
    }

    .btn-primary:hover:not(:disabled) {
      opacity: 0.92;
      box-shadow: 0 10px 28px rgba(255, 255, 255, 0.18);
    }

    .btn-primary:active:not(:disabled) {
      transform: scale(0.985);
    }

    .btn-primary:disabled {
      opacity: 0.35;
      cursor: not-allowed;
      box-shadow: none;
    }

    .btn-solid-light {
      background: var(--text);
      color: #000000;
      border-color: transparent;
      font-weight: 600;
    }

    .btn-solid-light:hover:not(:disabled) {
      background: #ffffff;
    }

    .btn-amber {
      background: rgba(255, 159, 10, 0.16);
      color: #ffd479;
      border-color: rgba(255, 159, 10, 0.35);
      font-weight: 600;
    }

    .btn-amber:hover:not(:disabled) {
      background: rgba(255, 159, 10, 0.24);
    }

    .btn-danger {
      background: rgba(255, 69, 58, 0.14);
      color: #ff8a82;
      border-color: rgba(255, 69, 58, 0.3);
      font-weight: 600;
    }

    .btn-danger:hover:not(:disabled) {
      background: rgba(255, 69, 58, 0.22);
    }

    .btn-green {
      background: rgba(48, 209, 88, 0.16);
      color: #7ee89a;
      border-color: rgba(48, 209, 88, 0.34);
      font-weight: 600;
    }

    /* Alert Banners */
    .alert-banner {
      display: none;
      background: rgba(255, 69, 58, 0.1);
      border: 1px solid rgba(255, 69, 58, 0.3);
      color: #ffb4ae;
      border-radius: var(--radius-md);
      padding: 12px 16px;
      margin-bottom: 18px;
      font-size: 13px;
      line-height: 1.45;
    }

    .alert-banner.warn {
      background: rgba(255, 159, 10, 0.1);
      border-color: rgba(255, 159, 10, 0.28);
      color: #ffd88a;
    }

    .alert-banner.info {
      background: rgba(10, 132, 255, 0.1);
      border-color: rgba(10, 132, 255, 0.28);
      color: #a6d1ff;
    }

    /* QR Screen */
    .qr-screen {
      max-width: 420px;
      margin: 56px auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 24px;
      padding: 36px 28px;
      text-align: center;
      box-shadow: var(--shadow-card);
    }

    .qr-screen h2 {
      font-size: 20px;
      font-weight: 600;
      letter-spacing: -0.025em;
      margin-bottom: 6px;
    }

    .qr-screen p {
      font-size: 13.5px;
      color: var(--text-secondary);
      margin-bottom: 22px;
    }

    .qr-wrapper {
      background: #ffffff;
      padding: 18px;
      border-radius: 18px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 264px;
      min-height: 264px;
      margin-bottom: 22px;
      box-shadow: 0 16px 32px rgba(0, 0, 0, 0.4);
    }

    .qr-wrapper img {
      width: 236px;
      height: 236px;
      display: block;
    }

    .spinner {
      width: 32px;
      height: 32px;
      border: 2.5px solid rgba(0, 0, 0, 0.12);
      border-top-color: #111113;
      border-radius: 50%;
      animation: spin 0.85s linear infinite;
    }

    @keyframes spin { to { transform: rotate(360deg); } }

    /* Focus Ring & Custom macOS Scrollbars */
    :focus-visible {
      outline: none;
      box-shadow: 0 0 0 3px rgba(10, 132, 255, 0.45);
    }

    ::-webkit-scrollbar { width: 6px; height: 6px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.14); border-radius: 999px; }
    ::-webkit-scrollbar-thumb:hover { background: rgba(255, 255, 255, 0.24); }

    /* Clean single-row compact controls & hover-only row actions */
    .compact-config-grid {
      display: grid;
      grid-template-columns: 1.4fr 0.8fr 0.8fr;
      gap: 12px;
      margin-bottom: 16px;
    }

    @media (max-width: 640px) {
      .compact-config-grid { grid-template-columns: 1fr; }
    }

    .divider {
      height: 1px;
      background: var(--border);
      margin: 20px 0;
    }

    .group-item .btn-ghost-sm {
      opacity: 0.35;
      transition: opacity 150ms ease, background 150ms ease, color 150ms ease;
    }

    .group-item:hover .btn-ghost-sm,
    .group-item:focus-within .btn-ghost-sm {
      opacity: 1;
    }

    details.logs-disclosure {
      margin-top: 12px;
    }

    details.logs-disclosure summary {
      font-size: 12px;
      font-weight: 500;
      color: var(--text-tertiary);
      cursor: pointer;
      user-select: none;
      list-style: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }

    details.logs-disclosure summary:hover {
      color: var(--text-secondary);
    }

    /* Native iOS-style Switch */
    .ios-switch {
      position: relative;
      display: inline-flex;
      align-items: center;
      gap: 10px;
      cursor: pointer;
      user-select: none;
      font-size: 13px;
      color: var(--text-secondary);
    }

    .ios-switch input[type="checkbox"] {
      appearance: none;
      -webkit-appearance: none;
      width: 38px;
      height: 22px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.14);
      border: 1px solid var(--border);
      position: relative;
      transition: background 180ms ease, border-color 180ms ease;
      flex-shrink: 0;
    }

    .ios-switch input::after {
      content: "";
      position: absolute;
      top: 2px;
      left: 2px;
      width: 16px;
      height: 16px;
      border-radius: 50%;
      background: #ffffff;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.4);
      transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1);
    }

    .ios-switch input:checked {
      background: var(--green);
      border-color: transparent;
    }

    .ios-switch input:checked::after {
      transform: translateX(16px);
    }

    /* Main Grid */
    .grid {
      display: grid;
      grid-template-columns: minmax(0, 1.1fr) minmax(0, 0.9fr);
      gap: 20px;
      width: 100%;
    }

    @media (max-width: 980px) {
      .grid {
        grid-template-columns: minmax(0, 1fr);
      }
    }

    /* Panels */
    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-lg);
      padding: 24px;
      min-width: 0;
      box-shadow: var(--shadow-card);
    }

    .panel-title {
      font-size: 16px;
      font-weight: 600;
      letter-spacing: -0.02em;
      color: var(--text);
      margin-bottom: 6px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px;
    }

    .panel-sub {
      font-size: 13px;
      color: var(--text-secondary);
      margin-bottom: 18px;
      line-height: 1.48;
    }

    .link-action {
      font-size: 12.5px;
      font-weight: 500;
      color: var(--blue);
      text-decoration: none;
      cursor: pointer;
    }

    .link-action:hover {
      text-decoration: underline;
    }

    /* Ad Tabs */
    .tabs-bar {
      display: flex;
      gap: 6px;
      margin-bottom: 14px;
      flex-wrap: wrap;
      align-items: center;
    }

    .tab-btn {
      font-family: inherit;
      font-size: 12.5px;
      font-weight: 500;
      color: var(--text-secondary);
      background: rgba(255, 255, 255, 0.04);
      border: 1px solid var(--border);
      padding: 6px 12px;
      border-radius: var(--radius-pill);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      transition: all 150ms ease;
    }

    .tab-btn:hover {
      color: var(--text);
      background: rgba(255, 255, 255, 0.08);
    }

    .tab-btn.active {
      background: var(--text);
      color: #000000;
      border-color: transparent;
      font-weight: 600;
    }

    .tab-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--text-tertiary);
    }

    .tab-btn.has-content .tab-dot {
      background: var(--green);
    }

    .tab-btn.active .tab-dot {
      background: #000000;
    }

    /* Cards & Inputs */
    .ad-card {
      background: var(--surface-elevated);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      padding: 18px;
      margin-bottom: 16px;
    }

    .ad-card-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 14px;
      flex-wrap: wrap;
    }

    input[type="text"],
    input[type="number"],
    select,
    textarea {
      width: 100%;
      font-family: inherit;
      font-size: 13.5px;
      color: var(--text);
      background: rgba(0, 0, 0, 0.38);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 10px 12px;
      outline: none;
      transition: border-color 150ms ease, background 150ms ease;
    }

    input[type="text"]:focus,
    input[type="number"]:focus,
    select:focus,
    textarea:focus {
      border-color: rgba(255, 255, 255, 0.32);
      background: rgba(0, 0, 0, 0.55);
    }

    .ad-name-input {
      flex: 1;
      min-width: 180px;
      font-weight: 600;
    }

    textarea {
      min-height: 120px;
      resize: vertical;
      line-height: 1.5;
    }

    .field-label {
      display: block;
      font-size: 11.5px;
      font-weight: 500;
      color: var(--text-secondary);
      margin-bottom: 6px;
      letter-spacing: 0.01em;
    }

    .ad-toggle-label,
    .checkbox-row label,
    .select-tag {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 13px;
      color: var(--text-secondary);
      cursor: pointer;
      user-select: none;
    }

    input[type="checkbox"] {
      width: 16px;
      height: 16px;
      accent-color: var(--blue);
      cursor: pointer;
    }

    /* Upload Zone */
    .upload-zone {
      border: 1px dashed var(--border-strong);
      border-radius: var(--radius-md);
      background: rgba(255, 255, 255, 0.02);
      padding: 20px 16px;
      text-align: center;
      cursor: pointer;
      margin-bottom: 14px;
      transition: border-color 160ms ease, background 160ms ease;
    }

    .upload-zone:hover {
      border-color: rgba(255, 255, 255, 0.28);
      background: rgba(255, 255, 255, 0.04);
    }

    .upload-zone input[type="file"] {
      display: none;
    }

    .preview-container img {
      max-width: 100%;
      max-height: 200px;
      border-radius: var(--radius-sm);
      object-fit: contain;
      display: block;
      margin: 0 auto 10px;
    }

    /* Mode & Safety Boxes */
    .section-card {
      background: var(--surface-elevated);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      padding: 16px;
      margin-bottom: 14px;
    }

    .safety-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px;
      margin-bottom: 12px;
    }

    .safety-header strong {
      font-size: 13.5px;
      font-weight: 600;
      letter-spacing: -0.012em;
    }

    .safety-meters {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
    }

    .safety-pill {
      font-size: 11.5px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      padding: 4px 10px;
      border-radius: var(--radius-pill);
      background: rgba(255, 255, 255, 0.05);
      color: var(--text-secondary);
      border: 1px solid var(--border);
    }

    .safety-pill.warn {
      background: rgba(255, 159, 10, 0.14);
      color: #ffd479;
      border-color: rgba(255, 159, 10, 0.3);
    }

    .safety-pill.danger {
      background: rgba(255, 69, 58, 0.14);
      color: #ff9a93;
      border-color: rgba(255, 69, 58, 0.3);
    }

    .settings-row {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
    }

    .settings-row + .settings-row {
      margin-top: 10px;
    }

    .checkbox-row {
      display: flex;
      flex-wrap: wrap;
      gap: 16px;
      margin: 14px 0 18px;
    }

    /* Groups List */
    .group-subtabs-bar {
      display: inline-flex;
      gap: 2px;
      background: rgba(255, 255, 255, 0.04);
      border: 1px solid var(--border);
      padding: 3px;
      border-radius: 11px;
      margin-bottom: 12px;
    }

    .group-toolbar {
      display: flex;
      gap: 8px;
      margin-bottom: 12px;
      flex-wrap: wrap;
      align-items: center;
    }

    .group-search {
      flex: 1;
      min-width: 180px;
    }

    .toolbar-btn-group {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
    }

    .groups-list {
      max-height: 360px;
      overflow-y: auto;
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      background: rgba(0, 0, 0, 0.28);
      margin-bottom: 16px;
    }

    .group-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 11px 14px;
      border-bottom: 1px solid var(--border);
      cursor: pointer;
      transition: background 140ms ease;
    }

    .group-item:last-child {
      border-bottom: none;
    }

    .group-item:hover {
      background: rgba(255, 255, 255, 0.04);
    }

    .group-item.selected {
      background: rgba(10, 132, 255, 0.1);
    }

    .group-left {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
      flex: 1;
    }

    .group-name {
      font-size: 13.5px;
      font-weight: 500;
      color: var(--text);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .group-right {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-shrink: 0;
    }

    .group-meta {
      font-size: 12px;
      color: var(--text-secondary);
      font-variant-numeric: tabular-nums;
    }

    .btn-ghost-sm {
      font-family: inherit;
      font-size: 11.5px;
      font-weight: 500;
      padding: 4px 10px;
      border-radius: 7px;
      border: 1px solid var(--border);
      background: transparent;
      color: var(--text-secondary);
      cursor: pointer;
      transition: all 140ms ease;
    }

    .btn-ghost-sm:hover {
      color: var(--text);
      background: rgba(255, 255, 255, 0.08);
      border-color: var(--border-strong);
    }

    /* Progress & Logs */
    .progress-card {
      background: var(--surface-elevated);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      padding: 16px;
    }

    .progress-bar-bg {
      height: 6px;
      background: rgba(255, 255, 255, 0.08);
      border-radius: var(--radius-pill);
      overflow: hidden;
      margin: 12px 0;
    }

    .progress-bar-fill {
      height: 100%;
      width: 0%;
      background: var(--green);
      border-radius: var(--radius-pill);
      transition: width 260ms ease;
    }

    .logs-box {
      margin-top: 12px;
      max-height: 170px;
      overflow-y: auto;
      background: rgba(0, 0, 0, 0.42);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 10px 12px;
      font-family: "SF Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11.5px;
      line-height: 1.55;
      color: var(--text-secondary);
    }

    .log-entry {
      padding: 3px 0;
      border-bottom: 1px solid rgba(255, 255, 255, 0.04);
    }

    .log-entry:last-child { border-bottom: none; }
    .log-entry.WARN { color: #ffd479; }
    .log-entry.ERROR { color: #ff9a93; }
    .log-entry.DONE { color: #7ee89a; }

    /* Gallery Grid */
    .gallery-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
      gap: 16px;
    }

    .gallery-card {
      background: var(--surface-elevated);
      border: 1px solid var(--border);
      border-radius: var(--radius-md);
      padding: 14px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 12px;
      transition: border-color 160ms ease;
    }

    .gallery-card.selected-for-campaign {
      border-color: rgba(48, 209, 88, 0.42);
    }

    .gallery-thumb {
      width: 100%;
      height: 150px;
      object-fit: cover;
      border-radius: var(--radius-sm);
      margin-bottom: 10px;
    }

    .gallery-thumb-placeholder {
      width: 100%;
      height: 110px;
      border-radius: var(--radius-sm);
      background: rgba(255, 255, 255, 0.03);
      border: 1px dashed var(--border);
      display: flex;
      align-items: center;
      justify-content: center;
      color: var(--text-tertiary);
      font-size: 12.5px;
      margin-bottom: 10px;
    }

    .gallery-card-title {
      font-size: 14px;
      font-weight: 600;
      color: var(--text);
      margin-bottom: 4px;
    }

    .gallery-card-caption {
      font-size: 12.5px;
      color: var(--text-secondary);
      display: -webkit-box;
      -webkit-line-clamp: 3;
      -webkit-box-orient: vertical;
      overflow: hidden;
      white-space: pre-wrap;
    }

    .gallery-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      padding-top: 10px;
      border-top: 1px solid var(--border);
    }

    /* Modal */
    .modal-overlay {
      position: fixed;
      inset: 0;
      z-index: 100;
      background: rgba(0, 0, 0, 0.72);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }

    .modal-card {
      width: 100%;
      max-width: 560px;
      max-height: 90vh;
      overflow-y: auto;
      background: #141416;
      border: 1px solid var(--border-strong);
      border-radius: 22px;
      padding: 24px;
      box-shadow: 0 32px 72px rgba(0, 0, 0, 0.65);
    }

    .modal-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 18px;
    }

    .modal-title {
      font-size: 17px;
      font-weight: 600;
      letter-spacing: -0.02em;
    }

    .close-modal-btn {
      width: 30px;
      height: 30px;
      border-radius: 50%;
      border: 1px solid var(--border);
      background: rgba(255, 255, 255, 0.06);
      color: var(--text-secondary);
      cursor: pointer;
      font-size: 14px;
    }

    .close-modal-btn:hover {
      color: var(--text);
      background: rgba(255, 255, 255, 0.12);
    }

    @media (max-width: 680px) {
      body { padding: 12px 14px 36px; }
      header { position: static; padding: 14px; }
      .panel { padding: 18px; }
      .settings-row { grid-template-columns: 1fr; }
    }

    @media (prefers-reduced-motion: reduce) {
      * { transition: none !important; animation: none !important; }
    }

    @media (prefers-reduced-transparency: reduce) {
      header, .modal-overlay { backdrop-filter: none; background: #111113; }
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>
          </svg>
        </div>
        <div>
          <h1>iSend</h1>
          <p id="accountSubtitle">Sincronizando com o servidor</p>
        </div>
      </div>

      <div class="header-right">
        <nav id="mainNav" class="segmented-nav" aria-label="Navegação principal">
          <button class="nav-tab active" id="tabNavDisparo" onclick="switchMainView('disparo')">Disparador</button>
          <button class="nav-tab" id="tabNavGaleria" onclick="switchMainView('galeria')">
            Banco de Anúncios <span id="galleryBadge" class="nav-count">0</span>
          </button>
          <button class="nav-tab" id="tabNavRetorno" onclick="switchMainView('retorno')">Retorno por Grupo</button>
        </nav>

        <div class="header-status-box">
          <div id="statusPill" class="status-pill"><span class="status-dot"></span><span id="statusPillText">Conectando</span></div>
          <button class="btn" onclick="resetSession()">Trocar Número</button>
        </div>
      </div>
    </header>

    <div id="previewModeBanner" class="alert-banner info">
      Modo de visualização local ativo. Nenhuma mensagem real será enviada nesta prévia.
    </div>
    <div id="accountAlertBanner" class="alert-banner"></div>

    <div id="qrSection" class="qr-screen" style="display:none;">
      <h2>Conectar WhatsApp</h2>
      <p>Abra o WhatsApp no celular, acesse Dispositivos Conectados e aponte a câmera.</p>
      <div class="qr-wrapper" id="qrBox"><div class="spinner"></div></div>
      <div>
        <button class="btn" onclick="resetSession()">Gerar Novo QR Code</button>
      </div>
    </div>

    <div id="appSection" class="grid" style="display:none;">
      <!-- Coluna Esquerda: Campanha -->
      <div class="panel">
        <div class="panel-title">
          <span>Campanha</span>
          <a class="link-action" onclick="switchMainView('galeria')">Banco de Anúncios</a>
        </div>

        <div class="tabs-bar" id="tabsBar" style="margin-top:12px;"></div>

        <div id="adEditorCard" style="margin-bottom:16px;">
          <div id="adEditorContent">
            <div class="ad-card-header">
              <input type="text" id="adNameInput" class="ad-name-input" placeholder="Nome do anúncio" oninput="onAdFieldChange(false)" />
              <label class="ad-toggle-label">
                <input type="checkbox" id="adEnabledCheck" onchange="onAdFieldChange(true)" checked />
                Ativo
              </label>
            </div>

            <div class="upload-zone" id="uploadZone" style="padding:14px 16px;" onclick="document.getElementById('fileInput').click()">
              <input type="file" id="fileInput" accept="image/*" onchange="handleFileSelect(event)" />
              <div id="uploadPlaceholder">
                <div style="font-size:13px;font-weight:500;color:var(--text-secondary);">Adicionar imagem ou colar (Ctrl+V)</div>
              </div>
              <div id="uploadPreview" class="preview-container" style="display:none;">
                <img id="previewImg" src="" alt="Prévia do anúncio" style="max-height:150px;" />
                <button type="button" class="btn btn-danger" style="padding:5px 10px;font-size:12px;" onclick="removeImage(event)">Remover imagem</button>
              </div>
            </div>

            <textarea id="captionInput" placeholder="Texto do anúncio..." style="min-height:110px;" oninput="onAdFieldChange(false)"></textarea>
          </div>

          <div id="adEditorEmpty" style="display:none;padding:28px 16px;text-align:center;">
            <div style="font-size:14.5px;font-weight:600;color:var(--text);margin-bottom:6px;">Nenhum anúncio ativo</div>
            <p style="font-size:13px;color:var(--text-secondary);margin-bottom:14px;">Ative pelo menos um produto no Banco de Anúncios.</p>
            <button class="btn btn-solid-light" onclick="switchMainView('galeria')">Abrir Banco</button>
          </div>
        </div>

        <div class="divider"></div>

        <div class="compact-config-grid">
          <div>
            <span class="field-label">Rotação</span>
            <select id="rotationModeSelect" onchange="saveAllSettings()">
              <option value="round_robin">Em ordem</option>
              <option value="random">Aleatório</option>
            </select>
          </div>
          <div>
            <span class="field-label">Mínimo (s)</span>
            <input type="number" id="minDelayInput" value="25" min="15" max="600" onchange="saveAllSettings()" />
          </div>
          <div>
            <span class="field-label">Máximo (s)</span>
            <input type="number" id="maxDelayInput" value="55" min="15" max="900" onchange="saveAllSettings()" />
          </div>
        </div>

        <div id="adVarietyWarning" class="alert-banner warn" style="margin-bottom:12px;"></div>

        <div class="checkbox-row" style="margin:12px 0 20px;">
          <label class="ios-switch">
            <input type="checkbox" id="typingCheck" checked onchange="saveAllSettings()" />
            <span>Digitação intercalada</span>
          </label>
          <label class="ios-switch">
            <input type="checkbox" id="shuffleCheck" checked onchange="saveAllSettings()" />
            <span>Embaralhar grupos</span>
          </label>
        </div>

        <div style="display:flex;flex-direction:column;gap:10px;">
          <button id="startBtn" class="btn-primary" onclick="startBroadcast()">
            Iniciar Disparo (<span id="btnGroupCount">0</span> grupos)
          </button>
          <div style="display:flex;gap:10px;">
            <button id="resumePendingBtn" class="btn btn-green" style="display:none;flex:1;padding:11px;" onclick="resumePendingBroadcast()">
              Retomar Fila
            </button>
            <button id="pauseBtn" class="btn btn-amber" style="display:none;flex:1;padding:11px;" onclick="togglePauseBroadcast()">
              Pausar
            </button>
            <button id="stopBtn" class="btn btn-danger" style="display:none;flex:1;padding:11px;" onclick="stopBroadcast()">
              Parar
            </button>
          </div>
        </div>
      </div>

      <!-- Coluna Direita: Grupos e Progresso -->
      <div class="panel">
        <div class="panel-title" style="margin-bottom:14px;">
          <span>Grupos (<span id="selectedCounter">0</span>/<span id="totalActiveCounter">0</span>)</span>
          <div style="display:flex;align-items:center;gap:8px;">
            <div class="group-subtabs-bar" style="margin-bottom:0;">
              <button id="groupTabActive" class="nav-tab active" style="padding:5px 10px;font-size:12px;" onclick="setGroupFilter('active')">
                Ativos <span id="activeGroupsCount" class="nav-count">0</span>
              </button>
              <button id="groupTabHidden" class="nav-tab" style="padding:5px 10px;font-size:12px;" onclick="setGroupFilter('hidden')">
                Ocultos <span id="hiddenGroupsCount" class="nav-count">0</span>
              </button>
            </div>
            <button class="btn" style="padding:6px 12px;font-size:12px;" onclick="loadGroups(true)" id="refreshGroupsBtn">Atualizar</button>
          </div>
        </div>

        <div class="group-toolbar" id="activeGroupsToolbar">
          <input type="text" id="groupSearch" class="group-search" placeholder="Buscar grupo..." oninput="renderGroups()" />
          <div class="toolbar-btn-group">
            <button class="btn btn-solid-light" style="padding:7px 12px;font-size:12px;" onclick="selectAllGroups(true)">Todos</button>
            <button class="btn" style="padding:7px 12px;font-size:12px;" onclick="selectAllGroups(false)">Limpar</button>
          </div>
        </div>

        <div class="group-toolbar" id="hiddenGroupsToolbar" style="display:none;">
          <input type="text" id="hiddenGroupSearch" class="group-search" placeholder="Buscar ocultos..." oninput="renderGroups()" />
          <div class="toolbar-btn-group">
            <button class="btn" style="padding:7px 12px;font-size:12px;" onclick="unhideAllGroups()">Reexibir Todos</button>
          </div>
        </div>

        <div class="groups-list" id="groupsList" style="max-height:390px;">
          <div style="padding:28px;text-align:center;color:var(--text-secondary);font-size:13px;">Carregando grupos...</div>
        </div>

        <div class="progress-card" style="padding:14px 16px;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <span style="font-size:12.5px;font-weight:600;color:var(--text);">Progresso</span>
            <span id="campaignCounters" style="font-size:12px;color:var(--green);font-weight:600;font-variant-numeric:tabular-nums;">0 / 0</span>
          </div>
          <div class="progress-bar-bg" style="margin:10px 0;"><div class="progress-bar-fill" id="progressBar"></div></div>
          <div id="campaignStatusText" style="font-size:12px;color:var(--text-secondary);white-space:pre-line;">Pronto para disparar.</div>
          <details class="logs-disclosure">
            <summary>Ver registros de envio</summary>
            <div class="logs-box" id="logsBox">
              <div style="color:var(--text-tertiary);">Nenhum envio registrado ainda.</div>
            </div>
          </details>
        </div>
      </div>
    </div>

    <!-- ABA 2: BANCO DE ANÚNCIOS -->
    <div id="galeriaSection" class="panel" style="display:none;">
      <div class="panel-title">
        <span>Banco de Anúncios</span>
        <button class="btn btn-solid-light" onclick="createAdInGallery()">Novo Anúncio</button>
      </div>
      <p class="panel-sub">Todos os anúncios ficam salvos permanentemente. Ative os produtos que deseja incluir na rotação.</p>

      <div style="margin-bottom:16px;">
        <input type="text" id="gallerySearch" class="group-search" placeholder="Buscar por título ou modelo..." oninput="renderGalleryGrid()" />
      </div>

      <div class="gallery-grid" id="galleryGrid"></div>
    </div>

    <!-- ABA 3: RETORNO POR GRUPO -->
    <div id="retornoSection" class="panel" style="display:none;">
      <div class="panel-title">
        <span>Retorno por Grupo</span>
        <button class="btn" onclick="loadLeadsRanking()">Atualizar Ranking</button>
      </div>
      <p class="panel-sub">Acompanha quantas pessoas únicas de cada grupo entraram em contato no privado após os disparos.</p>

      <div class="safety-meters" style="margin-bottom:16px;">
        <span class="safety-pill" id="leadsTotalPill">Clientes rastreados: 0</span>
        <span class="safety-pill warn" id="leadsZeroPill">Ativos com 0 chamados: 0</span>
        <span class="safety-pill" id="leadsBestPill">Melhor grupo: —</span>
      </div>

      <div class="group-toolbar" style="margin-bottom:14px;">
        <input type="text" id="leadsSearch" class="group-search" placeholder="Filtrar grupo no ranking..." oninput="renderLeadsRanking()" />
        <div class="toolbar-btn-group">
          <button id="sortLeastBtn" class="btn btn-solid-light" onclick="setLeadsSort('least')">Menos Chamados</button>
          <button id="sortMostBtn" class="btn" onclick="setLeadsSort('most')">Mais Chamados</button>
        </div>
      </div>

      <div class="groups-list" id="leadsRankingList" style="max-height:520px;">
        <div style="padding:28px;text-align:center;color:var(--text-secondary);font-size:13px;">Carregando ranking...</div>
      </div>
    </div>
  </div>

  <!-- MODAL DE ANÚNCIO -->
  <div id="editAdModal" class="modal-overlay">
    <div class="modal-card">
      <div class="modal-header">
        <div class="modal-title" id="modalTitle">Editar Anúncio</div>
        <button class="close-modal-btn" onclick="closeEditModal()" aria-label="Fechar">×</button>
      </div>

      <div style="margin-bottom:14px;">
        <label class="field-label">Identificador do anúncio</label>
        <input type="text" id="modalAdName" placeholder="Ex.: iPhone 17E Lacrado" />
      </div>

      <div style="margin-bottom:14px;">
        <label class="field-label">Imagem do anúncio</label>
        <div class="upload-zone" id="modalUploadZone" onclick="document.getElementById('modalFileInput').click()">
          <input type="file" id="modalFileInput" accept="image/*" onchange="handleModalFileSelect(event)" />
          <div id="modalUploadPlaceholder">
            <div style="font-size:13.5px;font-weight:500;color:var(--text);">Selecionar imagem</div>
          </div>
          <div id="modalUploadPreview" class="preview-container" style="display:none;">
            <img id="modalPreviewImg" src="" alt="Prévia" />
            <button type="button" class="btn btn-danger" onclick="removeModalImage(event)">Remover imagem</button>
          </div>
        </div>
      </div>

      <div style="margin-bottom:16px;">
        <label class="field-label">Legenda completa</label>
        <textarea id="modalCaptionInput" placeholder="Digite a descrição do anúncio..." style="min-height:150px;"></textarea>
      </div>

      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;">
        <label class="select-tag">
          <input type="checkbox" id="modalAdEnabledCheck" checked />
          <span>Incluir no disparo</span>
        </label>
        <div style="display:flex;gap:8px;">
          <button class="btn" onclick="closeEditModal()">Cancelar</button>
          <button class="btn btn-solid-light" onclick="saveAdFromModal()">Salvar Anúncio</button>
        </div>
      </div>
    </div>
  </div>

  <script>
    const isPreviewMode = new URLSearchParams(window.location.search).get('preview') === '1';
    let currentMainView = 'disparo';
    let leadsSortMode = 'least';
    let leadsRankingData = [];
    let adsList = [];
    let currentAdIndex = 0;
    let allGroups = [];
    let selectedSet = new Set();
    let hiddenSet = new Set();
    let currentGroupFilter = 'active';
    let groupsLoadedOnce = false;
    let editingAdId = null;
    let modalImageData = null;
    let saveAdsTimeout = null;
    let initialDataLoaded = false;
    let isPollingStatus = false;

    function switchMainView(view) {
      currentMainView = view;
      document.getElementById('tabNavDisparo').className = 'nav-tab' + (view === 'disparo' ? ' active' : '');
      document.getElementById('tabNavGaleria').className = 'nav-tab' + (view === 'galeria' ? ' active' : '');
      const tabRet = document.getElementById('tabNavRetorno');
      if (tabRet) tabRet.className = 'nav-tab' + (view === 'retorno' ? ' active' : '');

      const appSec = document.getElementById('appSection');
      const galeriaSec = document.getElementById('galeriaSection');
      const retornoSec = document.getElementById('retornoSection');

      appSec.style.display = view === 'disparo' ? 'grid' : 'none';
      galeriaSec.style.display = view === 'galeria' ? 'block' : 'none';
      if (retornoSec) retornoSec.style.display = view === 'retorno' ? 'block' : 'none';

      if (view === 'disparo') {
        renderTabs();
        loadCurrentAdIntoEditor();
      } else if (view === 'galeria') {
        renderGalleryGrid();
      } else if (view === 'retorno') {
        loadLeadsRanking();
      }
    }

    function updateGalleryBadge() {
      const badge = document.getElementById('galleryBadge');
      if (badge) {
        const activeCount = adsList.filter(a => a.enabled).length;
        badge.innerText = activeCount + '/' + adsList.length;
      }
    }

    function renderGalleryGrid() {
      const container = document.getElementById('galleryGrid');
      const q = (document.getElementById('gallerySearch').value || '').toLowerCase().trim();
      updateGalleryBadge();

      const filtered = adsList.filter(ad => {
        const n = (ad.name || '').toLowerCase();
        const c = (ad.caption || '').toLowerCase();
        return n.includes(q) || c.includes(q);
      });

      if (adsList.length === 0) {
        container.innerHTML = '<div style="grid-column:1/-1;padding:40px;text-align:center;color:var(--text-secondary);">Nenhum anúncio salvo.</div>';
        return;
      }
      if (filtered.length === 0) {
        container.innerHTML = '<div style="grid-column:1/-1;padding:30px;text-align:center;color:var(--text-secondary);">Nenhum anúncio encontrado.</div>';
        return;
      }

      container.innerHTML = filtered.map(ad => {
        const realIndex = adsList.findIndex(a => a.id === ad.id);
        const hasImg = !!ad.imageBase64;
        const isEnabled = !!ad.enabled;
        const imgHtml = hasImg
          ? '<img src="' + ad.imageBase64 + '" class="gallery-thumb" alt="Imagem" />'
          : '<div class="gallery-thumb-placeholder">Sem imagem</div>';
        const titleText = ad.name || 'Anúncio sem nome';
        const captionText = ad.caption || 'Sem legenda cadastrada';
        const statusText = isEnabled ? 'Ativo no disparo' : 'Pausado';

        return \`
          <div class="gallery-card \${isEnabled ? 'selected-for-campaign' : ''}">
            <div>
              \${imgHtml}
              <div class="gallery-card-title">\${titleText}</div>
              <div class="gallery-card-caption">\${captionText}</div>
            </div>
            <div class="gallery-actions">
              <label class="select-tag">
                <input type="checkbox" \${isEnabled ? 'checked' : ''} onchange="toggleGalleryAdSelect('\${ad.id}')" />
                <span>\${statusText}</span>
              </label>
              <div style="margin-left:auto;display:flex;gap:6px;">
                <button class="btn" style="padding:5px 10px;font-size:12px;" onclick="editAdFromGallery(\${realIndex})">Editar</button>
                <button class="btn btn-danger" style="padding:5px 10px;font-size:12px;" onclick="deleteAdFromGallery('\${ad.id}')">Excluir</button>
              </div>
            </div>
          </div>
        \`;
      }).join('');
    }

    function toggleGalleryAdSelect(id) {
      const ad = adsList.find(a => a.id === id);
      if (ad) {
        ad.enabled = !ad.enabled;
        renderTabs();
        renderGalleryGrid();
        debounceSaveAds();
      }
    }

    function deleteAdFromGallery(id) {
      const ad = adsList.find(a => a.id === id);
      if (!ad) return;
      if (!confirm('Excluir permanentemente o anúncio "' + (ad.name || 'Sem nome') + '"?')) return;
      adsList = adsList.filter(a => a.id !== id);
      if (adsList.length === 0) {
        adsList.push({ id: 'ad_' + Date.now(), name: 'Anúncio 1', caption: '', enabled: true, imageBase64: null });
      }
      if (currentAdIndex >= adsList.length) currentAdIndex = Math.max(0, adsList.length - 1);
      renderTabs();
      renderGalleryGrid();
      debounceSaveAds();
    }

    function openEditModal(adId) {
      editingAdId = adId;
      const modal = document.getElementById('editAdModal');
      const title = document.getElementById('modalTitle');
      const nameInput = document.getElementById('modalAdName');
      const captionInput = document.getElementById('modalCaptionInput');
      const enabledCheck = document.getElementById('modalAdEnabledCheck');
      const previewImg = document.getElementById('modalPreviewImg');
      const preview = document.getElementById('modalUploadPreview');
      const placeholder = document.getElementById('modalUploadPlaceholder');

      if (adId) {
        const ad = adsList.find(a => a.id === adId);
        if (!ad) return;
        title.innerText = 'Editar Anúncio';
        nameInput.value = ad.name || '';
        captionInput.value = ad.caption || '';
        enabledCheck.checked = !!ad.enabled;
        modalImageData = ad.imageBase64 || null;
      } else {
        title.innerText = 'Novo Anúncio';
        nameInput.value = 'Anúncio ' + (adsList.length + 1);
        captionInput.value = '';
        enabledCheck.checked = true;
        modalImageData = null;
      }

      if (modalImageData) {
        previewImg.src = modalImageData;
        placeholder.style.display = 'none';
        preview.style.display = 'block';
      } else {
        previewImg.src = '';
        placeholder.style.display = 'block';
        preview.style.display = 'none';
      }
      modal.style.display = 'flex';
    }

    function closeEditModal() {
      document.getElementById('editAdModal').style.display = 'none';
      editingAdId = null;
      modalImageData = null;
    }

    function handleModalFileSelect(e) {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = (ev) => {
        modalImageData = ev.target.result;
        document.getElementById('modalPreviewImg').src = modalImageData;
        document.getElementById('modalUploadPlaceholder').style.display = 'none';
        document.getElementById('modalUploadPreview').style.display = 'block';
      };
      reader.readAsDataURL(file);
    }

    function removeModalImage(e) {
      e.stopPropagation();
      document.getElementById('modalFileInput').value = '';
      modalImageData = null;
      document.getElementById('modalPreviewImg').src = '';
      document.getElementById('modalUploadPlaceholder').style.display = 'block';
      document.getElementById('modalUploadPreview').style.display = 'none';
    }

    function saveAdFromModal() {
      const name = document.getElementById('modalAdName').value.trim() || 'Anúncio';
      const caption = document.getElementById('modalCaptionInput').value;
      const enabled = document.getElementById('modalAdEnabledCheck').checked;

      if (editingAdId) {
        const ad = adsList.find(a => a.id === editingAdId);
        if (ad) {
          ad.name = name;
          ad.caption = caption;
          ad.enabled = enabled;
          ad.imageBase64 = modalImageData;
        }
      } else {
        adsList.push({ id: 'ad_' + Date.now(), name, caption, enabled, imageBase64: modalImageData });
      }
      closeEditModal();
      renderTabs();
      renderGalleryGrid();
      debounceSaveAds();
    }

    function editAdFromGallery(index) {
      const ad = adsList[index];
      if (ad) openEditModal(ad.id);
    }

    function createAdInGallery() {
      openEditModal(null);
    }

    function renderTabs(reloadEditor = true) {
      const bar = document.getElementById('tabsBar');
      const contentDiv = document.getElementById('adEditorContent');
      const emptyDiv = document.getElementById('adEditorEmpty');
      const activeAds = adsList.filter(a => a.enabled);

      if (activeAds.length === 0) {
        bar.innerHTML = '<span style="font-size:12.5px;color:var(--amber);font-weight:500;">Nenhum anúncio selecionado para disparo.</span>';
        if (contentDiv) contentDiv.style.display = 'none';
        if (emptyDiv) emptyDiv.style.display = 'block';
        return;
      }

      if (contentDiv) contentDiv.style.display = 'block';
      if (emptyDiv) emptyDiv.style.display = 'none';

      const curAd = adsList[currentAdIndex];
      let needsIndexReset = false;
      if (!curAd || !curAd.enabled) {
        const firstActiveIdx = adsList.findIndex(a => a.enabled);
        if (firstActiveIdx !== -1) {
          currentAdIndex = firstActiveIdx;
          needsIndexReset = true;
        }
      }

      bar.innerHTML = activeAds.map(ad => {
        const realIdx = adsList.findIndex(a => a.id === ad.id);
        const isActive = realIdx === currentAdIndex;
        const hasContent = !!(ad.caption?.trim() || ad.imageBase64);
        return \`
          <button class="tab-btn \${isActive ? 'active' : ''} \${hasContent ? 'has-content' : ''}" onclick="switchTab(\${realIdx})">
            <span class="tab-dot"></span>
            \${ad.name || 'Anúncio'}
          </button>
        \`;
      }).join('');

      if (reloadEditor || needsIndexReset) loadCurrentAdIntoEditor();
      updateAdVarietyWarning();
    }

    function switchTab(index) {
      currentAdIndex = index;
      renderTabs(true);
    }

    function loadCurrentAdIntoEditor() {
      const ad = adsList[currentAdIndex];
      if (!ad) return;
      document.getElementById('adNameInput').value = ad.name || '';
      document.getElementById('adEnabledCheck').checked = !!ad.enabled;
      document.getElementById('captionInput').value = ad.caption || '';

      const placeholder = document.getElementById('uploadPlaceholder');
      const preview = document.getElementById('uploadPreview');
      const previewImg = document.getElementById('previewImg');

      if (ad.imageBase64) {
        previewImg.src = ad.imageBase64;
        placeholder.style.display = 'none';
        preview.style.display = 'block';
      } else {
        previewImg.src = '';
        placeholder.style.display = 'block';
        preview.style.display = 'none';
      }
    }

    function onAdFieldChange(reloadEditor = false) {
      const ad = adsList[currentAdIndex];
      if (!ad) return;
      ad.name = document.getElementById('adNameInput').value;
      ad.enabled = document.getElementById('adEnabledCheck').checked;
      ad.caption = document.getElementById('captionInput').value;
      renderTabs(reloadEditor);
      debounceSaveAds();
    }

    function handleFileSelect(e) {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = (ev) => {
        const ad = adsList[currentAdIndex];
        if (ad) {
          ad.imageBase64 = ev.target.result;
          loadCurrentAdIntoEditor();
          renderTabs();
          debounceSaveAds();
        }
      };
      reader.readAsDataURL(file);
    }

    function removeImage(e) {
      e.stopPropagation();
      document.getElementById('fileInput').value = '';
      const ad = adsList[currentAdIndex];
      if (ad) {
        ad.imageBase64 = null;
        loadCurrentAdIntoEditor();
        renderTabs();
        debounceSaveAds();
      }
    }

    window.addEventListener('paste', (e) => {
      const items = e.clipboardData?.items || [];
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            const reader = new FileReader();
            reader.onload = (ev) => {
              const ad = adsList[currentAdIndex];
              if (ad) {
                ad.imageBase64 = ev.target.result;
                loadCurrentAdIntoEditor();
                renderTabs();
                debounceSaveAds();
              }
            };
            reader.readAsDataURL(file);
          }
          break;
        }
      }
    });

    function debounceSaveAds() {
      if (isPreviewMode) return;
      clearTimeout(saveAdsTimeout);
      saveAdsTimeout = setTimeout(() => {
        fetch('/ads', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ads: adsList })
        }).catch(() => {});
      }, 500);
    }

    function setGroupFilter(filter) {
      currentGroupFilter = filter;
      document.getElementById('groupTabActive').classList.toggle('active', filter === 'active');
      document.getElementById('groupTabHidden').classList.toggle('active', filter === 'hidden');
      document.getElementById('activeGroupsToolbar').style.display = filter === 'active' ? 'flex' : 'none';
      document.getElementById('hiddenGroupsToolbar').style.display = filter === 'hidden' ? 'flex' : 'none';
      renderGroups();
    }

    async function loadGroups(forceRefresh = false) {
      if (isPreviewMode) return;
      const btn = document.getElementById('refreshGroupsBtn');
      if (btn) btn.innerText = 'Atualizando...';
      try {
        const res = await fetch('/groups' + (forceRefresh ? '?refresh=1' : ''));
        const data = await res.json();
        allGroups = data.groups || [];
        hiddenSet = new Set(Array.isArray(data.hiddenGroups) ? data.hiddenGroups : []);
        if (Array.isArray(data.selectedGroups) && !groupsLoadedOnce) {
          selectedSet = new Set(data.selectedGroups.filter(id => !hiddenSet.has(id)));
        }
        const validIds = new Set(allGroups.map(g => g.id));
        for (const sid of Array.from(selectedSet)) {
          if (!validIds.has(sid) || hiddenSet.has(sid)) selectedSet.delete(sid);
        }
        groupsLoadedOnce = true;
        renderGroups();
      } catch (e) {
        console.error('Erro ao carregar grupos:', e);
      } finally {
        if (btn) btn.innerText = 'Atualizar';
      }
    }

    function renderGroups() {
      const container = document.getElementById('groupsList');
      const searchInput = currentGroupFilter === 'active'
        ? document.getElementById('groupSearch')
        : document.getElementById('hiddenGroupSearch');
      const query = (searchInput?.value || '').toLowerCase().trim();

      const activeGroups = allGroups.filter(g => !hiddenSet.has(g.id));
      const hiddenGroups = allGroups.filter(g => hiddenSet.has(g.id));
      const activeSelectedCount = activeGroups.filter(g => selectedSet.has(g.id)).length;

      document.getElementById('activeGroupsCount').innerText = activeGroups.length;
      document.getElementById('hiddenGroupsCount').innerText = hiddenGroups.length;
      document.getElementById('selectedCounter').innerText = activeSelectedCount;
      document.getElementById('totalActiveCounter').innerText = activeGroups.length;
      document.getElementById('btnGroupCount').innerText = activeSelectedCount;
      updateAdVarietyWarning();

      if (currentGroupFilter === 'active') {
        const filtered = activeGroups.filter(g => (g.subject || '').toLowerCase().includes(query));
        if (filtered.length === 0) {
          container.innerHTML = '<div style="padding:28px;text-align:center;color:var(--text-secondary);font-size:13px;">Nenhum grupo ativo encontrado.</div>';
          return;
        }
        container.innerHTML = filtered.map(g => {
          const isSel = selectedSet.has(g.id);
          const safeName = (g.subject || 'Grupo sem nome').replace(/"/g, '&quot;');
          return \`
            <div class="group-item \${isSel ? 'selected' : ''}" onclick="toggleGroup('\${g.id}')">
              <div class="group-left">
                <input type="checkbox" \${isSel ? 'checked' : ''} onclick="event.stopPropagation(); toggleGroup('\${g.id}')" />
                <div class="group-name" title="\${safeName}">\${safeName}</div>
              </div>
              <div class="group-right">
                <span class="group-meta">\${g.size || 0} membros</span>
                <button type="button" class="btn-ghost-sm" onclick="event.stopPropagation(); toggleHideGroup('\${g.id}', true)">Ocultar</button>
              </div>
            </div>
          \`;
        }).join('');
      } else {
        const filtered = hiddenGroups.filter(g => (g.subject || '').toLowerCase().includes(query));
        if (filtered.length === 0) {
          container.innerHTML = '<div style="padding:28px;text-align:center;color:var(--text-secondary);font-size:13px;">Nenhum grupo oculto.</div>';
          return;
        }
        container.innerHTML = filtered.map(g => {
          const safeName = (g.subject || 'Grupo sem nome').replace(/"/g, '&quot;');
          return \`
            <div class="group-item" style="cursor:default;">
              <div class="group-left">
                <div class="group-name" style="color:var(--text-secondary);" title="\${safeName}">\${safeName}</div>
              </div>
              <div class="group-right">
                <span class="group-meta">\${g.size || 0} membros</span>
                <button type="button" class="btn-ghost-sm" onclick="event.stopPropagation(); toggleHideGroup('\${g.id}', false)">Reexibir</button>
              </div>
            </div>
          \`;
        }).join('');
      }
    }

    function toggleGroup(id) {
      if (hiddenSet.has(id)) return;
      if (selectedSet.has(id)) selectedSet.delete(id);
      else selectedSet.add(id);
      renderGroups();
      saveAllSettings();
    }

    function toggleHideGroup(id, hide) {
      if (hide) {
        hiddenSet.add(id);
        selectedSet.delete(id);
      } else {
        hiddenSet.delete(id);
      }
      renderGroups();
      saveAllSettings();
    }

    function unhideAllGroups() {
      if (hiddenSet.size === 0) return;
      if (!confirm('Reexibir todos os grupos ocultos na lista ativa?')) return;
      hiddenSet.clear();
      renderGroups();
      saveAllSettings();
    }

    function selectAllGroups(select) {
      if (select) {
        for (const g of allGroups) {
          if (!hiddenSet.has(g.id)) selectedSet.add(g.id);
        }
      } else {
        selectedSet.clear();
      }
      renderGroups();
      saveAllSettings();
    }

    function setLeadsSort(mode) {
      leadsSortMode = mode;
      document.getElementById('sortLeastBtn').className = mode === 'least' ? 'btn btn-solid-light' : 'btn';
      document.getElementById('sortMostBtn').className = mode === 'most' ? 'btn btn-solid-light' : 'btn';
      loadLeadsRanking();
    }

    async function loadLeadsRanking() {
      if (isPreviewMode) {
        renderLeadsRanking();
        return;
      }
      try {
        const res = await fetch('/leads/ranking?sort=' + encodeURIComponent(leadsSortMode));
        const data = await res.json();
        leadsRankingData = Array.isArray(data.items) ? data.items : [];
        const s = data.summary || {};
        document.getElementById('leadsTotalPill').innerText = 'Clientes rastreados: ' + (s.totalUniqueLeads || 0);
        document.getElementById('leadsZeroPill').innerText = 'Ativos com 0 chamados: ' + (s.zeroLeadGroups || 0);
        document.getElementById('leadsBestPill').innerText = 'Melhor grupo: ' + (s.bestGroup ? (s.bestGroup.subject + ' (' + s.bestGroup.uniqueLeads + ')') : '—');
        renderLeadsRanking();
      } catch (e) {
        console.error('Erro ao carregar ranking:', e);
      }
    }

    function renderLeadsRanking() {
      const container = document.getElementById('leadsRankingList');
      if (!container) return;
      const q = (document.getElementById('leadsSearch')?.value || '').toLowerCase().trim();
      const filtered = leadsRankingData.filter(item => (item.subject || '').toLowerCase().includes(q));
      if (filtered.length === 0) {
        container.innerHTML = '<div style="padding:28px;text-align:center;color:var(--text-secondary);font-size:13px;">Nenhum grupo encontrado.</div>';
        return;
      }
      container.innerHTML = filtered.map(item => {
        const safeName = (item.subject || item.jid).replace(/"/g, '&quot;');
        const isHidden = hiddenSet.has(item.jid);
        const leadColor = item.uniqueLeads === 0 ? '#ff9a93' : 'var(--green)';
        const actionBtn = isHidden
          ? \`<button type="button" class="btn-ghost-sm" onclick="toggleHideGroup('\${item.jid}', false); setTimeout(loadLeadsRanking, 250);">Reexibir</button>\`
          : \`<button type="button" class="btn-ghost-sm" onclick="toggleHideGroup('\${item.jid}', true); setTimeout(loadLeadsRanking, 250);">Ocultar</button>\`;
        return \`
          <div class="group-item" style="cursor:default;">
            <div class="group-left">
              <div class="group-name" title="\${safeName}">\${safeName}\${isHidden ? ' (Oculto)' : ''}</div>
            </div>
            <div class="group-right">
              <span class="group-meta" style="color:\${leadColor};font-weight:600;">\${item.uniqueLeads} chamados</span>
              <span class="group-meta">\${item.sendsCount} envios</span>
              <span class="group-meta">\${item.size || 0} membros</span>
              \${actionBtn}
            </div>
          </div>
        \`;
      }).join('');
    }

    function updateKpiRibbon() {
      const activeGroups = allGroups.filter(g => !hiddenSet.has(g.id));
      const activeSelected = activeGroups.filter(g => selectedSet.has(g.id)).length;
      const activeAds = adsList.filter(a => a.enabled && (a.caption?.trim() || a.imageBase64)).length;
      const minD = parseInt(document.getElementById('minDelayInput')?.value, 10) || 25;
      const maxD = parseInt(document.getElementById('maxDelayInput')?.value, 10) || 55;
      const typingOn = document.getElementById('typingCheck')?.checked;

      const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.innerText = v; };
      setTxt('kpiGroups', String(activeSelected));
      setTxt('kpiGroupsSub', 'de ' + activeGroups.length + ' ativos');
      setTxt('kpiAds', String(activeAds));
      setTxt('kpiAdsSub', adsList.length + ' salvos no banco');
      setTxt('kpiCadence', minD + 's – ' + maxD + 's');
      setTxt('kpiCadenceSub', typingOn ? 'Digitação intercalada' : 'Envio direto');
    }

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeEditModal();
    });

    function updateAdVarietyWarning() {
      updateKpiRibbon();
      const box = document.getElementById('adVarietyWarning');
      if (!box) return;
      const activeAds = adsList.filter(a => a.enabled && (a.caption?.trim() || a.imageBase64));
      if (selectedSet.size >= 20 && activeAds.length === 1) {
        box.style.display = 'block';
        box.innerText = 'Atenção: ' + selectedSet.size + ' grupos selecionados com apenas 1 anúncio ativo. Recomendamos ativar 3 ou mais anúncios variados para reduzir risco de bloqueio.';
      } else {
        box.style.display = 'none';
      }
    }

    function readSafetyInputs() {
      const numVal = (id, fallback) => {
        const el = document.getElementById(id);
        const v = el ? parseInt(el.value, 10) : NaN;
        return Number.isFinite(v) ? v : fallback;
      };
      return {
        minDelaySec: Math.max(15, numVal('minDelayInput', 25)),
        maxDelaySec: Math.max(15, numVal('maxDelayInput', 55)),
        batchSize: 0,
        maxPerHour: 0,
        maxPerDay: 0,
        groupCooldownHours: 0,
        respectHumanHours: false,
        simulateTyping: document.getElementById('typingCheck').checked,
        shuffleGroups: document.getElementById('shuffleCheck').checked,
        rotationMode: document.getElementById('rotationModeSelect').value,
      };
    }

    async function saveAllSettings() {
      updateAdVarietyWarning();
      if (isPreviewMode) return;
      const s = readSafetyInputs();
      await fetch('/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          selectedGroups: Array.from(selectedSet),
          hiddenGroups: Array.from(hiddenSet),
          ...s
        })
      }).catch(() => {});
    }

    async function startBroadcast() {
      if (isPreviewMode) {
        alert('Modo de visualização local ativo. Publique na VPS para disparar.');
        return;
      }
      for (const hid of hiddenSet) selectedSet.delete(hid);
      if (selectedSet.size === 0) {
        alert('Selecione pelo menos 1 grupo ativo na lista.');
        return;
      }
      const activeAds = adsList.filter(a => a.enabled && (a.caption?.trim() || a.imageBase64));
      if (activeAds.length === 0) {
        alert('Ative pelo menos 1 anúncio com imagem ou legenda.');
        return;
      }

      const s = readSafetyInputs();
      const btn = document.getElementById('startBtn');
      btn.disabled = true;

      try {
        const res = await fetch('/broadcast', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ads: adsList,
            selectedGroups: Array.from(selectedSet),
            hiddenGroups: Array.from(hiddenSet),
            ...s
          })
        });
        const data = await res.json();
        if (!data.success) {
          alert('Erro: ' + (data.error || 'Falha ao iniciar'));
          btn.disabled = false;
        } else {
          pollStatus();
        }
      } catch (err) {
        alert('Erro de conexão com o servidor.');
        btn.disabled = false;
      }
    }

    async function resumePendingBroadcast() {
      if (isPreviewMode) return;
      try {
        const res = await fetch('/broadcast/resume-pending', { method: 'POST' });
        const data = await res.json();
        if (!data.success) alert('Erro: ' + (data.error || 'Não foi possível retomar'));
        pollStatus();
      } catch (e) {
        alert('Erro ao retomar fila pendente.');
      }
    }

    async function togglePauseBroadcast() {
      if (isPreviewMode) return;
      await fetch('/broadcast/pause', { method: 'POST' }).catch(() => {});
      pollStatus();
    }

    async function stopBroadcast() {
      if (isPreviewMode) return;
      await fetch('/broadcast/stop', { method: 'POST' }).catch(() => {});
      pollStatus();
    }

    async function resetSession() {
      if (isPreviewMode) return;
      if (!confirm('Desconectar o WhatsApp atual e gerar novo QR Code?')) return;
      await fetch('/reset', { method: 'POST' });
      setTimeout(pollStatus, 1200);
    }

    function initPreviewDemo() {
      document.getElementById('previewModeBanner').style.display = 'block';
      document.getElementById('statusPill').className = 'status-pill connected';
      document.getElementById('statusPillText').innerText = 'Conectado · +55 11 93008-9729';
      document.getElementById('accountSubtitle').innerText = 'Cledson · Prévia Local';
      document.getElementById('qrSection').style.display = 'none';
      const kpi = document.getElementById('kpiRibbon');
      if (kpi) kpi.style.display = 'grid';
      document.getElementById('appSection').style.display = 'grid';

      adsList = [
        { id: 'ad_1', name: 'iPhone 17E 256GB', enabled: true, caption: 'iPhone 17E 256GB\\nNovo, lacrado com garantia Apple 1 ano.\\nPronta entrega em loja física.', imageBase64: null },
        { id: 'ad_2', name: 'iPhone 16 Pro Max', enabled: true, caption: 'iPhone 16 Pro Max 256GB\\nParcelamos em até 18x no cartão.\\nAceitamos seu usado na troca.', imageBase64: null },
        { id: 'ad_3', name: 'iPad 10ª Geração', enabled: false, caption: 'iPad 10ª Geração 64GB lacrado.', imageBase64: null },
      ];
      allGroups = [
        { id: '1@g.us', subject: 'Classificados do Bairro Alto do Ipiranga', size: 435 },
        { id: '2@g.us', subject: 'Easy Ipiranga Negócios', size: 327 },
        { id: '3@g.us', subject: 'Vendas e Desapego Dez Ipiranga I e II', size: 765 },
        { id: '4@g.us', subject: 'Desapego e Doação Heliópolis', size: 430 },
        { id: '5@g.us', subject: 'iFindz - Produtos Apple', size: 81 },
      ];
      selectedSet = new Set(['1@g.us', '2@g.us', '3@g.us']);
      leadsRankingData = [
        { jid: '4@g.us', subject: 'Desapego e Doação Heliópolis', size: 430, uniqueLeads: 0, sendsCount: 6 },
        { jid: '2@g.us', subject: 'Easy Ipiranga Negócios', size: 327, uniqueLeads: 2, sendsCount: 5 },
        { jid: '1@g.us', subject: 'Classificados do Bairro Alto do Ipiranga', size: 435, uniqueLeads: 7, sendsCount: 5 },
        { jid: '3@g.us', subject: 'Vendas e Desapego Dez Ipiranga I e II', size: 765, uniqueLeads: 11, sendsCount: 6 },
      ];
      document.getElementById('leadsTotalPill').innerText = 'Clientes rastreados: 20';
      document.getElementById('leadsZeroPill').innerText = 'Ativos com 0 chamados: 1';
      document.getElementById('leadsBestPill').innerText = 'Melhor grupo: Vendas e Desapego Dez Ipiranga (11)';
      document.getElementById('meterHour').innerText = '1h: 12 / 45';
      document.getElementById('meterDay').innerText = '24h: 48 / 180';

      renderTabs(true);
      updateGalleryBadge();
      renderGroups();
    }

    async function pollStatus() {
      if (isPreviewMode || isPollingStatus) return;
      isPollingStatus = true;
      try {
        const url = '/status?t=' + Date.now() + (!initialDataLoaded ? '&init=1' : '');
        const res = await fetch(url);
        const data = await res.json();

        const pill = document.getElementById('statusPill');
        const pillText = document.getElementById('statusPillText');
        const sub = document.getElementById('accountSubtitle');
        const qrSec = document.getElementById('qrSection');
        const appSec = document.getElementById('appSection');
        const qrBox = document.getElementById('qrBox');

        if (data.status === 'CONNECTED') {
          pill.className = 'status-pill connected';
          pillText.innerText = 'Conectado · +' + (data.user || '');
          sub.innerText = (data.name || 'Cledson') + ' · Sessão ativa';
          qrSec.style.display = 'none';
          const kpi = document.getElementById('kpiRibbon');
          if (kpi) kpi.style.display = 'grid';

          const galeriaSec = document.getElementById('galeriaSection');
          const retornoSec = document.getElementById('retornoSection');
          appSec.style.display = currentMainView === 'disparo' ? 'grid' : 'none';
          if (galeriaSec) galeriaSec.style.display = currentMainView === 'galeria' ? 'block' : 'none';
          if (retornoSec) retornoSec.style.display = currentMainView === 'retorno' ? 'block' : 'none';

          if (!initialDataLoaded && Array.isArray(data.ads)) {
            adsList = data.ads;
            initialDataLoaded = true;
            renderTabs(true);
            updateGalleryBadge();
          }
          if (data.config) {
            const setVal = (id, val) => { const el = document.getElementById(id); if (el && typeof val === 'number') el.value = val; };
            if (data.config.rotationMode) document.getElementById('rotationModeSelect').value = data.config.rotationMode;
            setVal('minDelayInput', data.config.minDelaySec);
            setVal('maxDelayInput', data.config.maxDelaySec);
            setVal('batchSizeInput', data.config.batchSize);
            setVal('batchPauseMinInput', data.config.batchPauseMinSec);
            setVal('batchPauseMaxInput', data.config.batchPauseMaxSec);
            setVal('maxPerHourInput', data.config.maxPerHour);
            setVal('maxPerDayInput', data.config.maxPerDay);
            setVal('groupCooldownInput', data.config.groupCooldownHours);
            if (typeof data.config.simulateTyping === 'boolean') document.getElementById('typingCheck').checked = data.config.simulateTyping;
            if (typeof data.config.shuffleGroups === 'boolean') document.getElementById('shuffleCheck').checked = data.config.shuffleGroups;
            if (typeof data.config.respectHumanHours === 'boolean' && document.getElementById('humanHoursCheck')) document.getElementById('humanHoursCheck').checked = data.config.respectHumanHours;
          }
          if (!groupsLoadedOnce) loadGroups(false);
          updateAdVarietyWarning();
        } else {
          pill.className = 'status-pill';
          pillText.innerText = 'Aguardando conexão';
          sub.innerText = 'Escaneie o QR Code para iniciar';
          qrSec.style.display = 'block';
          const kpi = document.getElementById('kpiRibbon');
          if (kpi) kpi.style.display = 'none';
          appSec.style.display = 'none';
          if (data.hasQr && data.qrCodeDataUrl) {
            qrBox.innerHTML = '<img src="' + data.qrCodeDataUrl + '" alt="QR Code" />';
          } else {
            qrBox.innerHTML = '<div class="spinner"></div>';
          }
        }

        const alertBanner = document.getElementById('accountAlertBanner');
        if (alertBanner) {
          if (data.accountAlert && data.accountAlert.message) {
            alertBanner.style.display = 'block';
            alertBanner.className = 'alert-banner';
            alertBanner.innerText = 'Alerta de proteção: ' + data.accountAlert.message;
          } else if (data.campaign && data.campaign.safetyReason) {
            alertBanner.style.display = 'block';
            alertBanner.className = 'alert-banner warn';
            alertBanner.innerText = 'Pausa de segurança: ' + data.campaign.safetyReason;
          } else {
            alertBanner.style.display = 'none';
          }
        }

        if (data.safety) {
          const s = data.safety;
          const mHour = document.getElementById('meterHour');
          const mDay = document.getElementById('meterDay');
          if (mHour) {
            const capH = s.maxPerHour > 0 ? s.maxPerHour : 'livre';
            mHour.innerText = '1h: ' + (s.lastHourCount || 0) + ' / ' + capH;
            mHour.className = 'safety-pill' + (s.maxPerHour > 0 && s.lastHourCount >= s.maxPerHour ? ' danger' : (s.maxPerHour > 0 && s.lastHourCount >= s.maxPerHour * 0.8 ? ' warn' : ''));
          }
          if (mDay) {
            const capD = s.maxPerDay > 0 ? s.maxPerDay : 'livre';
            mDay.innerText = '24h: ' + (s.last24hCount || 0) + ' / ' + capD;
            mDay.className = 'safety-pill' + (s.maxPerDay > 0 && s.last24hCount >= s.maxPerDay ? ' danger' : (s.maxPerDay > 0 && s.last24hCount >= s.maxPerDay * 0.8 ? ' warn' : ''));
          }
        }

        if (data.campaign) {
          const c = data.campaign;
          const startBtn = document.getElementById('startBtn');
          const resumePendingBtn = document.getElementById('resumePendingBtn');
          const pauseBtn = document.getElementById('pauseBtn');
          const stopBtn = document.getElementById('stopBtn');
          const counters = document.getElementById('campaignCounters');
          const statusTxt = document.getElementById('campaignStatusText');
          const bar = document.getElementById('progressBar');
          const logsBox = document.getElementById('logsBox');

          startBtn.disabled = c.isRunning || c.hasPending;
          stopBtn.style.display = (c.isRunning || c.hasPending) ? 'block' : 'none';
          stopBtn.innerText = (!c.isRunning && c.hasPending) ? 'Descartar Fila' : 'Parar Disparo';
          if (resumePendingBtn) resumePendingBtn.style.display = (!c.isRunning && c.hasPending) ? 'block' : 'none';

          if (pauseBtn) {
            pauseBtn.style.display = c.isRunning ? 'block' : 'none';
            pauseBtn.innerText = c.isPaused ? 'Retomar Disparo' : 'Pausar Disparo';
            pauseBtn.className = c.isPaused ? 'btn btn-green' : 'btn btn-amber';
          }

          const doneCount = (c.sentCount || 0) + (c.failedCount || 0) + (c.skippedCount || 0);
          const pct = c.totalGroups > 0 ? Math.round((doneCount / c.totalGroups) * 100) : 0;
          bar.style.width = pct + '%';
          const skipSuffix = (c.skippedCount || 0) > 0 ? \` · \${c.skippedCount} pulados\` : '';
          counters.innerText = \`\${c.sentCount || 0} / \${c.totalGroups || 0}\${skipSuffix}\`;
          const d = data.delivery || {};
          statusTxt.innerText = (c.safetyReason || c.statusText || 'Pronto para disparar.') +
            '\\nRecebimento confirmado: ' + (d.confirmed || 0) +
            ' · Pendente: ' + (d.unconfirmed || 0) +
            ' · Rejeitados: ' + (d.rejected || 0);

          if (Array.isArray(c.logs) && c.logs.length > 0) {
            logsBox.innerHTML = c.logs.map(l => \`
              <div class="log-entry \${l.status}">
                [\${l.time}] <strong>\${l.groupName}:</strong> \${l.detail}
              </div>
            \`).join('');
          }
        }
      } catch (e) {
        console.error('Erro no pollStatus:', e);
      } finally {
        isPollingStatus = false;
      }
    }

    if (isPreviewMode) {
      initPreviewDemo();
    } else {
      pollStatus();
      setInterval(pollStatus, 2000);
    }
  </script>
</body>
</html>`);
});

// POST /send
app.post("/send", async (req, res) => {
  const key = req.headers["x-api-key"] || req.query.key;
  if (key && key !== API_SECRET) return res.status(401).json({ error: "Unauthorized" });

  const { phone, jid, message, text, adId } = req.body;
  const msgContent = message || text;
  const storedAd = adId ? appAds.find(ad => ad.id === adId) : null;
  if (adId && !storedAd) return res.status(404).json({ success: false, error: "Anúncio não encontrado." });

  if ((!phone && !jid) || (!msgContent && !storedAd)) {
    return res.status(400).json({ success: false, error: "phone/jid e message/text ou adId são obrigatórios" });
  }

  try {
    if (waStatus !== "CONNECTED" || !waSocket) {
      return res.status(503).json({ success: false, error: "WhatsApp não conectado." });
    }

    let targetJid = jid;
    if (!targetJid) {
      let clean = phone.replace(/\D/g, "");
      if (clean.length === 10 || clean.length === 11) clean = "55" + clean;
      targetJid = `${clean}@s.whatsapp.net`;
      try {
        const check = await waSocket.onWhatsApp(clean);
        if (check && check.length > 0 && check[0].exists) {
          targetJid = check[0].jid;
        }
      } catch (e) {}
    }

    let content = { text: msgContent };
    if (storedAd) {
      const image = parseImageData(storedAd.imageBase64);
      const caption = typeof storedAd.caption === "string" ? storedAd.caption : "";
      if (!image?.buffer && !caption.trim()) return res.status(400).json({ success: false, error: "Anúncio vazio." });
      content = image?.buffer ? { image: image.buffer, mimetype: image.mime || "image/jpeg", caption } : { text: caption };
    }
    const sentMsg = await sendTrackedMessage(waSocket, targetJid, content, "manual");
    saveMessageToStore(sentMsg);

    return res.json({ success: true, jid: targetJid, messageId: sentMsg.key.id, delivery: "unconfirmed" });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message, messageId: err.messageKey?.id, delivery: err.deliveryUncertain ? "unconfirmed" : undefined });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`🚀 [WHATSAPP CLEDSON] Servidor rodando na porta ${PORT}`);
});

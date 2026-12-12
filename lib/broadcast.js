/**
 * Broadcast engine v3 — hər recipient üçün AYRI real WhatsApp göndərişi.
 *
 * Zəmanətlər:
 *  - recipientlər BİR-BİR (ardıcıl) emal olunur — heç vaxt paralel deyil;
 *  - bir recipientin xətası DİGƏRLƏRİNİ dayandırmır (per-target izolyasiya);
 *  - hər recipient üçün real vaxtda status hadisələri verilir:
 *      processing → sent | failed | not_registered | unverified | skipped
 *  - "sent" YALNIZ sendMessage uğurlu olduqdan sonra verilir. Təsdiq səviyyəsi
 *    ayrıca göstərilir (`ack`): 'server' (server ACK alındı) və ya
 *    'unconfirmed' (serverə ötürüldü, ACK gözləmə müddətində gəlmədi).
 *    Baileys "çatdırıldı/oxundu" təsdiqini bu mərhələdə iddia ETMİR;
 *  - WhatsApp-da qeydiyyat yoxlaması (USync) kontaktlar partiyalarla, göndərişlə
 *    növbələşərək aparılır (böyük siyahıda bir anda yüzlərlə sorğu yoxdur).
 *    "Qeydiyyatda deyil" YALNIZ etibarlı yoxlama nəticəsi olduqda göstərilir;
 *    yoxlama alınmasa nömrə "naməlum" qalır və göndərilməyə cəhd edilir;
 *  - xətalar təsnif edilir: daimi xətalar (yanlış JID, rədd) təkrar yoxlanılmır;
 *    müvəqqəti xətalarda məhdud sayda retry + exponential backoff (jitter);
 *    timeout nəticəsi qeyri-müəyyəndir (mesaj çıxmış ola bilər) → "təsdiqlənmədi",
 *    dublikat olmasın deyə təkrar göndərilmir;
 *  - rate-limit xətasında platforma limitləri aşılmağa çalışılmır — uzun gözləmə
 *    ilə məhdud retry edilir, sonra "göndərilmədi" olur;
 *  - loop YALNIZ socket həqiqətən qapalı olduqda (və ya ardıcıl bağlantı
 *    xətalarında) dayanır — job bərpa üçün "interrupted" olur;
 *  - ləğv (cancel) gözləmə zamanı da dərhal nəzərə alınır;
 *  - eyni nömrə eyni çağırışda ikinci dəfə göndərilmir.
 */
const { sleep } = require('./myfunc');
const { jidForPhone } = require('./jidUtils');

// Baileys WAMessageStatus: ERROR=0, PENDING=1, SERVER_ACK=2, DELIVERY_ACK=3, READ=4, PLAYED=5
const MSG_STATUS_ERROR = 0;
const MSG_STATUS_SERVER_ACK = 2;

const CONNECTION_ERROR_HINTS = ['connection closed', 'connection lost', 'not open', 'socket error', 'closed', 'stream error'];
const TIMEOUT_HINTS = ['timed out', 'timedout', 'timeout'];
const RATE_LIMIT_HINTS = ['rate-overlimit', 'rate overlimit', 'rate limit', 'too many', '429'];
const PERMANENT_HINTS = ['not-acceptable', 'invalid jid', 'invalid number', 'item-not-found', 'not a valid', 'bad-request', 'forbidden', 'not-authorized'];

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_DELAY_MIN_MS = 3000;
const DEFAULT_DELAY_MAX_MS = 7000;
const DEFAULT_RETRY_BASE_MS = 2000;
const MAX_BACKOFF_MS = 30000;
const RATE_LIMIT_BACKOFF_MS = 15000;
const DEFAULT_ACK_TIMEOUT_MS = 5000;
const REGISTRATION_CHUNK = 20;

// Socket vəziyyəti naməlum olduqda ardıcıl bağlantı xətası limiti
const MAX_CONSECUTIVE_CONNECTION_ERRORS = 3;

/**
 * Xətanı təsnif edir.
 * @returns {'connection'|'timeout'|'rate'|'permanent'|'temporary'}
 */
function classifyError(e) {
  const msg = String(e?.message || e || '').toLowerCase();
  if (RATE_LIMIT_HINTS.some((h) => msg.includes(h))) return 'rate';
  if (TIMEOUT_HINTS.some((h) => msg.includes(h))) return 'timeout';
  if (PERMANENT_HINTS.some((h) => msg.includes(h))) return 'permanent';
  if (CONNECTION_ERROR_HINTS.some((h) => msg.includes(h))) return 'connection';
  return 'temporary';
}

/** Exponential backoff + jitter (±20%). */
function backoffMs(attempt, baseMs = DEFAULT_RETRY_BASE_MS, kind = 'temporary') {
  const base = kind === 'rate' ? RATE_LIMIT_BACKOFF_MS : baseMs;
  const raw = Math.min(base * 2 ** attempt, MAX_BACKOFF_MS);
  const jitter = 1 + (Math.random() * 0.4 - 0.2);
  return Math.max(1, Math.round(raw * jitter));
}

/** Ləğv-həssas yuxu: 250ms dilimlərlə isCancelled yoxlayır. */
async function sleepCancelable(ms, isCancelled) {
  const slice = Math.min(250, Math.max(1, ms));
  let left = ms;
  while (left > 0) {
    if (isCancelled && isCancelled()) return;
    const step = Math.min(slice, left);
    await sleep(step);
    left -= step;
  }
}

/**
 * WebSocket vəziyyəti: 'open' | 'closed' | 'unknown'.
 */
function wsState(sock) {
  try {
    const ws = sock?.ws;
    if (!ws) return 'unknown';
    if (typeof ws.isOpen === 'boolean') return ws.isOpen ? 'open' : 'closed';
    if (typeof ws.readyState === 'number') return ws.readyState === 1 ? 'open' : 'closed'; // WebSocket.OPEN
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * messages.update hadisələrini göndərişdən ƏVVƏL dinləməyə başlayır ki,
 * sürətli server ACK itməsin (sendMessage qayıtmamış gələ bilər).
 */
function createAckWatcher(sock) {
  const statuses = new Map(); // messageId -> ən yüksək status (və ya 0 = error)
  const waiters = new Map(); // messageId -> resolve
  let attached = false;

  const verdict = (status) => {
    if (status === MSG_STATUS_ERROR) return 'error';
    if (status >= MSG_STATUS_SERVER_ACK) return 'server';
    return null;
  };

  const handler = (updates) => {
    if (!Array.isArray(updates)) return;
    for (const u of updates) {
      const id = u?.key?.id;
      if (!id) continue;
      const status = u.status ?? 1; // PENDING
      const prev = statuses.get(id);
      if (prev === MSG_STATUS_ERROR) continue;
      statuses.set(id, status === MSG_STATUS_ERROR ? MSG_STATUS_ERROR : Math.max(prev ?? 0, status));
      const v = verdict(statuses.get(id));
      if (v && waiters.has(id)) {
        const done = waiters.get(id);
        waiters.delete(id);
        done(v);
      }
    }
  };

  try {
    if (sock?.ev && typeof sock.ev.on === 'function') {
      sock.ev.on('messages.update', handler);
      attached = true;
    }
  } catch {
    attached = false;
  }

  return {
    attached,
    /** @returns {Promise<'server'|'error'|null>} */
    wait(messageId, timeoutMs) {
      if (!attached || !messageId) return Promise.resolve(null);
      const known = verdict(statuses.get(messageId));
      if (known) return Promise.resolve(known);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          waiters.delete(messageId);
          resolve(null);
        }, timeoutMs);
        waiters.set(messageId, (v) => {
          clearTimeout(timer);
          resolve(v);
        });
      });
    },
    close() {
      for (const done of waiters.values()) done(null);
      waiters.clear();
      try { sock.ev?.off?.('messages.update', handler); } catch {}
    },
  };
}

/**
 * Bir jid-ə bir payload göndərir (təsnif edilmiş retry-lərlə).
 *
 * @returns {Promise<{ok: boolean, ack?: 'server'|'unconfirmed', kind?: string, unverified?: boolean,
 *   connectionLost?: boolean, connectionHint?: boolean, error?: string, attempts: number}>}
 */
async function sendOne(sock, jid, payload, maxRetries = DEFAULT_MAX_RETRIES, opts = {}) {
  const isCancelled = opts.isCancelled || (() => false);
  const retryBase = opts.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
  const watcher = opts.ackTracking ? createAckWatcher(sock) : null;
  let lastErr;
  let attempts = 0;
  try {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      attempts++;
      try {
        const sent = await sock.sendMessage(jid, payload, { quoted: null });
        let ack = 'unconfirmed';
        const msgId = sent?.key?.id;
        if (watcher && msgId) {
          const res = await watcher.wait(msgId, opts.ackTimeoutMs || DEFAULT_ACK_TIMEOUT_MS);
          if (res === 'error') {
            // Server rədd etdi — retry mənasızdır; yalnız bu nömrə uğursuz sayılır.
            return { ok: false, kind: 'permanent', attempts, error: 'WhatsApp serveri mesajı qəbul etmədi (rədd cavabı)' };
          }
          if (res === 'server') ack = 'server';
        }
        return { ok: true, ack, attempts };
      } catch (e) {
        lastErr = e;
        const kind = classifyError(e);
        const state = wsState(sock);

        // Real bağlantı itkisi: socket həqiqətən qapalıdırsa loop dayanır
        if ((kind === 'connection' || kind === 'timeout') && state === 'closed') {
          return { ok: false, connectionLost: true, kind, attempts, error: e.message };
        }
        // Daimi xəta: təkrar yoxlama yoxdur
        if (kind === 'permanent') {
          return { ok: false, kind, attempts, error: e.message || 'Göndərilmədi' };
        }
        // Timeout: nəticə qeyri-müəyyən (mesaj çıxmış ola bilər) → təkrar göndərmə yoxdur
        if (kind === 'timeout') {
          return { ok: false, kind, unverified: true, attempts, connectionHint: state !== 'open', error: e.message || 'Timeout' };
        }
        if (attempt === maxRetries || isCancelled()) {
          return {
            ok: false,
            kind,
            attempts,
            error: lastErr?.message || 'Unknown error',
            connectionHint: kind === 'connection' && state !== 'open',
          };
        }
        await sleepCancelable(backoffMs(attempt, retryBase, kind), isCancelled);
      }
    }
    return { ok: false, kind: 'temporary', attempts, error: lastErr?.message || 'Unknown error' };
  } finally {
    if (watcher) watcher.close();
  }
}

/**
 * Qeydiyyat yoxlayıcısı: partiyalarla, ehtiyac olduqca.
 * @returns {(index: number) => Promise<Map<string, boolean|null>>}
 */
function makeRegistrationChecker(sock, targets, opts) {
  const result = new Map();
  let checkedUpTo = 0;
  const enabled = !!opts.checkRegistered && typeof sock.onWhatsApp === 'function';

  return {
    result,
    async ensure(index) {
      if (!enabled || index < checkedUpTo) return;
      const end = Math.min(targets.length, index + REGISTRATION_CHUNK);
      const phones = [];
      for (let i = index; i < end; i++) {
        const p = targets[i].phone || targets[i].jid?.split('@')[0] || '';
        if (p) phones.push(p);
      }
      checkedUpTo = end;
      try {
        const { checkRegistered } = require('./waPresenceHelper');
        const map = await checkRegistered(sock, phones);
        for (const [p, v] of map) result.set(p, v);
      } catch {
        for (const p of phones) result.set(p, null);
      }
    },
  };
}

/** Recipientin atlanma səbəbi (yoxdursa null — göndərilir). */
function skipDecision(phone, registered, opts, sentPhones) {
  if (registered === false && opts.skipUnregistered) {
    return { status: 'not_registered', reason: 'WhatsApp-da qeydiyyatda deyil' };
  }
  if (sentPhones.has(phone)) {
    return { status: 'skipped', reason: 'Siyahıda təkrar nömrə — bir dəfə göndərilir' };
  }
  if (opts.duplicateGuard && opts.duplicateGuard.isDuplicate(phone)) {
    return { status: 'skipped', reason: 'Eyni mesaj yaxın vaxtda artıq göndərilib' };
  }
  return null;
}

/**
 * Payload-ı bütün recipientlərə ardıcıl göndərir.
 *
 * @param {object} sock — Baileys socket
 * @param {Array<{jid: string, label?: string, phone?: string}>} targets
 * @param {object} payload — Baileys sendMessage məzmunu
 * @param {object} [opts]
 * @param {() => boolean} [opts.isCancelled]
 * @param {(u: {phone, label, status, error?, reason?, ack?, attempts?, registered?, done: number, total: number}) => void} [opts.onProgress]
 * @param {number} [opts.maxRetries]
 * @param {number} [opts.retryBaseMs]
 * @param {number} [opts.delayMinMs]
 * @param {number} [opts.delayMaxMs]
 * @param {boolean} [opts.checkRegistered]
 * @param {boolean} [opts.skipUnregistered]
 * @param {{isDuplicate: (phone) => boolean, markSent: (phone) => void}} [opts.duplicateGuard]
 * @param {boolean} [opts.ackTracking]
 * @param {number} [opts.ackTimeoutMs]
 */
async function broadcast(sock, targets, payload, opts = {}) {
  const total = targets.length;
  const start = Date.now();
  const isCancelled = opts.isCancelled || (() => false);
  const onProgress = (u) => {
    try { (opts.onProgress || (() => {}))(u); } catch { /* progress xətası göndərişi dayandırmır */ }
  };
  const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
  const delayMin = opts.delayMinMs ?? DEFAULT_DELAY_MIN_MS;
  const delayMax = Math.max(delayMin, opts.delayMaxMs ?? DEFAULT_DELAY_MAX_MS);

  const summary = {
    total,
    success: 0,
    fail: 0,
    skip: 0,
    delivered: 0, // server ACK təsdiqlənənlər
    sentUnconfirmed: 0,
    failed: [],
    skipped: [],
    notRegistered: [],
    unverified: [],
    ms: 0,
    interrupted: false,
    cancelled: false,
  };

  const checker = makeRegistrationChecker(sock, targets, opts);
  const sentPhones = new Set();
  let consecutiveConnectionErrors = 0;

  for (let i = 0; i < total; i++) {
    if (isCancelled()) { summary.interrupted = true; summary.cancelled = true; break; }

    const target = targets[i];
    const phone = target.phone || target.jid?.split('@')[0] || '';
    const label = target.label || phone;

    onProgress({ phone, label, status: 'processing', done: i, total });

    await checker.ensure(i);
    if (isCancelled()) { summary.interrupted = true; summary.cancelled = true; break; }

    const registered = checker.result.has(phone) ? checker.result.get(phone) : null;
    const decision = skipDecision(phone, registered, opts, sentPhones);
    if (decision) {
      summary.skip++;
      if (decision.status === 'not_registered') {
        summary.notRegistered.push({ phone, label, reason: decision.reason });
      }
      summary.skipped.push({ phone, label, reason: decision.reason, kind: decision.status });
      onProgress({ phone, label, status: decision.status, reason: decision.reason, registered, done: i + 1, total });
      continue;
    }

    const res = await sendOne(sock, target.jid, payload, maxRetries, {
      ackTracking: opts.ackTracking,
      ackTimeoutMs: opts.ackTimeoutMs,
      retryBaseMs: opts.retryBaseMs,
      isCancelled,
    });

    if (res.ok) {
      summary.success++;
      consecutiveConnectionErrors = 0;
      sentPhones.add(phone);
      if (res.ack === 'server') summary.delivered++;
      else summary.sentUnconfirmed++;
      if (opts.duplicateGuard) opts.duplicateGuard.markSent(phone);
      onProgress({ phone, label, status: 'sent', ack: res.ack, attempts: res.attempts, registered, done: i + 1, total });
    } else if (res.connectionLost) {
      // Real bağlantı qopması → loop dayanır, job "interrupted" olur (resume)
      summary.interrupted = true;
      summary.fail++;
      summary.failed.push({ phone, label, error: res.error || 'Bağlantı qırıldı' });
      onProgress({ phone, label, status: 'failed', error: res.error || 'Bağlantı qırıldı', attempts: res.attempts, registered, done: i + 1, total });
      break;
    } else if (res.unverified) {
      sentPhones.add(phone); // eyni çağırışda təkrar cəhd olunmasın
      summary.unverified.push({ phone, label, error: res.error || 'Göndəriş təsdiqlənmədi' });
      onProgress({ phone, label, status: 'unverified', error: res.error || 'Göndəriş təsdiqlənmədi', attempts: res.attempts, registered, done: i + 1, total });
      if (res.connectionHint) {
        consecutiveConnectionErrors++;
        if (consecutiveConnectionErrors >= MAX_CONSECUTIVE_CONNECTION_ERRORS) { summary.interrupted = true; break; }
      }
    } else {
      summary.fail++;
      summary.failed.push({ phone, label, error: res.error || 'Göndərilmədi', kind: res.kind });
      onProgress({ phone, label, status: 'failed', error: res.error || 'Göndərilmədi', kind: res.kind, attempts: res.attempts, registered, done: i + 1, total });

      if (res.connectionHint) {
        consecutiveConnectionErrors++;
        if (consecutiveConnectionErrors >= MAX_CONSECUTIVE_CONNECTION_ERRORS) {
          summary.interrupted = true;
          break;
        }
      } else {
        consecutiveConnectionErrors = 0;
      }
    }

    // Göndərişlər arası təsadüfi fasilə (rate limiting / stabillik)
    if (i < total - 1 && !isCancelled() && !summary.interrupted) {
      await sleepCancelable(delayMin + Math.random() * (delayMax - delayMin), isCancelled);
    }
  }

  summary.ms = Date.now() - start;
  return summary;
}

function formatDuration(ms) {
  const sec = Math.floor(ms / 1000);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m} dəqiqə ${s} saniyə` : `${s} saniyə`;
}

module.exports = {
  broadcast,
  formatDuration,
  jidForPhone,
  sendOne,
  classifyError,
  backoffMs,
  createAckWatcher,
  sleepCancelable,
};

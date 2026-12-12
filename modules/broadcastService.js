/**
 * BroadcastService — bulk-message orchestration.
 *
 * All .ss broadcasts (new, resumed, retried) run through ONE global
 * serialized queue so WhatsApp rate limits are respected even when multiple
 * chats/jobs are active at the same time.
 *
 * Lifecycle (persisted via modules/jobStore):
 *   running → completed | cancelled
 *   running → interrupted (connection lost / process died) → running (auto-resume)
 *
 * Safety:
 *  - per-target status (processing → sent/failed/not_registered/…) is
 *    persisted around every send;
 *  - already-finished targets are never re-sent (resume only takes `pending`);
 *    a target left `processing` by a crash becomes `unverified` and is NOT
 *    re-sent automatically (duplicate-send protection);
 *  - an identical active campaign (same chat + message + recipients) cannot
 *    be started twice in parallel;
 *  - cross-job duplicate guard (modules/recentSends);
 *  - numbers CONFIRMED not on WhatsApp are skipped before sending;
 *  - `.cc` / 🛑 cancels a job; results so far are kept and a partial report
 *    is delivered; cancelled jobs are never resumed;
 *  - the final report is persisted-by-job and re-delivered if Telegram
 *    delivery failed.
 */
const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');
const { Queue } = require('./queue');
const jobStore = require('./jobStore');
const recentSends = require('./recentSends');
const incoming = require('./incomingDispatcher');
const wa = require('./whatsappManager');
const contactStore = require('./contactStore');
const { ProgressReporter } = require('./progressReporter');
const { broadcast, jidForPhone } = require('../lib/broadcast');
const { renderProgress } = require('../lib/progressView');
const { buildReport, renderReportParts, renderReportFile } = require('../lib/campaignReport');
const { formatPhone } = require('../lib/phone');
const { getTelegramMessenger, sessionManager } = require('./services');
const { STATES } = require('./sessionManager');
const { SS_STOP_BUTTONS, resultButtons, resultButtonsWithAgain, MENU_BUTTON } = require('../lib/menu');
const { makeLogger } = require('./logger');
const settings = require('../settings');

const LOG = makeLogger('BROADCAST');

const DATA_DIR = process.env.BOT_DATA_DIR ? path.resolve(process.env.BOT_DATA_DIR) : path.join(__dirname, '..', 'data');
const JOBS_DIR = path.join(DATA_DIR, 'jobs');

/** Stable identity of a payload — used by the cross-job duplicate guard. */
function payloadKeyForSpec(spec) {
  if (!spec) return '';
  const parts = [spec.type, spec.text, spec.caption, spec.fileName, spec.mimetype, spec.latitude, spec.longitude];
  const body = parts.filter((v) => v !== undefined && v !== null && v !== '').join('\u0000');
  return crypto.createHash('sha1').update(body || 'empty').digest('hex');
}

/** Eyni çat + eyni mesaj + eyni alıcı dəsti = eyni kampaniya. */
function campaignFingerprint(chatId, payloadKey, phones) {
  const body = [String(chatId), payloadKey, ...[...phones].sort()].join('|');
  return crypto.createHash('sha1').update(body).digest('hex');
}

function findActiveDuplicate(fingerprint) {
  if (!fingerprint) return null;
  return jobStore.listActive().find((j) => j.fingerprint === fingerprint) || null;
}

function lookupName(phone) {
  try {
    return contactStore.get(phone)?.name || null;
  } catch {
    return null;
  }
}

const queuedJobIds = new Set();
const reporters = new Map(); // jobId -> ProgressReporter
let activeJobId = null;

const globalQueue = new Queue({
  onItem: async (jobId) => {
    activeJobId = jobId;
    try {
      await executeJob(jobId);
    } catch (e) {
      LOG.error('Job execution error:', jobId, e.message);
      const job = jobStore.read(jobId);
      if (job) {
        jobStore.markInterruptedSafely(job);
        notifyChat(job, `❌ İş #${job.id} xəta səbəbindən dayandırıldı:\n${e.message}\nWhatsApp yenidən qoşulanda avtomatik bərpa olunacaq.`);
      }
    } finally {
      activeJobId = null;
      queuedJobIds.delete(jobId);
      const rep = reporters.get(jobId);
      if (rep) { try { await rep.close(null); } catch {} reporters.delete(jobId); }
      // Broadcast bitdi → gələn sorğuları ən aşağıda ötür
      const j = jobStore.read(jobId);
      if (j && j.chatId) incoming.resume(j.chatId);
    }
  },
  delayMin: 2000,
  delayMax: 4000,
});

// ─── Payload (de)serialization ───

function payloadFromSpec(spec) {
  if (!spec) return null;
  try {
    switch (spec.type) {
      case 'text':
        return { text: spec.text };
      case 'image':
        return { image: fs.readFileSync(spec.file), caption: spec.caption || '' };
      case 'video':
        return { video: fs.readFileSync(spec.file), caption: spec.caption || '', mimetype: spec.mimetype || 'video/mp4' };
      case 'video_note':
        return { video: fs.readFileSync(spec.file), ptt: true };
      case 'gif':
        return { video: fs.readFileSync(spec.file), gifPlayback: true, caption: spec.caption || '', mimetype: spec.mimetype || 'video/mp4' };
      case 'voice':
        return { audio: fs.readFileSync(spec.file), mimetype: spec.mimetype || 'audio/ogg; codecs=opus', ptt: true };
      case 'audio':
        return { audio: fs.readFileSync(spec.file), mimetype: spec.mimetype || 'audio/mpeg', ptt: false, caption: spec.caption || '' };
      case 'document':
        return { document: fs.readFileSync(spec.file), fileName: spec.fileName || 'document', mimetype: spec.mimetype || 'application/octet-stream', caption: spec.caption || '' };
      case 'sticker':
        return { sticker: fs.readFileSync(spec.file) };
      case 'contact':
        return { contacts: spec.contact };
      case 'location':
        return { location: { degreesLatitude: spec.latitude, degreesLongitude: spec.longitude } };
      default:
        return null;
    }
  } catch (e) {
    LOG.error('payloadFromSpec error:', e.message);
    return null;
  }
}

// ─── Notifications ───

function notifyChat(job, text, extra) {
  const m = getTelegramMessenger();
  if (!m || !job.chatId) return null;
  return m.sendText(job.chatId, text, extra || {}).catch((e) => {
    LOG.error('notifyChat failed:', e.message);
    return null;
  });
}

function saveProgressMsgId(jobId, messageId) {
  const fresh = jobStore.read(jobId);
  if (fresh && messageId) {
    fresh.progressMsgId = messageId;
    jobStore.update(fresh);
  }
}

function makeReporter(job) {
  return new ProgressReporter({
    chatId: job.chatId,
    messageId: job.progressMsgId,
    minIntervalMs: settings.progressMinIntervalMs,
    getMessenger: getTelegramMessenger,
    onMessageId: (id) => saveProgressMsgId(job.id, id),
    getView: () => {
      const fresh = jobStore.read(job.id);
      if (!fresh) return null;
      return {
        text: renderProgress(fresh, { footer: '🛑 Dayandırmaq üçün aşağıdakı düyməyə toxunun.' }),
        keyboard: SS_STOP_BUTTONS,
      };
    },
  });
}

/**
 * Progress mesajını (varsa) yekun mətnə çevirir; olmasa yeni mesaj göndərir.
 * Uğursuz olarsa false qaytarır (çağıran təkrar cəhd edə bilər).
 */
async function showFinalMessage(job, text, keyboard) {
  const reporter = reporters.get(job.id);
  if (reporter) {
    await reporter.close({ text, keyboard });
    reporters.delete(job.id);
    if (reporter.finalDelivered) return true;
    // Reporter çatdıra bilmədi → birbaşa cəhd (aşağıda) və uğursuzluq bildirilir

  }
  const m = getTelegramMessenger();
  if (!m || !job.chatId) return false;
  const opts = { reply_markup: { inline_keyboard: keyboard } };
  if (job.progressMsgId) {
    try {
      await m.editMessage(job.chatId, job.progressMsgId, text, opts);
      return true;
    } catch {
      /* yeni mesaj göndərməyə keç */
    }
  }
  try {
    const sent = await m.sendText(job.chatId, text, opts);
    if (sent?.message_id) saveProgressMsgId(job.id, sent.message_id);
    return true;
  } catch (e) {
    LOG.warn('showFinalMessage failed:', e.message);
    return false;
  }
}

// ─── Yekun hesabat ───

function reportKeyboard(job) {
  const failed = (job.targets || []).some((t) => t.status === 'failed');
  return resultButtonsWithAgain(failed ? job.id : null, job.id, job.id);
}

/**
 * Yekun hesabatı çatdırır: xülasə (progress mesajına) + A–D siyahıları
 * (hissələrlə və ya fayl kimi). Hər addım job-da qeyd olunur ki, uğursuzluqdan
 * sonra qaldığı yerdən davam edilsin; heç bir nəticə itmir.
 *
 * @returns {Promise<boolean>} tam çatdırıldısa true
 */
async function deliverReport(jobId) {
  let job = jobStore.read(jobId);
  if (!job) return false;
  const m = getTelegramMessenger();
  const delivery = job.reportDelivery || { summary: false, parts: 0, file: false };

  const report = buildReport(job, { timeZone: settings.reportTimezone });
  const { summary, details } = renderReportParts(report, settings.reportChunkSize);

  const save = () => {
    const fresh = jobStore.read(jobId);
    if (!fresh) return;
    fresh.reportDelivery = delivery;
    jobStore.update(fresh);
  };

  try {
    if (!delivery.summary) {
      const ok = await showFinalMessage(job, summary, reportKeyboard(job));
      if (!ok) throw new Error('summary not delivered');
      delivery.summary = true;
      save();
    }

    const useFile = details.length > settings.reportFileThresholdParts && m && typeof m.sendDocument === 'function';
    if (useFile && !delivery.file && delivery.parts === 0) {
      try {
        await m.sendDocument(job.chatId, Buffer.from(renderReportFile(report), 'utf-8'), `kampaniya-${job.id}.txt`, `📄 Kampaniya #${job.id} — tam hesabat`);
        delivery.file = true;
        save();
      } catch (e) {
        LOG.warn('Report file send failed, falling back to message parts:', e.message);
      }
    }

    if (!delivery.file) {
      for (let i = delivery.parts; i < details.length; i++) {
        if (!m) throw new Error('telegram messenger unavailable');
        await m.sendText(job.chatId, details[i], {});
        delivery.parts = i + 1; // ardıcıllıq və davam etmə üçün
        save();
      }
    }

    job = jobStore.read(jobId);
    if (job) {
      job.reportDelivered = true;
      job.reportDelivery = delivery;
      jobStore.update(job);
    }
    return true;
  } catch (e) {
    LOG.warn(`Report delivery failed for job ${jobId}: ${e.message}`);
    save();
    scheduleReportRetry(jobId);
    return false;
  }
}

const reportRetryTimers = new Map();
function scheduleReportRetry(jobId, delayMs = 60000) {
  const job = jobStore.read(jobId);
  if (!job || job.reportDelivered) return;
  job.reportAttempts = (job.reportAttempts || 0) + 1;
  jobStore.update(job);
  if (job.reportAttempts > 5 || reportRetryTimers.has(jobId)) return;
  const t = setTimeout(() => {
    reportRetryTimers.delete(jobId);
    deliverReport(jobId).catch(() => {});
  }, delayMs * job.reportAttempts);
  if (t.unref) t.unref();
  reportRetryTimers.set(jobId, t);
}

/** Boot-da: çatdırılmamış hesabatları yenidən göndər. */
async function redeliverPendingReports() {
  let n = 0;
  for (const job of jobStore.list()) {
    if ((job.state === 'completed' || job.state === 'cancelled') && job.reportDelivered === false) {
      n++;
      await deliverReport(job.id);
    }
  }
  return n;
}

/**
 * İstifadəçinin istəyi ilə hesabatı YENİDƏN göndər (yeni mesajlar kimi).
 * @returns {Promise<boolean>}
 */
async function resendReport(jobId, chatId) {
  const job = jobStore.read(jobId);
  const m = getTelegramMessenger();
  if (!job || !m || String(job.chatId) !== String(chatId)) return false;
  const report = buildReport(job, { timeZone: settings.reportTimezone });
  const { summary, details } = renderReportParts(report, settings.reportChunkSize);
  try {
    await m.sendText(chatId, summary, { reply_markup: { inline_keyboard: reportKeyboard(job) } });
    if (details.length > settings.reportFileThresholdParts && typeof m.sendDocument === 'function') {
      await m.sendDocument(chatId, Buffer.from(renderReportFile(report), 'utf-8'), `kampaniya-${job.id}.txt`, `📄 Kampaniya #${job.id} — tam hesabat`);
    } else {
      for (const d of details) await m.sendText(chatId, d, {});
    }
    return true;
  } catch (e) {
    LOG.warn('resendReport failed:', e.message);
    return false;
  }
}

// ─── Job execution ───

function cleanupMedia(job) {
  try {
    fs.removeSync(path.join(JOBS_DIR, job.id, 'media'));
  } catch {}
}

/** Əvvəlki proseslərdən "processing" qalan kontaktları "təsdiqlənmədi" et. */
function settleStaleProcessing(job) {
  let changed = false;
  for (const t of job.targets) {
    if (t.status === 'processing') {
      t.status = 'unverified';
      t.error = 'Proses dayandı — göndəriş nəticəsi təsdiqlənmədi (təkrar göndərilmir)';
      changed = true;
    }
  }
  if (changed) {
    jobStore.recount(job);
    jobStore.update(job);
  }
}

/** Ləğv edilmiş job: nəticələr saxlanılır, qismən hesabat çatdırılır. */
async function finalizeCancelled(jobId) {
  let job = jobStore.read(jobId);
  if (!job) return;
  if (job.state !== 'cancelled') jobStore.markCancelled(job);
  job = jobStore.read(jobId);
  cleanupMedia(job);
  if (job.reportDelivered) return;
  await deliverReport(jobId);
}

async function executeJob(jobId) {
  const job = jobStore.read(jobId);
  if (!job) return;
  if (job.state === 'cancelled') {
    await finalizeCancelled(jobId);
    return;
  }
  if (job.state === 'completed') return;

  settleStaleProcessing(job);

  const hasPending = job.targets.some((t) => t.status === 'pending');
  if (!hasPending) {
    // Göndərəcək kontakt yoxdur (məs. hamısı yanlış nömrədir)
    const fresh = jobStore.read(job.id);
    jobStore.markCompleted(fresh);
    await deliverReport(job.id);
    autoCleanSession(fresh.chatId);
    return;
  }

  const sender = wa.getSenderSocket();
  if (!sender || !sender.sock) {
    jobStore.markInterrupted(job);
    notifyChat(job, '⚠️ WhatsApp bağlantısı aktiv deyil — iş bərpaya hazırdır. Qoşulduqda avtomatik davam edəcək.');
    return;
  }

  job.state = 'running';
  jobStore.update(job);

  const payload = payloadFromSpec(job.payloadSpec);
  if (!payload) {
    for (const t of job.targets) {
      if (t.status === 'pending') {
        jobStore.updateTarget(jobStore.read(job.id), t.phone, { status: 'failed', kind: 'permanent', error: 'Media faylı tapılmadı və ya dəstəklənmir' });
      }
    }
    const final = jobStore.read(job.id);
    jobStore.markCompleted(final);
    cleanupMedia(final);
    await deliverReport(job.id);
    return;
  }

  const pending = job.targets.filter((t) => t.status === 'pending');
  const targets = pending.map((t) => ({
    jid: jidForPhone(t.phone),
    label: t.name ? `${t.name} — ${formatPhone(t.phone)}` : formatPhone(t.phone),
    phone: t.phone,
  }));

  const reporter = makeReporter(job);
  reporters.set(job.id, reporter);
  reporter.notify(true);

  const report = await broadcast(sender.sock, targets, payload, {
    isCancelled: () => {
      const fresh = jobStore.read(job.id);
      return !fresh || fresh.state === 'cancelled';
    },
    onProgress: (u) => {
      const fresh = jobStore.read(job.id);
      if (!fresh) return;
      const t = fresh.targets.find((x) => x.phone === u.phone);
      const patch = { status: u.status };
      if (u.registered !== undefined) patch.registered = u.registered;
      switch (u.status) {
        case 'sent':
          patch.ack = u.ack || 'unconfirmed';
          patch.attempts = (t?.attempts || 0) + (u.attempts || 1);
          break;
        case 'failed':
          patch.error = u.error || 'Göndərilmədi';
          patch.kind = u.kind || 'temporary';
          patch.attempts = (t?.attempts || 0) + (u.attempts || 1);
          break;
        case 'unverified':
          patch.error = u.error || 'Göndəriş təsdiqlənmədi';
          patch.attempts = (t?.attempts || 0) + (u.attempts || 1);
          break;
        case 'not_registered':
        case 'skipped':
          patch.error = u.reason || null;
          break;
        default:
          break;
      }
      jobStore.updateTarget(fresh, u.phone, patch);
      reporter.notify(false);
    },
    checkRegistered: settings.waPresenceCheck,
    skipUnregistered: settings.waSkipUnregistered,
    duplicateGuard: {
      isDuplicate: (phone) => recentSends.isDuplicate(phone, job.payloadKey || ''),
      markSent: (phone) => recentSends.markSent(phone, job.payloadKey || ''),
    },
    maxRetries: settings.broadcastMaxRetries,
    retryBaseMs: settings.broadcastRetryBaseMs,
    delayMinMs: settings.broadcastDelayMinMs,
    delayMaxMs: settings.broadcastDelayMaxMs,
    ackTracking: true,
    ackTimeoutMs: settings.waAckTimeoutMs,
  });

  const final = jobStore.read(job.id);
  if (!final) return;

  if (final.state === 'cancelled' || report.cancelled) {
    await reporter.close(null);
    reporters.delete(job.id);
    await finalizeCancelled(job.id);
    return;
  }

  if (report.interrupted) {
    jobStore.markInterrupted(final);
    const c = jobStore.summarize(jobStore.read(job.id));
    await showFinalMessage(
      final,
      `🔄 WhatsApp bağlantısı kəsildi — iş #${final.id} bərpaya hazırdır. Qoşulduqda avtomatik davam edəcək.\n✅ ${c.sent} | ❌ ${c.failed} | 🚫 ${c.not_registered} | ⏳ ${c.pending}`,
      MENU_BUTTON
    );
    return;
  }

  jobStore.markCompleted(final, report);
  await deliverReport(job.id);
  // Media is kept with the job (until retention purge) so the retry button
  // can re-send to failed targets without asking the user for a new file.
  autoCleanSession(final.chatId);
}

function autoCleanSession(chatId) {
  const s = sessionManager.get(chatId);
  if (s.state === STATES.SS_NUMBERS || s.state === STATES.SS_CONTENT) {
    sessionManager.cancel(chatId);
  }
}

// ─── Public API ───

/**
 * Create a job from a built payload and enqueue it.
 *
 * Eyni kampaniya (eyni çat + mesaj + alıcılar) artıq aktivdirsə yenisi
 * yaradılmır: mövcud job `__duplicate: true` işarəsi ilə qaytarılır.
 *
 * @param {{chatId: string, type: string, payloadSpec: object,
 *   targets: Array<{phone: string, name?: string}>,
 *   invalid?: Array<{raw: string, reason: string}>, duplicatesRemoved?: number,
 *   progressMsgId?: number, tempFile?: string|null}} input
 * @returns {object} the created job
 */
function createJob(input) {
  const valid = (input.targets || []).map((t) => ({ phone: t.phone, name: t.name || lookupName(t.phone) }));
  const invalid = (input.invalid || []).map((i) => ({
    phone: null,
    raw: i.raw,
    status: 'invalid',
    error: i.reason || 'Yanlış nömrə',
  }));
  const payloadKey = payloadKeyForSpec(input.payloadSpec);
  const fingerprint = campaignFingerprint(input.chatId, payloadKey, valid.map((t) => t.phone));

  const dup = findActiveDuplicate(fingerprint);
  if (dup) {
    if (input.tempFile) {
      try { fs.removeSync(input.tempFile); } catch {}
    }
    LOG.warn(`Duplicate campaign blocked (existing job ${dup.id})`);
    return { ...dup, __duplicate: true };
  }

  const job = jobStore.create({
    chatId: input.chatId,
    type: input.type,
    payloadSpec: input.payloadSpec,
    targets: [...valid, ...invalid],
    progressMsgId: input.progressMsgId || null,
    fingerprint,
    duplicatesRemoved: input.duplicatesRemoved || 0,
  });
  job.payloadKey = payloadKey;
  jobStore.update(job);

  if (input.tempFile) {
    try {
      const mediaDir = path.join(JOBS_DIR, job.id, 'media');
      fs.ensureDirSync(mediaDir);
      const dest = path.join(mediaDir, path.basename(input.tempFile));
      fs.moveSync(input.tempFile, dest, { overwrite: true });
      job.payloadSpec.file = dest;
      jobStore.update(job);
    } catch (e) {
      LOG.error('Job media move failed:', e.message);
    }
  }

  enqueueJob(job.id);
  return job;
}

function enqueueJob(jobId) {
  if (queuedJobIds.has(jobId)) return false;
  queuedJobIds.add(jobId);
  // Broadcast aktivdir → gələn sorğular bitənə qədər saxlanılır
  const j = jobStore.read(jobId);
  if (j && j.chatId) incoming.pause(j.chatId);
  globalQueue.push(jobId).catch(() => {});
  return true;
}

/**
 * Resume all interrupted jobs (called on boot and whenever a WhatsApp
 * socket connects). Already-queued jobs are never double-enqueued.
 * @returns {number} jobs resumed
 */
function resumeInterruptedJobs() {
  if (!wa.getSenderSocket() || !wa.getSenderSocket().sock) return 0;
  let resumed = 0;
  for (const job of jobStore.listActive()) {
    if (job.state !== 'interrupted') continue;
    if (queuedJobIds.has(job.id)) continue;
    enqueueJob(job.id);
    notifyChat(job, `🔄 İş #${job.id} bərpa edildi — davam edir...`);
    resumed++;
  }
  return resumed;
}

/** Mark 'running' jobs (crash leftovers) as interrupted, then resume. */
function recoverAndResume() {
  const recovered = jobStore.recoverInterrupted();
  for (const job of recovered) {
    LOG.info(`Recovered interrupted job ${job.id}`);
  }
  return resumeInterruptedJobs();
}

/** Cancel every active job belonging to a chat (.cc). */
function cancelChatJobs(chatId) {
  let cancelled = 0;
  const toFinalize = [];
  for (const job of jobStore.list()) {
    if (String(job.chatId) !== String(chatId)) continue;
    if (job.state !== 'running' && job.state !== 'interrupted') continue;
    const fresh = jobStore.read(job.id);
    if (!fresh || fresh.state === 'cancelled') continue;
    jobStore.markCancelled(fresh);
    cleanupMedia(fresh);
    cancelled++;
    if (job.id !== activeJobId) toFinalize.push(job.id);
  }

  const cancelledQueued = (globalQueue.items || []).filter((id) => {
    const j = jobStore.read(id);
    return j && String(j.chatId) === String(chatId) && j.state === 'cancelled';
  });
  const removed = globalQueue.removeWhere((id) => cancelledQueued.includes(id));
  if (removed > 0) LOG.info(`Removed ${removed} queued job(s) for chat ${chatId}`);
  for (const id of cancelledQueued) {
    queuedJobIds.delete(id);
    const j = jobStore.read(id);
    if (j && j.chatId) incoming.resume(j.chatId);
  }

  // İcra olunmayan (növbədə / interrupted) joblar üçün qismən hesabat
  for (const id of toFinalize) {
    finalizeCancelled(id).catch((e) => LOG.warn('finalizeCancelled failed:', e.message));
  }
  return cancelled;
}

/**
 * Retry the failed targets of a completed/interrupted job as a new job.
 * Yalnız "göndərilmədi" (failed) kontaktlar təkrarlanır; "təsdiqlənmədi"
 * kontaktlar dublikat riski səbəbilə avtomatik təkrar göndərilmir.
 * @param {string} jobId
 * @returns {object|null} the new job
 */
function retryFailed(jobId, progressMsgId = null) {
  const old = jobStore.read(jobId);
  if (!old) return null;
  const failed = old.targets.filter((t) => t.status === 'failed' && t.phone);
  if (failed.length === 0) return null;

  const job = jobStore.create({
    chatId: old.chatId,
    type: old.type,
    payloadSpec: old.payloadSpec,
    targets: failed.map((t) => ({ phone: t.phone, name: t.name })),
    progressMsgId: progressMsgId || null,
  });
  job.payloadKey = old.payloadKey || payloadKeyForSpec(job.payloadSpec);
  job.fingerprint = campaignFingerprint(job.chatId, job.payloadKey, failed.map((t) => t.phone));
  jobStore.update(job);

  // Media files may have been purged — re-check before enqueueing.
  const payload = payloadFromSpec(job.payloadSpec);
  if (!payload) {
    const fresh = jobStore.read(job.id);
    for (const t of fresh.targets) {
      jobStore.updateTarget(jobStore.read(job.id), t.phone, { status: 'failed', kind: 'permanent', error: 'Media faylı artıq mövcud deyil — yeni media göndərin' });
    }
    jobStore.markCompleted(jobStore.read(job.id));
    cleanupMedia(fresh);
    notifyChat(fresh, '❌ Yenidən cəhd mümkün olmadı: orijinal media faylı silinib. Yeni mesaj üçün yenidən .ss yazın.');
    return job;
  }

  enqueueJob(job.id);
  return job;
}

/** Graceful shutdown: persist state; running jobs become resumable. */
function shutdown() {
  for (const job of jobStore.listActive()) {
    if (job.state === 'running') {
      jobStore.markInterruptedSafely(job);
      queuedJobIds.delete(job.id);
    }
  }
  for (const t of reportRetryTimers.values()) clearTimeout(t);
  reportRetryTimers.clear();
  globalQueue.cancel();
  LOG.info('Broadcast service shut down; active jobs marked interrupted (resumable).');
}

/**
 * Delete old terminal jobs (retention). Hesabatı çatdırılmamış joblar
 * (nəticələr itməsin) 7 günə qədər saxlanılır.
 */
function purgeOldJobs(maxAgeMs = 24 * 60 * 60 * 1000) {
  const now = Date.now();
  const undeliveredMaxAge = 7 * 24 * 60 * 60 * 1000;
  for (const job of jobStore.list()) {
    if (job.state === 'completed' || job.state === 'cancelled') {
      const finished = new Date(job.finishedAt || job.updatedAt).getTime();
      const limit = job.reportDelivered === false ? undeliveredMaxAge : maxAgeMs;
      if (now - finished > limit) jobStore.deleteJob(job);
    }
  }
}

module.exports = {
  createJob,
  resumeInterruptedJobs,
  recoverAndResume,
  cancelChatJobs,
  retryFailed,
  shutdown,
  purgeOldJobs,
  payloadFromSpec,
  deliverReport,
  redeliverPendingReports,
  resendReport,
  campaignFingerprint,
};

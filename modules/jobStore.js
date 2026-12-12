/**
 * JobStore — persistent bulk-message job state (data/jobs/<id>.json).
 *
 * Every .ss broadcast is a "job". Its full state (targets, per-target
 * status, payload description, progress) is written to disk after every
 * send, so a crash or restart never loses the picture:
 *
 *   - targets: pending / sent / failed / skipped (per target)
 *   - state:   running / interrupted / completed / cancelled
 *
 * Resume flow: a job whose process died while running is found as
 * 'running' on the next boot → marked 'interrupted' → automatically
 * re-queued (already-sent targets are skipped). `.cc` marks a job
 * 'cancelled' — it will never be resumed.
 */
const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');
const { makeLogger } = require('./logger');
const { writeFileAtomic, cleanupTmp } = require('../lib/atomicWrite');
const { TARGET_STATUS, countStatuses } = require('../lib/statuses');

const LOG = makeLogger('JOB-STORE');

const DATA_DIR = process.env.BOT_DATA_DIR ? path.resolve(process.env.BOT_DATA_DIR) : path.join(__dirname, '..', 'data');
const JOBS_DIR = path.join(DATA_DIR, 'jobs');

fs.ensureDirSync(JOBS_DIR);
cleanupTmp(JOBS_DIR);

const STATES = {
  RUNNING: 'running',
  INTERRUPTED: 'interrupted',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
};

function fileFor(id) {
  return path.join(JOBS_DIR, `${String(id).replace(/[^a-zA-Z0-9_-]/g, '')}.json`);
}

function newId() {
  return crypto.randomBytes(4).toString('hex') + Date.now().toString(36);
}

function read(id) {
  try {
    const raw = fs.readFileSync(fileFor(id), 'utf-8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function write(job) {
  try {
    writeFileAtomic(fileFor(job.id), JSON.stringify(job, null, 2));
  } catch (e) {
    LOG.error('Job save failed:', e.message);
  }
}

/**
 * Create a new broadcast job.
 * @param {{chatId: string, type: string, payloadSpec: object, targets: Array<{phone: string, name?: string}>}} input
 * @returns {object} the created job
 */
function create(input) {
  const now = new Date().toISOString();
  const job = {
    id: newId(),
    chatId: String(input.chatId || ''),
    state: STATES.RUNNING,
    type: input.type || 'text',
    payloadSpec: input.payloadSpec || {},
    targets: (input.targets || []).map((t) => ({
      phone: t.phone || null,
      name: t.name || null,
      status: t.status || TARGET_STATUS.PENDING,
      error: t.error || null,
      attempts: 0,
      ...(t.raw ? { raw: String(t.raw).slice(0, 60) } : {}),
    })),
    progressMsgId: input.progressMsgId || null,
    fingerprint: input.fingerprint || null,
    duplicatesRemoved: input.duplicatesRemoved || 0,
    report: null,
    reportDelivered: false,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    finishedAt: null,
    successCount: 0,
    failCount: 0,
    skipCount: 0,
  };
  recount(job);
  write(job);
  return job;
}

function update(job) {
  job.updatedAt = new Date().toISOString();
  write(job);
  return job;
}

/** Sayğacları hədəf statuslarından yenidən hesabla (həmişə ardıcıl). */
function recount(job) {
  const c = countStatuses(job.targets);
  job.successCount = c.sent;
  job.failCount = c.failed + c.invalid + c.unverified;
  job.skipCount = c.skipped + c.not_registered + c.cancelled;
  return c;
}

/** Update one target (by phone) and keep counters consistent. */
function updateTarget(job, phone, patch) {
  const t = job.targets.find((x) => x.phone === phone);
  if (!t) return;
  Object.assign(t, patch);
  if (patch.error) t.error = String(patch.error).slice(0, 300);
  if (patch.status && patch.status !== TARGET_STATUS.FAILED && patch.error === undefined) t.error = null;
  recount(job);
  update(job);
}

/** Tam status cədvəli (processing/sent/failed/…): hesabat və progress üçün. */
function summarize(job) {
  return countStatuses(job.targets);
}

function markCompleted(job, report = {}) {
  job.state = STATES.COMPLETED;
  job.finishedAt = new Date().toISOString();
  recount(job);
  update(job);
}

function markInterrupted(job) {
  job.state = STATES.INTERRUPTED;
  update(job);
}

/**
 * Proses çökəndən sonra: "processing" qalmış kontaktın mesajı göndərilmiş
 * ola bilər — avtomatik təkrar göndərilməz, "təsdiqlənmədi" kimi qeyd olunur.
 */
function markInterruptedSafely(job) {
  for (const t of job.targets) {
    if (t.status === TARGET_STATUS.PROCESSING) {
      t.status = TARGET_STATUS.UNVERIFIED;
      t.error = 'Proses dayandı — göndəriş nəticəsi təsdiqlənmədi (təkrar göndərilmir)';
    }
  }
  recount(job);
  markInterrupted(job);
}

function markCancelled(job) {
  job.state = STATES.CANCELLED;
  job.finishedAt = new Date().toISOString();
  // Göndərilməmiş (gözləyən/emal olunan) kontaktlar ləğv edilmiş sayılır
  for (const t of job.targets) {
    if (t.status === TARGET_STATUS.PENDING) t.status = TARGET_STATUS.CANCELLED;
    else if (t.status === TARGET_STATUS.PROCESSING) {
      t.status = TARGET_STATUS.UNVERIFIED;
      t.error = 'Ləğv zamanı göndəriş nəticəsi təsdiqlənmədi';
    }
  }
  recount(job);
  update(job);
}

function list() {
  try {
    return fs
      .readdirSync(JOBS_DIR)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        try {
          return JSON.parse(fs.readFileSync(path.join(JOBS_DIR, f), 'utf-8'));
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function listActive() {
  return list().filter((j) => j.state === STATES.RUNNING || j.state === STATES.INTERRUPTED);
}

/** Mark all 'running' jobs as 'interrupted' (process died while running). */
function recoverInterrupted() {
  const recovered = [];
  for (const job of listActive()) {
    if (job.state === STATES.RUNNING) {
      markInterruptedSafely(job);
      recovered.push(job);
    }
  }
  return recovered;
}

/** Delete the job file and its media directory. */
function deleteJob(job) {
  try {
    fs.removeSync(fileFor(job.id));
  } catch {}
  try {
    fs.removeSync(path.join(JOBS_DIR, job.id));
  } catch {}
}

/** Reset store (used by tests). */
function _reset() {
  try {
    fs.removeSync(JOBS_DIR);
    fs.ensureDirSync(JOBS_DIR);
  } catch {}
}

module.exports = {
  STATES,
  TARGET_STATUS,
  create,
  read,
  update,
  updateTarget,
  markCompleted,
  markInterrupted,
  markInterruptedSafely,
  markCancelled,
  recount,
  summarize,
  list,
  listActive,
  recoverInterrupted,
  deleteJob,
  _reset,
};

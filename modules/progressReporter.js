/**
 * ProgressReporter — bir job üçün canlı Telegram progress mesajı.
 *
 * Telegram API limitlərinə uyğun:
 *  - redaktələr minimum `minIntervalMs` aralığı ilə (trailing-edge: ən son
 *    vəziyyət mütləq göndərilir);
 *  - mətn dəyişməyibsə redaktə edilmir;
 *  - redaktələr ardıcıl (bir-birini ötməyən) zəncirdə icra olunur;
 *  - close() çağırıldıqdan sonra gec gələn progress redaktəsi son hesabatın
 *    üzərinə yazılmır (yarış vəziyyətinin qarşısı).
 */
const { makeLogger } = require('./logger');

const LOG = makeLogger('PROGRESS');

class ProgressReporter {
  /**
   * @param {object} o
   * @param {string} o.chatId
   * @param {number|null} o.messageId
   * @param {() => (object|null)} o.getView — {text, keyboard} və ya null
   * @param {() => object|null} o.getMessenger
   * @param {(msgId: number) => void} [o.onMessageId]
   * @param {number} [o.minIntervalMs]
   */
  constructor(o) {
    this.chatId = o.chatId;
    this.messageId = o.messageId || null;
    this.getView = o.getView;
    this.getMessenger = o.getMessenger;
    this.onMessageId = o.onMessageId || (() => {});
    this.minIntervalMs = o.minIntervalMs ?? 3000;

    this.closed = false;
    this.lastText = null;
    this.lastAt = 0;
    this.timer = null;
    this.chain = Promise.resolve();
    this.edits = 0;
    this.finalDelivered = null; // close() sonrası: son mətn həqiqətən çatdırıldımı
  }

  /** Yeni vəziyyət barədə xəbər ver (throttle ilə). */
  notify(force = false) {
    if (this.closed) return;
    const wait = this.lastAt + this.minIntervalMs - Date.now();
    if (force || wait <= 0) {
      this._clearTimer();
      this._enqueue(false);
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this._enqueue(false);
      }, wait);
      if (this.timer.unref) this.timer.unref();
    }
  }

  _clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  _enqueue(final, override) {
    this.chain = this.chain.then(() => this._flush(final, override)).catch((e) => {
      LOG.warn('progress flush failed:', e.message);
    });
    return this.chain;
  }

  async _flush(final, override) {
    if (this.closed && !final) return;
    if (final) this.finalDelivered = false;
    const view = override || this.getView();
    if (!view) return;
    if (!final && view.text === this.lastText) return;

    const messenger = this.getMessenger();
    if (!messenger || !this.chatId) return;
    const opts = view.keyboard ? { reply_markup: { inline_keyboard: view.keyboard } } : {};

    this.lastAt = Date.now();
    if (this.messageId) {
      try {
        await messenger.editMessage(this.chatId, this.messageId, view.text, opts);
        this.lastText = view.text;
        this.edits++;
        if (final) this.finalDelivered = true;
        return;
      } catch (e) {
        LOG.warn('progress edit failed, sending a new message:', e.message);
      }
    }
    try {
      const sent = await messenger.sendText(this.chatId, view.text, opts);
      if (sent?.message_id) {
        this.messageId = sent.message_id;
        this.onMessageId(sent.message_id);
      }
      this.lastText = view.text;
      if (final) this.finalDelivered = true;
    } catch (e) {
      LOG.warn('progress send failed:', e.message);
      if (final) this.finalDelivered = false;
    }
  }

  /**
   * Son mətni göndər və reporter-i bağla. Gözləyən redaktələr bitdikdən sonra
   * icra olunur ki, son mesaj həmişə ən son olsun.
   * @param {{text: string, keyboard?: Array}} view
   */
  async close(view) {
    this._clearTimer();
    await this.chain;
    this.closed = true;
    if (view) await this._enqueue(true, view);
    else await this.chain;
    return this.messageId;
  }
}

module.exports = { ProgressReporter };

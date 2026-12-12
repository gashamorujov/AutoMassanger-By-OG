/**
 * callbacks — inline düymələrin callback_data formatı və yoxlanması.
 *
 * Format (Telegram limiti: ≤ 64 bayt):
 *   statik:        .rr | .ss | .gg | cc | menu | pair | qr | logout
 *   namespace:     <ns>:<action>[:<arg>]      ns ∈ { ct, sp }
 *
 * Köhnə mesajlardakı düymələr işləməyə davam etsin deyə mövcud adlar saxlanılıb;
 * naməlum/zədəli callback təhlükəsiz şəkildə rədd edilir (mətn kimi icra OLUNMUR).
 */
const STATIC = new Set(['.rr', '.ss', '.gg', 'cc', 'menu', 'pair', 'qr', 'logout']);

const ARG = {
  none: null,
  phone: /^\d{7,15}$/,
  page: /^\d{1,4}$/,
  jobId: /^[a-zA-Z0-9_-]{1,40}$/,
};

const NAMESPACES = {
  ct: {
    menu: ARG.none, edit: ARG.none, db: ARG.none, sync: ARG.none, search: ARG.none,
    open: ARG.none, back: ARG.none, noop: ARG.none,
    page: ARG.page, view: ARG.phone, rename: ARG.phone, num: ARG.phone, del: ARG.phone,
  },
  sp: {
    send: ARG.none, back: ARG.none, stop: ARG.none,
    retry: ARG.jobId, again: ARG.jobId, report: ARG.jobId,
  },
};

const MAX_BYTES = 64;

/**
 * @param {string} data
 * @returns {{ok: true, kind: 'static'|'ns', name?: string, ns?: string, action?: string, arg?: string|null}
 *   | {ok: false, reason: string}}
 */
function parseCallback(data) {
  if (typeof data !== 'string' || data.length === 0) return { ok: false, reason: 'empty' };
  if (Buffer.byteLength(data, 'utf8') > MAX_BYTES) return { ok: false, reason: 'too-long' };

  if (STATIC.has(data)) return { ok: true, kind: 'static', name: data };

  const [ns, action, ...rest] = data.split(':');
  const actions = NAMESPACES[ns];
  if (!actions || !action || !Object.prototype.hasOwnProperty.call(actions, action)) {
    return { ok: false, reason: 'unknown' };
  }
  const rule = actions[action];
  const arg = rest.length > 0 ? rest.join(':') : null;
  if (rule === null) {
    if (arg !== null) return { ok: false, reason: 'unexpected-arg' };
  } else if (arg === null || !rule.test(arg)) {
    return { ok: false, reason: 'bad-arg' };
  }
  return { ok: true, kind: 'ns', ns, action, arg };
}

/** Bu callback-lər çat kilidini gözləməməlidir (ləğv həmişə dərhal işləməlidir). */
function bypassesLock(data) {
  return data === 'cc' || data === 'sp:stop';
}

/** inline_keyboard-dakı bütün callback_data-ları toplayır (testlər üçün). */
function collectCallbackData(keyboard) {
  const out = [];
  for (const row of keyboard || []) {
    for (const btn of row) if (btn && btn.callback_data) out.push(btn.callback_data);
  }
  return out;
}

module.exports = { parseCallback, bypassesLock, collectCallbackData, STATIC, NAMESPACES, MAX_BYTES };

/**
 * Log safety (#184) — what may be written to a log line.
 *
 * Transaction descriptions, merchant names and raw import rows never go to the
 * logs. Error messages are the usual way they get there: Prisma validation
 * errors repeat the whole (decrypted) query, provider errors quote the request
 * and JSON.parse quotes its input. So a message is dropped unless our own code
 * marked it safe by throwing a SafeError.
 *
 * This module must have ZERO imports: it is loaded by loggers and error paths
 * before the environment is validated.
 */

// Symbol.for: the ESM and CJS builds are separate module instances.
const SAFE_ERROR = Symbol.for('bliss.safeError');

const MAX_FRAMES = 10;
const TOKEN = /^[\w.$:/-]{1,80}$/;
// A real V8 frame ends in file:line:column. A message line that merely starts
// with "at" does not.
const FRAME = /^\s+at (?:.*[(\s])?(?:file:|node:|webpack|\.{0,2}\/|[A-Za-z]:\\)[^\s()]*:\d+:\d+\)?$/;

/**
 * An error whose message was written by us and contains no user data: no
 * description, merchant, row content or third-party text. Ids and counts are fine.
 */
export class SafeError extends Error {
  constructor(message, { code, status, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'SafeError';
    if (code !== undefined) this.code = code;
    if (status !== undefined) this.status = status;
    Object.defineProperty(this, SAFE_ERROR, { value: true });
  }
}

export function isSafeError(error) {
  return Boolean(error && error[SAFE_ERROR]);
}

const token = (value) => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return typeof value === 'string' && TOKEN.test(value) ? value : undefined;
};

function stackFrames(error) {
  if (typeof error.stack !== 'string') return [];
  let stack = error.stack;
  // The stack starts with the message, which can span several lines.
  const message = typeof error.message === 'string' ? error.message : '';
  const at = message ? stack.indexOf(message) : -1;
  if (at >= 0) stack = stack.slice(at + message.length);
  return stack.split('\n').filter((line) => FRAME.test(line)).slice(0, MAX_FRAMES).map((line) => line.trim());
}

/** Compact one-line form, used when the description lands in a template string. */
function label() {
  const parts = [this.name];
  if (this.code !== undefined) parts.push(`code=${this.code}`);
  if (this.providerCode !== undefined) parts.push(`providerCode=${this.providerCode}`);
  if (this.status !== undefined) parts.push(`status=${this.status}`);
  if (this.cause) parts.push(`cause=${this.cause.name}${this.cause.code !== undefined ? `/${this.cause.code}` : ''}`);
  if (this.message !== undefined) return `${parts.join(' ')}: ${this.message}`;
  return this.frames?.length ? `${parts.join(' ')} ${this.frames[0]}` : parts.join(' ');
}

/**
 * What a log line may say about an error: name, code, HTTP status, stack frames
 * and, for a SafeError only, the message. Works as metadata
 * (`{ error: describeError(err) }`) and inside a template string.
 */
export function describeError(error) {
  const out = {};
  if (error === null || error === undefined || (typeof error !== 'object' && typeof error !== 'function')) {
    out.name = `NonError(${error === null ? 'null' : typeof error})`;
  } else {
    out.name = token(error.name) ?? 'Error';
    const code = token(error.code) ?? token(error.errorCode);
    if (code !== undefined) out.code = code;
    const data = error.response?.data;
    const providerCode = token(data?.error_code) ?? token(data?.code) ?? token(data?.error?.code);
    if (providerCode !== undefined) out.providerCode = providerCode;
    const status = [error.status, error.statusCode, error.response?.status].find(Number.isInteger);
    if (status !== undefined) out.status = status;
    if (error.cause && typeof error.cause === 'object') {
      out.cause = { name: token(error.cause.name) ?? 'Error' };
      const causeCode = token(error.cause.code);
      if (causeCode !== undefined) out.cause.code = causeCode;
    }
    if (isSafeError(error)) out.message = error.message;
    const frames = stackFrames(error);
    if (frames.length) out.frames = frames;
  }
  Object.defineProperty(out, 'toString', { value: label, enumerable: false });
  return out;
}

/**
 * A holding's symbol, safe to log. Holdings without a ticker are keyed
 * `<category>:<description>` (asset-aggregator.js): only the category is kept.
 */
export function safeSymbol(symbol) {
  if (typeof symbol !== 'string') return symbol ?? null;
  const at = symbol.indexOf(':');
  return at < 0 ? symbol : `${symbol.slice(0, at)}:[hidden]`;
}

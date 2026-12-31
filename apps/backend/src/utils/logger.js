const winston = require('winston');
const { describeError } = require('@bliss/shared/log-safety');

const SPLAT = Symbol.for('splat');
const MAX_DEPTH = 4;

/** Replaces every raw Error inside a metadata value by its safe description. */
function sanitize(value, depth = 0) {
  if (value instanceof Error) return describeError(value);
  if (!value || typeof value !== 'object' || depth >= MAX_DEPTH) return value;
  if (Array.isArray(value)) return value.map((v) => sanitize(v, depth + 1));
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitize(v, depth + 1)]));
}

/**
 * Second line of defence (#184): call sites pass `describeError(err)`, but a raw
 * Error that slips through must not print its message, which can quote a
 * transaction. Winston merges an Error argument into the entry (it appends
 * `err.message` to the text and copies the stack) before any format runs, so
 * that merge is undone here.
 */
const safeErrors = winston.format((info) => {
  if (info instanceof Error) {
    const described = describeError(info);
    return { level: info.level, message: String(described), error: described, [Symbol.for('level')]: info[Symbol.for('level')] };
  }

  const args = info[SPLAT] || [];
  for (const arg of args) {
    if (!(arg instanceof Error)) continue;
    for (const key of [...Object.keys(arg), 'stack', 'cause']) {
      if (key !== 'level' && key !== 'message') delete info[key];
    }
    if (arg.message && typeof info.message === 'string' && info.message.endsWith(` ${arg.message}`)) {
      info.message = info.message.slice(0, -(arg.message.length + 1));
    }
    info.error = describeError(arg);
  }
  if (info.message instanceof Error) info.message = String(describeError(info.message));

  for (const key of Object.keys(info)) {
    if (key !== 'level' && key !== 'message') info[key] = sanitize(info[key]);
  }
  return info;
});

// Structured JSON format for production — Railway / any 12-factor PaaS parses
// stdout JSON into searchable fields (tenantId, jobId, etc).
const jsonFormat = winston.format.combine(
  winston.format.timestamp(),
  winston.format.errors({ stack: true }),
  winston.format.json(),
);

// Human-readable colorized format for local development.
const devFormat = winston.format.combine(
  winston.format.colorize(),
  winston.format.simple(),
);

// Console-only transport. Container PaaS platforms (Railway, Fly, Render, etc.)
// capture stdout; writing to files inside the container is invisible to
// operators and silently fills the ephemeral disk. We learned this the hard
// way — a previous version added File transports under NODE_ENV=production
// which caused combined.log to grow until it exhausted Railway's ~1GB
// ephemeral filesystem after ~2 days, after which Winston started swallowing
// every log call (no crash, no warning — just silence). If file logging is
// ever needed again, use a rotating transport (winston-daily-rotate-file)
// AND mount a persistent volume — never write unrotated to ephemeral disk.
const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(safeErrors(), jsonFormat),
  transports: [
    new winston.transports.Console({
      format: process.env.NODE_ENV === 'production' ? jsonFormat : devFormat,
    }),
  ],
});

module.exports = logger;

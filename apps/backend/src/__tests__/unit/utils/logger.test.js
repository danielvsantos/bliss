const { Writable } = require('stream');
const winston = require('winston');
const logger = require('../../../utils/logger');

const MARKER = 'MARKER-Corner-Bakery';

/** Everything the logger's own format lets through, as JSON. */
function capture(fn) {
  const lines = [];
  const transport = new winston.transports.Stream({
    stream: new Writable({ write(chunk, _enc, cb) { lines.push(chunk.toString()); cb(); } }),
  });
  logger.add(transport);
  try {
    fn();
  } finally {
    logger.remove(transport);
  }
  return lines.join('');
}

describe('logger: raw errors never print their message (#184)', () => {
  const failure = () => Object.assign(new Error(`query failed for ${MARKER}`), { code: 'P2010', meta: { query: MARKER } });

  it.each([
    ['as the only argument', () => logger.error(failure())],
    ['as metadata', () => logger.error('Job failed', failure())],
    ['inside metadata', () => logger.error('Job failed', { jobId: 'j1', error: failure(), nested: { list: [failure()] } })],
    ['with a cause', () => logger.error('Job failed', new Error('outer', { cause: failure() }))],
  ])('%s', (_label, log) => {
    const out = capture(log);
    expect(out).not.toContain(MARKER);
    expect(out).toContain('Error');
  });

  it('keeps the text, the ids and the error code', () => {
    const entry = JSON.parse(capture(() => logger.warn('Job failed', { jobId: 'j1', error: failure() })));
    expect(entry).toMatchObject({ level: 'warn', message: 'Job failed', jobId: 'j1', error: { name: 'Error', code: 'P2010' } });
    expect(JSON.parse(capture(() => logger.error('Job failed:', failure())))).toMatchObject({ message: 'Job failed:', error: { code: 'P2010' } });
  });
});

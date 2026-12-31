const {
  SafeError, describeError, isSafeError, safeSymbol,
} = require('@bliss/shared/log-safety');

const MARKER = 'MARKER-Corner-Bakery';

const dump = (value) => `${JSON.stringify(value)} ${value}`;

describe('describeError (#184)', () => {
  it('drops the message of any error we did not mark safe', () => {
    const out = describeError(new TypeError(`bad value ${MARKER}`));
    expect(dump(out)).not.toContain(MARKER);
    expect(out.name).toBe('TypeError');
    expect(out.frames[0]).toMatch(/logSafety\.test\.js:\d+:\d+/);
  });

  it('keeps the message of a SafeError', () => {
    const error = new SafeError('Adapter 7 not found', { code: 'NO_ADAPTER' });
    expect(isSafeError(error)).toBe(true);
    expect(error).toBeInstanceOf(Error);
    expect(describeError(error)).toMatchObject({ name: 'SafeError', code: 'NO_ADAPTER', message: 'Adapter 7 not found' });
    expect(`${describeError(error)}`).toBe('SafeError code=NO_ADAPTER: Adapter 7 not found');
  });

  it('keeps no line of a message that spans several lines or imitates a stack frame', () => {
    const error = new Error(`Invalid invocation:\n{\n  name: "${MARKER}"\n    at ${MARKER} (shop)\n}`);
    expect(dump(describeError(error))).not.toContain(MARKER);

    const rewritten = new Error(`first ${MARKER}\n    at ${MARKER}`);
    rewritten.message = 'changed later, so the stack no longer contains it';
    expect(dump(describeError(rewritten))).not.toContain(MARKER);
  });

  it('reads codes and statuses, never a response body', () => {
    const error = Object.assign(new Error(MARKER), {
      name: 'AxiosError',
      code: 'ERR_BAD_REQUEST',
      response: { status: 400, data: { code: 404, message: `symbol ${MARKER} not found` } },
      config: { data: MARKER },
      cause: Object.assign(new Error(MARKER), { code: 'ECONNREFUSED' }),
    });
    const out = describeError(error);
    expect(out).toMatchObject({ name: 'AxiosError', code: 'ERR_BAD_REQUEST', status: 400, providerCode: 404, cause: { name: 'Error', code: 'ECONNREFUSED' } });
    expect(dump(out)).not.toContain(MARKER);
  });

  it('ignores a name or code that is free text', () => {
    const error = Object.assign(new Error('x'), { name: `${MARKER} shop`, code: `${MARKER} and more` });
    expect(dump(describeError(error))).not.toContain(MARKER);
  });

  it.each([[null], [undefined], [MARKER], [42]])('describes a thrown non-error (%p) without its value', (thrown) => {
    expect(describeError(thrown).name).toMatch(/^NonError/);
    expect(dump(describeError(thrown))).not.toContain(MARKER);
  });
});

describe('safeSymbol', () => {
  it('hides the description part of a description-based key only', () => {
    expect(safeSymbol(`Funds:${MARKER}`)).toBe('Funds:[hidden]');
    expect(safeSymbol(`Funds:a:${MARKER}`)).toBe('Funds:[hidden]');
    expect(safeSymbol('AAPL')).toBe('AAPL');
    expect(safeSymbol('EUR/USD')).toBe('EUR/USD');
    expect(safeSymbol(undefined)).toBeNull();
  });
});

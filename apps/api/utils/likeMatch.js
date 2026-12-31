/**
 * SQL `ILIKE '%<term>%'` in JavaScript (#184).
 *
 * Review text is encrypted, so merchant history matches after decryption. It
 * must find exactly what the old query found: Prisma's `contains` does not
 * escape the term, so `%` and `_` act as wildcards and `\` escapes the next
 * character.
 */

const ANY = Symbol('%');
const ONE = Symbol('_');

function parsePattern(term) {
  const chars = [...`%${term.toLowerCase()}%`];
  const tokens = [];
  for (let i = 0; i < chars.length; i += 1) {
    if (chars[i] === '\\') {
      i += 1;
      tokens.push(chars[i]); // the appended % guarantees a next character
    } else if (chars[i] === '%') {
      if (tokens[tokens.length - 1] !== ANY) tokens.push(ANY);
    } else {
      tokens.push(chars[i] === '_' ? ONE : chars[i]);
    }
  }
  return tokens;
}

/** Greedy wildcard match with one backtrack point: no regex, so no ReDoS. */
function matches(tokens, text) {
  let t = 0;
  let p = 0;
  let starAt = -1;
  let resumeAt = 0;
  while (t < text.length) {
    if (p < tokens.length && (tokens[p] === ONE || tokens[p] === text[t])) {
      p += 1;
      t += 1;
    } else if (tokens[p] === ANY) {
      starAt = p;
      p += 1;
      resumeAt = t;
    } else if (starAt >= 0) {
      p = starAt + 1;
      resumeAt += 1;
      t = resumeAt;
    } else {
      return false;
    }
  }
  while (tokens[p] === ANY) p += 1;
  return p === tokens.length;
}

/**
 * @param {string} term
 * @returns {(value: string | null | undefined) => boolean}
 */
export function createContainsMatcher(term) {
  const needle = term.toLowerCase();
  if (!/[%_\\]/.test(needle)) {
    return (value) => typeof value === 'string' && value.toLowerCase().includes(needle);
  }
  const tokens = parsePattern(term);
  return (value) => typeof value === 'string' && matches(tokens, [...value.toLowerCase()]);
}

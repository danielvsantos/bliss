/**
 * Raw-SQL access to the encrypted review fields (#184), shared by the
 * conversion and the key rotation scripts.
 *
 * The field list comes from the `encryptedFields` registry (`sharedSalt`), so a
 * field added there is converted and counted without touching the scripts.
 * Identifiers below only ever come from that registry, never from input.
 */

import { encryptedFields, REVIEW_CIPHERTEXT_PREFIX } from '@bliss/shared/encryption';

/** [{ model, name, config }] */
export const REVIEW_FIELDS = Object.entries(encryptedFields).flatMap(([model, fields]) =>
  Object.entries(fields)
    .filter(([, config]) => config.sharedSalt)
    .map(([name, config]) => ({ model, name, config }))
);

export const REVIEW_MODELS = [...new Set(REVIEW_FIELDS.map((f) => f.model))];

const isCiphertext = ({ name, config }) => (config.json
  ? `(jsonb_typeof("${name}") = 'string' AND "${name}" #>> '{}' LIKE '${REVIEW_CIPHERTEXT_PREFIX}%')`
  : `"${name}" LIKE '${REVIEW_CIPHERTEXT_PREFIX}%'`);

const hasValue = ({ name, config }) => (config.json
  ? `("${name}" IS NOT NULL AND "${name}" NOT IN ('null'::jsonb, '""'::jsonb))`
  : `("${name}" IS NOT NULL AND "${name}" <> '')`);

/** SQL condition: the field holds a value still in the form `from`. */
export const fieldIs = (from, field) => (from === 'readable'
  ? `(${hasValue(field)} AND NOT ${isCiphertext(field)})`
  : `COALESCE(${isCiphertext(field)}, false)`);

/**
 * Counts per field. @returns {Promise<Array<{ model, name, readable, encrypted }>>}
 */
export async function countReviewValues(prisma) {
  const counts = [];
  for (const model of REVIEW_MODELS) {
    const fields = REVIEW_FIELDS.filter((f) => f.model === model);
    const columns = fields.flatMap((f) => [
      `count(*) FILTER (WHERE ${fieldIs('readable', f)})::int AS "${f.name}_readable"`,
      `count(*) FILTER (WHERE ${fieldIs('encrypted', f)})::int AS "${f.name}_encrypted"`,
    ]);
    const [row] = await prisma.$queryRawUnsafe(`SELECT ${columns.join(', ')} FROM "${model}"`);
    for (const f of fields) {
      counts.push({ model, name: f.name, readable: row[`${f.name}_readable`], encrypted: row[`${f.name}_encrypted`] });
    }
  }
  return counts;
}

export const totalOf = (counts, key) => counts.reduce((sum, c) => sum + c[key], 0);

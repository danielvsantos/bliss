/**
 * Groups row ids by the exact text of one (decrypted) field, for matching that
 * SQL can no longer do on encrypted review text (#184).
 *
 * @param {Array<{ id: string }>} rows
 * @param {string} field
 * @returns {Map<string, string[]>}
 */
export function groupIdsByText(rows, field) {
  const groups = new Map();
  for (const row of rows) {
    const text = row[field];
    if (text === null || text === undefined) continue;
    if (!groups.has(text)) groups.set(text, []);
    groups.get(text).push(row.id);
  }
  return groups;
}

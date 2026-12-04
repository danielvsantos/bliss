import path from 'path';

/**
 * Smart-import file naming (#78). The client's filename is attacker-controlled
 * and must never become part of a storage path: a `../` name escaped
 * LOCAL_STORAGE_DIR. Storage keys use a server UUID plus the extension below;
 * the original name is kept only as display metadata.
 */
const ALLOWED_EXTENSIONS = new Set(['.csv', '.xlsx', '.xls']);
const EXTENSION_BY_MIME = {
  'text/csv': '.csv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-excel': '.xls',
};

/**
 * Extension for the storage key: the client's extension when allow-listed,
 * otherwise the one implied by the (already allow-listed) MIME type. The
 * worker picks its parser from this extension.
 */
export function storageExtension(file) {
  const ext = path.extname(String(file?.originalFilename || '')).toLowerCase();
  if (ALLOWED_EXTENSIONS.has(ext)) return ext;
  return EXTENSION_BY_MIME[file?.mimetype] || '.csv';
}

/** Base name only, control characters removed, at most 255 characters. */
export function displayFileName(name) {
  const base = path.basename(String(name || '').replace(/\\/g, '/'));
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 255);
  return clean && clean !== '.' && clean !== '..' ? clean : 'unknown.csv';
}


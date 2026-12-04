import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { LocalStorageAdapter } from '../../../../../packages/shared/src/storage/LocalStorageAdapter.js';

describe('LocalStorageAdapter path containment (#78)', () => {
  let base: string;
  let outside: string;
  let src: string;
  let adapter: LocalStorageAdapter;

  beforeEach(() => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bliss-storage-'));
    base = path.join(root, 'uploads');
    outside = path.join(root, 'outside.txt');
    src = path.join(root, 'src.csv');
    fs.mkdirSync(base);
    fs.writeFileSync(src, 'a,b\n');
    process.env.LOCAL_STORAGE_DIR = base;
    adapter = new LocalStorageAdapter();
  });

  afterEach(() => {
    delete process.env.LOCAL_STORAGE_DIR;
  });

  it('stores a normal key under the base directory', async () => {
    await adapter.uploadFile(src, 'imports/t1/abc.csv');
    expect(fs.existsSync(path.join(base, 'imports/t1/abc.csv'))).toBe(true);
  });

  it.each([
    '../outside.txt',
    'imports/t1/uuid-../../../../../outside.txt',
    '/etc/passwd',
    'imports/../../outside.txt',
    '',
  ])('refuses %j on upload, download and delete', async (key) => {
    await expect(adapter.uploadFile(src, key)).rejects.toThrow(/Invalid storage key/);
    await expect(adapter.downloadFile(key, path.join(base, 'dl.csv'))).rejects.toThrow(/Invalid storage key/);
    await expect(adapter.deleteFile(key)).rejects.toThrow(/Invalid storage key/);
    expect(fs.existsSync(outside)).toBe(false);
  });
});

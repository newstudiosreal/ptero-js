import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { extractBackupArchive } from './backupImport';

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'ptero-import-')); }

test('import zip valido', async () => {
    const dir = tmp(); const zip = new AdmZip();
    zip.addFile('server.properties', Buffer.from('motd=Canyon'));
    zip.addFile('world/level.dat', Buffer.from('x'));
    const archive = path.join(dir, 'backup.zip'); zip.writeZip(archive);
    const dest = path.join(dir, 'server');
    const r = await extractBackupArchive(archive, dest);
    assert.equal(r.files, 2);
    assert.equal(fs.readFileSync(path.join(dest, 'server.properties'), 'utf8'), 'motd=Canyon');
});

test('zip-slip bloccato', async () => {
    const dir = tmp(); const zip = new AdmZip();
    zip.addFile('evil.txt', Buffer.from('x')); zip.getEntries()[0].entryName = '../evil.txt';
    const archive = path.join(dir, 'evil.zip'); zip.writeZip(archive);
    await assert.rejects(extractBackupArchive(archive, path.join(dir, 'server')), /Zip-slip|non valido/);
    assert.equal(fs.existsSync(path.join(dir, 'evil.txt')), false);
});

test('archivio corrotto rifiutato', async () => {
    const dir = tmp(); const archive = path.join(dir, 'bad.zip');
    fs.writeFileSync(archive, 'non uno zip');
    await assert.rejects(extractBackupArchive(archive, path.join(dir, 'server')));
});

test('limite decompresso applicato', async () => {
    const dir = tmp(); const zip = new AdmZip();
    zip.addFile('big.bin', Buffer.alloc(2048));
    const archive = path.join(dir, 'big.zip'); zip.writeZip(archive);
    await assert.rejects(
        extractBackupArchive(archive, path.join(dir, 'server'), { maxEntries: 10, maxUncompressedBytes: 1024 }),
        /troppo grande/
    );
});

import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import * as tar from 'tar';

export interface ImportLimits { maxEntries: number; maxUncompressedBytes: number }
export const defaultImportLimits = (): ImportLimits => ({
    maxEntries: Number(process.env.BACKUP_IMPORT_MAX_ENTRIES || 100_000),
    maxUncompressedBytes: Number(process.env.BACKUP_IMPORT_MAX_UNCOMPRESSED_MB || 10_240) * 1024 * 1024,
});

function safeTarget(root: string, entry: string): string {
    const clean = entry.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!clean || clean.startsWith('/') || /^[a-zA-Z]:/.test(clean)) throw new Error(`Percorso non valido nell'archivio: ${entry}`);
    const target = path.resolve(root, clean);
    const rel = path.relative(path.resolve(root), target);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Zip-slip bloccato: ${entry}`);
    // Symlink già presenti nel percorso non devono far uscire dalla root.
    let cur = path.resolve(root);
    for (const part of rel.split(path.sep).filter(Boolean)) {
        cur = path.join(cur, part);
        if (fs.existsSync(cur) && fs.lstatSync(cur).isSymbolicLink()) throw new Error(`Symlink bloccato: ${entry}`);
    }
    return target;
}

export async function extractBackupArchive(archivePath: string, destDir: string, limits = defaultImportLimits()): Promise<{ files: number; bytes: number }> {
    fs.mkdirSync(destDir, { recursive: true });
    const lower = archivePath.toLowerCase();
    let files = 0, bytes = 0;
    const account = (size: number) => {
        files++; bytes += size;
        if (files > limits.maxEntries) throw new Error('Archivio con troppi file (limite BACKUP_IMPORT_MAX_ENTRIES)');
        if (bytes > limits.maxUncompressedBytes) throw new Error('Archivio troppo grande decompresso (limite BACKUP_IMPORT_MAX_UNCOMPRESSED_MB)');
    };
    if (lower.endsWith('.zip')) {
        let zip: AdmZip;
        try { zip = new AdmZip(archivePath); } catch { throw new Error('Archivio zip corrotto o non valido'); }
        const entries = zip.getEntries();
        // Valida tutto prima di scrivere.
        for (const e of entries) {
            const mode = (e.attr >>> 16) & 0xffff;
            if ((mode & 0o170000) === 0o120000) throw new Error(`Symlink nell'archivio bloccato: ${e.entryName}`);
            safeTarget(destDir, e.entryName);
            if (!e.isDirectory) account(e.header.size);
        }
        for (const e of entries) {
            const target = safeTarget(destDir, e.entryName);
            if (e.isDirectory) { fs.mkdirSync(target, { recursive: true }); continue; }
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, e.getData());
        }
        return { files, bytes };
    }
    if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
        const seen: { p: string; size: number; type: string }[] = [];
        try {
            await tar.t({ file: archivePath, onentry: (e: any) => { seen.push({ p: e.path, size: e.size || 0, type: e.type }); } });
        } catch { throw new Error('Archivio tar.gz corrotto o non valido'); }
        for (const e of seen) {
            if (/link/i.test(e.type)) throw new Error(`Link nell'archivio bloccato: ${e.p}`);
            safeTarget(destDir, e.p);
            if (e.type === 'File') account(e.size);
        }
        await tar.x({ file: archivePath, cwd: destDir, preservePaths: false, filter: (p: string) => { safeTarget(destDir, p); return true; } });
        return { files, bytes };
    }
    throw new Error('Formato non supportato: usa .zip o .tar.gz');
}

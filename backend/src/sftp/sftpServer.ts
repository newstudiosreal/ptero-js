import fs from 'node:fs';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import ssh2, { type Connection, type SFTPWrapper } from 'ssh2';
const { Server, utils } = ssh2;
import { config } from '../config/index';
import { db } from '../database/connection';
import { getUserServerPermissions, hasPermission } from '../auth/permissions';
import { resolveServerPath, PathTraversalError } from '../files/pathSafety';
import { logger } from '../utils/logger';

const { OPEN_MODE, STATUS_CODE } = utils.sftp;

export interface SftpAuthResult { rootDir: string; username: string; serverUuid: string }
export type SftpAuthenticator = (username: string, password: string, ip: string) => Promise<SftpAuthResult | null>;

export function parseSftpUsername(raw: string): { username: string; serverShort: string } | null {
    const idx = raw.lastIndexOf('.');
    if (idx <= 0 || idx === raw.length - 1) return null;
    const username = raw.slice(0, idx).trim();
    const serverShort = raw.slice(idx + 1).trim().toLowerCase();
    if (!username || !/^[a-f0-9]{8}$/.test(serverShort)) return null;
    return { username, serverShort };
}

function normalizeBcryptHash(hash: string): string {
    return hash.startsWith('$2y$') ? '$2a$' + hash.slice(4) : hash;
}

/** Default authenticator: panel password (bcrypt) + owner/root/subuser file.sftp. Fail closed. */
export const panelAuthenticator: SftpAuthenticator = async (rawUsername, password) => {
    const parsed = parseSftpUsername(rawUsername);
    if (!parsed || !password) return null;
    const user = await db.queryOne<any>('SELECT * FROM users WHERE LOWER(username) = ?', [parsed.username.toLowerCase()]);
    if (!user || !(await bcrypt.compare(password, normalizeBcryptHash(String(user.password))))) return null;
    const server = await db.queryOne<any>('SELECT * FROM servers WHERE LOWER(uuidShort) = ?', [parsed.serverShort]);
    if (!server) return null;
    const perms = await getUserServerPermissions(user, server);
    if (!hasPermission(perms, 'file.sftp')) return null;
    const rootDir = path.join(config.paths.serversDir, String(server.uuid));
    fs.mkdirSync(rootDir, { recursive: true });
    return { rootDir, username: String(user.username), serverUuid: String(server.uuid) };
};

class LoginRateLimiter {
    private attempts = new Map<string, { count: number; lockedUntil: number }>();
    constructor(private max = 5, private windowMs = 5 * 60_000) {}
    isLocked(key: string): boolean {
        const e = this.attempts.get(key);
        return !!e && e.lockedUntil > Date.now();
    }
    fail(key: string): void {
        const now = Date.now();
        const e = this.attempts.get(key) || { count: 0, lockedUntil: 0 };
        e.count++;
        if (e.count >= this.max) { e.lockedUntil = now + this.windowMs; e.count = 0; }
        this.attempts.set(key, e);
    }
    success(key: string): void { this.attempts.delete(key); }
}

function loadOrGenerateHostKey(keyPath: string): Buffer {
    if (fs.existsSync(keyPath)) return fs.readFileSync(keyPath);
    const { private: priv } = utils.generateKeyPairSync('ed25519');
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    fs.writeFileSync(keyPath, priv, { mode: 0o600 });
    return Buffer.from(priv);
}

interface Handle { fd?: number; dirPath?: string; readDone?: boolean }

function attrsFromStat(st: fs.Stats) {
    return { mode: st.mode, uid: 0, gid: 0, size: st.size, atime: Math.floor(st.atimeMs / 1000), mtime: Math.floor(st.mtimeMs / 1000) };
}
function longname(name: string, st: fs.Stats): string {
    const type = st.isDirectory() ? 'd' : st.isSymbolicLink() ? 'l' : '-';
    const perms = (st.mode & 0o777).toString(8).padStart(3, '0');
    const rwx = perms.split('').map(d => { const n = Number(d); return `${n & 4 ? 'r' : '-'}${n & 2 ? 'w' : '-'}${n & 1 ? 'x' : '-'}`; }).join('');
    return `${type}${rwx} 1 owner group ${st.size} Jan 1 00:00 ${name}`;
}
function statusForError(err: any): number {
    if (err instanceof PathTraversalError) return STATUS_CODE.PERMISSION_DENIED;
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return STATUS_CODE.NO_SUCH_FILE;
    if (err?.code === 'EACCES' || err?.code === 'EPERM') return STATUS_CODE.PERMISSION_DENIED;
    return STATUS_CODE.FAILURE;
}

function attachSftp(sftp: SFTPWrapper, rootDir: string): void {
    const handles = new Map<string, Handle>();
    let nextId = 1;
    const newHandle = (h: Handle): Buffer => { const id = String(nextId++); handles.set(id, h); return Buffer.from(id); };
    const resolve = (p: string) => resolveServerPath(rootDir, p.startsWith('/') ? p : '/' + p);

    sftp.on('OPEN', (reqid: number, filename: string, flags: number, _attrs: any) => {
        try {
            const target = resolve(filename);
            let mode = 'r';
            if (flags & OPEN_MODE.WRITE) mode = flags & OPEN_MODE.APPEND ? 'a' : (flags & OPEN_MODE.CREAT ? 'w+' : 'r+');
            if ((flags & OPEN_MODE.EXCL) && fs.existsSync(target)) { sftp.status(reqid, STATUS_CODE.FAILURE); return; }
            const fd = fs.openSync(target, mode);
            sftp.handle(reqid, newHandle({ fd }));
        } catch (err) { sftp.status(reqid, statusForError(err)); }
    });
    sftp.on('READ', (reqid: number, handle: Buffer, offset: number, length: number) => {
        const h = handles.get(handle.toString());
        if (!h || h.fd === undefined) { sftp.status(reqid, STATUS_CODE.FAILURE); return; }
        try {
            const buf = Buffer.alloc(length);
            const bytes = fs.readSync(h.fd, buf, 0, length, offset);
            if (bytes === 0) sftp.status(reqid, STATUS_CODE.EOF);
            else sftp.data(reqid, buf.subarray(0, bytes));
        } catch (err) { sftp.status(reqid, statusForError(err)); }
    });
    sftp.on('WRITE', (reqid: number, handle: Buffer, offset: number, data: Buffer) => {
        const h = handles.get(handle.toString());
        if (!h || h.fd === undefined) { sftp.status(reqid, STATUS_CODE.FAILURE); return; }
        try { fs.writeSync(h.fd, data, 0, data.length, offset); sftp.status(reqid, STATUS_CODE.OK); }
        catch (err) { sftp.status(reqid, statusForError(err)); }
    });
    sftp.on('CLOSE', (reqid: number, handle: Buffer) => {
        const h = handles.get(handle.toString());
        if (h?.fd !== undefined) { try { fs.closeSync(h.fd); } catch {} }
        handles.delete(handle.toString());
        sftp.status(reqid, STATUS_CODE.OK);
    });
    sftp.on('OPENDIR', (reqid: number, p: string) => {
        try { const target = resolve(p); if (!fs.statSync(target).isDirectory()) throw Object.assign(new Error('not dir'), { code: 'ENOTDIR' }); sftp.handle(reqid, newHandle({ dirPath: target })); }
        catch (err) { sftp.status(reqid, statusForError(err)); }
    });
    sftp.on('READDIR', (reqid: number, handle: Buffer) => {
        const h = handles.get(handle.toString());
        if (!h?.dirPath) { sftp.status(reqid, STATUS_CODE.FAILURE); return; }
        if (h.readDone) { sftp.status(reqid, STATUS_CODE.EOF); return; }
        h.readDone = true;
        try {
            const entries = fs.readdirSync(h.dirPath).map(name => {
                const st = fs.lstatSync(path.join(h.dirPath!, name));
                return { filename: name, longname: longname(name, st), attrs: attrsFromStat(st) };
            });
            if (entries.length === 0) sftp.status(reqid, STATUS_CODE.EOF);
            else sftp.name(reqid, entries);
        } catch (err) { sftp.status(reqid, statusForError(err)); }
    });
    const statHandler = (lstat: boolean) => (reqid: number, p: string) => {
        try { const st = lstat ? fs.lstatSync(resolve(p)) : fs.statSync(resolve(p)); sftp.attrs(reqid, attrsFromStat(st)); }
        catch (err) { sftp.status(reqid, statusForError(err)); }
    };
    sftp.on('STAT', statHandler(false));
    sftp.on('LSTAT', statHandler(true));
    sftp.on('FSTAT', (reqid: number, handle: Buffer) => {
        const h = handles.get(handle.toString());
        if (!h || h.fd === undefined) { sftp.status(reqid, STATUS_CODE.FAILURE); return; }
        try { sftp.attrs(reqid, attrsFromStat(fs.fstatSync(h.fd))); } catch (err) { sftp.status(reqid, statusForError(err)); }
    });
    const simple = (fn: (p: string) => void) => (reqid: number, p: string) => {
        try { fn(resolve(p)); sftp.status(reqid, STATUS_CODE.OK); } catch (err) { sftp.status(reqid, statusForError(err)); }
    };
    sftp.on('MKDIR', simple(p => fs.mkdirSync(p)));
    sftp.on('RMDIR', simple(p => fs.rmdirSync(p)));
    sftp.on('REMOVE', simple(p => fs.unlinkSync(p)));
    sftp.on('RENAME', (reqid: number, oldP: string, newP: string) => {
        try { fs.renameSync(resolve(oldP), resolve(newP)); sftp.status(reqid, STATUS_CODE.OK); }
        catch (err) { sftp.status(reqid, statusForError(err)); }
    });
    sftp.on('REALPATH', (reqid: number, p: string) => {
        try {
            const target = resolve(p);
            const rel = '/' + path.relative(path.resolve(rootDir), target).split(path.sep).join('/');
            sftp.name(reqid, [{ filename: rel === '/.' ? '/' : rel, longname: rel, attrs: attrsFromStat(fs.statSync(rootDir)) }]);
        } catch (err) { sftp.status(reqid, statusForError(err)); }
    });
    sftp.on('SETSTAT', (reqid: number) => sftp.status(reqid, STATUS_CODE.OK));
    sftp.on('FSETSTAT', (reqid: number) => sftp.status(reqid, STATUS_CODE.OK));
}

export interface SftpServerOptions {
    port?: number; host?: string; hostKeyPath?: string;
    authenticator?: SftpAuthenticator;
}

export function createSftpServer(opts: SftpServerOptions = {}): InstanceType<typeof Server> {
    const authenticator = opts.authenticator || panelAuthenticator;
    const limiter = new LoginRateLimiter();
    const hostKey = loadOrGenerateHostKey(opts.hostKeyPath || path.join(config.paths.storageDir, '.sftp-host-key'));
    const server = new Server({ hostKeys: [hostKey] }, (client: Connection, info: any) => {
        const ip = info?.ip || 'unknown';
        let auth: SftpAuthResult | null = null;
        client.on('authentication', async (ctx: any) => {
            // WinSCP usa spesso keyboard-interactive: chiedi la password con un prompt.
            if (ctx.method === 'keyboard-interactive') {
                ctx.prompt([{ prompt: 'Password: ', echo: false }], async (answers: string[]) => {
                    ctx.password = answers?.[0] || '';
                    await handlePasswordAuth(ctx);
                });
                return;
            }
            if (ctx.method !== 'password') { ctx.reject(['password', 'keyboard-interactive']); return; }
            await handlePasswordAuth(ctx);
        });
        const handlePasswordAuth = async (ctx: any) => {
            const key = `${ip}|${String(ctx.username).toLowerCase()}`;
            if (limiter.isLocked(key)) { logger.warn('SFTP login locked (rate limit)', { ip, username: ctx.username }); ctx.reject(['password', 'keyboard-interactive']); return; }
            try {
                auth = await authenticator(ctx.username, ctx.password, ip);
            } catch (err) {
                logger.error('SFTP auth error (fail closed)', { ip, username: ctx.username, error: String(err) });
                auth = null;
            }
            if (!auth) { limiter.fail(key); logger.warn('SFTP login failed', { ip, username: ctx.username }); ctx.reject(['password', 'keyboard-interactive']); return; }
            limiter.success(key);
            logger.info('SFTP login ok', { ip, username: auth.username, server: auth.serverUuid });
            ctx.accept();
        };
        client.on('ready', () => {
            client.on('session', (accept: any, reject: any) => {
                const session = accept();
                session.on('sftp', (acceptSftp: any) => {
                    if (!auth) { reject(); return; }
                    attachSftp(acceptSftp(), auth.rootDir);
                });
                // No shell, exec, pty, env, forwarding: reject everything else.
                for (const ev of ['shell', 'exec', 'pty', 'env', 'signal', 'auth-agent', 'x11']) {
                    session.on(ev, (_a: any, rej: any) => rej());
                }
            });
            client.on('tcpip', (_a: any, rej: any) => rej());
        });
        client.on('error', (err: Error) => logger.warn('SFTP client error', { ip, error: err.message }));
    });
    return server;
}

export function startSftpServer(): InstanceType<typeof Server> | null {
    if (!config.sftp.enabled) { logger.info('SFTP server disabled (SFTP_ENABLED=false)'); return null; }
    const server = createSftpServer({ port: config.sftp.port, host: config.sftp.host });
    server.on('error', (err: Error) => logger.error('SFTP server error', { error: err.message }));
    server.listen(config.sftp.port, config.sftp.host, () => {
        logger.info(`SFTP server listening on ${config.sftp.host}:${config.sftp.port}`);
    });
    return server;
}

import { test, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ssh2 from 'ssh2';
const { Client } = ssh2;
import { createSftpServer, parseSftpUsername } from './sftpServer';

let root: string; let outside: string; let server: any; let port: number;
const PASSWORD = 'correct-password';

before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sftp-root-'));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'sftp-outside-'));
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'segreto');
    fs.symlinkSync(outside, path.join(root, 'escape-link'));
    server = createSftpServer({
        hostKeyPath: path.join(root, '.hostkey'),
        authenticator: async (username, password) => {
            const parsed = parseSftpUsername(username);
            if (!parsed || parsed.username !== 'ale' || parsed.serverShort !== 'cb67b13f' || password !== PASSWORD) return null;
            return { rootDir: root, username: 'ale', serverUuid: 'cb67b13f-test' };
        },
    });
    await new Promise<void>(res => server.listen(0, '127.0.0.1', res));
    port = server.address().port;
});
after(() => server.close());

function connect(password: string): Promise<any> {
    return new Promise((resolve, reject) => {
        const c = new Client();
        c.on('ready', () => resolve(c));
        c.on('error', reject);
        c.connect({ host: '127.0.0.1', port, username: 'ale.cb67b13f', password });
    });
}
function sftpOf(c: any): Promise<any> {
    return new Promise((resolve, reject) => c.sftp((err: any, sftp: any) => err ? reject(err) : resolve(sftp)));
}
const call = (fn: any, ...args: any[]) => new Promise<any>((resolve, reject) =>
    fn(...args, (err: any, ...rest: any[]) => err ? reject(err) : resolve(rest.length <= 1 ? rest[0] : rest)));

test('parse username', () => {
    assert.deepEqual(parseSftpUsername('ale.cb67b13f'), { username: 'ale', serverShort: 'cb67b13f' });
    assert.equal(parseSftpUsername('ale'), null);
    assert.equal(parseSftpUsername('ale.xyz'), null);
});

test('auth errata rifiutata', async () => {
    await assert.rejects(connect('sbagliata'));
});

test('upload/download/list/mkdir/rename/delete + jail', async () => {
    const c = await connect(PASSWORD);
    const sftp = await sftpOf(c);
    await call(sftp.writeFile.bind(sftp), '/prova.txt', 'ciao canyon');
    const data = await call(sftp.readFile.bind(sftp), '/prova.txt');
    assert.equal(data.toString(), 'ciao canyon');
    await call(sftp.mkdir.bind(sftp), '/cartella');
    await call(sftp.rename.bind(sftp), '/prova.txt', '/cartella/spostato.txt');
    const list = await call(sftp.readdir.bind(sftp), '/cartella');
    assert.equal(list[0].filename, 'spostato.txt');
    const st = await call(sftp.stat.bind(sftp), '/cartella/spostato.txt');
    assert.equal(st.size, 11);
    // Jail: traversal e symlink escape bloccati
    await assert.rejects(call(sftp.readFile.bind(sftp), '/../secret.txt'));
    await assert.rejects(call(sftp.readFile.bind(sftp), '/escape-link/secret.txt'));
    await call(sftp.unlink.bind(sftp), '/cartella/spostato.txt');
    await call(sftp.rmdir.bind(sftp), '/cartella');
    c.end();
});

test('shell/exec rifiutati', async () => {
    const c = await connect(PASSWORD);
    await assert.rejects(new Promise((resolve, reject) =>
        c.exec('id', (err: any, stream: any) => err ? reject(err) : resolve(stream))));
    c.end();
});

test('keyboard-interactive (WinSCP) + realpath/setstat', async () => {
    const c: any = await new Promise((resolve, reject) => {
        const client = new Client();
        client.on('ready', () => resolve(client));
        client.on('error', reject);
        client.on('keyboard-interactive', (_n: any, _i: any, _l: any, _p: any, finish: any) => finish([PASSWORD]));
        client.connect({ host: '127.0.0.1', port, username: 'ale.cb67b13f', tryKeyboard: true,
            authHandler: ['keyboard-interactive'] });
    });
    const sftp = await sftpOf(c);
    const real = await call(sftp.realpath.bind(sftp), '/');
    assert.equal(real, '/');
    await call(sftp.writeFile.bind(sftp), '/winscp.txt', 'ok');
    await call(sftp.setstat.bind(sftp), '/winscp.txt', { mode: 0o644 });
    const st = await call(sftp.stat.bind(sftp), '/winscp.txt');
    assert.equal(st.size, 2);
    c.end();
});

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { after, before, test } = require('node:test');

const sqlite3 = require('sqlite3').verbose();
const sharp = require('sharp');

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nfilesystem-test-'));
const dataDir = path.join(testRoot, 'data');
const uploadDir = path.join(testRoot, 'uploads');

process.env.DATA_DIR = dataDir;
process.env.UPLOAD_DIR = uploadDir;
process.env.JWT_SECRET = 'test-only-secret-that-is-longer-than-32-bytes';
process.env.AUTH_CODE_SECRET = 'test-only-code-secret-that-is-longer-than-32-bytes';
process.env.TOKEN_EXPIRES_IN = '10m';
process.env.ALLOW_REGISTER = 'true';
process.env.USER_QUOTA_BYTES = String(1024 * 1024 * 1024);
process.env.MIN_FREE_BYTES = '0';
process.env.DRIVE_PAGE_SIZE = '200';
process.env.AUTH_RATE_LIMIT = '1000';
process.env.NODE_ENV = 'test';

let appModule;
let dbModule;
let storageModule;
let mailerModule;
let baseUrl;
let aliceToken;
let bobToken;

async function api(urlPath, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${baseUrl}${urlPath}`, {
    method: options.method || 'GET',
    headers,
    body: options.body === undefined ? options.form : JSON.stringify(options.body),
  });
  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await response.json() : Buffer.from(await response.arrayBuffer());
  return { response, data };
}

async function requestCode(email, purpose, inviteCode) {
  mailerModule.clearTestOutbox();
  const body = { email, purpose };
  if (inviteCode) body.inviteCode = inviteCode;
  const requested = await api('/auth/email-codes', { method: 'POST', body });
  assert.equal(requested.response.status, 202);
  const outbox = mailerModule.getTestOutbox();
  assert.equal(outbox.length, 1);
  return outbox[0].code;
}

async function registerAndLogin(label, password = 'password-123') {
  const email = `${label}@example.com`;
  // 已有用户后注册必须消耗邀请码：测试内直接落库生成一枚。
  let inviteCode;
  const userCount = await dbModule.get('SELECT COUNT(*) AS total FROM users');
  if (userCount.total > 0) {
    const inviter = await dbModule.get('SELECT id FROM users ORDER BY id LIMIT 1');
    inviteCode = crypto.randomBytes(8).toString('hex').slice(0, 12).toUpperCase();
    await dbModule.run('INSERT INTO invite_codes(code, created_by) VALUES (?, ?)', [inviteCode, inviter.id]);
  }
  const code = await requestCode(email, 'register', inviteCode);
  const body = { email, password, code };
  if (inviteCode) body.inviteCode = inviteCode;
  const registration = await api('/auth/register', { method: 'POST', body });
  assert.equal(registration.response.status, 201);
  const login = await api('/auth/login', { method: 'POST', body: { email, password } });
  assert.equal(login.response.status, 200);
  return login.data.token;
}

async function upload(token, name, content, folderId = null) {
  const form = new FormData();
  form.append('folderId', folderId === null ? '' : String(folderId));
  form.append('files', new Blob([content], { type: 'application/octet-stream' }), name);
  return api('/files/upload', { method: 'POST', token, form });
}

async function createFolder(token, name, parentId = null) {
  const result = await api('/drive/folder', {
    method: 'POST',
    token,
    body: { name, parentId },
  });
  assert.equal(result.response.status, 200);
  return result.data.id;
}

function createVersionedDatabase(filePath, version) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(filePath);
    db.exec(`CREATE TABLE files(id INTEGER PRIMARY KEY, md5 TEXT); PRAGMA user_version = ${version};`, (err) => {
      if (err) return db.close(() => reject(err));
      return db.close((closeErr) => (closeErr ? reject(closeErr) : resolve()));
    });
  });
}

before(async () => {
  appModule = require('../src/app');
  dbModule = require('../src/db');
  storageModule = require('../src/storage');
  mailerModule = require('../src/utils/mailer');
  const server = await appModule.bootstrap(0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (appModule) await appModule.shutdown();
  await fs.promises.rm(testRoot, { recursive: true, force: true });
});

test('数据库使用 SHA-256 基线结构', async () => {
  const version = await dbModule.get('PRAGMA user_version');
  assert.equal(version.user_version, 7);
  const columns = await dbModule.all('PRAGMA table_info(files)');
  assert.deepEqual(columns.map((column) => column.name), ['id', 'sha256', 'size', 'mime_type', 'created_at', 'unreferenced_at']);
  await assert.rejects(
    dbModule.run('INSERT INTO files(sha256, size) VALUES (?, ?)', [`${'a'.repeat(63)}z`, 1]),
    /CHECK constraint failed/
  );
});

test('非基线数据库会拒绝启动', async () => {
  const oldDataDir = path.join(testRoot, 'old-schema');
  await fs.promises.mkdir(oldDataDir, { recursive: true });
  await createVersionedDatabase(path.join(oldDataDir, 'app.db'), 5);
  const result = spawnSync(process.execPath, ['-e', "require('./src/db').initDb().catch((err) => { console.error(err.message); process.exit(1); })"], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, DATA_DIR: oldDataDir },
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /数据库不是当前基线版本/);
});

test('版本号回退且已含 token 列的数据库可正常启动', async () => {
  const migrateDir = path.join(testRoot, 'v3-schema');
  await fs.promises.mkdir(migrateDir, { recursive: true });
  const migratePath = path.join(migrateDir, 'app.db');
  await new Promise((resolve, reject) => {
    const db = new sqlite3.Database(migratePath);
    db.exec(`
      CREATE TABLE files(id INTEGER PRIMARY KEY, sha256 TEXT, size INTEGER, mime_type TEXT, created_at TEXT, unreferenced_at TEXT);
      CREATE TABLE shares(
        id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, item_type TEXT,
        file_id INTEGER, folder_id INTEGER, token TEXT, token_hash TEXT, passcode_hash TEXT,
        expires_at TEXT, use_count INTEGER DEFAULT 0, revoked_at TEXT, created_at TEXT
      );
      PRAGMA user_version = 3;
    `, (err) => (err ? db.close(() => reject(err)) : db.close(resolve)));
  });
  const result = spawnSync(process.execPath, ['-e', "require('./src/db').initDb().catch((err) => { console.error(err.message); process.exit(1); })"], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, DATA_DIR: migrateDir, UPLOAD_DIR: path.join(migrateDir, 'uploads') },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const info = await new Promise((resolve, reject) => {
    const db = new sqlite3.Database(migratePath);
    db.all('PRAGMA table_info(shares); PRAGMA user_version;', (err, rows) => {
      db.close();
      if (err) reject(err);
      else resolve(rows);
    });
  });
  assert.equal(info.some((row) => row.name === 'token'), true);
});

test('安全响应头和健康检查可用', async () => {
  const health = await api('/healthz');
  assert.equal(health.response.status, 200);
  assert.equal(health.data.status, 'ok');
  assert.match(health.response.headers.get('content-security-policy'), /default-src 'self'/);
  assert.equal(health.response.headers.get('x-content-type-options'), 'nosniff');
});

test('移动端模块化前端资源可正常访问', async () => {
  const index = await api('/');
  const entry = await api('/app.js');
  const main = await api('/js/main.js');
  const styles = await api('/style.css');
  assert.equal(index.response.status, 200);
  assert.match(index.data.toString(), /type="module" src="\/app\.js"/);
  assert.doesNotMatch(index.data.toString(), /id="file-page"/);
  assert.equal(entry.response.status, 200);
  assert.match(entry.data.toString(), /js\/main\.js/);
  assert.equal(main.response.status, 200);
  assert.match(main.data.toString(), /mountDrive/);
  assert.equal(styles.response.status, 200);
  assert.match(styles.data.toString(), /css\/views\.css/);
});

test('邮箱注册、重置密码和修改密码形成完整安全闭环', async () => {
  const email = 'account@example.com';
  const registerCode = await requestCode(email, 'register');
  const wrongCode = await api('/auth/register', {
    method: 'POST', body: { email, password: 'first-password', code: '000000' === registerCode ? '000001' : '000000' },
  });
  assert.equal(wrongCode.response.status, 400);
  const attempted = await dbModule.get(
    "SELECT attempts FROM verification_challenges WHERE provider_subject = ? AND purpose = 'register' AND status = 'active'",
    [email]
  );
  assert.equal(attempted.attempts, 1);

  const registered = await api('/auth/register', {
    method: 'POST', body: { email: 'Account@Example.com', password: 'first-password', code: registerCode },
  });
  assert.equal(registered.response.status, 201);
  const login = await api('/auth/login', {
    method: 'POST', body: { email: 'ACCOUNT@EXAMPLE.COM', password: 'first-password' },
  });
  assert.equal(login.response.status, 200);
  assert.equal(login.data.user.email, email);
  const firstToken = login.data.token;

  mailerModule.clearTestOutbox();
  await dbModule.run('UPDATE verification_challenges SET sent_at = 0 WHERE provider_subject = ?', [email]);
  const inviteForDuplicate = await api('/drive/invite-codes', { method: 'POST', token: firstToken, body: {} });
  const duplicateCode = await api('/auth/email-codes', {
    method: 'POST', body: { email, purpose: 'register', inviteCode: inviteForDuplicate.data.code },
  });
  assert.equal(duplicateCode.response.status, 202);
  assert.equal(mailerModule.getTestOutbox().length, 0);

  mailerModule.clearTestOutbox();
  const unknownReset = await api('/auth/email-codes', {
    method: 'POST', body: { email: 'unknown@example.com', purpose: 'reset_password' },
  });
  assert.equal(unknownReset.response.status, 202);
  assert.equal(mailerModule.getTestOutbox().length, 0);

  const resetCode = await requestCode(email, 'reset_password');
  const reset = await api('/auth/password/reset', {
    method: 'POST', body: { email, code: resetCode, newPassword: 'second-password' },
  });
  assert.equal(reset.response.status, 200);
  const invalidatedByReset = await api('/drive', { token: firstToken });
  assert.equal(invalidatedByReset.response.status, 401);
  const oldPassword = await api('/auth/login', {
    method: 'POST', body: { email, password: 'first-password' },
  });
  assert.equal(oldPassword.response.status, 401);
  const secondLogin = await api('/auth/login', {
    method: 'POST', body: { email, password: 'second-password' },
  });
  assert.equal(secondLogin.response.status, 200);

  const wrongCurrent = await api('/auth/password/change', {
    method: 'POST', token: secondLogin.data.token,
    body: { currentPassword: 'wrong-password', newPassword: 'third-password' },
  });
  assert.equal(wrongCurrent.response.status, 400);
  const changed = await api('/auth/password/change', {
    method: 'POST', token: secondLogin.data.token,
    body: { currentPassword: 'second-password', newPassword: 'third-password' },
  });
  assert.equal(changed.response.status, 200);
  const invalidatedByChange = await api('/drive', { token: secondLogin.data.token });
  assert.equal(invalidatedByChange.response.status, 401);
  const replacementToken = await api('/drive', { token: changed.data.token });
  assert.equal(replacementToken.response.status, 200);

  const storedCode = await dbModule.get('SELECT code_hash FROM verification_challenges WHERE purpose = ? LIMIT 1', ['register']);
  assert.match(storedCode.code_hash, /^[a-f0-9]{64}$/);
  assert.notEqual(storedCode.code_hash, registerCode);
});

test('邮箱验证码连续错误五次后锁定', async () => {
  const email = 'locked@example.com';
  const inviter = await dbModule.get('SELECT id FROM users ORDER BY id LIMIT 1');
  const inviteCode = crypto.randomBytes(8).toString('hex').slice(0, 12).toUpperCase();
  await dbModule.run('INSERT INTO invite_codes(code, created_by) VALUES (?, ?)', [inviteCode, inviter.id]);
  const code = await requestCode(email, 'register', inviteCode);
  const wrongCode = code === '999999' ? '999998' : '999999';
  for (let attempt = 0; attempt < 5; attempt++) {
    const rejected = await api('/auth/register', {
      method: 'POST', body: { email, password: 'password-123', code: wrongCode, inviteCode },
    });
    assert.equal(rejected.response.status, 400);
  }
  const locked = await dbModule.get(
    "SELECT attempts, status FROM verification_challenges WHERE provider_subject = ? AND purpose = 'register'",
    [email]
  );
  assert.deepEqual(locked, { attempts: 5, status: 'locked' });
  const correctAfterLock = await api('/auth/register', {
    method: 'POST', body: { email, password: 'password-123', code, inviteCode },
  });
  assert.equal(correctAfterLock.response.status, 400);
  // 验证码校验失败不应消耗邀请码
  const unusedInvite = await dbModule.get('SELECT used_by FROM invite_codes WHERE code = ?', [inviteCode]);
  assert.equal(unusedInvite.used_by, null);
});

test('秒传不能通过其他用户的 SHA-256 取得文件', async () => {
  aliceToken = await registerAndLogin('alice');
  bobToken = await registerAndLogin('bob');
  const content = Buffer.from('alice private content');
  const sha256 = crypto.createHash('sha256').update(content).digest('hex');
  const uploaded = await upload(aliceToken, 'private.txt', content);
  assert.equal(uploaded.response.status, 200);

  const instant = await api('/files/instant', {
    method: 'POST',
    token: bobToken,
    body: { files: [{ sha256, originalName: 'stolen.txt' }], folderId: null },
  });
  assert.equal(instant.response.status, 200);
  assert.equal(instant.data.results[0].success, false);
  const download = await api(`/files/${sha256}/download`, { token: bobToken });
  assert.equal(download.response.status, 404);
});

test('正常上传取得的共享内容不会被其他用户删除操作误回收', async () => {
  const content = Buffer.from('alice private content');
  const sha256 = crypto.createHash('sha256').update(content).digest('hex');
  const bobUpload = await upload(bobToken, 'owned-copy.txt', content);
  assert.equal(bobUpload.response.status, 200);

  const alice = await dbModule.get('SELECT id FROM users WHERE name = ?', ['alice@example.com']);
  const aliceReference = await dbModule.get(`
    SELECT uf.id FROM user_files uf JOIN files f ON f.id = uf.file_id
    WHERE uf.user_id = ? AND f.sha256 = ? LIMIT 1
  `, [alice.id, sha256]);
  const deleted = await api(`/drive/file/${aliceReference.id}`, { method: 'DELETE', token: aliceToken });
  assert.equal(deleted.response.status, 200);
  assert.notEqual(await dbModule.get('SELECT id FROM files WHERE sha256 = ?', [sha256]), undefined);

  const bobDownload = await api(`/files/${sha256}/download`, { token: bobToken });
  assert.equal(bobDownload.response.status, 200);
  assert.deepEqual(bobDownload.data, content);
});

test('浏览器下载票据仅允许当前用户下载指定文件，并支持 Range', async () => {
  const content = Buffer.from('browser direct download content');
  const uploaded = await upload(bobToken, 'browser.txt', content);
  const sha256 = uploaded.data.files[0].sha256;
  const ticket = await api(`/files/${sha256}/download-ticket`, { method: 'POST', token: bobToken });
  assert.equal(ticket.response.status, 200);
  assert.equal(ticket.data.path, `/files/${sha256}/download`);
  const cookie = ticket.response.headers.get('set-cookie').split(';')[0];
  assert.match(ticket.response.headers.get('set-cookie'), /HttpOnly/);
  const downloaded = await api(ticket.data.path, { headers: { Cookie: cookie, Range: 'bytes=0-6' } });
  assert.equal(downloaded.response.status, 206);
  assert.deepEqual(downloaded.data, content.subarray(0, 7));
  const denied = await api(`/files/${crypto.createHash('sha256').update('other').digest('hex')}/download`, { headers: { Cookie: cookie } });
  assert.equal(denied.response.status, 401);
  const foreign = await api(`/files/${sha256}/download-ticket`, { method: 'POST', token: aliceToken });
  assert.equal(foreign.response.status, 404);
});

test('全局搜索返回完整路径、隔离用户并同步重命名', async () => {
  const parentId = await createFolder(aliceToken, '搜索资料');
  const childId = await createFolder(aliceToken, '项目报告', parentId);
  const uploaded = await upload(aliceToken, '季度报告.txt', 'searchable report', childId);
  assert.equal(uploaded.response.status, 200);

  const global = await api('/drive/search?q=%E6%8A%A5%E5%91%8A&scope=all&limit=50', { token: aliceToken });
  assert.equal(global.response.status, 200);
  assert.deepEqual(global.data.results.map((item) => item.name).sort(), ['季度报告.txt', '项目报告']);
  const file = global.data.results.find((item) => item.type === 'file');
  assert.equal(file.path, '/搜索资料/项目报告');

  const current = await api(`/drive/search?q=%E6%8A%A5%E5%91%8A&scope=current&folderId=${parentId}`, { token: aliceToken });
  assert.deepEqual(current.data.results.map((item) => item.name), ['项目报告']);
  const isolated = await api('/drive/search?q=%E6%8A%A5%E5%91%8A', { token: bobToken });
  assert.equal(isolated.data.results.length, 0);

  const renamed = await api(`/drive/file/${file.id}`, { method: 'PUT', token: aliceToken, body: { name: '最终版本.txt' } });
  assert.equal(renamed.response.status, 200);
  const oldSearch = await api('/drive/search?q=%E5%AD%A3%E5%BA%A6%E6%8A%A5%E5%91%8A', { token: aliceToken });
  assert.equal(oldSearch.data.results.length, 0);
  const newSearch = await api('/drive/search?q=%E6%9C%80%E7%BB%88%E7%89%88%E6%9C%AC', { token: aliceToken });
  assert.equal(newSearch.data.results[0].name, '最终版本.txt');

  await createFolder(aliceToken, 'a%b_特殊');
  const special = await api('/drive/search?q=a%25b_%E7%89%B9%E6%AE%8A&limit=1', { token: aliceToken });
  assert.equal(special.response.status, 200);
  assert.equal(special.data.results[0].name, 'a%b_特殊');
  await createFolder(aliceToken, '报告归档');
  const firstPage = await api('/drive/search?q=%E6%8A%A5%E5%91%8A&limit=1', { token: aliceToken });
  assert.equal(typeof firstPage.data.page.nextCursor, 'string');
  const next = await api(`/drive/search?q=%E6%8A%A5%E5%91%8A&limit=1&cursor=${encodeURIComponent(firstPage.data.page.nextCursor)}`, { token: aliceToken });
  assert.equal(next.response.status, 200);
  assert.notEqual(next.data.results[0].id, firstPage.data.results[0].id);
});

test('文件夹 ID 可猜测但不能跨用户访问或修改', async () => {
  const aliceFolderId = await createFolder(aliceToken, 'alice-private-folder');
  const aliceChildId = await createFolder(aliceToken, 'alice-private-child', aliceFolderId);
  const uploaded = await upload(aliceToken, 'alice-private.txt', 'private folder content', aliceChildId);
  assert.equal(uploaded.response.status, 200);

  const bobFolderId = await createFolder(bobToken, 'bob-target-folder');
  const listed = await api(`/drive?folderId=${aliceFolderId}`, { token: bobToken });
  assert.equal(listed.response.status, 400);

  const renamed = await api(`/drive/folder/${aliceFolderId}`, {
    method: 'PUT',
    token: bobToken,
    body: { name: 'hijacked-folder' },
  });
  assert.equal(renamed.response.status, 404);

  const moved = await api('/drive/move', {
    method: 'POST',
    token: bobToken,
    body: { type: 'folder', id: aliceFolderId, targetFolderId: bobFolderId },
  });
  assert.equal(moved.response.status, 404);

  const deleted = await api(`/drive/folder/${aliceFolderId}`, { method: 'DELETE', token: bobToken });
  assert.equal(deleted.response.status, 404);

  const ownerView = await api(`/drive?folderId=${aliceFolderId}`, { token: aliceToken });
  assert.equal(ownerView.response.status, 200);
  assert.deepEqual(ownerView.data.folders.map((folder) => folder.id), [aliceChildId]);
  const childView = await api(`/drive?folderId=${aliceChildId}`, { token: aliceToken });
  assert.equal(childView.response.status, 200);
  assert.equal(childView.data.files.length, 1);
  assert.equal(childView.data.files[0].name, 'alice-private.txt');
});

test('图片缩略图按所有者鉴权并生成 160 像素 WebP 缓存', async () => {
  const image = await sharp({
    create: { width: 320, height: 180, channels: 3, background: { r: 30, g: 120, b: 210 } },
  }).png().toBuffer();
  const form = new FormData();
  form.append('folderId', '');
  form.append('files', new Blob([image], { type: 'image/png' }), 'thumbnail.png');
  const uploaded = await api('/files/upload', { method: 'POST', token: aliceToken, form });
  assert.equal(uploaded.response.status, 200);
  const sha256 = crypto.createHash('sha256').update(image).digest('hex');

  const denied = await api(`/files/${sha256}/thumbnail`, { token: bobToken });
  assert.equal(denied.response.status, 404);
  const [first, concurrent] = await Promise.all([
    api(`/files/${sha256}/thumbnail`, { token: aliceToken }),
    api(`/files/${sha256}/thumbnail`, { token: aliceToken }),
  ]);
  assert.equal(first.response.status, 200);
  assert.equal(concurrent.response.status, 200);
  assert.equal(first.response.headers.get('content-type'), 'image/webp');
  assert.match(first.response.headers.get('cache-control'), /immutable/);
  const metadata = await sharp(first.data).metadata();
  assert.equal(metadata.width, 160);
  assert.equal(metadata.height, 160);
  assert.equal(metadata.format, 'webp');
});

test('接入应用可通过独立 Token 隔离上传并创建访问链接', async () => {
  const created = await api('/integrations', {
    method: 'POST',
    token: aliceToken,
    body: {
      name: 'integration-test',
      rootFolderName: 'integration-root',
      scopes: ['files:upload', 'files:read', 'files:delete', 'links:create'],
      createToken: true,
    },
  });
  assert.equal(created.response.status, 200);
  assert.match(created.data.token.token, /^nfs_pat_/);

  const content = Buffer.from('integration isolated content');
  const form = new FormData();
  form.append('folderId', '');
  form.append('withAccessLink', 'true');
  form.append('files', new Blob([content], { type: 'text/plain' }), 'integration.txt');
  const uploaded = await api('/api/v1/files/upload', {
    method: 'POST',
    headers: { 'N-File-Token': created.data.token.token },
    form,
  });
  assert.equal(uploaded.response.status, 200);
  assert.equal(uploaded.data.files.length, 1);
  assert.match(uploaded.data.files[0].accessLink.path, /^\/n_file_system_api\/access\//);

  for (const name of ['one', 'two']) {
    const createdFolder = await api('/api/v1/folders', {
      method: 'POST', headers: { 'N-File-Token': created.data.token.token }, body: { name },
    });
    assert.equal(createdFolder.response.status, 200);
  }
  const firstPage = await api('/api/v1/files?limit=1', { headers: { 'N-File-Token': created.data.token.token } });
  const nextPage = await api('/api/v1/files?limit=1&offset=1', { headers: { 'N-File-Token': created.data.token.token } });
  assert.equal(firstPage.data.page.hasMore, true);
  assert.equal(firstPage.data.folders.length, 1);
  assert.equal(nextPage.data.folders.length, 1);
  assert.notEqual(firstPage.data.folders[0].id, nextPage.data.folders[0].id);

  const accessed = await api(uploaded.data.files[0].accessLink.path);
  assert.equal(accessed.response.status, 200);
  assert.deepEqual(accessed.data, content);

  const outsideFolderId = await createFolder(aliceToken, 'outside-integration-root');
  const outside = await api(`/api/v1/files?folderId=${outsideFolderId}`, {
    headers: { 'N-File-Token': created.data.token.token },
  });
  assert.equal(outside.response.status, 403);

  const bearerFallback = await api('/api/v1/files', {
    headers: { Authorization: `Bearer ${created.data.token.token}` },
  });
  assert.equal(bearerFallback.response.status, 401);
  const oldAccessPath = uploaded.data.files[0].accessLink.path.replace('/n_file_system_api', '');
  const oldAccess = await api(oldAccessPath);
  assert.equal(oldAccess.response.status, 404);

  const tokens = await api(`/integrations/${created.data.integration.id}/tokens`, { token: aliceToken });
  assert.equal(tokens.response.status, 200);
  assert.equal(tokens.data.tokens.length, 1);
  assert.equal(tokens.data.tokens[0].token_hash, undefined);
});

test('相同内容不同扩展名只产生一个 SHA-256 物理文件', async () => {
  const content = Buffer.from('same content with different names');
  const sha256 = crypto.createHash('sha256').update(content).digest('hex');
  const first = await upload(aliceToken, 'same.pdf', content);
  const second = await upload(aliceToken, 'same.txt', content);
  assert.equal(first.response.status, 200);
  assert.equal(second.response.status, 200);

  const rows = await dbModule.all('SELECT * FROM files WHERE sha256 = ?', [sha256]);
  assert.equal(rows.length, 1);
  assert.match(rows[0].sha256, /^[a-f0-9]{64}$/);
  assert.equal(Object.keys(rows[0]).sort().join(','), 'created_at,id,mime_type,sha256,size,unreferenced_at');
  assert.equal(await storageModule.verifyFileRecord(rows[0], true).then((result) => result.ok), true);
});

test('等长损坏的去重文件不会覆盖正确上传内容', async () => {
  const content = Buffer.from('same content with different names');
  const sha256 = crypto.createHash('sha256').update(content).digest('hex');
  const record = await dbModule.get('SELECT * FROM files WHERE sha256 = ?', [sha256]);
  const filePath = storageModule.getStoragePath(record);
  const before = await dbModule.get('SELECT COUNT(*) AS count FROM user_files WHERE file_id = ?', [record.id]);

  await fs.promises.writeFile(filePath, Buffer.alloc(content.length, 0x78));
  try {
    const rejected = await upload(aliceToken, 'corruption-check.bin', content);
    assert.equal(rejected.response.status, 409);
    assert.equal(rejected.data.code, 'STORAGE_INTEGRITY_ERROR');
    const afterCount = await dbModule.get('SELECT COUNT(*) AS count FROM user_files WHERE file_id = ?', [record.id]);
    assert.equal(afterCount.count, before.count);
    assert.deepEqual(await fs.promises.readdir(storageModule.tempRoot), []);
  } finally {
    await fs.promises.writeFile(filePath, content);
  }
  assert.equal(await storageModule.verifyFileRecord(record, true).then((result) => result.ok), true);
});

test('非法文件名和无效目录不会留下临时文件', async () => {
  const badName = await upload(aliceToken, 'bad.<script>.txt', Buffer.from('bad'));
  assert.equal(badName.response.status, 400);

  const temporary = Buffer.from('temporary');
  const invalidFolder = await upload(aliceToken, 'valid.txt', temporary, 999999);
  assert.equal(invalidFolder.response.status, 400);
  const sha256 = crypto.createHash('sha256').update(temporary).digest('hex');
  assert.equal(await dbModule.get('SELECT id FROM files WHERE sha256 = ?', [sha256]), undefined);
  assert.equal(fs.existsSync(path.join(uploadDir, sha256.slice(0, 2), sha256.slice(2, 4), sha256)), false);
  const tempEntries = await fs.promises.readdir(storageModule.tempRoot);
  assert.deepEqual(tempEntries, []);
});

test('并发反向移动不能形成文件夹环', async () => {
  const folderA = await createFolder(aliceToken, 'cycle-a');
  const folderB = await createFolder(aliceToken, 'cycle-b');
  const moves = await Promise.all([
    api('/drive/move', {
      method: 'POST', token: aliceToken, body: { type: 'folder', id: folderA, targetFolderId: folderB },
    }),
    api('/drive/move', {
      method: 'POST', token: aliceToken, body: { type: 'folder', id: folderB, targetFolderId: folderA },
    }),
  ]);
  assert.equal(moves.filter((item) => item.response.status === 200).length, 1);
  assert.equal(moves.filter((item) => item.response.status >= 400).length, 1);
  const rows = await dbModule.all('SELECT id, parent_id FROM user_folders WHERE id IN (?, ?)', [folderA, folderB]);
  assert.equal(rows.every((row) => row.parent_id !== row.id), true);
  assert.equal(rows.filter((row) => row.parent_id !== null).length, 1);
});

test('删除最后一个引用会移入回收站并保留物理文件', async () => {
  const folderId = await createFolder(aliceToken, 'delete-with-content');
  const content = Buffer.from(`delete-me-${crypto.randomUUID()}`);
  const sha256 = crypto.createHash('sha256').update(content).digest('hex');
  const uploaded = await upload(aliceToken, 'delete-me.bin', content, folderId);
  assert.equal(uploaded.response.status, 200);
  const record = await dbModule.get('SELECT * FROM files WHERE sha256 = ?', [sha256]);
  const filePath = storageModule.getStoragePath(record);
  assert.equal(fs.existsSync(filePath), true);

  const deleted = await api(`/drive/folder/${folderId}`, { method: 'DELETE', token: aliceToken });
  assert.equal(deleted.response.status, 200);
  assert.notEqual(await dbModule.get('SELECT id FROM files WHERE id = ?', [record.id]), undefined);
  assert.equal(fs.existsSync(filePath), true);
  const trash = await api('/drive/trash', { token: aliceToken });
  assert.equal(trash.response.status, 200);
  assert.equal(trash.data.items.some((item) => item.item_type === 'folder' && item.name === 'delete-with-content'), true);
});

test('回收站恢复与永久删除遵循用户引用隔离', async () => {
  const content = Buffer.from(`trash-shared-${crypto.randomUUID()}`);
  const uploaded = await upload(aliceToken, 'trash-shared.bin', content);
  assert.equal(uploaded.response.status, 200);
  const aliceFileId = uploaded.data.files[0].id;
  const record = await dbModule.get('SELECT * FROM files WHERE sha256 = ?', [crypto.createHash('sha256').update(content).digest('hex')]);
  const bob = await dbModule.get('SELECT id FROM users WHERE name = ?', ['bob@example.com']);
  await dbModule.run('INSERT INTO user_files(user_id, folder_id, file_id, name) VALUES (?, NULL, ?, ?)', [bob.id, record.id, 'trash-shared.bin']);
  const deleted = await api(`/drive/file/${aliceFileId}`, { method: 'DELETE', token: aliceToken });
  assert.equal(deleted.response.status, 200);
  const bobView = await api('/drive', { token: bobToken });
  assert.equal(bobView.data.files.some((file) => file.sha256 === record.sha256), true);
  const trash = await api('/drive/trash', { token: aliceToken });
  const item = trash.data.items.find((entry) => entry.item_type === 'file' && entry.name === 'trash-shared.bin');
  assert.ok(item);
  const restored = await api(`/drive/trash/${item.batch_id}/restore`, { method: 'POST', token: aliceToken });
  assert.equal(restored.response.status, 200);
  const restoredView = await api('/drive', { token: aliceToken });
  assert.equal(restoredView.data.files.some((file) => file.id === aliceFileId), true);
});

test('回收站文件不能重新创建访问链接，恢复冲突会被拒绝', async () => {
  const created = await api('/integrations', { method: 'POST', token: aliceToken, body: {
    name: `trash-links-${crypto.randomUUID()}`, rootFolderName: `trash-links-root-${crypto.randomUUID()}`,
    scopes: ['files:upload', 'files:read', 'files:delete', 'links:create'], createToken: true,
  } });
  const content = Buffer.from(`trash-link-${crypto.randomUUID()}`);
  const form = new FormData();
  form.append('folderId', '');
  form.append('files', new Blob([content], { type: 'application/octet-stream' }), 'trash-link.bin');
  const uploaded = await api('/api/v1/files/upload', { method: 'POST', headers: { 'N-File-Token': created.data.token.token }, form });
  const fileId = uploaded.data.files[0].id;
  assert.equal((await api(`/api/v1/files/${fileId}`, { method: 'DELETE', headers: { 'N-File-Token': created.data.token.token } })).response.status, 200);
  const link = await api(`/api/v1/files/${fileId}/access-links`, { method: 'POST', headers: { 'N-File-Token': created.data.token.token }, body: {} });
  assert.equal(link.response.status, 404);
  const trashedRecord = await dbModule.get('SELECT user_id, folder_id, file_id, name FROM user_files WHERE id = ?', [fileId]);
  await dbModule.run('INSERT INTO user_files(user_id, folder_id, file_id, name) VALUES (?, ?, ?, ?)', [
    trashedRecord.user_id, trashedRecord.folder_id, trashedRecord.file_id, trashedRecord.name,
  ]);
  const trash = await api('/drive/trash', { token: aliceToken });
  const item = trash.data.items.find((entry) => entry.item_type === 'file' && entry.item_id === fileId);
  const restored = await api(`/drive/trash/${item.batch_id}/restore`, { method: 'POST', token: aliceToken });
  assert.equal(restored.response.status, 409);
});

test('目录列表支持稳定分页', async () => {
  const parentId = await createFolder(aliceToken, 'paged');
  const user = await dbModule.get('SELECT id FROM users WHERE name = ?', ['alice@example.com']);
  await dbModule.transaction(async (tx) => {
    for (let index = 0; index < 205; index++) {
      await tx.run(
        'INSERT INTO user_folders(user_id, parent_id, name) VALUES (?, ?, ?)',
        [user.id, parentId, `folder-${String(index).padStart(3, '0')}`]
      );
    }
  });

  const first = await api(`/drive?folderId=${parentId}`, { token: aliceToken });
  const second = await api(`/drive?folderId=${parentId}&offset=200`, { token: aliceToken });
  assert.equal(first.data.folders.length, 200);
  assert.equal(first.data.page.hasMore, true);
  assert.equal(second.data.folders.length, 5);
  assert.equal(second.data.page.hasMore, false);
});

test('写事务执行期间只读查询仍可完成', async () => {
  let releaseWrite;
  let markWriteStarted;
  const writeStarted = new Promise((resolve) => { markWriteStarted = resolve; });
  const holdWrite = new Promise((resolve) => { releaseWrite = resolve; });
  const writer = dbModule.transaction(async (tx) => {
    await tx.run('UPDATE users SET name = name WHERE id = 1');
    markWriteStarted();
    await holdWrite;
  });
  await writeStarted;
  try {
    const result = await Promise.race([
      dbModule.get('SELECT 1 AS ok'),
      new Promise((_, reject) => setTimeout(() => reject(new Error('只读查询被写事务阻塞')), 1000)),
    ]);
    assert.equal(result.ok, 1);
  } finally {
    releaseWrite();
    await writer;
  }
});

test('邀请码注册流程与注册验证码校验', async () => {
  // 已有用户时，未携带邀请码不能发送注册验证码
  const blocked = await api('/auth/email-codes', {
    method: 'POST', body: { email: 'invite-blocked@example.com', purpose: 'register' },
  });
  assert.equal(blocked.response.status, 403);

  // 密码找回不受影响
  mailerModule.clearTestOutbox();
  const resetCode = await api('/auth/email-codes', {
    method: 'POST', body: { email: 'nobody@example.com', purpose: 'reset_password' },
  });
  assert.equal(resetCode.response.status, 202);
  assert.equal(mailerModule.getTestOutbox().length, 0);

  // 已登录用户可以生成邀请码
  const inviter = await registerAndLogin(`inviter-${crypto.randomUUID()}`);
  const created = await api('/drive/invite-codes', {
    method: 'POST', token: inviter, body: { note: '给朋友', expiresIn: 7 },
  });
  assert.equal(created.response.status, 200);
  assert.match(created.data.formatted, /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

  // 邀请码校验：有效与无效
  assert.equal((await api('/auth/invite/verify', { method: 'POST', body: { code: created.data.code } })).response.status, 200);
  assert.equal((await api('/auth/invite/verify', { method: 'POST', body: { code: 'AAAABBBBCCCC' } })).response.status, 400);

  // 携带邀请码完成注册，邀请码被原子消耗
  const email = `invited-${crypto.randomUUID()}@example.com`;
  const code = await requestCode(email, 'register', created.data.code);
  const registered = await api('/auth/register', {
    method: 'POST', body: { email, password: 'password-123', code, inviteCode: created.data.code },
  });
  assert.equal(registered.response.status, 201);
  const used = await dbModule.get('SELECT used_by, used_at FROM invite_codes WHERE code = ?', [created.data.code]);
  assert.ok(used.used_by);
  assert.ok(used.used_at);

  // 同一邀请码不能再次使用
  const secondEmail = `invited2-${crypto.randomUUID()}@example.com`;
  const secondRequest = await api('/auth/email-codes', {
    method: 'POST', body: { email: secondEmail, purpose: 'register', inviteCode: created.data.code },
  });
  assert.equal(secondRequest.response.status, 403);

  // 列表状态与删除未使用的邀请码
  const list = await api('/drive/invite-codes', { token: inviter });
  assert.equal(list.data.items.find((item) => item.id === created.data.id).status, 'used');
  const fresh = await api('/drive/invite-codes', { method: 'POST', token: inviter, body: {} });
  assert.equal((await api(`/drive/invite-codes/${fresh.data.id}`, { method: 'DELETE', token: inviter })).response.status, 200);
  assert.equal((await api(`/drive/invite-codes/${created.data.id}`, { method: 'DELETE', token: inviter })).response.status, 404);

  // 过期邀请码不可用
  const expiring = await api('/drive/invite-codes', { method: 'POST', token: inviter, body: { expiresIn: 7 } });
  await dbModule.run("UPDATE invite_codes SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?", [expiring.data.id]);
  assert.equal((await api('/auth/invite/verify', { method: 'POST', body: { code: expiring.data.code } })).response.status, 400);
});

test('移动与重命名不受回收站中同名文件阻塞', async () => {
  const token = await registerAndLogin(`trash-dup-${crypto.randomUUID()}`);
  const name = 'dup-report.txt';
  const content = Buffer.from(`trash-dup-${crypto.randomUUID()}`);

  const first = await upload(token, name, content);
  assert.equal(first.response.status, 200);
  const firstId = first.data.files[0].id;
  assert.equal((await api(`/drive/file/${firstId}`, { method: 'DELETE', token })).response.status, 200);

  const second = await upload(token, name, content);
  assert.equal(second.response.status, 200);
  const secondId = second.data.files[0].id;
  const subFolder = await createFolder(token, `sub-${crypto.randomUUID()}`);
  const moveIn = await api('/drive/move', { method: 'POST', token, body: { type: 'file', id: secondId, targetFolderId: subFolder } });
  assert.equal(moveIn.response.status, 200);

  // 回收站中保留着同内容同名的软删除记录，移回根目录与重命名回原名都不应被它阻塞
  const moveBack = await api('/drive/move', { method: 'POST', token, body: { type: 'file', id: secondId, targetFolderId: null } });
  assert.equal(moveBack.response.status, 200);
  const renameAway = await api(`/drive/file/${secondId}`, { method: 'PUT', token, body: { name: 'temp-report.txt' } });
  assert.equal(renameAway.response.status, 200);
  const renameBack = await api(`/drive/file/${secondId}`, { method: 'PUT', token, body: { name } });
  assert.equal(renameBack.response.status, 200);

  // 目标目录存在活跃同名文件时仍应拒绝
  const record = await dbModule.get('SELECT user_id, file_id FROM user_files WHERE id = ?', [secondId]);
  await dbModule.run(
    'INSERT INTO user_files(user_id, folder_id, file_id, name) VALUES (?, ?, ?, ?)',
    [record.user_id, subFolder, record.file_id, name]
  );
  const blocked = await api('/drive/move', { method: 'POST', token, body: { type: 'file', id: secondId, targetFolderId: subFolder } });
  assert.equal(blocked.response.status, 409);
});

test('分享链接支持免登录访问、提取码与生命周期', async () => {
  const token = await registerAndLogin(`share-${crypto.randomUUID()}`);
  const content = Buffer.from(`share-content-${crypto.randomUUID()}`);
  const uploaded = await upload(token, 'share-me.txt', content);
  const fileId = uploaded.data.files[0].id;

  const created = await api('/drive/share', { method: 'POST', token, body: { type: 'file', id: fileId, expiresIn: 7 } });
  assert.equal(created.response.status, 200);
  assert.match(created.data.path, /^\/share\/nfs_sh_/);
  // 数据库中链接以密文保存，但接口返回明文供持有者使用
  const storedToken = await dbModule.get('SELECT token FROM shares WHERE id = ?', [created.data.id]);
  assert.match(storedToken.token, /^v1\./);
  assert.equal(storedToken.token.includes(created.data.token), false);

  const visitor = await fetch(`${baseUrl}${created.data.path}`);
  assert.equal(visitor.status, 200);
  const meta = await visitor.json();
  assert.equal(meta.itemType, 'file');
  assert.equal(meta.name, 'share-me.txt');
  assert.equal(meta.requiresPasscode, false);

  // 浏览器直接打开链接（Accept: text/html）返回 SPA 页面而非 JSON
  const htmlEntry = await fetch(`${baseUrl}${created.data.path}`, { headers: { Accept: 'text/html' } });
  assert.equal(htmlEntry.status, 200);
  assert.match(await htmlEntry.text(), /<div id="app"/);

  const downloaded = await fetch(`${baseUrl}${created.data.path}/file/${fileId}`);
  assert.equal(downloaded.status, 200);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), content);

  const asDownload = await fetch(`${baseUrl}${created.data.path}/file/${fileId}?dl=1`);
  assert.match(asDownload.headers.get('content-disposition'), /attachment/);

  const other = await upload(token, 'other.txt', Buffer.from('other-content'));
  const otherId = other.data.files[0].id;
  const forbidden = await fetch(`${baseUrl}${created.data.path}/file/${otherId}`);
  assert.equal(forbidden.status, 403);

  const attacker = await registerAndLogin(`share-other-${crypto.randomUUID()}`);
  const denied = await api('/drive/share', { method: 'POST', token: attacker, body: { type: 'file', id: fileId, expiresIn: 1 } });
  assert.equal(denied.response.status, 404);

  const passcoded = await api('/drive/share', { method: 'POST', token, body: { type: 'file', id: otherId, expiresIn: 1, passcode: 'ab12' } });
  assert.equal(passcoded.response.status, 200);
  const lockedMeta = await (await fetch(`${baseUrl}${passcoded.data.path}`)).json();
  assert.equal(lockedMeta.requiresPasscode, true);
  const locked = await fetch(`${baseUrl}${passcoded.data.path}/file/${otherId}`);
  assert.equal(locked.status, 401);
  const wrong = await api(`${passcoded.data.path}/verify`, { method: 'POST', body: { passcode: 'zzzz' } });
  assert.equal(wrong.response.status, 403);
  const right = await api(`${passcoded.data.path}/verify`, { method: 'POST', body: { passcode: 'ab12' } });
  assert.equal(right.response.status, 200);
  const setCookie = right.response.headers.get('set-cookie');
  assert.match(setCookie, /nfs_share=/);
  const unlocked = await fetch(`${baseUrl}${passcoded.data.path}/file/${otherId}`, {
    headers: { Cookie: setCookie.split(';')[0] },
  });
  assert.equal(unlocked.status, 200);

  const shares = await api('/drive/shares', { token });
  assert.equal(shares.response.status, 200);
  const passcodedItem = shares.data.items.find((item) => item.hasPasscode);
  assert.ok(passcodedItem);
  // 列表返回可复制的链接，且该链接与创建时一致
  assert.match(passcodedItem.token, /^nfs_sh_/);
  assert.equal(passcodedItem.path, passcoded.data.path);
  assert.equal((await fetch(`${baseUrl}${passcodedItem.path}`)).status, 200);

  const revoked = await api(`/drive/share/${passcodedItem.id}`, { method: 'DELETE', token });
  assert.equal(revoked.response.status, 200);
  const afterRevoke = await fetch(`${baseUrl}${passcoded.data.path}`);
  assert.equal(afterRevoke.status, 404);
  const listAfterDelete = await api('/drive/shares', { token });
  assert.equal(listAfterDelete.data.items.some((item) => item.id === passcodedItem.id), false);

  const deleted = await api(`/drive/file/${fileId}`, { method: 'DELETE', token });
  assert.equal(deleted.response.status, 200);
  const gone = await fetch(`${baseUrl}${created.data.path}`);
  assert.equal(gone.status, 404);

  const fresh = await api('/drive/share', { method: 'POST', token, body: { type: 'file', id: otherId, expiresIn: 7 } });
  assert.equal(fresh.response.status, 200);
  await dbModule.run("UPDATE shares SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?", [fresh.data.id]);
  const expiredVisitor = await fetch(`${baseUrl}${fresh.data.path}`);
  assert.equal(expiredVisitor.status, 410);
  const listAfter = await api('/drive/shares', { token });
  assert.equal(listAfter.data.items.find((item) => item.id === fresh.data.id).status, 'expired');
});

test('文件夹分享支持子树浏览与越权拦截', async () => {
  const token = await registerAndLogin(`folder-share-${crypto.randomUUID()}`);
  const rootFolder = await createFolder(token, 'shared-root');
  const sub = await createFolder(token, 'sub', rootFolder);
  const inner = await upload(token, 'inner.txt', Buffer.from(`inner-${crypto.randomUUID()}`), sub);
  const innerId = inner.data.files[0].id;
  const outside = await upload(token, 'outside.txt', Buffer.from('outside-content'));

  const created = await api('/drive/share', { method: 'POST', token, body: { type: 'folder', id: rootFolder, expiresIn: 'never' } });
  assert.equal(created.response.status, 200);
  const base = `${baseUrl}${created.data.path}`;

  const meta = await (await fetch(base)).json();
  assert.equal(meta.itemType, 'folder');
  assert.equal(meta.name, 'shared-root');
  assert.equal(meta.expiresAt, null);

  const rootList = await (await fetch(`${base}/list`)).json();
  assert.deepEqual(rootList.folders.map((entry) => entry.name), ['sub']);

  const subList = await (await fetch(`${base}/list?folderId=${sub}`)).json();
  assert.equal(subList.files.some((entry) => entry.id === innerId), true);
  assert.equal(subList.breadcrumb.some((crumb) => crumb.name === 'sub'), true);

  const download = await fetch(`${base}/file/${innerId}`);
  assert.equal(download.status, 200);

  const outsideAccess = await fetch(`${base}/file/${outside.data.files[0].id}`);
  assert.equal(outsideAccess.status, 403);

  const anotherFolder = await createFolder(token, 'outside-folder');
  const denied = await fetch(`${base}/list?folderId=${anotherFolder}`);
  assert.equal(denied.status, 403);

  const moveOut = await api('/drive/move', { method: 'POST', token, body: { type: 'folder', id: sub, targetFolderId: null } });
  assert.equal(moveOut.response.status, 200);
  const afterMove = await fetch(`${base}/file/${innerId}`);
  assert.equal(afterMove.status, 403);

  const reset = await api(`/drive/share/${created.data.id}/reset`, { method: 'POST', token });
  assert.equal(reset.response.status, 200);
  const oldLink = await fetch(base);
  assert.equal(oldLink.status, 404);
});

test('历史明文分享链接会在迁移中转为密文', async () => {
  const user = await dbModule.get('SELECT id FROM users WHERE name = ?', ['alice@example.com']);
  const file = await dbModule.get('SELECT id FROM user_files WHERE user_id = ? AND deleted_at IS NULL LIMIT 1', [user.id]);
  const legacyToken = 'nfs_sh_legacy_plain';
  const legacyHash = crypto.createHash('sha256').update(legacyToken).digest('hex');
  await dbModule.run(
    "INSERT INTO shares(user_id, item_type, file_id, token, token_hash) VALUES (?, 'file', ?, ?, ?)",
    [user.id, file.id, legacyToken, legacyHash]
  );
  assert.equal((await dbModule.get('SELECT token FROM shares WHERE token_hash = ?', [legacyHash])).token, legacyToken);

  await appModule.migrateShareTokenEncryption();

  const migrated = await dbModule.get('SELECT token FROM shares WHERE token_hash = ?', [legacyHash]);
  assert.match(migrated.token, /^v1\./);
  assert.equal(migrated.token.includes(legacyToken), false);
  // 迁移后链接仍可按 hash 正常访问
  const accessible = await fetch(`${baseUrl}/share/${legacyToken}`);
  assert.equal(accessible.status, 200);
  await dbModule.run('DELETE FROM shares WHERE token_hash = ?', [legacyHash]);
});

test('文件夹删除后可重建同名且活跃同名仍被拒绝', async () => {
  const token = await registerAndLogin(`folder-dup-${crypto.randomUUID()}`);
  const name = 'dup-dir';

  const first = await createFolder(token, name);
  assert.ok(first);
  assert.equal((await api(`/drive/folder/${first}`, { method: 'DELETE', token })).response.status, 200);

  // 回收站中保留着同名的软删除文件夹，重建同名、向其上传与重命名回原名都不应被阻塞
  const second = await createFolder(token, name);
  assert.ok(second);
  const uploaded = await upload(token, 'inner.txt', Buffer.from(`inner-${crypto.randomUUID()}`), second);
  assert.equal(uploaded.response.status, 200);
  assert.equal((await api(`/drive/folder/${second}`, { method: 'PUT', token, body: { name: 'renamed-dir' } })).response.status, 200);
  assert.equal((await api(`/drive/folder/${second}`, { method: 'PUT', token, body: { name } })).response.status, 200);

  // 目标位置存在活跃同名文件夹时移动仍应拒绝
  const sibling = await createFolder(token, 'sibling');
  const shadow = await createFolder(token, name, sibling);
  const moveIntoRoot = await api('/drive/move', { method: 'POST', token, body: { type: 'folder', id: shadow, targetFolderId: null } });
  assert.equal(moveIntoRoot.response.status, 409);
});

test('跨设备多草稿支持创建、排序、冲突检测、过期清理与转存网盘', async () => {
  const alice = await registerAndLogin(`draft-alice-${crypto.randomUUID()}`);
  const bob = await registerAndLogin(`draft-bob-${crypto.randomUUID()}`);

  // 创建多条草稿，包含永久与有限有效期，以及大于全局 128kb JSON 上限但小于 256kb 的正文
  const largeText = `${'你好世界\n'.repeat(20000)}tail`; // ~220 KB UTF-8 (> 128 KB, < 256 KB)
  const first = await api('/drive/drafts', {
    method: 'POST',
    token: alice,
    body: { title: '第一条草稿', content: '初始内容', expiresIn: '7' },
  });
  assert.equal(first.response.status, 201);
  assert.equal(first.data.draft.version, 1);
  assert.ok(first.data.draft.expiresAt);

  const second = await api('/drive/drafts', {
    method: 'POST',
    token: alice,
    body: { title: '大文本片段', content: largeText, expiresIn: '' },
  });
  assert.equal(second.response.status, 201);
  assert.equal(second.data.draft.expiresAt, null);
  assert.equal(second.data.draft.byteSize, Buffer.byteLength(largeText, 'utf8'));

  // 列表按 updatedAt DESC 排序，只返回摘要不传全量 content
  const list = await api('/drive/drafts', { token: alice });
  assert.equal(list.response.status, 200);
  assert.equal(list.data.items.length, 2);
  assert.equal(list.data.items[0].id, second.data.draft.id);
  assert.equal(list.data.items[0].content, undefined);
  assert.ok(list.data.items[0].preview.length <= 123);

  // 跨用户隔离：Bob 不能读取、修改、删除或转存 Alice 的草稿
  assert.equal((await api(`/drive/drafts/${first.data.draft.id}`, { token: bob })).response.status, 404);
  assert.equal((await api(`/drive/drafts/${first.data.draft.id}`, {
    method: 'PUT',
    token: bob,
    body: { content: 'hack' },
  })).response.status, 404);
  assert.equal((await api(`/drive/drafts/${first.data.draft.id}`, { method: 'DELETE', token: bob })).response.status, 404);
  assert.equal((await api(`/drive/drafts/${first.data.draft.id}/save-to-drive`, {
    method: 'POST',
    token: bob,
    body: { name: 'steal.txt' },
  })).response.status, 404);

  // 版本乐观锁与冲突覆盖
  const updated = await api(`/drive/drafts/${first.data.draft.id}`, {
    method: 'PUT',
    token: alice,
    body: { title: '第一条草稿-设备B', content: '设备B更新内容', expectedVersion: 1 },
  });
  assert.equal(updated.response.status, 200);
  assert.equal(updated.data.draft.version, 2);

  const conflict = await api(`/drive/drafts/${first.data.draft.id}`, {
    method: 'PUT',
    token: alice,
    body: { content: '设备A过期版本写入', expectedVersion: 1 },
  });
  assert.equal(conflict.response.status, 409);
  assert.equal(conflict.data.code, 'DRAFT_VERSION_CONFLICT');
  assert.equal(conflict.data.latest.content, '设备B更新内容');
  assert.equal(conflict.data.latest.version, 2);

  const forced = await api(`/drive/drafts/${first.data.draft.id}`, {
    method: 'PUT',
    token: alice,
    body: { content: '设备A强制覆盖', expectedVersion: 1, force: true },
  });
  assert.equal(forced.response.status, 200);
  assert.equal(forced.data.draft.version, 3);

  // 单条大小超限返回 413
  const oversized = await api('/drive/drafts', {
    method: 'POST',
    token: alice,
    body: { title: '超大草稿', content: 'a'.repeat(256 * 1024 + 1) },
  });
  assert.equal(oversized.response.status, 413);

  // 转存为正式网盘文件（默认保留草稿，支持目录归档与后续下载/分享）
  const folderId = await createFolder(alice, 'draft-archive');
  const saved = await api(`/drive/drafts/${first.data.draft.id}/save-to-drive`, {
    method: 'POST',
    token: alice,
    body: { folderId, name: '设备同步记录.md', deleteDraft: false },
  });
  assert.equal(saved.response.status, 200);
  assert.equal(saved.data.file.name, '设备同步记录.md');

  const driveList = await api(`/drive?folderId=${folderId}`, { token: alice });
  assert.equal(driveList.data.files.length, 1);
  const downloaded = await api(`/files/${driveList.data.files[0].sha256}/download`, { token: alice });
  assert.equal(downloaded.data.toString('utf8'), '设备A强制覆盖');

  // 原草稿默认仍保留
  const stillThere = await api(`/drive/drafts/${first.data.draft.id}`, { token: alice });
  assert.equal(stillThere.response.status, 200);

  // 过期草稿不可读取且会被清理任务删除
  const expiring = await api('/drive/drafts', {
    method: 'POST',
    token: alice,
    body: { title: '即将过期', content: 'temp', expiresIn: '1' },
  });
  assert.equal(expiring.response.status, 201);
  const pastIso = new Date(Date.now() - 1000).toISOString();
  await dbModule.run('UPDATE drafts SET expires_at = ? WHERE id = ?', [pastIso, expiring.data.draft.id]);
  assert.equal((await api(`/drive/drafts/${expiring.data.draft.id}`, { token: alice })).response.status, 404);
  const cleanedCount = await appModule.cleanupExpiredDrafts();
  assert.ok(cleanedCount >= 1);

  // 删除草稿后从列表消失
  assert.equal((await api(`/drive/drafts/${second.data.draft.id}`, { method: 'DELETE', token: alice })).response.status, 200);
  const afterDelete = await api('/drive/drafts', { token: alice });
  assert.equal(afterDelete.data.items.length, 1);

  // 校验草稿数量上限（50 条）
  for (let index = 0; index < 49; index++) {
    const res = await api('/drive/drafts', {
      method: 'POST',
      token: alice,
      body: { title: `d-${index}`, content: String(index) },
    });
    assert.equal(res.response.status, 201);
  }
  const overLimit = await api('/drive/drafts', {
    method: 'POST',
    token: alice,
    body: { title: 'overflow', content: 'x' },
  });
  assert.equal(overLimit.response.status, 409);
  assert.equal(overLimit.data.code, 'DRAFT_LIMIT_EXCEEDED');
});

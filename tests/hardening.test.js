// 输入处理与关闭流程的回归测试：静态文件路径、畸形编码、重复关闭、重启对账。
import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startApp, client, seedUsers } from './helpers.js';
import { reconcile } from '../server/runs.js';

let app, t;
before(async () => {
  app = await startApp(); seedUsers(app.db);
  t = client(app.base); await t.login('teacher_a', 'Teach12345');
});
after(async () => { await app.stop(); });

test('静态文件：不能读到 public 之外的文件，正常资源仍可访问', async () => {
  for (const p of ['/../package.json', '/..%2fpackage.json', '/%2e%2e/package.json', '/css/../../package.json']) {
    const res = await fetch(app.base + p, { redirect: 'manual' });
    assert.ok(res.status === 403 || res.status === 404, `${p} 应被拒绝，实际 ${res.status}`);
  }
  // 与 public 同级、名字以 public 开头的目录也不能访问
  const dir = mkdtempSync(join(fileURLToPath(new URL('..', import.meta.url)), 'public-sibling-'));
  try {
    writeFileSync(join(dir, 'x.txt'), 'outside');
    const res = await fetch(`${app.base}/..%2f${basename(dir)}%2fx.txt`);
    assert.equal(res.status, 403);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const ok = await fetch(app.base + '/css/app.css');
  assert.equal(ok.status, 200);
});

test('畸形百分号编码：路径返回 400，Cookie 不引起 500', async () => {
  const res = await t.req('GET', '/api/artifacts/%');
  assert.equal(res.status, 400);
  assert.equal(res.data.error.code, 'bad_encoding');
  const cookie = Object.entries(t.jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const r = await fetch(app.base + '/api/me', { headers: { cookie: `other=%E0%A4%A; ${cookie}`, 'x-yz-csrf': '1' } });
  assert.equal(r.status, 200, '其他 Cookie 格式无效时，不影响已登录的账号');
});

test('无效的请求地址：返回 400，服务继续运行', async () => {
  const first = await new Promise((ok, no) => {
    const s = connect(app.server.address().port, '127.0.0.1', () => s.write('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
    let d = ''; s.on('data', (c) => { d += c; }); s.on('end', () => ok(d)); s.on('error', no);
  });
  assert.match(first, /^HTTP\/1\.1 400 /);
  assert.equal((await t.get('/api/me')).status, 200);
});

test('关闭服务：close() 可以重复调用', async () => {
  const a = await startApp();
  await a.stop();
  await a.close();
});

test('重启对账：同一毫秒内登记的调用也会结束；定期对账不影响进行中的调用', () => {
  const { user_id } = app.db.prepare('SELECT user_id FROM users LIMIT 1').get();
  const add = (id, at) => app.db.prepare("INSERT INTO model_calls(call_id,run_id,user_id,status,request_at) VALUES(?,'none',?,'pending',?)").run(id, user_id, at);
  const status = (id) => app.db.prepare('SELECT status FROM model_calls WHERE call_id=?').get(id).status;
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    add('c-now', new Date().toISOString());
    reconcile(app.db);
    assert.equal(status('c-now'), 'pending');
    reconcile(app.db, { startup: true });
    assert.equal(status('c-now'), 'failed');
  } finally { mock.timers.reset(); }
});

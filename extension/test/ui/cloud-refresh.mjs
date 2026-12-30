// Optional offline test. With playwright-core installed, run from extension/
// CHROME_BIN="/path/to/chrome" node --test test/ui/cloud-refresh.mjs
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = fileURLToPath(new URL('../../ui/', import.meta.url));
let browser;
before(async () => {
  browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN,
    channel: process.env.CHROME_BIN ? undefined : 'chrome',
    args: ['--disable-background-networking', '--disable-sync', '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
});
after(async () => browser?.close());

async function open(t, { app = true, ready = true, linked = true, direct = false } = {}) {
  const p = await browser.newPage({ locale: 'zh-CN' });
  const errors = [];
  p.on('pageerror', error => errors.push(error.message));
  t.after(async () => { await p.close(); assert.deepEqual(errors, []); });
  p.setDefaultTimeout(4000);
  await p.route('**/*', async route => {
    const url = new URL(route.request().url());
    const path = resolve(root, '.' + url.pathname);
    if (url.origin !== 'https://fixture.invalid' || !path.startsWith(resolve(root) + sep)) return route.abort();
    await route.fulfill({ path }).catch(() => route.abort());
  });
  await p.addInitScript(({ app, ready, linked, direct }) => {
    let callback;
    const s = { ready, linked, localEnabled: true, enabled: true, rev: 1, pending: 0 };
    const call = async (type, params) => {
      let result = {};
      if (type === 'settings') result = { language: 'zh' };
      if (type === 'status') result = s.ready
        ? { agent: { version: '1.1.0', endpoints: [], safariAccess: 'ok' }, settings: { localEnabled: s.localEnabled } }
        : { agentError: { code: 'offline' } };
      if (type === 'saveSettings') s.localEnabled = params.patch.localEnabled;
      if (type === 'cloud') {
        if (params.action === 'mode') result = { mac: true, useNative: !direct };
        if (params.action === 'status') {
          result = s.linked ? { linked: true, name: 'test', enabled: s.enabled, ready: true,
            rev: s.rev, pending: s.pending, error: s.error, channel: s.channel } : { linked: false };
          if (s.delay) await new Promise(resolve => { window.release = resolve; });
        }
        if (params.action === 'connect') return { ok: false, error: { code: 'initializeRequired' } };
        if (params.action === 'generate') result = { key: 'synthetic-key' };
        if (params.action === 'scan') result = {
          scanId: 'one', rev: s.rev, warnings: [], stats: { s: { nodes: 2 }, c: { nodes: 3 } },
          items: s.duplicate ? [{ id: 'dup', type: 'conflict', duplicateTitle: true,
            s: { title: '', path:'书签栏', url:'https://example.test/' },
            c: { title: '工作邮箱', path:'书签栏', url:'https://example.test/' },
            choices: [{ id:'useS' }, { id:'useC' }, { id:'ignore' }], default: 'ignore' }] :
            [{ id: 'id', type: 'create', from: 'c', c: { title: 'Synthetic' },
            choices: [{ id: 'apply' }, { id: 'ignore' }], default: 'apply' }],
        };
      }
      return { ok: true, result };
    };
    if (app) window.BookmarkSyncBackend = { call, onEvent(fn) { callback = fn; } };
    else window.chrome = { runtime: { onMessage: { addListener(fn) { callback = fn; } }, sendMessage: m => call(m.type, m) } };
    window.notify = ([event, fields]) => { Object.assign(s, fields); callback({ type: 'event', event }); };
  }, { app, ready, linked, direct });
  await p.goto('https://fixture.invalid/index.html');
  await p.locator('#cloud:not([hidden]):not([aria-busy])').waitFor();
  return p;
}
const notify = (p, event, fields) => p.evaluate(args => window.notify(args), [event, fields]);
const click = (p, name) => p.getByRole('button', { name, exact: true }).click();

for (const app of [true, false]) {
  test((app ? 'app' : 'extension') + ' follows native reconnections without a reload', async t => {
    const p = await open(t, { app, ready: false });
    await p.getByText('等待 Mac 后台连接').waitFor();
    await notify(p, app ? 'agent.connected' : 'endpoints.changed', { ready: true, rev: 2 });
    await p.getByText(/test.*v2/).waitFor();
    await click(p, '管理');
    await p.getByRole('button', { name: '预览云端差异' }).waitFor();
    await notify(p, 'agent.disconnected', { ready: false });
    await p.getByText('等待 Mac 后台连接').waitFor();
    await notify(p, 'agent.connected', { ready: true, rev: 3 });
    await p.getByText(/test.*v3/).waitFor();
  });
}

test('late status cannot override a newer version or a session expiry', async t => {
  const p = await open(t);
  await click(p, '管理');
  await notify(p, 'cloud.changed', { rev: 2, delay: true });
  await p.waitForFunction(() => !!window.release);
  await notify(p, 'cloud.changed', { rev: 12, pending: 2, delay: false });
  await p.getByText(/test.*v12.*待处理 2/).waitFor();
  await notify(p, 'cloud.changed', { enabled: false, error: 'expired' });
  await p.getByText(/test.*已关闭.*会话已过期/).waitFor();
  await p.evaluate(() => window.release());
  assert.equal(await p.getByRole('button', { name: '预览云端差异' }).count(), 0);
  assert.equal(await p.getByText(/test.*v12.*会话已过期/).count(), 1);
});

test('local toggle and status events preserve a pending registration', async t => {
  const p = await open(t, { linked: false });
  await click(p, '管理');
  const name = p.locator('.cloud-fields input').first();
  await name.fill('example');
  await p.locator('.cloud-fields input').last().fill('synthetic-password');
  await click(p, '登录');
  await click(p, '生成密钥');
  await notify(p, 'cloud.changed');
  const local = p.getByRole('switch', { name: '本机同步' });
  await local.click();
  await p.getByText('本机同步已关闭').waitFor();
  assert.equal(await local.isChecked(), false);
  assert.equal(await p.locator('.cloud-key input').inputValue(), 'synthetic-key');
  assert.equal(await name.inputValue(), 'example');
});

test('another page can disable local sync without losing cloud review choices, logout clears them', async t => {
  const p = await open(t);
  await click(p, '管理');
  await click(p, '预览云端差异');
  const choice = p.locator('.cloud-review select');
  await choice.selectOption('ignore');
  await notify(p, 'cloud.changed');
  await notify(p, 'settings.changed', { localEnabled: false });
  await p.getByText('本机同步已关闭').waitFor();
  assert.equal(await p.getByRole('switch', { name: '本机同步' }).isChecked(), false);
  assert.equal(await p.getByRole('switch', { name: '云端同步' }).isChecked(), true);
  assert.equal(await choice.inputValue(), 'ignore');
  await notify(p, 'cloud.changed', { linked: false });
  await p.getByText('未登录', { exact: true }).waitFor();
  assert.equal(await choice.count(), 0);
});

test('a duplicate review shows the untitled choice, keeps both names on skip and restores account controls on cancel', async t => {
  const p = await open(t);
  await notify(p, 'cloud.changed', { duplicate: true });
  await click(p, '管理');
  await click(p, '预览云端差异');
  const select = p.getByRole('combobox', { name:'同一网址，名称不同' });
  assert.equal(await select.inputValue(), 'ignore');
  await p.getByText(/云端 · （无标题）/).waitFor();
  await p.getByText(/本机 · 工作邮箱/).waitFor();
  assert.equal(await p.getByRole('button', { name:'重新登录' }).count(), 0);
  await click(p, '取消');
  assert.equal(await select.count(), 0);
  await click(p, '重新登录');
  assert.equal(await p.locator('.cloud-fields input').first().isVisible(), true);
});

test('direct background transitions preserve a sync receipt and do not request notification permission', async t => {
  const p = await open(t, { app:false, direct:true });
  await p.getByText(/正在连接后台消息服务/).waitFor();
  await click(p, '检查更新');
  for (const [channel,label] of [
    ['offline',/设备离线/], ['waiting',/等待重连/], ['denied',/缺少同步网站/],
    ['unavailable',/后台连接不可用/], ['connecting',/正在连接后台消息服务/],
    ['connected',/关闭此页后仍可接收书签更新/],
  ]) {
    await notify(p, 'cloud.changed', { channel });
    await p.getByText(label).waitFor();
    await p.getByText('已请求同步检查。').waitFor();
  }
  assert.equal(await p.getByText(/授权通知|开启后台通知/).count(), 0);
  await notify(p, 'cloud.changed', { enabled:false });
  await p.getByText(/test.*已关闭/).waitFor();
  assert.equal(await p.getByText(/关闭此页后仍可接收书签更新/).count(), 0);
  assert.equal(await p.getByRole('button',{name:'检查更新'}).count(), 0);
});

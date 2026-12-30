import { currentLang, t } from './i18n.js';

const origin = 'https://bookmarksync.vvanlab.com';
const L = (zh, en) => currentLang() === 'en' ? en : zh;
const errors = {
  keyRequired: ['此账号已初始化，请输入首次设置时保存的恢复密钥。', 'Enter the recovery key saved on your first device.'],
  alreadyInitialized: ['另一台设备已完成初始化，请用那台设备保存的密钥登录。', 'Another device finished setup. Sign in with its saved recovery key.'],
  disabledAccount: ['账号已停用，请联系管理员。', 'Account disabled. Contact the administrator.'],
  quotaExceeded: ['云端空间不足。请减少书签或前往用户中心调整套餐。', 'Cloud quota exceeded. Reduce bookmarks or review your plan.'],
  subscriptionRequired: ['试用或订阅已到期，云端同步已暂停。请在用户中心兑换或续期。', 'Trial or plan expired. Cloud sync paused. Renew in your account.'],
  upgradeRequired: ['请从官网下载新版客户端，完成首次密钥设置。', 'Update the app to set up your recovery key.'],
  badKey: ['恢复密钥不正确或密文已损坏，未写入书签。', 'Wrong recovery key or damaged snapshot. No bookmarks written.'],
  invalidLogin: ['账号或密码不正确。', 'Incorrect username or password.'],
  badCredentials: ['账号为 3–64 位英文、数字或 . _ -，首位为字母或数字。密码至少 12 位。', 'Use 3–64 letters, numbers or . _ - starting with a letter or number. Passwords need 12 characters.'],
  nameTaken: ['该账号已被使用。', 'Username already taken.'],
  inviteRequired: ['注册已关闭或需要有效邀请码。', 'Registration is closed or a valid invite is required.'],
  expired: ['会话已过期，请重新登录。', 'Session expired. Sign in again.'],
  stale: ['书签或云端版本已变化，请重新预览。', 'Bookmarks changed. Preview again.'],
  staleScan: ['预览已过期，请重新预览。', 'Preview expired. Preview again.'],
  slowDown: ['请求过于频繁，稍后再试。', 'Too many requests. Try again later.'],
  rollback: ['云端版本倒退，已停止同步。请联系管理员。', 'Older cloud revision detected. Contact your administrator.'],
  busy: ['正在同步，请稍后再试。', 'Sync in progress. Try again shortly.'],
  tooLarge: ['加密快照超过 8 MiB。', 'Encrypted snapshot exceeds 8 MiB.'],
  disabled: ['请先打开云端同步。', 'Enable cloud sync first.'],
  storeChanged: ['Chrome 书签存储区已变化。请检查浏览器账号后再继续。', 'Chrome bookmark store changed. Check your browser account.'],
  massMissing: ['大量书签消失，已暂停自动合并，请预览。', 'Many bookmarks disappeared. Review before merging.'],
  keychain: ['无法访问钥匙串，请检查 Mac 钥匙串权限。', 'Check Mac Keychain access.'],
  writeFailed: ['本机写入未完成，请检查权限并重新预览。', 'Local write incomplete. Check permissions and preview again.'],
  permission: ['未授权访问同步服务器。', 'Server access was not granted.'],
  disableCloud: ['请先关闭浏览器直连云同步。', 'Pause direct cloud sync first.'],
};
const message = code => errors[code] ? L(...errors[code]) :
  L('操作失败，请检查网络、权限和后台服务。', 'Check network, permissions and background service.') + ' (' + (code || 'network') + ')';

export async function mountCloud({ call, h, loadStatus }) {
  const host = document.querySelector('#cloud');
  const app = !!globalThis.BookmarkSyncBackend;
  const send = (action, params) => call('cloud', { action, ...params });
  let mode;
  try { mode = app ? { mac: true, useNative: true } : await send('mode'); } catch { return; }
  const direct = !mode.useNative;
  const button = (title, fn, cls = '') => h('button', { type: 'button', class: cls, onclick: () => perform(fn) }, title);
  const row = (...kids) => h('div', { class: 'cloud-row' }, ...kids);
  const note = text => h('div', { class: 'muted small' }, text);
  const info = h('div', { role: 'status', class: 'cloud-info' });
  const body = h('div', { class: 'cloud-body', hidden: !direct });
  const summary = h('span', { class: 'muted' });
  const manage = () => body.hidden ? L('管理', 'Manage') : L('收起', 'Collapse');
  const toggle = button(manage(), () => { body.hidden = !body.hidden; toggle.textContent = manage(); });
  const controls = row(h('strong', {}, L('云端同步', 'Cloud sync')), summary, h('span', { class: 'grow' }), toggle);
  const review = h('div', { class: 'cloud-review' });
  let busy = false, online = false, refreshPending = false;
  let displayed, request = 0;
  async function perform(fn) {
    if (busy) return;
    busy = true;
    ++request; // A previous background read must not replace the result of this action.
    info.textContent = L('处理中…', 'Working…');
    host.setAttribute('aria-busy', 'true');
    try {
      const msg = await fn();
      info.textContent = typeof msg === 'string' ? msg : '';
    } catch (e) { info.textContent = message(e.code === 'error' ? e.message : e.code); }
    finally {
      busy = false;
      host.removeAttribute('aria-busy');
      if (refreshPending) refreshStatus();
    }
  }
  const switcher = (label, checked, action) => {
    const input = h('input', { type: 'checkbox', checked, role: 'switch' });
    input.addEventListener('change', () => {
      const enabled = input.checked;
      input.checked = !enabled;
      perform(async () => { await action(enabled); input.checked = enabled; });
    });
    return h('label', { class: 'cloud-switch' }, input, label);
  };
  const local = row();
  if (mode.mac && !app) local.append(switcher(L('连接 Mac 后台', 'Connect to Mac'), mode.useNative,
    async enabled => { await send('localLink', { enabled }); location.reload(); }));
  const localToggle = mode.useNative && switcher(L('本机同步', 'Local sync'), false, async enabled => {
    await call('saveSettings', { patch: { localEnabled: enabled } });
    await loadStatus();
  });
  if (localToggle) local.append(localToggle);
  if (local.children.length) controls.prepend(local);
  host.replaceChildren(controls, body, info, review);
  host.hidden = false;
  const scope = direct ? L('当前浏览器配置', 'This browser profile') : L('本机 Safari', 'Safari on this Mac');
  const detail = direct ? L('只同步书签栏和其他书签。', 'Bookmarks bar and Other bookmarks only.') :
    L('云端与 Safari 同步。已连接的浏览器通过本机同步加入，自动传递需开启本机自动同步。', 'Cloud sync uses Safari. Connected browsers join via local sync. Enable local auto-sync for automatic forwarding.');
  const portal = (page, label) => button(label, async () => {
    if (app) await call('openPortal', { page });
    else await chrome.tabs.create({ url: origin + '/' + page });
  }, 'small');
  const accountForm = (setup = false, user, prior = {}) => {
    const field = (label, input) => h('label', { class: 'cloud-field' }, label, input);
    const name = h('input', { autocomplete: 'username', value: user || prior.name || '', readonly: !!user || setup, placeholder: 'alice' });
    const password = h('input', { type: 'password', autocomplete: 'current-password', value: prior.password || '',
      placeholder: L('至少 12 位', 'At least 12 characters') });
    const key = h('input', { type: setup ? 'text' : 'password', readonly: setup, autocomplete: 'off', spellcheck: 'false',
      placeholder: setup ? L('点击右侧生成密钥', 'Generate a key') : L('新账号首次登录可留空', 'Leave blank for the first sign-in') });
    const saved = h('input', { type: 'checkbox' });
    const submit = button(setup ? L('完成密钥设置', 'Finish setup') : L('登录', 'Sign in'), async () => {
      if (setup && (!saved.checked || !key.value)) return L('请先生成并保存恢复密钥。', 'Generate and save your recovery key first.');
      if (direct && !await chrome.permissions.request({ origins: [origin + '/*'] })) throw { code: 'permission' };
      try {
        const profile = await send('connect', { origin, name: name.value, password: password.value,
          initialize: setup, key: key.value });
        password.value = key.value = '';
        show(profile);
        return L('登录成功。打开云端同步并预览首次合并。', 'Signed in. Enable cloud sync and preview the first merge.');
      } catch (e) {
        const code = e.code === 'error' ? e.message : e.code;
        if (code === 'initializeRequired' && !setup) {
          accountForm(true, user, { name: name.value, password: password.value });
          password.value = key.value = '';
          return L('首次使用，请在这台设备生成恢复密钥并另存。', 'First device. Generate and securely save your recovery key.');
        }
        if (code === 'alreadyInitialized') accountForm(false, user, { name: name.value });
        throw e;
      }
    }, 'primary');
    const fields = h('div', { class: 'cloud-fields' }, field(L('用户名', 'Username'), name), field(L('密码', 'Password'), password));
    const extra = h('div', { class: 'cloud-key' }, field(L('恢复密钥', 'Recovery key'), key));
    if (setup) extra.append(button(L('生成密钥', 'Generate key'), async () => {
      key.value = (await send('generate')).key;
      saved.checked = false;
      key.select();
    }));
    body.replaceChildren(note(origin + ' · ' + scope), fields, extra);
    if (setup) body.append(h('label', { class: 'cloud-check' }, saved,
      L('我已将密钥另存到安全位置。新设备登录需要它，服务器无法找回。', 'I saved the key securely. New devices need it. The server cannot recover it.')));
    const actions = row(submit);
    if (user || setup) actions.append(button(L('取消', 'Cancel'), refresh));
    else actions.append(portal('register', L('前往官网注册', 'Create an account')), portal('forgot', L('忘记密码', 'Forgot password')));
    actions.append(portal('dashboard', L('用户中心', 'Account')));
    body.append(actions, note(detail), note(L('恢复密钥仅在设备上使用。重置密码无法恢复密钥。', 'Keys stay on your devices. A password reset cannot recover a key.')));
  };

  async function scan() {
    const result = await send('scan');
    const choices = {};
    const list = h('div', { class: 'cloud-list' });
    const labels = { apply: L('应用', 'Apply'), ignore: L('暂不处理', 'Skip'), useS: L('采用云端', 'Use cloud'),
      useC: L('采用本机', 'Use device'), restore: L('恢复', 'Restore'), revert: L('撤销修改', 'Revert edit') };
    const types = { create: L('新增', 'Add'), modify: L('修改', 'Edit'), conflict: L('冲突', 'Conflict'),
      order: L('排序', 'Order'), delete: L('删除', 'Delete'), deleteConflict: L('删除冲突', 'Delete conflict') };
    const deleting = new Set();
    const path = value => value?.replace(/^(书签栏|其他书签 \/ Safari 顶层)/, root => t(root));
    const side = (title, n) => n ? h('div', {}, h('b', {}, title + ' · '), [path(n.path), n.title === '' ? L('（无标题）', '(Untitled)') : n.title, n.url, n.order?.join(' / ')].filter(Boolean).join(' · ')) : null;
    for (const item of result.items) {
      const del = item.type.startsWith('delete');
      if (del) deleting.add(item.id);
      const description = item.duplicateTitle ? L('同一网址，名称不同', 'Same URL, different names') : types[item.type];
      const select = h('select', { 'aria-label': description });
      for (const option of item.choices.filter(o => o.id !== 'remove')) {
        let label = del && option.id === 'apply' ? L('确认删除', 'Delete') : labels[option.id];
        if (item.duplicateTitle && option.id === 'useS') label = L('采用云端名称', 'Use cloud name');
        if (item.duplicateTitle && option.id === 'useC') label = L('采用本机名称', 'Use device name');
        select.append(h('option', { value: option.id }, label));
      }
      choices[item.id] = select.value = item.suspicious || item.changedBy === 'both' ? 'ignore' : item.default;
      select.onchange = () => { choices[item.id] = select.value; };
      const from = item.from || item.deletedOn;
      const arrow = from === 's' ? L('云端 → 本机', 'Cloud → device') : from === 'c' ? L('本机 → 云端', 'Device → cloud') : '';
      const shared = item.duplicateTitle && item.s.url === item.c.url && item.s.path === item.c.path;
      list.append(row(h('div', { class: 'grow' }, h('strong', {}, [description, arrow, item.count > 1 ? '× ' + item.count : ''].join(' ')),
        shared ? note([path(item.s.path), item.s.url].filter(Boolean).join(' · ')) : '',
        side(L('云端', 'Cloud'), shared ? {title:item.s.title} : item.s),
        side(L('本机', 'Device'), shared ? {title:item.c.title} : item.c)), select));
    }
    const confirm = h('input', { type: 'checkbox' });
    const apply = button(L('确认合并', 'Merge'), async () => {
      if ([...deleting].some(id => choices[id] === 'apply') && !confirm.checked) return L('请勾选删除确认。', 'Please confirm the selected deletions.');
      const r = await send('run', { scanId: result.scanId, choices });
      show(r);
      return L('已复读书签。上传 / 本机操作数', 'Verified. Cloud / device operations') + ' ' + r.sent + ' / ' + r.received;
    }, 'primary');
    review.replaceChildren(row(h('strong', {}, L('合并预览', 'Merge preview') + ' · v' + result.rev),
      note(L('云端 / 本机节点', 'Cloud / device nodes') + ' ' + result.stats.s.nodes + ' / ' + result.stats.c.nodes)),
      result.stats.matchedBookmarks ? note(L('同一文件夹内名称和网址相同，自动匹配 ', 'Matched bookmarks with the same folder, name and URL · ') + result.stats.matchedBookmarks + L(' 条。', '')) : '',
      result.items.some(x => x.duplicateTitle) ? note(L('暂不处理时，两端各保留原名。选择一个名称并确认后，两端使用同一个名称。', 'Skip to keep each name for now. Choose a name and confirm to use it on both devices.')) : '',
      result.warnings.length ? h('strong', { class: 'cloud-alert' }, message('massMissing')) : '',
      result.items.length ? list : note(L('双方一致，确认后建立同步基线。', 'Already in agreement. Confirm to save the baseline.')));
    if (deleting.size) review.append(h('label', {}, confirm, L('我确认执行选中的删除（含子项）', 'Confirm selected deletions including children')));
    review.append(row(apply, button(L('取消', 'Cancel'), async () => {
      await send('cancel', { scanId: result.scanId });
      review.replaceChildren();
    })));
  }
  const connection = note('');
  function describe(p) {
    if (!direct) return p.channel === 'connected' ?
      L('Mac 后台正在接收更新。', 'Mac is listening for changes.') :
      L('Mac 后台未连接消息服务，可手动检查。', 'Mac is not connected to notifications. Check manually.');
    if (p.channel === 'connected') return L('后台已连接，关闭此页后仍可接收书签更新。', 'Connected in the background. Updates continue after you close this tab.');
    if (p.channel === 'offline') return L('设备离线，恢复连接后会补齐更改。', 'Offline. Changes will sync when reconnected.');
    if (p.channel === 'waiting') return L('连接中断，正在等待重连。', 'Connection interrupted. Waiting to reconnect.');
    if (p.channel === 'denied') return L('缺少同步网站的访问权限，请重新登录。', 'Site access is required. Sign in again.');
    if (p.channel === 'unavailable') return L('后台连接不可用，点「检查更新」重试。', 'Background connection unavailable. Select Check now to retry.');
    return L('正在连接后台消息服务…', 'Connecting to background updates…');
  }
  function delivery(p) {
    if (!p.enabled || !p.ready) return;
    connection.textContent = describe(p);
    const controls = row(button(L('检查更新', 'Check now'), async () => {
      await send('check');
      return L('已请求同步检查。', 'Sync check requested.');
    }, 'small'));
    body.append(connection, controls);
  }
  function show(p) {
    if (!online) return;
    displayed = p;
    review.replaceChildren();
    if (!p.linked) {
      summary.textContent = L('未登录', 'Signed out');
      accountForm(false);
      return;
    }
    summary.textContent = [p.name, p.enabled ? L('已开启', 'On') : L('已关闭', 'Off'), 'v' + p.rev,
      p.pending ? L('待处理 ', 'Pending ') + p.pending : '', p.error ? message(p.error) : ''].filter(Boolean).join(' · ');
    const actions = row(switcher(L('云端同步', 'Cloud sync'), p.enabled, async enabled => show(await send('enable', { enabled }))));
    actions.classList.add('cloud-actions');
    if (p.enabled) actions.append(button(L('预览云端差异', 'Preview cloud changes'), scan, 'primary'));
    actions.append(button(L('重新登录', 'Sign in again'), () => accountForm(false, p.name)),
      button(L('退出账号', 'Sign out'), async () => {
        const result = await send('logout');
        show(result);
        if (!result.revoked) return L('已清除本机登录，服务器会话尚未确认撤销。', 'Signed out here. Server revocation unconfirmed.');
      }));
    body.replaceChildren(note(origin + ' · ' + scope), actions, note(detail),
      note(p.ready ? L('仅在变更或恢复连接时同步。删除和冲突需手动确认。', 'Sync on changes or recovery. Review deletions and conflicts manually.') :
        L('首次合并需手动预览并确认，此前不会自动同步。', 'Preview and confirm the first merge to start automatic sync.')));
    delivery(p);
    const space = p.access;
    const usage = space && space.active && (!space.until || Date.parse(space.until) > Date.now() || space.state === 'open') ?
      [space.plan, (space.used / 1048576).toFixed(2) + ' / ' + +(space.quota / 1048576).toFixed(2) + ' MiB',
        space.until && space.state !== 'open' ? L('到期 ', 'Until ') + new Date(space.until).toLocaleDateString() : ''].filter(Boolean).join(' · ') :
      space ? message('subscriptionRequired') : '';
    body.append(row(note(usage), portal('dashboard', L('用户中心', 'Account')),
      button(L('刷新套餐', 'Refresh plan'), async () => show(await send('refreshAccess')), 'small')));
    if (direct) body.append(button(L('导出上次写入前的书签备份', 'Export pre-write bookmark backup'), async () => {
      const { cloudBackup } = await chrome.storage.local.get('cloudBackup');
      if (!cloudBackup) return L('尚无备份。', 'No backup yet.');
      const url = URL.createObjectURL(new Blob([JSON.stringify(cloudBackup, null, 2)], { type: 'application/json' }));
      const anchor = h('a', { href: url, download: 'bookmarks-' + cloudBackup.at + '.json' });
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    }, 'small'));
    if (p.last) body.append(note(L('上次合并 ', 'Last merge ') + new Date(p.last).toLocaleString()));
  }
  async function refresh() { show(await send('status')); }
  async function refreshStatus() {
    refreshPending = busy;
    if (!online || busy) return;
    const current = ++request;
    try {
      const p = await send('status');
      if (current !== request) return;
      // Duplicate notifications must leave registration keys and review choices intact.
      if (displayed && p.linked === displayed.linked && p.name === displayed.name) {
        if (['enabled', 'ready', 'rev', 'pending', 'last', 'error'].every(k => p[k] === displayed[k]) && JSON.stringify(p.access) === JSON.stringify(displayed.access)) {
          // A socket transition must not erase the previous action's receipt.
          if (displayed.channel !== p.channel) connection.textContent = describe(p);
          displayed = p;
          return;
        }
        if ((review.childElementCount || body.querySelector('.cloud-fields')) && p.enabled === displayed.enabled) return;
      }
      show(p);
      info.textContent = '';
    } catch (e) {
      if (current === request) info.textContent = message(e.code === 'error' ? e.message : e.code);
    }
  }
  function updateHost(status) {
    const available = direct || !!status.agent;
    if (localToggle) {
      localToggle.hidden = !available;
      localToggle.querySelector('input').checked = status.settings?.localEnabled !== false;
    }
    toggle.hidden = !available;
    if (!available) {
      ++request;
      online = false;
      displayed = undefined;
      summary.textContent = L('等待 Mac 后台连接', 'Waiting for Mac');
      body.hidden = true;
      body.replaceChildren();
      review.replaceChildren();
      info.textContent = '';
      toggle.textContent = manage();
    } else if (!online) {
      online = true;
      summary.textContent = '';
      if (busy) refreshPending = true;
      else perform(refresh);
    }
  }
  return { updateHost, refresh: refreshStatus };
}

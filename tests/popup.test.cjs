const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const {launch, mockedPage} = require('./helpers/browser.cjs');

let browser;
before(async () => { browser = await launch(); });
after(async () => { await browser?.close(); });

const record = (id, extra = {}) => ({id: `https://www.zhihu.com/question/1/answer/${id}`, url: `https://www.zhihu.com/question/1/answer/${id}`, title: `标题 ${id}`, kind: '回答', authorName: `作者${id}`, authorToken: `token${id}`, authorId: '', reasons: [{type: 'keyword', label: '标题关键词：测试'}], matchedAt: Date.now(), shownOnce: false, ...extra});

async function popup(t, {storage = {}, tab = {id: 1, url: 'https://www.zhihu.com/question/1'}, records = []} = {}) {
  const page = await mockedPage(t, browser, {storage});
  await page.addInitScript(([activeTab, list]) => {
    window.__activeTab = activeTab;
    window.__tabMessages = [];
    window.close = () => { window.__closed = true; };
    window.__tabMessageHandler = message => {
      window.__tabMessages.push(message);
      if (message.type === 'ZHF_GET_STATE') return {active: true, enabled: true, pendingTimeCount: 0, records: list};
      if (message.type === 'ZHF_SHOW_ONCE') return {ok: true};
      return undefined;
    };
  }, [tab, records]);
  await page.setViewportSize({width: 380, height: 600});
  await page.goto('https://ext.test/pages/popup.html');
  await page.waitForFunction(() => !document.getElementById('page-status').textContent.includes('正在读取'));
  return page;
}

const storage = page => page.evaluate(() => window.__chrome.storage());

test('popup shows page status, launches the reader for question pages and saves rules', async t => {
  const page = await popup(t, {records: [record(2), record(3, {shownOnce: true})]});
  assert.equal(await page.locator('#page-status').textContent(), '本页已隐藏 1 条内容');
  assert.equal(await page.locator('#record-badge').textContent(), '2');
  assert.equal(await page.locator('#reader-title').textContent(), '读取本页回答');
  await page.locator('#open-reader').click();
  await page.waitForFunction(() => window.__closed);
  const created = await page.evaluate(() => chrome.tabs.created[0].url);
  assert.equal(created, `https://ext.test/pages/reader.html?tab=1&url=${encodeURIComponent('https://www.zhihu.com/question/1')}`);

  const input = page.locator('#keyword-editor input');
  await input.fill('考研, 剧透');
  await input.press('Enter');
  await page.waitForFunction(() => (window.__chrome.storage().sync.zhfKeywords || []).length === 2);
  assert.deepEqual(await page.locator('.tag > span').allTextContents(), ['考研', '剧透']);
  await page.locator('.tag button').first().click();
  await page.waitForFunction(() => window.__chrome.storage().sync.zhfKeywords.length === 1);

  await page.locator('#block-ads').uncheck({force: true});
  await page.locator('[data-time-years="3"]').click();
  await page.waitForFunction(() => window.__chrome.storage().sync.zhfTimeStartYear === new Date().getFullYear() - 3);
  const sync = (await storage(page)).sync;
  assert.equal(sync.zhfBlockAds, false);
  assert.equal(sync.zhfTimeEndYear, new Date().getFullYear());
  assert.equal(await page.locator('[data-time-years="3"]').getAttribute('aria-pressed'), 'true');

  await page.locator('#filter-enabled').uncheck({force: true});
  assert.equal(await page.locator('#paused-banner').isVisible(), true);
  assert.equal(await page.locator('#page-status').textContent(), '过滤已暂停');
});

test('records can be shown once, opened in the reader and used to block authors', async t => {
  const page = await popup(t, {records: [record(2)]});
  await page.locator('#tab-records').click();
  assert.equal(await page.locator('#panel-records').isVisible(), true);
  await page.locator('.item-actions button', {hasText: '本次显示'}).click();
  await page.waitForFunction(() => window.__tabMessages.some(m => m.type === 'ZHF_SHOW_ONCE'));
  await page.locator('.item-actions button', {hasText: '屏蔽此人'}).click();
  await page.waitForFunction(() => (window.__chrome.storage().local.zhfBlockedUsers || []).length === 1);
  assert.deepEqual((await storage(page)).local.zhfBlockedUsers[0], {id: '', token: 'token2', name: '作者2', source: 'manual'});
  assert.equal(await page.locator('.item-actions button', {hasText: '作者已屏蔽'}).isDisabled(), true);
  assert.equal(await page.locator('#user-badge').textContent(), '1');
  await page.locator('.item-actions button', {hasText: '在阅读器中读取'}).click();
  await page.waitForFunction(() => chrome.tabs.created.length === 1);
  assert.match(await page.evaluate(() => chrome.tabs.created[0].url), /reader\.html\?url=/);
});

test('user list adds names and profile links, searches and removes entries', async t => {
  const page = await popup(t, {tab: {id: 2, url: 'https://example.com/'}});
  assert.equal(await page.locator('#page-status').textContent(), '打开知乎页面后自动过滤');
  assert.equal(await page.locator('#reader-title').textContent(), '回答阅读器');
  await page.locator('#tab-users').click();
  await page.locator('#user-input').fill('张三');
  await page.locator('#user-input').press('Enter');
  await page.locator('#user-input').fill('https://www.zhihu.com/people/li-si');
  await page.locator('#user-form button').click();
  await page.waitForFunction(() => document.querySelectorAll('.user-item').length === 2);
  const local = (await storage(page)).local;
  assert.deepEqual(local.zhfBlockedUserNames, ['张三']);
  assert.equal(local.zhfBlockedUsers[0].token, 'li-si');
  await page.locator('#user-search').fill('li');
  assert.equal(await page.locator('.user-item').count(), 1);
  await page.locator('.user-item .icon-button').click();
  await page.waitForFunction(() => window.__chrome.storage().local.zhfBlockedUsers.length === 0);
});

test('settings switch theme, reader options and restore a full backup', async t => {
  const page = await popup(t, {storage: {sync: {zhfKeywords: ['旧词']}, local: {zhfBlockedUserNames: ['甲']}}});
  await page.locator('#tab-settings').click();
  assert.equal(await page.locator('#shortcut-key').textContent(), 'Alt+Shift+R');
  await page.locator('[data-theme-option="dark"]').click();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  await page.locator('#reader-hide-blocked').uncheck({force: true});
  await page.waitForFunction(() => window.__chrome.storage().sync.zhReaderHideBlocked === false);

  const backup = {format: 'zhihu-helper-backup', version: 2, settings: {keywords: ['新词'], theme: 'light', timeEnabled: true}, blockedUserNames: ['乙'], blockedUsers: []};
  const chooser = page.waitForEvent('filechooser');
  await page.locator('#import-backup').click();
  await (await chooser).setFiles({name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup))});
  await page.waitForFunction(() => document.getElementById('backup-status').textContent.includes('导入完成'));
  const {sync, local} = await storage(page);
  assert.deepEqual(sync.zhfKeywords, ['旧词', '新词']);
  assert.equal(sync.zhTheme, 'light');
  assert.equal(sync.zhfTimeEnabled, true);
  assert.deepEqual(local.zhfBlockedUserNames, ['甲', '乙']);
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light');
  assert.equal(await page.locator('#time-enabled').isChecked(), true);
  assert.equal(page.__errors, undefined);
});

test('popup fits its 380px width without horizontal scrolling in every tab', async t => {
  const page = await popup(t, {records: [record(2, {title: '很长的标题'.repeat(30)})]});
  for (const tab of ['rules', 'records', 'users', 'settings']) {
    await page.locator(`#tab-${tab}`).click();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= 380), true, tab);
  }
});

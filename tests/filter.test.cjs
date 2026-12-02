const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {root, launch, mockPath} = require('./helpers/browser.cjs');

let browser;
before(async () => { browser = await launch(); });
after(async () => { await browser?.close(); });

const feedItem = (id, title, author, extra = '', summary = `摘要 ${title}`) => `<div class="Card TopstoryItem" id="item-${id}">
  <div class="ContentItem AnswerItem" data-zop='{"authorName":"${author}","itemId":${id},"title":"${title}","type":"answer"}'>
    <h2 class="ContentItem-title"><a href="https://www.zhihu.com/question/1${id}/answer/${id}">${title}</a></h2>
    <div class="AuthorInfo"><a class="UserLink-link" data-za-detail-view-element_name="User" href="//www.zhihu.com/people/${author}-token">${author}</a></div>
    <div class="RichContent"><div class="RichContent-inner">${summary}</div></div>${extra}
  </div></div>`;

async function zhihuPage(t, html, storage = {}) {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await page.route('**/*', route => route.request().url().startsWith('https://www.zhihu.com/api/')
    ? route.fulfill({status: 404, body: '{}'})
    : route.fulfill({contentType: 'text/html; charset=utf-8', body: `<!doctype html><body><main>${html}</main></body>`}));
  await page.addInitScript(value => { window.__mockConfig = {storage: value}; }, storage);
  await page.addInitScript({path: mockPath});
  await page.goto('https://www.zhihu.com/');
  await page.addStyleTag({path: path.join(root, 'content/filter.css')});
  await page.addScriptTag({path: path.join(root, 'lib/core.js')});
  await page.addScriptTag({path: path.join(root, 'content/filter.js')});
  await page.waitForFunction(() => window.__chrome.sent.length > 0);
  return page;
}

const hiddenIds = page => page.$$eval('[data-zhf-hidden="true"]', els => els.map(e => e.id));
const state = page => page.evaluate(() => window.__chrome.dispatch({type: 'ZHF_GET_STATE'}));

test('keywords, blocked authors and ads hide whole cards and are reported to the popup', async t => {
  const page = await zhihuPage(t,
    feedItem(1, '普通问题', 'alice') +
    feedItem(2, '关于 iPhone 的问题', 'bob') +
    feedItem(3, '另一个问题', 'spammer') +
    feedItem(4, '标题提到广告二字也不算广告', 'carol') +
    `<div class="Card TopstoryItem" id="item-5"><div class="Pc-card">推广</div></div>`,
    {sync: {zhfKeywords: ['iphone']}, local: {zhfBlockedUsers: [{token: 'spammer-token', name: 'S'}]}});
  assert.deepEqual(await hiddenIds(page), ['item-2', 'item-3', 'item-5']);
  assert.equal(await page.locator('#item-2').isVisible(), false);
  const value = await state(page);
  assert.equal(value.active, true);
  assert.deepEqual(value.records.map(r => r.reasons[0].type), ['keyword', 'user', 'ad']);
  assert.equal(value.records[0].reasons[0].label, '标题关键词：iphone');
  assert.equal(value.records[1].authorToken, 'spammer-token');
  await page.waitForFunction(() => (window.__chrome.storage().local.zhfBlockedHistory || []).length === 3);
});

test('rule changes, dynamic cards and show-once update the page incrementally', async t => {
  const page = await zhihuPage(t, feedItem(1, '第一条', 'alice'));
  assert.deepEqual(await hiddenIds(page), []);
  await page.evaluate(() => chrome.storage.local.set({zhfBlockedUserNames: ['alice']}));
  await page.waitForFunction(() => document.querySelector('#item-1').dataset.zhfHidden === 'true');

  await page.evaluate(html => document.querySelector('main').insertAdjacentHTML('beforeend', html), feedItem(2, '新加载的考研内容', 'dave'));
  await page.evaluate(() => chrome.storage.sync.set({zhfKeywords: ['考研']}));
  await page.waitForFunction(() => document.querySelector('#item-2')?.dataset.zhfHidden === 'true');

  const record = (await state(page)).records.find(r => r.title.includes('考研'));
  assert.deepEqual(await page.evaluate(id => window.__chrome.dispatch({type: 'ZHF_SHOW_ONCE', id}), record.id), {ok: true});
  await page.waitForFunction(() => !document.querySelector('#item-2').hasAttribute('data-zhf-hidden'));
  assert.equal((await state(page)).records.find(r => r.id === record.id).shownOnce, true);

  await page.evaluate(() => chrome.storage.sync.set({zhfEnabled: false}));
  await page.waitForFunction(() => !document.querySelector('[data-zhf-hidden]'));
  assert.equal((await state(page)).records.length, 0);
});

test('summary keywords are opt-in and comments only follow the author list', async t => {
  const html = feedItem(1, '正常标题', 'alice', '', '摘要内含剧透') +
    '<div class="CommentItem" id="comment-1"><a href="/people/troll">troll</a><div class="CommentContent">剧透评论</div></div>';
  const page = await zhihuPage(t, html, {sync: {zhfKeywords: ['剧透']}, local: {zhfBlockedUserNames: []}});
  assert.deepEqual(await hiddenIds(page), []);
  await page.evaluate(() => chrome.storage.sync.set({zhfIncludeSummary: true}));
  await page.waitForFunction(() => document.querySelector('#item-1').dataset.zhfHidden === 'true');
  assert.equal(await page.locator('#comment-1').getAttribute('data-zhf-hidden'), null);
  await page.evaluate(() => chrome.storage.local.set({zhfBlockedUsers: [{token: 'troll'}]}));
  await page.waitForFunction(() => document.querySelector('#comment-1').dataset.zhfHidden === 'true');
});

test('time filter uses card dates and keeps content whose date cannot be read', async t => {
  const dated = (id, date) => feedItem(id, `问题${id}`, 'alice', `<meta itemprop="dateCreated" content="${date}">`);
  const page = await zhihuPage(t, dated(1, '2015-06-01T00:00:00.000Z') + dated(2, `${new Date().getFullYear()}-01-02T00:00:00.000Z`) + feedItem(3, '无日期', 'bob'),
    {sync: {zhfTimeEnabled: true, zhfTimeStartYear: 2020, zhfTimeEndYear: new Date().getFullYear()}});
  await page.waitForFunction(() => document.querySelector('#item-1').dataset.zhfHidden === 'true');
  // 第 3 条需要查询接口；模拟接口返回 404，应保留显示。
  await page.waitForFunction(async () => (await window.__chrome.dispatch({type: 'ZHF_GET_STATE'})).pendingTimeCount === 0);
  assert.deepEqual(await hiddenIds(page), ['item-1']);
  assert.equal((await state(page)).records[0].reasons[0].label, '回答发布于 2015 年');
});

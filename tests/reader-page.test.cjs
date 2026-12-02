const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {launch, mockedPage} = require('./helpers/browser.cjs');

let browser;
before(async () => { browser = await launch(); });
after(async () => { await browser?.close(); });

const answer = (id, author, text, extra = {}) => ({id, url: `https://www.zhihu.com/question/1/answer/${id}`, author, authorToken: '', upvotes: null, createdAt: '', text, markdown: `导出 ${text}`, warning: '', ...extra});

async function readerPage(t, storage = {}, query = '') {
  const page = await mockedPage(t, browser, {storage}, {acceptDownloads: true});
  await page.addInitScript(() => {
    window.__next = {title: '测试问题', url: 'https://www.zhihu.com/question/1', targetId: null, capturedAt: new Date().toISOString(), error: '', answers: []};
    window.__executed = [];
    Object.defineProperty(navigator, 'clipboard', {value: {writeText: async value => { window.__copied = value; }}});
    window.chrome.tabs.query = async () => [];
    window.chrome.tabs.get = async id => ({id, url: 'https://www.zhihu.com/question/1', status: 'complete'});
    window.chrome.scripting.executeScript = async config => {
      window.__executed.push(config.files || config.args);
      return config.files ? [] : [{result: structuredClone(window.__next)}];
    };
  });
  await page.goto(`https://ext.test/pages/reader.html${query}`);
  return page;
}

const setNext = (page, value) => page.evaluate(v => Object.assign(window.__next, v), value);
const waitStatus = (page, text) => page.waitForFunction(t => document.getElementById('status').textContent.includes(t), text);

test('reader renders text safely, copies and exports; failed reads preserve the previous result', async t => {
  const page = await readerPage(t);
  await setNext(page, {title: '<script>不执行</script>', answers: [answer('2', '测试作者', '<img src=x onerror=alert(1)>正文', {upvotes: 5})]});
  assert.equal(await page.locator('#url').inputValue(), '');
  await page.locator('#url').fill('https://www.zhihu.com/question/1?from=share');
  await page.locator('#read').click();
  await waitStatus(page, '已读取 1 篇');
  assert.equal(await page.locator('.body img').count(), 0);
  assert.equal(await page.locator('.body').textContent(), '<img src=x onerror=alert(1)>正文');
  assert.match(await page.locator('.answer .meta').textContent(), /赞同 5 · \d+ 字/);
  assert.deepEqual(await page.evaluate(() => window.__executed[0]), ['lib/reader-core.js', 'content/extract.js']);
  assert.deepEqual(await page.evaluate(() => window.__executed[1]), ['read', {stripAds: true}]);

  await page.locator('#copy').click();
  await page.waitForFunction(() => window.__copied);
  assert.ok((await page.evaluate(() => window.__copied)).includes('原回答：'));
  await page.locator('.copy-one').click();
  await page.waitForFunction(() => window.__copied.startsWith('测试作者\n'));

  const downloadEvent = page.waitForEvent('download');
  await page.locator('#export').click();
  const download = await downloadEvent;
  assert.equal(download.suggestedFilename(), '_script_不执行__script_.md');
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'zhihu-reader-test-'));
  t.after(() => fs.rm(temp, {recursive: true, force: true}));
  const saved = path.join(temp, 'answer.md');
  await download.saveAs(saved);
  assert.ok((await fs.readFile(saved, 'utf8')).includes('导出 <img'));
  assert.equal(await page.evaluate(() => document.querySelector('a[download]')), null, 'temporary link is cleaned up');

  await setNext(page, {answers: [], error: '页面需要验证'});
  await page.locator('#read').click();
  await waitStatus(page, '之前读取的内容仍保留');
  assert.equal(await page.locator('#status').getAttribute('data-tone'), 'error');
  assert.equal(await page.locator('.answer').count(), 1);
  assert.equal(await page.locator('#read').isEnabled(), true);
});

test('answers from blocked authors are hidden, excluded from export and can be revealed', async t => {
  const page = await readerPage(t, {local: {zhfBlockedUsers: [{token: 'spam', name: '营销号'}], zhfBlockedUserNames: ['路人甲']}},
    `?url=${encodeURIComponent('https://www.zhihu.com/question/1')}`);
  await setNext(page, {answers: [answer('2', '好作者', '好回答'), answer('3', '营销号二', '广告', {authorToken: 'spam'}), answer('4', '路人甲', '水')]});
  await page.locator('#read').click();
  await waitStatus(page, '已读取 3 篇');
  assert.deepEqual(await page.locator('.answer h3').allTextContents(), ['1.好作者']);
  assert.match(await page.locator('.hidden-note').textContent(), /已隐藏 2 篇/);
  assert.equal(await page.locator('#outline-list li').count(), 1);
  await page.locator('#copy').click();
  await page.waitForFunction(() => window.__copied);
  const copied = await page.evaluate(() => window.__copied);
  assert.ok(copied.includes('已排除 2 篇屏蔽作者的回答'));
  assert.ok(!copied.includes('营销号二'));

  await page.locator('#toggle-blocked').click();
  assert.equal(await page.locator('.answer').count(), 3);
  assert.equal(await page.locator('.answer.blocked').count(), 2);

  // 关闭该设置后，屏蔽作者的回答正常显示。
  await page.evaluate(() => chrome.storage.sync.set({zhReaderHideBlocked: false}));
  await page.waitForFunction(() => document.getElementById('toggle-blocked').hidden);
  assert.equal(await page.locator('.answer.blocked').count(), 2);
});

test('reader auto-reads a URL from the popup and applies theme and font preferences', async t => {
  const page = await readerPage(t, {sync: {zhTheme: 'dark', zhReaderFontSize: 'l', zhReaderStripAds: false}}, `?tab=7&url=${encodeURIComponent('https://www.zhihu.com/question/1/answer/2')}`);
  await setNext(page, {url: 'https://www.zhihu.com/question/1/answer/2', targetId: '2', answers: [answer('2', '作者', '正文')]});
  await waitStatus(page, '已按回答编号匹配');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.font), 'l');
  assert.deepEqual(await page.evaluate(() => window.__executed[1]), ['read', {stripAds: false}]);
  assert.equal(await page.locator('#more').isDisabled(), true, 'a single answer page has nothing more to load');
  await page.locator('[data-font-option="s"]').click();
  await page.locator('#theme-toggle').click();
  await page.waitForFunction(() => window.__chrome.storage().sync.zhTheme === 'auto');
  assert.equal(await page.evaluate(() => window.__chrome.storage().sync.zhReaderFontSize), 's');
  assert.equal(await page.locator('#theme-label').textContent(), '跟随系统');
});

test('the page works at phone width without horizontal scrolling', async t => {
  const page = await readerPage(t);
  await page.setViewportSize({width: 375, height: 800});
  await setNext(page, {answers: [answer('2', '作者', '很长的正文'.repeat(80))]});
  await page.locator('#url').fill('https://www.zhihu.com/question/1');
  await page.locator('#read').click();
  await waitStatus(page, '已读取');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  assert.equal(await page.locator('.outline').isVisible(), false);
});

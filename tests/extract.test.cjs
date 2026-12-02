const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {root, launch} = require('./helpers/browser.cjs');

let browser;
before(async () => { browser = await launch(); });
after(async () => { await browser?.close(); });

const card = (id, body, extra = '', head = '') => `<div class="AnswerItem" data-answer-id="${id}">${head}<span class="AuthorInfo-name">作者 ${id}</span><div class="RichContent"><div class="RichContent-inner"><div class="RichText">${body}</div></div>${extra}</div></div>`;

async function fixture(t, html, url = 'https://www.zhihu.com/question/1') {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await page.route('**/*', route => route.fulfill({contentType: 'text/html; charset=utf-8', body: html}));
  await page.goto(url);
  // 与阅读页注入顺序一致：先共享模块，再提取脚本。
  await page.addScriptTag({path: path.join(root, 'lib/reader-core.js')});
  await page.addScriptTag({path: path.join(root, 'content/extract.js')});
  return page;
}

test('extract loaded answers; export rich text without executable links or scripts', async t => {
  const page = await fixture(t, '<h1 class="QuestionHeader-title">测试问题</h1>' + card('2', '<p>第一段 *原样*</p><p><strong>加粗</strong>和<em>强调</em></p><a href="javascript:alert(1)">恶意链接</a><a href="/question/9">正常链接</a><img data-original="https://example.com/a.png" alt="图[一]"><script>window.secret="不应导出"</script><pre><code>const x = ````;</code></pre><ol start="3"><li>第三项</li><li>第四项</li></ol>') + card('3', '<p>另一篇</p>'));
  const value = await page.evaluate(() => extractZhihu());
  assert.equal(value.title, '测试问题');
  assert.equal(value.answers.length, 2);
  const a = value.answers[0];
  assert.ok(a.text.includes('第一段 *原样*'));
  assert.ok(a.markdown.includes('第一段 \\*原样\\*'));
  assert.ok(a.markdown.includes('**加粗**和*强调*'));
  assert.ok(a.markdown.includes('https://example.com/a.png'));
  assert.ok(a.markdown.includes('`````\nconst x = ````;\n`````'));
  assert.ok(a.markdown.includes('3. 第三项\n4. 第四项'));
  assert.ok(!a.markdown.includes('javascript:'));
  assert.ok(!a.text.includes('不应导出'));
});

test('author profile, upvotes and creation date are read from the card', async t => {
  const head = '<div class="AuthorInfo"><a href="//www.zhihu.com/people/writer-1">链接</a></div><meta itemprop="upvoteCount" content="321"><meta itemprop="dateCreated" content="2022-03-04T05:06:07.000Z">';
  const page = await fixture(t, card('2', '<p>正文</p>', '', head) + card('3', '<p>无元信息</p>'));
  const [first, second] = (await page.evaluate(() => extractZhihu())).answers;
  assert.equal(first.author, '作者 2');
  assert.equal(first.authorToken, 'writer-1');
  assert.equal(first.upvotes, 321);
  assert.equal(first.createdAt, '2022-03-04T05:06:07.000Z');
  assert.equal(second.authorToken, '');
  assert.equal(second.upvotes, null);
});

test('promotional cards inside the body are removed only when requested', async t => {
  const page = await fixture(t, card('2', '<p>正文</p><div class="RichText-EduCardContainer">限时课程推荐</div><div class="CommercialCard-x">好物</div>'));
  const kept = (await page.evaluate(() => extractZhihu())).answers[0].text;
  const stripped = (await page.evaluate(() => extractZhihu('read', {stripAds: true}))).answers[0].text;
  assert.ok(kept.includes('限时课程推荐'));
  assert.equal(stripped, '正文');
});

test('answer URL matches the requested ID and never substitutes recommendations', async t => {
  const page = await fixture(t, card('2', '<p>目标回答</p>') + card('3', '<p>推荐回答</p>'), 'https://www.zhihu.com/question/1/answer/2');
  const value = await page.evaluate(() => extractZhihu());
  assert.equal(value.answers.length, 1);
  assert.equal(value.answers[0].id, '2');
  await page.locator('[data-answer-id="2"]').evaluate(e => e.remove());
  const missing = await page.evaluate(() => extractZhihu());
  assert.equal(missing.answers.length, 0);
  assert.match(missing.error, /指定的回答/);
});

test('waits for delayed expansion and warns when expansion never completes', async t => {
  const page = await fixture(t, card('2', '<p>摘要</p>', '<button>阅读全文</button>'));
  await page.locator('button').evaluate(button => button.onclick = () => setTimeout(() => {
    document.querySelector('.RichText').innerHTML = '<p>延迟加载的完整正文</p>';
    button.remove();
  }, 700));
  const value = await page.evaluate(() => extractZhihu());
  assert.equal(value.answers[0].text, '延迟加载的完整正文');
  assert.equal(value.answers[0].warning, '');
  await page.locator('.RichContent').evaluate(e => e.insertAdjacentHTML('beforeend', '<button>阅读全文</button>'));
  assert.match((await page.evaluate(() => extractZhihu())).answers[0].warning, /折叠/);
});

test('canonical answer sources cannot be replaced by external links', async t => {
  const page = await fixture(t, card('2', '<p>正文</p><a href="https://evil.example/question/1/answer/999">链接</a>'));
  assert.equal((await page.evaluate(() => extractZhihu())).answers[0].url, 'https://www.zhihu.com/question/1/answer/2');
});

test('verification and login pages return useful errors without fabricated answers', async t => {
  const page = await fixture(t, '<p>安全验证，请输入验证码</p>');
  assert.match((await page.evaluate(() => extractZhihu())).error, /访问限制或验证/);
  await page.setContent('<p>请登录或注册</p>');
  assert.match((await page.evaluate(() => extractZhihu())).error, /登录/);
});

test('load more captures newly inserted answers across three scrolls and deduplicates', async t => {
  const page = await fixture(t, card('2', '<p>初始回答</p>'));
  await page.evaluate(html => {
    let count = 0;
    window.scrollBy = () => { if (!count++) document.body.insertAdjacentHTML('beforeend', html); };
  }, card('3', '<p>新增回答</p>'));
  const value = await page.evaluate(() => extractZhihu('more'));
  assert.deepEqual(value.answers.map(a => a.id), ['2', '3']);
});

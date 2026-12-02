const fs = require('node:fs/promises');
const path = require('node:path');
const {chromium} = require('playwright');

const root = path.resolve(__dirname, '../..');
const mockPath = path.join(__dirname, 'chrome-mock.js');
const TYPES = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json'};

/** Windows 默认用本机 Edge；BROWSER_CHANNEL 指定其他通道，BROWSER_PATH 指定浏览器可执行文件。 */
function launch() {
  const channel = process.env.BROWSER_CHANNEL || (process.platform === 'win32' && !process.env.BROWSER_PATH ? 'msedge' : undefined);
  return chromium.launch({
    headless: true,
    ...(channel ? {channel} : {}),
    ...(process.env.BROWSER_PATH ? {executablePath: process.env.BROWSER_PATH} : {}),
    // 没有设置区域的 Linux 容器里，Chromium 会把中文下载文件名替换成 download。
    ...(process.platform !== 'win32' && !process.env.LANG ? {env: {...process.env, LANG: 'C.UTF-8'}} : {})
  });
}

/** 把 https://ext.test/<路径> 映射到仓库中的扩展文件，其他请求一律中止。 */
async function serveExtension(context) {
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname !== 'ext.test') return route.abort();
    const file = path.resolve(root, '.' + decodeURIComponent(url.pathname));
    if (!file.startsWith(root + path.sep)) return route.abort();
    try {
      await route.fulfill({contentType: TYPES[path.extname(file)] || 'application/octet-stream', body: await fs.readFile(file)});
    } catch {
      await route.fulfill({status: 404, body: 'not found'});
    }
  });
}

/** 新建带 chrome.* 模拟的页面；config 会在模拟脚本运行前写入 window.__mockConfig。 */
async function mockedPage(t, browser, config = {}, contextOptions = {}) {
  const context = await browser.newContext(contextOptions);
  t.after(() => context.close());
  await serveExtension(context);
  const page = await context.newPage();
  page.on('pageerror', error => { page.__errors = [...(page.__errors || []), error]; });
  await page.addInitScript(value => { window.__mockConfig = value; }, config);
  await page.addInitScript({path: mockPath});
  return page;
}

module.exports = {root, mockPath, launch, serveExtension, mockedPage};

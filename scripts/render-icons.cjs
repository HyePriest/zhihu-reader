// 开发用：把 scripts/icon.svg 渲染为扩展所需的 PNG 图标。运行：node scripts/render-icons.cjs
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');
const root = path.resolve(__dirname, '..');
(async () => {
  const svg = fs.readFileSync(path.join(__dirname, 'icon.svg'), 'utf8');
  const browser = await chromium.launch(process.env.BROWSER_PATH ? {executablePath: process.env.BROWSER_PATH} : {});
  const page = await browser.newPage();
  fs.mkdirSync(path.join(root, 'icons'), {recursive: true});
  for (const size of [16, 32, 48, 128]) {
    await page.setViewportSize({width: size, height: size});
    await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`);
    await page.screenshot({path: path.join(root, 'icons', `icon-${size}.png`), omitBackground: true});
  }
  await browser.close();
})();

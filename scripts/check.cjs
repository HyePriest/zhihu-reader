// 静态检查：manifest、权限、引用文件、发布清单、许可证与 JavaScript 语法。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const exists = file => fs.existsSync(path.join(root, file));
const manifest = JSON.parse(read('manifest.json'));
const pkg = require('../package.json');
const releaseFiles = JSON.parse(read('scripts/release-files.json'));

assert.equal(manifest.manifest_version, 3);
assert.equal(manifest.version, pkg.version, 'Keep package and extension versions in sync');
assert.equal(pkg.license, 'GPL-3.0-only');
assert.deepEqual(manifest.permissions, ['storage', 'scripting', 'activeTab']);
assert.deepEqual(manifest.host_permissions, ['https://www.zhihu.com/*', 'https://zhuanlan.zhihu.com/*']);
for (const script of manifest.content_scripts) assert.deepEqual(script.matches, manifest.host_permissions, 'Content scripts only run on Zhihu');

// manifest 引用的所有文件都必须存在，并且会进入发布包。
const referenced = new Set([
  manifest.background.service_worker,
  manifest.action.default_popup,
  manifest.options_ui.page,
  ...Object.values(manifest.icons),
  ...Object.values(manifest.action.default_icon),
  ...manifest.content_scripts.flatMap(script => [...script.js, ...(script.css || [])])
]);

// HTML 中的本地资源按所在目录解析。
for (const page of releaseFiles.filter(file => file.endsWith('.html'))) {
  for (const match of read(page).matchAll(/(?:src|href)="([^"#]+)"/g)) {
    if (/^[a-z]+:/i.test(match[1])) continue;
    referenced.add(path.posix.normalize(path.posix.join(path.posix.dirname(page), match[1])));
  }
}
// 运行时注入或导入的脚本。
for (const match of `${read('pages/reader.js')}\n${read('background.js')}`.matchAll(/['"]((?:lib|content|pages)\/[\w.-]+\.js)['"]/g)) referenced.add(match[1]);
for (const match of read('background.js').matchAll(/importScripts\(([^)]*)\)/g)) {
  for (const file of match[1].matchAll(/['"]([^'"]+)['"]/g)) referenced.add(file[1]);
}

for (const file of referenced) {
  assert.ok(exists(file), `Missing referenced file: ${file}`);
  assert.ok(releaseFiles.includes(file), `Referenced file is not in scripts/release-files.json: ${file}`);
}
for (const file of releaseFiles) assert.ok(exists(file), `Missing release file: ${file}`);

const jsFiles = [
  ...releaseFiles.filter(file => file.endsWith('.js')),
  ...fs.readdirSync(path.join(root, 'scripts')).filter(file => file.endsWith('.cjs')).map(file => `scripts/${file}`),
  ...fs.readdirSync(path.join(root, 'tests'), {recursive: true}).filter(file => /\.c?js$/.test(file)).map(file => `tests/${file}`)
];
for (const file of jsFiles) {
  const result = spawnSync(process.execPath, ['--check', path.join(root, file)], {encoding: 'utf8'});
  assert.equal(result.status, 0, `${file}\n${result.stderr}`);
}

assert.ok(read('LICENSE').includes('Version 3, 29 June 2007'));
console.log(`Manifest ${manifest.version}: ${referenced.size} referenced files, ${releaseFiles.length} release files, ${jsFiles.length} JavaScript files, license OK.`);

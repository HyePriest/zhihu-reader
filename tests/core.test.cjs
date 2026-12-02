const {test} = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../lib/core.js');
const {SYNC_KEYS, LOCAL_KEYS} = Core;

test('storage keys stay compatible with the former content filter extension', () => {
  assert.equal(SYNC_KEYS.keywords, 'zhfKeywords');
  assert.equal(SYNC_KEYS.enabled, 'zhfEnabled');
  assert.equal(LOCAL_KEYS.blockedUsers, 'zhfBlockedUsers');
  assert.equal(LOCAL_KEYS.history, 'zhfBlockedHistory');
});

test('lists are trimmed and deduplicated case-insensitively, keeping the first spelling', () => {
  assert.deepEqual(Core.normalizeList([' Foo ', 'foo', '', 'Bar  baz', null, 'BAR baz']), ['Foo', 'Bar baz']);
  assert.deepEqual(Core.normalizeList('not a list'), []);
  assert.deepEqual(Core.splitKeywords('a,b，c|d\n\nA'), ['a', 'b', 'c', 'd']);
});

test('profiles merge by token, then id, then name; zhihu source wins', () => {
  const merged = Core.uniqueProfiles([
    {token: 'Alice', name: '', source: 'manual'},
    {url_token: 'alice', id: '42', name: '爱丽丝', source: 'zhihu'},
    {id: '7', name: 'Bob'},
    {name: 'Carol'},
    {name: 'carol'},
    'junk',
    {}
  ]);
  assert.deepEqual(merged, [
    {id: '42', token: 'alice', name: '爱丽丝', source: 'zhihu'},
    {id: '7', token: '', name: 'Bob', source: 'manual'},
    {id: '', token: '', name: 'carol', source: 'manual'}
  ]);
});

test('profile input accepts names and people/org links', () => {
  assert.deepEqual(Core.parseProfileInput('https://www.zhihu.com/people/some-one?x=1'), {type: 'profile', profile: {id: '', token: 'some-one', name: 'some-one', source: 'manual'}});
  assert.equal(Core.parseProfileInput('zhihu.com/org/%E7%9F%A5').profile.token, '知');
  assert.deepEqual(Core.parseProfileInput('  张 三 '), {type: 'name', name: '张 三'});
  assert.equal(Core.parseProfileInput('   '), null);
  assert.equal(Core.parseProfileToken('/people/abc/answers'), 'abc');
  assert.equal(Core.parseProfileToken('https://evil.example/question/1'), '');
});

test('settings parsing applies defaults, swaps reversed years and rejects unknown values', () => {
  const defaults = Core.parseSettings();
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.blockAds, true);
  assert.equal(defaults.timeEnabled, false);
  assert.equal(defaults.theme, 'light');
  assert.equal(defaults.readerHideBlocked, true);
  const parsed = Core.parseSettings({
    [SYNC_KEYS.enabled]: false,
    [SYNC_KEYS.timeStartYear]: 2024,
    [SYNC_KEYS.timeEndYear]: 1999,
    [SYNC_KEYS.theme]: 'neon',
    [SYNC_KEYS.readerFontSize]: 'l',
    [SYNC_KEYS.keywords]: ['A', 'a']
  }, {[LOCAL_KEYS.blockedUserNames]: ['x', 'X']});
  assert.equal(parsed.enabled, false);
  assert.equal(parsed.timeStartYear, Core.MIN_YEAR);
  assert.equal(parsed.timeEndYear, 2024);
  assert.equal(parsed.theme, 'light');
  assert.equal(parsed.readerFontSize, 'l');
  assert.deepEqual(parsed.keywords, ['A']);
  assert.deepEqual(parsed.blockedUserNames, ['x']);
});

test('author matcher checks token, id and exact name, never the unknown placeholder', () => {
  const match = Core.createAuthorMatcher({
    blockedUsers: [{token: 'Spam', id: '', name: '营销号'}, {token: '', id: '99', name: ''}],
    blockedUserNames: ['张三', Core.UNKNOWN_AUTHOR]
  });
  assert.equal(match({token: 'spam'}).name, '营销号');
  assert.equal(match({id: '99'}).id, '99');
  assert.equal(match({name: ' 张三 '}).name, '张三');
  assert.equal(match({name: '营销号'}).token, 'Spam');
  assert.equal(match({name: '张三丰'}), null);
  assert.equal(match({name: Core.UNKNOWN_AUTHOR}), null);
  assert.equal(match(null), null);
});

test('keyword matcher is case-insensitive and returns the original keyword', () => {
  const match = Core.createKeywordMatcher(['iPhone', '考研']);
  assert.equal(match('如何评价 IPHONE 17？'), 'iPhone');
  assert.equal(match('2027 考研 经验'), '考研');
  assert.equal(match('无关内容'), '');
  assert.equal(Core.createKeywordMatcher([])('anything'), '');
});

test('imports understand backups, the old blacklist export, plain lists and CSV', () => {
  const backup = Core.createBackup({...Core.parseSettings(), keywords: ['k'], blockedUserNames: ['甲'], blockedUsers: [{id: '', token: 'yi', name: '乙', source: 'zhihu'}]}, '2.0.0');
  const fromBackup = Core.parseImportFile(JSON.stringify(backup));
  assert.deepEqual(fromBackup.names, ['甲']);
  assert.equal(fromBackup.profiles[0].source, 'zhihu');
  assert.deepEqual(fromBackup.settings.keywords, ['k']);

  const old = Core.parseImportFile(JSON.stringify({format: 'zhihu-content-filter-blacklist', version: 1, blockedUserNames: ['丙'], blockedUsers: [{token: 'ding', name: '丁'}]}));
  assert.deepEqual(old.names, ['丙']);
  assert.equal(old.profiles[0].token, 'ding');
  assert.equal(old.settings, null, 'only full backups restore settings');

  assert.deepEqual(Core.parseImportFile('["戊", "https://www.zhihu.com/people/ji"]').profiles.map(p => p.token), ['ji']);
  const csv = Core.parseImportFile('庚,https://www.zhihu.com/people/geng\n辛\n壬|癸');
  assert.deepEqual(csv.profiles, [{id: '', token: 'geng', name: '庚', source: 'manual'}]);
  assert.deepEqual(csv.names, ['辛', '壬', '癸']);
});

test('backup settings are validated before being written back', () => {
  const values = Core.backupToSyncValues({keywords: ['a', 'A', 'b'], theme: 'evil', timeStartYear: 2030, unknown: 1});
  assert.deepEqual(values[SYNC_KEYS.keywords], ['a', 'b']);
  assert.equal(values[SYNC_KEYS.theme], 'light');
  assert.equal(values[SYNC_KEYS.timeStartYear], Core.CURRENT_YEAR);
  assert.ok(!('unknown' in values));
  assert.ok(!(SYNC_KEYS.enabled in values), 'missing fields are left untouched');
});

test('URL helpers distinguish zhihu pages and readable question pages', () => {
  assert.ok(Core.isZhihuUrl('https://zhuanlan.zhihu.com/p/1'));
  assert.ok(!Core.isZhihuUrl('https://www.zhihu.com.evil.example/'));
  assert.ok(Core.isReadableUrl('https://www.zhihu.com/question/1/answer/2?utm=1'));
  assert.ok(!Core.isReadableUrl('https://www.zhihu.com/question/1/log'));
  assert.ok(Core.isSettingsChange({[SYNC_KEYS.theme]: {}}, 'sync'));
  assert.ok(!Core.isSettingsChange({[LOCAL_KEYS.history]: {}}, 'local'));
});

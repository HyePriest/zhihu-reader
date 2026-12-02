// 设置、名单与匹配规则：弹窗、阅读器和知乎页面内的过滤脚本共用这一份实现。
(function(root) {
  'use strict';

  // 存储键沿用「知乎内容过滤」1.x 的命名，覆盖旧文件夹后可直接保留原有规则和名单。
  const SYNC_KEYS = Object.freeze({
    enabled: 'zhfEnabled',
    keywords: 'zhfKeywords',
    includeSummary: 'zhfIncludeSummary',
    blockAds: 'zhfBlockAds',
    timeEnabled: 'zhfTimeEnabled',
    timeStartYear: 'zhfTimeStartYear',
    timeEndYear: 'zhfTimeEndYear',
    theme: 'zhTheme',
    readerHideBlocked: 'zhReaderHideBlocked',
    readerStripAds: 'zhReaderStripAds',
    readerFontSize: 'zhReaderFontSize'
  });
  const LOCAL_KEYS = Object.freeze({
    blockedUserNames: 'zhfBlockedUserNames',
    blockedUsers: 'zhfBlockedUsers',
    history: 'zhfBlockedHistory',
    timeCache: 'zhfTimeCache',
    pendingBlacklistImport: 'zhfPendingBlacklistImport',
    lastBlacklistImport: 'zhfLastBlacklistImport'
  });
  const MESSAGES = Object.freeze({
    getState: 'ZHF_GET_STATE',
    stateChanged: 'ZHF_STATE_CHANGED',
    showOnce: 'ZHF_SHOW_ONCE',
    scanBlacklist: 'ZHF_SCAN_ZHIHU_BLACKLIST'
  });

  const MIN_YEAR = 2011;
  const CURRENT_YEAR = new Date().getFullYear();
  const HISTORY_LIMIT = 100;
  const THEMES = ['auto', 'light', 'dark'];
  const FONT_SIZES = ['s', 'm', 'l'];
  const UNKNOWN_AUTHOR = '未读取到作者';
  const BACKUP_FORMAT = 'zhihu-helper-backup';

  const DEFAULTS = Object.freeze({
    enabled: true,
    keywords: [],
    includeSummary: false,
    blockAds: true,
    timeEnabled: false,
    timeStartYear: Math.max(MIN_YEAR, CURRENT_YEAR - 5),
    timeEndYear: CURRENT_YEAR,
    theme: 'light',
    readerHideBlocked: true,
    readerStripAds: true,
    readerFontSize: 'm'
  });

  function normalizeText(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim();
  }

  function normalized(value) {
    return normalizeText(value).toLocaleLowerCase();
  }

  /** 去空、去重（不区分大小写），保留首次出现的写法。 */
  function normalizeList(value) {
    const seen = new Set();
    const result = [];
    for (const item of Array.isArray(value) ? value : []) {
      const text = normalizeText(item);
      const key = text.toLocaleLowerCase();
      if (key && !seen.has(key)) {
        seen.add(key);
        result.push(text);
      }
    }
    return result;
  }

  function normalizeYear(value, fallback) {
    const year = Math.round(Number(value));
    if (!Number.isFinite(year)) return fallback;
    return Math.min(CURRENT_YEAR, Math.max(MIN_YEAR, year));
  }

  function profileKey(profile) {
    const token = normalized(profile?.token);
    const id = normalizeText(profile?.id);
    const name = normalized(profile?.name);
    return token ? `token:${token}` : id ? `id:${id}` : name ? `name:${name}` : '';
  }

  /** 合并同一用户的多条记录；后来的字段补全先前缺失的字段，知乎来源优先保留。 */
  function uniqueProfiles(value) {
    const result = new Map();
    for (const item of Array.isArray(value) ? value : []) {
      if (!item || typeof item !== 'object') continue;
      const profile = {
        id: normalizeText(item.id),
        token: normalizeText(item.token || item.urlToken || item.url_token),
        name: normalizeText(item.name)
      };
      const key = profileKey(profile);
      if (!key) continue;
      const previous = result.get(key);
      result.set(key, {
        id: profile.id || previous?.id || '',
        token: profile.token || previous?.token || '',
        name: profile.name || previous?.name || profile.token || profile.id,
        source: item.source === 'zhihu' || previous?.source === 'zhihu' ? 'zhihu' : 'manual'
      });
    }
    return [...result.values()];
  }

  function parseProfileToken(url, base = 'https://www.zhihu.com/') {
    if (!url) return '';
    try {
      const parsed = new URL(url, base);
      const token = parsed.pathname.match(/^\/(?:people|org)\/([^/?#]+)/)?.[1] || '';
      return decodeURIComponent(token);
    } catch {
      return '';
    }
  }

  /** 把用户输入解析为主页标识或完整用户名。 */
  function parseProfileInput(value) {
    const input = normalizeText(value);
    if (!input) return null;
    const match = input.match(/(?:https?:\/\/)?(?:www\.)?zhihu\.com\/(?:people|org)\/([^/?#\s,，]+)/i);
    if (match) {
      let token = match[1];
      try { token = decodeURIComponent(token); } catch {}
      return {type: 'profile', profile: {id: '', token, name: token, source: 'manual'}};
    }
    return {type: 'name', name: input};
  }

  function splitKeywords(text) {
    return normalizeList(String(text ?? '').split(/[\n,，|]+/));
  }

  function storageDefaults(keys, values = DEFAULTS) {
    const result = {};
    for (const [name, key] of Object.entries(keys)) {
      if (name in values) result[key] = values[name];
    }
    return result;
  }

  /** 把两个存储区的原始值整理成一份可靠的设置对象。 */
  function parseSettings(syncData = {}, localData = {}) {
    const read = name => syncData[SYNC_KEYS[name]];
    const startYear = normalizeYear(read('timeStartYear'), DEFAULTS.timeStartYear);
    const endYear = normalizeYear(read('timeEndYear'), DEFAULTS.timeEndYear);
    return {
      enabled: read('enabled') !== false,
      keywords: normalizeList(read('keywords')),
      includeSummary: read('includeSummary') === true,
      blockAds: read('blockAds') !== false,
      timeEnabled: read('timeEnabled') === true,
      timeStartYear: Math.min(startYear, endYear),
      timeEndYear: Math.max(startYear, endYear),
      theme: THEMES.includes(read('theme')) ? read('theme') : DEFAULTS.theme,
      readerHideBlocked: read('readerHideBlocked') !== false,
      readerStripAds: read('readerStripAds') !== false,
      readerFontSize: FONT_SIZES.includes(read('readerFontSize')) ? read('readerFontSize') : DEFAULTS.readerFontSize,
      blockedUserNames: normalizeList(localData[LOCAL_KEYS.blockedUserNames]),
      blockedUsers: uniqueProfiles(localData[LOCAL_KEYS.blockedUsers])
    };
  }

  async function loadSettings(storage = root.chrome.storage) {
    const [syncData, localData] = await Promise.all([
      storage.sync.get(storageDefaults(SYNC_KEYS)),
      storage.local.get({[LOCAL_KEYS.blockedUserNames]: [], [LOCAL_KEYS.blockedUsers]: []})
    ]);
    return parseSettings(syncData, localData);
  }

  function isSettingsChange(changes, areaName) {
    const keys = areaName === 'sync' ? Object.values(SYNC_KEYS)
      : areaName === 'local' ? [LOCAL_KEYS.blockedUserNames, LOCAL_KEYS.blockedUsers] : [];
    return keys.some(key => key in changes);
  }

  function blockedCount(settings) {
    return settings.blockedUserNames.length + settings.blockedUsers.length;
  }

  /** 预先建立查找表，返回 author => 命中的名单项或 null。 */
  function createAuthorMatcher(settings) {
    const tokens = new Map();
    const ids = new Map();
    const names = new Map();
    for (const profile of settings.blockedUsers || []) {
      if (profile.token) tokens.set(normalized(profile.token), profile);
      if (profile.id) ids.set(normalizeText(profile.id), profile);
      if (profile.name) names.set(normalized(profile.name), profile);
    }
    for (const name of settings.blockedUserNames || []) {
      const key = normalized(name);
      if (key && !names.has(key)) names.set(key, {id: '', token: '', name, source: 'manual'});
    }
    return author => {
      if (!author) return null;
      const token = normalized(author.token);
      const id = normalizeText(author.id);
      const name = normalized(author.name);
      return (token && tokens.get(token)) || (id && ids.get(id)) ||
        (name && name !== normalized(UNKNOWN_AUTHOR) && names.get(name)) || null;
    };
  }

  /** 返回 text => 命中的第一个关键词或空字符串，匹配不区分大小写。 */
  function createKeywordMatcher(keywords) {
    const list = normalizeList(keywords).map(keyword => [keyword, keyword.toLocaleLowerCase()]);
    return text => {
      if (!list.length || !text) return '';
      const source = normalized(text);
      return list.find(([, key]) => source.includes(key))?.[0] || '';
    };
  }

  /** 解析导入的 JSON：本扩展备份、旧版名单导出、字符串数组或用户对象数组。 */
  function parseImportJson(value) {
    const names = [];
    const profiles = [];
    const collect = item => {
      if (typeof item === 'string') {
        const parsed = parseProfileInput(item);
        if (parsed?.type === 'profile') profiles.push(parsed.profile);
        else if (parsed?.name) names.push(parsed.name);
        return;
      }
      if (!item || typeof item !== 'object') return;
      const token = normalizeText(item.token || item.urlToken || item.url_token);
      const id = normalizeText(item.id);
      const name = normalizeText(item.name || item.username);
      if (token || id) profiles.push({id, token, name: name || token || id, source: item.source === 'zhihu' ? 'zhihu' : 'manual'});
      else if (name) names.push(name);
    };
    let settings = null;
    if (Array.isArray(value)) {
      value.forEach(collect);
    } else if (value && typeof value === 'object') {
      [value.blockedUserNames, value.names, value.blockedUsers, value.users]
        .forEach(list => Array.isArray(list) && list.forEach(collect));
      if (value.format === BACKUP_FORMAT && value.settings && typeof value.settings === 'object') {
        settings = value.settings;
      }
    }
    return {names: normalizeList(names), profiles: uniqueProfiles(profiles), settings};
  }

  /** 解析 TXT/CSV：每行一个用户名或主页链接，也可用竖线、逗号分隔。 */
  function parseImportText(text) {
    const names = [];
    const profiles = [];
    for (const segment of String(text ?? '').split(/[\n|]+/).map(item => item.trim()).filter(Boolean)) {
      const parsed = parseProfileInput(segment);
      if (parsed?.type === 'profile') {
        const firstField = normalizeText(segment.split(/[,，\t]/)[0]);
        const name = /zhihu\.com\//i.test(firstField) ? parsed.profile.token : firstField;
        profiles.push({...parsed.profile, name: name || parsed.profile.token});
      } else {
        segment.split(/[,，\t]+/).map(normalizeText).filter(Boolean).forEach(name => names.push(name));
      }
    }
    return {names: normalizeList(names), profiles: uniqueProfiles(profiles), settings: null};
  }

  function parseImportFile(text) {
    let json;
    try { json = JSON.parse(text); } catch { return parseImportText(text); }
    return parseImportJson(json);
  }

  const BACKUP_SETTING_NAMES = ['keywords', 'includeSummary', 'blockAds', 'timeEnabled', 'timeStartYear', 'timeEndYear', 'theme', 'readerHideBlocked', 'readerStripAds', 'readerFontSize'];

  function createBackup(settings, version = '') {
    const picked = {};
    for (const name of BACKUP_SETTING_NAMES) picked[name] = settings[name];
    return {
      format: BACKUP_FORMAT,
      version: 2,
      appVersion: version,
      exportedAt: new Date().toISOString(),
      settings: picked,
      blockedUserNames: settings.blockedUserNames,
      blockedUsers: settings.blockedUsers
    };
  }

  /** 把备份中的设置转换为 sync 存储写入值；未知或非法的字段会被忽略。 */
  function backupToSyncValues(backupSettings) {
    const raw = {};
    for (const name of BACKUP_SETTING_NAMES) {
      if (backupSettings && name in backupSettings) raw[SYNC_KEYS[name]] = backupSettings[name];
    }
    const parsed = parseSettings(raw, {});
    const values = {};
    for (const name of BACKUP_SETTING_NAMES) {
      if (SYNC_KEYS[name] in raw) values[SYNC_KEYS[name]] = parsed[name];
    }
    return values;
  }

  function applyTheme(theme, element = root.document?.documentElement) {
    if (element) element.dataset.theme = THEMES.includes(theme) ? theme : DEFAULTS.theme;
  }

  function isZhihuUrl(url) {
    return /^https:\/\/(?:www|zhuanlan)\.zhihu\.com\//.test(String(url || ''));
  }

  function isReadableUrl(url) {
    return /^https:\/\/www\.zhihu\.com\/question\/\d+(?:\/answer\/\d+)?\/?(?:[?#]|$)/.test(String(url || ''));
  }

  root.ZhihuCore = Object.freeze({
    SYNC_KEYS, LOCAL_KEYS, MESSAGES, DEFAULTS, MIN_YEAR, CURRENT_YEAR, HISTORY_LIMIT, THEMES, FONT_SIZES, UNKNOWN_AUTHOR, BACKUP_FORMAT,
    normalizeText, normalized, normalizeList, normalizeYear, profileKey, uniqueProfiles, parseProfileToken, parseProfileInput, splitKeywords,
    storageDefaults, parseSettings, loadSettings, isSettingsChange, blockedCount, createAuthorMatcher, createKeywordMatcher,
    parseImportJson, parseImportText, parseImportFile, createBackup, backupToSyncValues, applyTheme, isZhihuUrl, isReadableUrl
  });
  if (typeof module !== 'undefined') module.exports = root.ZhihuCore;
})(globalThis);

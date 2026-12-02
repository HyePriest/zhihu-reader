(() => {
  'use strict';

  const SYNC_KEYS = {
    enabled: 'zhfEnabled',
    keywords: 'zhfKeywords',
    includeSummary: 'zhfIncludeSummary',
    blockAds: 'zhfBlockAds',
    timeEnabled: 'zhfTimeEnabled',
    timeStartYear: 'zhfTimeStartYear',
    timeEndYear: 'zhfTimeEndYear'
  };
  const LOCAL_KEYS = {
    blockedUserNames: 'zhfBlockedUserNames',
    blockedUsers: 'zhfBlockedUsers',
    history: 'zhfBlockedHistory',
    pendingBlacklistImport: 'zhfPendingBlacklistImport',
    lastBlacklistImport: 'zhfLastBlacklistImport'
  };
  const MIN_YEAR = 2011;
  const CURRENT_YEAR = new Date().getFullYear();
  const DEFAULTS = {
    enabled: true,
    keywords: [],
    includeSummary: false,
    blockAds: true,
    timeEnabled: false,
    timeStartYear: Math.max(MIN_YEAR, CURRENT_YEAR - 5),
    timeEndYear: CURRENT_YEAR
  };

  const state = {
    ...DEFAULTS,
    blockedUserNames: [],
    blockedUsers: [],
    currentRecords: [],
    history: [],
    recordMode: 'current',
    activeTabId: null,
    activeTabUrl: '',
    lastBlacklistImport: null,
    pendingTimeCount: 0
  };

  let keywordEditor;
  let statusTimer = 0;
  let timeSaveTimer = 0;

  const pageStatus = document.querySelector('#page-status');
  const saveStatus = document.querySelector('#save-status');
  const recordList = document.querySelector('#record-list');
  const userList = document.querySelector('#user-list');
  const userInput = document.querySelector('#user-input');
  const userSearch = document.querySelector('#user-search');
  const importStatus = document.querySelector('#import-status');
  const fileInput = document.querySelector('#blacklist-file');
  const syncButton = document.querySelector('#sync-zhihu-blacklist');

  function storageGet(area, defaults) {
    return new Promise((resolve) => chrome.storage[area].get(defaults, resolve));
  }

  function storageSet(area, values) {
    return new Promise((resolve, reject) => {
      chrome.storage[area].set(values, () => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve();
      });
    });
  }

  function normalizeText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
  }

  function normalized(value) {
    return normalizeText(value).toLocaleLowerCase();
  }

  function normalizeList(value, fallback = []) {
    const list = Array.isArray(value) ? value : fallback;
    const seen = new Set();
    return list
      .map((item) => normalizeText(item))
      .filter((item) => {
        const key = normalized(item);
        if (!key || seen.has(key)) {
          return false;
        }
        seen.add(key);
        return true;
      });
  }

  function normalizeYear(value, fallback) {
    const year = Math.round(Number(value));
    if (!Number.isFinite(year)) {
      return fallback;
    }
    return Math.min(CURRENT_YEAR, Math.max(MIN_YEAR, year));
  }

  function uniqueProfiles(value) {
    if (!Array.isArray(value)) {
      return [];
    }
    const result = new Map();
    value.forEach((item) => {
      if (!item || typeof item !== 'object') {
        return;
      }
      const id = normalizeText(item.id);
      const token = normalizeText(item.token || item.urlToken || item.url_token);
      const name = normalizeText(item.name);
      const key = token ? `token:${normalized(token)}` : id ? `id:${id}` : name ? `name:${normalized(name)}` : '';
      if (!key) {
        return;
      }
      const previous = result.get(key);
      result.set(key, {
        id: id || previous?.id || '',
        token: token || previous?.token || '',
        name: name || previous?.name || token || id,
        source: item.source === 'zhihu' || previous?.source === 'zhihu' ? 'zhihu' : 'manual'
      });
    });
    return [...result.values()];
  }

  function createElement(tag, className, text) {
    const element = document.createElement(tag);
    if (className) {
      element.className = className;
    }
    if (text !== undefined) {
      element.textContent = text;
    }
    return element;
  }

  function setStatus(message, isError = false) {
    clearTimeout(statusTimer);
    saveStatus.textContent = message;
    saveStatus.classList.toggle('error', isError);
    if (message) {
      statusTimer = setTimeout(() => {
        saveStatus.textContent = '';
        saveStatus.classList.remove('error');
      }, 2600);
    }
  }

  function setImportStatus(message, isError = false) {
    importStatus.textContent = message;
    importStatus.classList.toggle('error', isError);
  }

  class TagEditor {
    constructor(root, values, counter, onChange) {
      this.root = root;
      this.list = root.querySelector('.tag-list');
      this.input = root.querySelector('input');
      this.counter = counter;
      this.values = normalizeList(values);
      this.onChange = onChange;
      this.bind();
      this.render();
    }

    bind() {
      this.root.addEventListener('click', () => this.input.focus());
      this.input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ',' || event.key === '，') {
          event.preventDefault();
          this.addFromText(this.input.value);
        } else if (event.key === 'Backspace' && !this.input.value && this.values.length) {
          this.remove(this.values[this.values.length - 1]);
        }
      });
      this.input.addEventListener('blur', () => {
        if (this.input.value.trim()) {
          this.addFromText(this.input.value);
        }
      });
      this.input.addEventListener('paste', (event) => {
        const text = event.clipboardData?.getData('text') || '';
        if (!/[\n,，|]/.test(text)) {
          return;
        }
        event.preventDefault();
        this.addFromText(text);
      });
    }

    addFromText(text) {
      const additions = String(text).split(/[\n,，|]+/).map((item) => item.trim()).filter(Boolean);
      const next = normalizeList([...this.values, ...additions]);
      this.input.value = '';
      if (next.length === this.values.length) {
        return;
      }
      this.values = next;
      this.commit();
    }

    remove(value) {
      this.values = this.values.filter((item) => item !== value);
      this.commit();
    }

    setValues(values, shouldCommit = false) {
      this.values = normalizeList(values);
      this.render();
      if (shouldCommit) {
        this.onChange(this.values);
      }
    }

    commit() {
      this.render();
      this.onChange(this.values);
    }

    render() {
      this.list.replaceChildren();
      this.values.forEach((value) => {
        const tag = createElement('span', 'tag');
        tag.append(createElement('span', '', value));
        const remove = createElement('button', '', '×');
        remove.type = 'button';
        remove.title = `删除 ${value}`;
        remove.addEventListener('click', (event) => {
          event.stopPropagation();
          this.remove(value);
        });
        tag.append(remove);
        this.list.append(tag);
      });
      this.counter.textContent = String(this.values.length);
    }
  }

  async function saveSync(key, value) {
    try {
      await storageSet('sync', { [key]: value });
      setStatus('设置已保存');
    } catch (error) {
      setStatus(`保存失败：${error.message}`, true);
    }
  }

  async function saveUsers() {
    try {
      await storageSet('local', {
        [LOCAL_KEYS.blockedUserNames]: state.blockedUserNames,
        [LOCAL_KEYS.blockedUsers]: state.blockedUsers
      });
      setStatus(`用户名单已保存，共 ${state.blockedUserNames.length + state.blockedUsers.length} 人`);
    } catch (error) {
      setStatus(`保存失败：${error.message}`, true);
    }
  }

  function setupTabs() {
    document.querySelectorAll('.tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach((item) => item.classList.toggle('active', item === tab));
        document.querySelectorAll('.panel').forEach((panel) => panel.classList.remove('active'));
        document.querySelector(`#panel-${tab.dataset.tab}`).classList.add('active');
        if (tab.dataset.tab === 'records') {
          refreshRecords();
        }
      });
    });
    document.querySelectorAll('.segment').forEach((segment) => {
      segment.addEventListener('click', () => {
        state.recordMode = segment.dataset.recordMode;
        document.querySelectorAll('.segment').forEach((item) => item.classList.toggle('active', item === segment));
        renderRecords();
      });
    });
  }

  function sendTabMessage(message) {
    return new Promise((resolve) => {
      if (!state.activeTabId) {
        resolve(null);
        return;
      }
      chrome.tabs.sendMessage(state.activeTabId, message, (response) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(response || null);
      });
    });
  }

  function updatePageStatus(enabled = state.enabled) {
    renderTimeStatus();
    if (enabled === false) {
      pageStatus.textContent = '过滤已暂停';
      return;
    }
    if (state.pendingTimeCount > 0) {
      pageStatus.textContent = `正在读取 ${state.pendingTimeCount} 条发布时间……`;
      return;
    }
    pageStatus.textContent = `当前页面已屏蔽 ${state.currentRecords.length} 条`;
  }

  async function loadCurrentPage() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const isZhihu = /^https:\/\/(?:www\.zhihu\.com|zhuanlan\.zhihu\.com)\//.test(tab?.url || '');
    if (!tab?.id || !isZhihu) {
      state.activeTabId = null;
      state.activeTabUrl = '';
      state.currentRecords = [];
      pageStatus.textContent = '打开知乎页面后开始过滤';
      renderRecords();
      return;
    }
    state.activeTabId = tab.id;
    state.activeTabUrl = tab.url || '';
    const response = await sendTabMessage({ type: 'ZHF_GET_STATE' });
    if (!response?.active) {
      state.currentRecords = [];
      pageStatus.textContent = '请刷新当前知乎页面以启用插件';
      renderRecords();
      return;
    }
    state.currentRecords = Array.isArray(response.records) ? response.records : [];
    state.pendingTimeCount = Number(response.pendingTimeCount || 0);
    updatePageStatus(response.enabled);
    renderRecords();
  }

  async function refreshRecords() {
    const localData = await storageGet('local', { [LOCAL_KEYS.history]: [] });
    state.history = Array.isArray(localData[LOCAL_KEYS.history]) ? localData[LOCAL_KEYS.history] : [];
    await loadCurrentPage();
  }

  function formatTime(timestamp) {
    if (!timestamp) {
      return '';
    }
    return new Intl.DateTimeFormat('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    }).format(new Date(timestamp));
  }

  function recordAuthorIsBlocked(record) {
    const token = normalized(record.authorToken);
    const id = normalizeText(record.authorId);
    const name = normalized(record.authorName);
    if (state.blockedUsers.some((item) => {
      return (token && normalized(item.token) === token)
        || (id && normalizeText(item.id) === id)
        || (name && normalized(item.name) === name);
    })) {
      return true;
    }
    return state.blockedUserNames.some((item) => normalized(item) === name);
  }

  async function blockRecordAuthor(record) {
    if (record.authorToken || record.authorId) {
      state.blockedUsers = uniqueProfiles([
        ...state.blockedUsers,
        {
          id: record.authorId,
          token: record.authorToken,
          name: record.authorName,
          source: 'manual'
        }
      ]);
    } else if (record.authorName && record.authorName !== '未读取到作者') {
      state.blockedUserNames = normalizeList([...state.blockedUserNames, record.authorName]);
    } else {
      setStatus('这条记录没有可识别的作者', true);
      return;
    }
    await saveUsers();
    renderUsers();
    renderRecords();
  }

  function createRecordItem(record) {
    const item = createElement('article', 'record-item');
    const kicker = createElement('div', 'record-kicker');
    const publishedLabel = record.publishedYear ? `${record.kind || '内容'} · ${record.publishedYear} 年` : (record.kind || '内容');
    kicker.append(createElement('span', '', publishedLabel));
    if (state.recordMode === 'history') {
      kicker.append(createElement('span', '', formatTime(record.matchedAt)));
    }
    item.append(kicker);
    item.append(
      createElement('p', 'record-title', record.title || '未读取到标题'),
      createElement('p', 'record-author', record.authorName || '未读取到作者')
    );

    const reasons = createElement('div', 'reason-list');
    (record.reasons || []).forEach((reason) => {
      reasons.append(createElement('span', `reason ${reason.type || ''}`, reason.label));
    });
    item.append(reasons);

    const actions = createElement('div', 'record-actions');
    if (record.url) {
      const open = createElement('a', '', '打开内容');
      open.href = record.url;
      open.target = '_blank';
      open.rel = 'noreferrer';
      actions.append(open);
    }
    if (state.recordMode === 'current') {
      const show = createElement('button', '', '本次显示');
      show.type = 'button';
      show.addEventListener('click', async () => {
        const response = await sendTabMessage({ type: 'ZHF_SHOW_ONCE', id: record.id });
        if (response?.ok) {
          show.textContent = '已显示';
          show.disabled = true;
          setStatus('该内容已在当前页面恢复显示');
        }
      });
      actions.append(show);
    }
    const canBlockAuthor = record.authorName && record.authorName !== '未读取到作者';
    if (canBlockAuthor) {
      const blocked = recordAuthorIsBlocked(record);
      const blockAuthor = createElement('button', '', blocked ? '作者已屏蔽' : '屏蔽此人');
      blockAuthor.type = 'button';
      blockAuthor.disabled = blocked;
      blockAuthor.addEventListener('click', () => blockRecordAuthor(record));
      actions.append(blockAuthor);
    }
    item.append(actions);
    return item;
  }

  function renderRecords() {
    const records = state.recordMode === 'current' ? state.currentRecords : state.history;
    recordList.replaceChildren();
    if (!records.length) {
      recordList.append(createElement(
        'div',
        'empty-state',
        state.recordMode === 'current'
          ? '当前页面没有匹配内容。若刚安装或更新插件，请刷新知乎页面。'
          : '最近还没有屏蔽记录。'
      ));
      return;
    }
    records.forEach((record) => recordList.append(createRecordItem(record)));
  }

  function parseProfileInput(value) {
    const input = normalizeText(value);
    if (!input) {
      return null;
    }
    const urlMatch = input.match(/(?:https?:\/\/)?(?:www\.)?zhihu\.com\/(?:people|org)\/([^/?#\s]+)/i);
    if (urlMatch) {
      const token = decodeURIComponent(urlMatch[1]);
      return { type: 'profile', profile: { id: '', token, name: token, source: 'manual' } };
    }
    return { type: 'name', name: input };
  }

  async function addManualUser() {
    const parsed = parseProfileInput(userInput.value);
    if (!parsed) {
      setStatus('请输入用户名或个人主页链接', true);
      return;
    }
    if (parsed.type === 'profile') {
      state.blockedUsers = uniqueProfiles([...state.blockedUsers, parsed.profile]);
    } else {
      state.blockedUserNames = normalizeList([...state.blockedUserNames, parsed.name]);
    }
    userInput.value = '';
    await saveUsers();
    renderUsers();
  }

  function renderUsers() {
    const query = normalized(userSearch.value);
    const rows = [
      ...state.blockedUserNames.map((name) => ({ kind: 'name', name, key: `name:${normalized(name)}`, source: 'manual' })),
      ...state.blockedUsers.map((profile) => ({
        kind: 'profile',
        ...profile,
        key: profile.token ? `token:${normalized(profile.token)}` : `id:${profile.id}`
      }))
    ].filter((item) => {
      return !query
        || normalized(item.name).includes(query)
        || normalized(item.token).includes(query)
        || normalizeText(item.id).includes(query);
    });

    document.querySelector('#user-count').textContent = String(state.blockedUserNames.length + state.blockedUsers.length);
    userList.replaceChildren();
    if (!rows.length) {
      userList.append(createElement('div', 'empty-state', query ? '没有匹配的用户' : '用户名单为空'));
      return;
    }

    rows.sort((a, b) => normalized(a.name).localeCompare(normalized(b.name), 'zh-CN'));
    rows.forEach((user) => {
      const row = createElement('div', 'user-item');
      row.append(createElement('strong', '', user.name || user.token || user.id));
      const meta = createElement('div', 'user-meta');
      meta.append(createElement('span', 'source-badge', user.source === 'zhihu' ? '知乎黑名单' : '手动'));
      meta.append(createElement('span', '', user.kind === 'name' ? '按完整名称匹配' : user.token ? `/people/${user.token}` : `ID ${user.id}`));
      row.append(meta);

      const remove = createElement('button', 'delete-user', '×');
      remove.type = 'button';
      remove.title = '从插件名单移除';
      remove.addEventListener('click', async () => {
        if (user.kind === 'name') {
          state.blockedUserNames = state.blockedUserNames.filter((name) => normalized(name) !== normalized(user.name));
        } else {
          state.blockedUsers = state.blockedUsers.filter((profile) => {
            const key = profile.token ? `token:${normalized(profile.token)}` : `id:${profile.id}`;
            return key !== user.key;
          });
        }
        await saveUsers();
        renderUsers();
      });
      row.append(remove);
      userList.append(row);
    });
  }

  function parseImportJson(value) {
    const names = [];
    const profiles = [];
    const collect = (item) => {
      if (typeof item === 'string') {
        const parsed = parseProfileInput(item);
        if (parsed?.type === 'profile') {
          profiles.push(parsed.profile);
        } else if (parsed?.name) {
          names.push(parsed.name);
        }
        return;
      }
      if (!item || typeof item !== 'object') {
        return;
      }
      const token = normalizeText(item.token || item.urlToken || item.url_token);
      const id = normalizeText(item.id);
      const name = normalizeText(item.name || item.username);
      if (token || id) {
        profiles.push({ id, token, name: name || token || id, source: item.source === 'zhihu' ? 'zhihu' : 'manual' });
      } else if (name) {
        names.push(name);
      }
    };

    if (Array.isArray(value)) {
      value.forEach(collect);
    } else if (value && typeof value === 'object') {
      (value.blockedUserNames || value.names || []).forEach(collect);
      (value.blockedUsers || value.users || []).forEach(collect);
    }
    return { names, profiles };
  }

  function parseImportText(text) {
    const names = [];
    const profiles = [];
    const segments = String(text).split(/[\n|]+/).map((item) => item.trim()).filter(Boolean);
    segments.forEach((segment) => {
      const urlMatch = segment.match(/(?:https?:\/\/)?(?:www\.)?zhihu\.com\/(?:people|org)\/([^/?#\s,，]+)/i);
      if (urlMatch) {
        const token = decodeURIComponent(urlMatch[1]);
        const firstField = normalizeText(segment.split(/[,，\t]/)[0]);
        const name = /zhihu\.com\//i.test(firstField) ? token : firstField;
        profiles.push({ id: '', token, name: name || token, source: 'manual' });
        return;
      }
      segment.split(/[,，\t]+/).map((item) => normalizeText(item)).filter(Boolean).forEach((name) => names.push(name));
    });
    return { names, profiles };
  }

  async function mergeImported(data, label) {
    const names = normalizeList(data.names || []);
    const profiles = uniqueProfiles(data.profiles || []);
    state.blockedUserNames = normalizeList([...state.blockedUserNames, ...names]);
    state.blockedUsers = uniqueProfiles([...state.blockedUsers, ...profiles]);
    await saveUsers();
    renderUsers();
    const count = names.length + profiles.length;
    setImportStatus(`${label}完成：读取 ${count} 人，当前名单共 ${state.blockedUserNames.length + state.blockedUsers.length} 人`);
  }

  async function importFile(file) {
    if (!file) {
      return;
    }
    try {
      const text = await file.text();
      let parsed;
      try {
        parsed = parseImportJson(JSON.parse(text));
      } catch {
        parsed = parseImportText(text);
      }
      if (!(parsed.names.length || parsed.profiles.length)) {
        throw new Error('文件中没有识别到用户名或知乎主页链接');
      }
      await mergeImported(parsed, '文件导入');
    } catch (error) {
      setImportStatus(`导入失败：${error.message}`, true);
      setStatus(`导入失败：${error.message}`, true);
    } finally {
      fileInput.value = '';
    }
  }

  function exportBlacklist() {
    const payload = {
      format: 'zhihu-content-filter-blacklist',
      version: 1,
      exportedAt: new Date().toISOString(),
      blockedUserNames: state.blockedUserNames,
      blockedUsers: state.blockedUsers
    };
    const blob = new Blob([`${JSON.stringify(payload, null, 2)}\n`], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `zhihu-blacklist-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setImportStatus(`已导出 ${state.blockedUserNames.length + state.blockedUsers.length} 人`);
  }

  async function syncOfficialBlacklist() {
    syncButton.disabled = true;
    setImportStatus('正在读取知乎屏蔽设置页……');
    try {
      await loadCurrentPage();
      const onSettingsPage = /^https:\/\/www\.zhihu\.com\/settings\/filter(?:[/?#]|$)/.test(state.activeTabUrl);
      if (!onSettingsPage) {
        await storageSet('local', {
          [LOCAL_KEYS.pendingBlacklistImport]: { requestedAt: Date.now() },
          [LOCAL_KEYS.lastBlacklistImport]: {
            status: 'pending',
            message: '已打开知乎屏蔽设置页，页面加载后会自动导入。',
            updatedAt: Date.now()
          }
        });
        chrome.tabs.create({ url: 'https://www.zhihu.com/settings/filter' });
        setImportStatus('已打开知乎屏蔽设置页，页面加载后会自动导入。');
        return;
      }
      const response = await sendTabMessage({ type: 'ZHF_SCAN_ZHIHU_BLACKLIST' });
      if (!response?.ok) {
        throw new Error(response?.error || '没有从屏蔽设置页读到用户');
      }
      state.blockedUsers = uniqueProfiles(response.users || state.blockedUsers);
      renderUsers();
      setImportStatus(`已从知乎屏蔽设置页导入 ${response.imported || 0} 人，共 ${response.total || state.blockedUsers.length} 人`);
      setStatus('知乎黑名单已导入');
    } catch (error) {
      setImportStatus(`导入失败：${error.message}`, true);
      setStatus(`导入失败：${error.message}`, true);
    } finally {
      syncButton.disabled = false;
    }
  }

  async function clearHistory() {
    state.history = [];
    await storageSet('local', { [LOCAL_KEYS.history]: [] });
    renderRecords();
    setStatus('屏蔽记录已清空');
  }

  async function loadData() {
    const syncData = await storageGet('sync', {
      [SYNC_KEYS.enabled]: DEFAULTS.enabled,
      [SYNC_KEYS.keywords]: DEFAULTS.keywords,
      [SYNC_KEYS.includeSummary]: DEFAULTS.includeSummary,
      [SYNC_KEYS.blockAds]: DEFAULTS.blockAds,
      [SYNC_KEYS.timeEnabled]: DEFAULTS.timeEnabled,
      [SYNC_KEYS.timeStartYear]: DEFAULTS.timeStartYear,
      [SYNC_KEYS.timeEndYear]: DEFAULTS.timeEndYear
    });
    const localData = await storageGet('local', {
      [LOCAL_KEYS.blockedUserNames]: [],
      [LOCAL_KEYS.blockedUsers]: [],
      [LOCAL_KEYS.history]: [],
      [LOCAL_KEYS.lastBlacklistImport]: null
    });
    state.enabled = syncData[SYNC_KEYS.enabled] !== false;
    state.keywords = normalizeList(syncData[SYNC_KEYS.keywords]);
    state.includeSummary = syncData[SYNC_KEYS.includeSummary] === true;
    state.blockAds = syncData[SYNC_KEYS.blockAds] !== false;
    state.timeEnabled = syncData[SYNC_KEYS.timeEnabled] === true;
    const startYear = normalizeYear(syncData[SYNC_KEYS.timeStartYear], DEFAULTS.timeStartYear);
    const endYear = normalizeYear(syncData[SYNC_KEYS.timeEndYear], DEFAULTS.timeEndYear);
    state.timeStartYear = Math.min(startYear, endYear);
    state.timeEndYear = Math.max(startYear, endYear);
    state.blockedUserNames = normalizeList(localData[LOCAL_KEYS.blockedUserNames]);
    state.blockedUsers = uniqueProfiles(localData[LOCAL_KEYS.blockedUsers]);
    state.history = Array.isArray(localData[LOCAL_KEYS.history]) ? localData[LOCAL_KEYS.history] : [];
    state.lastBlacklistImport = localData[LOCAL_KEYS.lastBlacklistImport];
  }

  function renderTimeStatus() {
    const element = document.querySelector('#time-status');
    if (!element) {
      return;
    }
    element.textContent = state.pendingTimeCount > 0
      ? `正在读取 ${state.pendingTimeCount} 条内容的发布时间……`
      : '搜索会把日期范围直接交给 Google。';
  }

  function renderTimeControls() {
    const startInput = document.querySelector('#time-start');
    const endInput = document.querySelector('#time-end');
    const range = document.querySelector('#time-range');
    [startInput, endInput].forEach((input) => {
      input.min = String(MIN_YEAR);
      input.max = String(CURRENT_YEAR);
      input.step = '1';
    });
    startInput.value = String(state.timeStartYear);
    endInput.value = String(state.timeEndYear);
    document.querySelector('#time-start-label').textContent = String(state.timeStartYear);
    document.querySelector('#time-end-label').textContent = String(state.timeEndYear);
    document.querySelector('#time-enabled').checked = state.timeEnabled;

    const span = Math.max(1, CURRENT_YEAR - MIN_YEAR);
    const startPercent = ((state.timeStartYear - MIN_YEAR) / span) * 100;
    const endPercent = ((state.timeEndYear - MIN_YEAR) / span) * 100;
    range.style.setProperty('--time-start', `${startPercent}%`);
    range.style.setProperty('--time-end', `${endPercent}%`);

    document.querySelectorAll('[data-time-years]').forEach((button) => {
      const preset = button.dataset.timeYears;
      const expectedStart = preset === 'all' ? MIN_YEAR : Math.max(MIN_YEAR, CURRENT_YEAR - Number(preset));
      button.classList.toggle('active', state.timeStartYear === expectedStart && state.timeEndYear === CURRENT_YEAR);
    });
    renderTimeStatus();
  }

  async function saveTimeRange() {
    try {
      await storageSet('sync', {
        [SYNC_KEYS.timeStartYear]: state.timeStartYear,
        [SYNC_KEYS.timeEndYear]: state.timeEndYear
      });
      setStatus(`时间范围：${state.timeStartYear}—${state.timeEndYear}`);
    } catch (error) {
      setStatus(`保存失败：${error.message}`, true);
    }
  }

  function queueTimeRangeSave() {
    clearTimeout(timeSaveTimer);
    timeSaveTimer = setTimeout(saveTimeRange, 180);
  }

  function setTimeRange(start, end, shouldSave = true) {
    state.timeStartYear = normalizeYear(start, state.timeStartYear);
    state.timeEndYear = normalizeYear(end, state.timeEndYear);
    if (state.timeStartYear > state.timeEndYear) {
      [state.timeStartYear, state.timeEndYear] = [state.timeEndYear, state.timeStartYear];
    }
    renderTimeControls();
    if (shouldSave) {
      queueTimeRangeSave();
    }
  }

  async function openTimeSearch() {
    const input = document.querySelector('#time-search-query');
    const query = normalizeText(input.value);
    if (!query) {
      setStatus('请输入要搜索的内容', true);
      input.focus();
      return;
    }
    clearTimeout(timeSaveTimer);
    await storageSet('sync', {
      [SYNC_KEYS.timeStartYear]: state.timeStartYear,
      [SYNC_KEYS.timeEndYear]: state.timeEndYear
    });
    const siteQuery = `site:zhihu.com/question/ ${query}`;
    const dateRange = `cdr:1,cd_min:01/01/${state.timeStartYear},cd_max:12/31/${state.timeEndYear}`;
    const url = `https://www.google.com/search?q=${encodeURIComponent(siteQuery)}&tbs=${encodeURIComponent(dateRange)}`;
    chrome.tabs.create({ url });
  }

  function setupControls() {
    keywordEditor = new TagEditor(
      document.querySelector('#keyword-editor'),
      state.keywords,
      document.querySelector('#keyword-count'),
      (values) => {
        state.keywords = values;
        saveSync(SYNC_KEYS.keywords, values);
      }
    );
    document.querySelector('#filter-enabled').checked = state.enabled;
    document.querySelector('#include-summary').checked = state.includeSummary;
    document.querySelector('#block-ads').checked = state.blockAds;
    renderTimeControls();
  }

  function bindActions() {
    document.querySelector('#filter-enabled').addEventListener('change', async (event) => {
      state.enabled = event.target.checked;
      pageStatus.textContent = state.enabled ? '过滤已开启，正在检查页面……' : '过滤已暂停';
      await saveSync(SYNC_KEYS.enabled, state.enabled);
    });
    document.querySelector('#include-summary').addEventListener('change', async (event) => {
      state.includeSummary = event.target.checked;
      await saveSync(SYNC_KEYS.includeSummary, state.includeSummary);
    });
    document.querySelector('#block-ads').addEventListener('change', async (event) => {
      state.blockAds = event.target.checked;
      await saveSync(SYNC_KEYS.blockAds, state.blockAds);
    });
    document.querySelector('#time-enabled').addEventListener('change', async (event) => {
      state.timeEnabled = event.target.checked;
      renderTimeControls();
      await saveSync(SYNC_KEYS.timeEnabled, state.timeEnabled);
    });
    document.querySelector('#time-start').addEventListener('input', (event) => {
      const next = Math.min(normalizeYear(event.target.value, state.timeStartYear), state.timeEndYear);
      setTimeRange(next, state.timeEndYear);
    });
    document.querySelector('#time-end').addEventListener('input', (event) => {
      const next = Math.max(normalizeYear(event.target.value, state.timeEndYear), state.timeStartYear);
      setTimeRange(state.timeStartYear, next);
    });
    ['#time-start', '#time-end'].forEach((selector) => {
      document.querySelector(selector).addEventListener('change', () => {
        clearTimeout(timeSaveTimer);
        saveTimeRange();
      });
    });
    document.querySelectorAll('[data-time-years]').forEach((button) => {
      button.addEventListener('click', () => {
        const preset = button.dataset.timeYears;
        const start = preset === 'all' ? MIN_YEAR : Math.max(MIN_YEAR, CURRENT_YEAR - Number(preset));
        setTimeRange(start, CURRENT_YEAR);
      });
    });
    document.querySelector('#time-search-button').addEventListener('click', openTimeSearch);
    document.querySelector('#time-search-query').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        openTimeSearch();
      }
    });
    document.querySelector('#clear-keywords').addEventListener('click', () => {
      keywordEditor.setValues([], true);
      setStatus('关键词已清空');
    });
    document.querySelector('#clear-history').addEventListener('click', clearHistory);
    document.querySelector('#add-user').addEventListener('click', addManualUser);
    userInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        addManualUser();
      }
    });
    userSearch.addEventListener('input', renderUsers);
    syncButton.addEventListener('click', syncOfficialBlacklist);
    document.querySelector('#import-file').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => importFile(fileInput.files?.[0]));
    document.querySelector('#export-file').addEventListener('click', exportBlacklist);

    chrome.runtime.onMessage.addListener((message, sender) => {
      if (message?.type !== 'ZHF_STATE_CHANGED') {
        return;
      }
      if (state.activeTabId && sender.tab?.id && sender.tab.id !== state.activeTabId) {
        return;
      }
      if (Array.isArray(message.history)) {
        state.history = message.history;
      }
      state.currentRecords = Array.isArray(message.records) ? message.records : [];
      state.pendingTimeCount = Number(message.pendingTimeCount || 0);
      updatePageStatus(message.enabled);
      renderTimeStatus();
      renderRecords();
    });

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === 'local' && changes[LOCAL_KEYS.history]) {
        state.history = Array.isArray(changes[LOCAL_KEYS.history].newValue)
          ? changes[LOCAL_KEYS.history].newValue
          : [];
        if (state.recordMode === 'history') {
          renderRecords();
        }
      }
    });
  }

  async function init() {
    setupTabs();
    await loadData();
    setupControls();
    bindActions();
    renderUsers();
    renderRecords();
    if (state.lastBlacklistImport?.message) {
      setImportStatus(state.lastBlacklistImport.message, state.lastBlacklistImport.status === 'error');
    }
    await loadCurrentPage();
  }

  init().catch((error) => {
    pageStatus.textContent = '插件初始化失败';
    setStatus(error.message, true);
  });
})();

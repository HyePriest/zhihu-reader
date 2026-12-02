(() => {
  'use strict';

  const Core = globalThis.ZhihuCore;
  const Reader = globalThis.ZhihuReader;
  const {SYNC_KEYS, LOCAL_KEYS, MESSAGES, MIN_YEAR, CURRENT_YEAR, normalizeText, normalized, normalizeList, normalizeYear, uniqueProfiles} = Core;
  const $ = selector => document.querySelector(selector);
  const $$ = selector => [...document.querySelectorAll(selector)];
  const READER_PAGE = chrome.runtime.getURL('pages/reader.html');

  const state = {
    settings: Core.parseSettings(),
    history: [],
    currentRecords: [],
    pendingTimeCount: 0,
    recordMode: 'current',
    tab: null,
    contentActive: false,
    isPage: false
  };

  let keywordEditor;
  let toastTimer = 0;
  let timeSaveTimer = 0;

  // ---- 通用 ----

  function el(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function toast(message, isError = false) {
    const element = $('#toast');
    clearTimeout(toastTimer);
    element.textContent = message;
    element.classList.toggle('error', isError);
    element.classList.add('show');
    toastTimer = setTimeout(() => element.classList.remove('show'), isError ? 3600 : 2200);
  }

  function setHint(selector, message, tone = '') {
    const element = $(selector);
    element.textContent = message;
    element.classList.toggle('error', tone === 'error');
    element.classList.toggle('ok', tone === 'ok');
  }

  async function saveSync(values, message = '设置已保存') {
    try {
      await chrome.storage.sync.set(values);
      if (message) toast(message);
    } catch (error) {
      toast(`保存失败：${error.message}`, true);
    }
  }

  async function saveUsers(message) {
    const {settings} = state;
    try {
      await chrome.storage.local.set({
        [LOCAL_KEYS.blockedUserNames]: settings.blockedUserNames,
        [LOCAL_KEYS.blockedUsers]: settings.blockedUsers
      });
      toast(message || `名单已保存，共 ${Core.blockedCount(settings)} 人`);
    } catch (error) {
      toast(`保存失败：${error.message}`, true);
    }
    renderUsers();
    renderRecords();
  }

  function download(text, name, type) {
    const url = URL.createObjectURL(new Blob([text], {type}));
    const link = el('a');
    link.href = url;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  function sendTabMessage(message) {
    return new Promise(resolve => {
      if (!state.tab?.id || !state.contentActive && message.type !== MESSAGES.getState) return resolve(null);
      chrome.tabs.sendMessage(state.tab.id, message, response => {
        resolve(chrome.runtime.lastError ? null : response || null);
      });
    });
  }

  // ---- 标签页切换 ----

  function selectTab(name, focus = false) {
    for (const tab of $$('.tab')) {
      const selected = tab.dataset.tab === name;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      if (selected && focus) tab.focus();
    }
    for (const panel of $$('.panel')) panel.hidden = panel.id !== `panel-${name}`;
    $('#main').scrollTop = 0;
    if (name === 'records') refreshRecords();
  }

  function setupTabs() {
    const tabs = $$('.tab');
    tabs.forEach((tab, index) => {
      tab.addEventListener('click', () => selectTab(tab.dataset.tab));
      tab.addEventListener('keydown', event => {
        const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
        if (!step) return;
        event.preventDefault();
        selectTab(tabs[(index + step + tabs.length) % tabs.length].dataset.tab, true);
      });
    });
    selectTab('rules');
  }

  // ---- 关键词编辑器 ----

  class TagEditor {
    constructor(root, onChange) {
      this.root = root;
      this.list = root.querySelector('.tag-list');
      this.input = root.querySelector('input');
      this.values = [];
      this.onChange = onChange;
      root.addEventListener('click', event => { if (event.target === root || event.target === this.list) this.input.focus(); });
      this.input.addEventListener('keydown', event => {
        if (event.isComposing) return;
        if (event.key === 'Enter' || event.key === ',' || event.key === '，') {
          event.preventDefault();
          this.add(this.input.value);
        } else if (event.key === 'Backspace' && !this.input.value && this.values.length) {
          this.remove(this.values[this.values.length - 1]);
        }
      });
      this.input.addEventListener('blur', () => this.input.value.trim() && this.add(this.input.value));
      this.input.addEventListener('paste', event => {
        const text = event.clipboardData?.getData('text') || '';
        if (!/[\n,，|]/.test(text)) return;
        event.preventDefault();
        this.add(text);
      });
    }

    add(text) {
      this.input.value = '';
      const next = normalizeList([...this.values, ...Core.splitKeywords(text)]);
      if (next.length !== this.values.length) this.set(next, true);
    }

    remove(value) {
      this.set(this.values.filter(item => item !== value), true);
    }

    set(values, commit = false) {
      this.values = normalizeList(values);
      this.render();
      if (commit) this.onChange(this.values);
    }

    render() {
      this.list.replaceChildren(...this.values.map(value => {
        const tag = el('span', 'tag');
        const remove = el('button', '', '×');
        remove.type = 'button';
        remove.title = `删除“${value}”`;
        remove.setAttribute('aria-label', `删除关键词 ${value}`);
        remove.addEventListener('click', event => {
          event.stopPropagation();
          this.remove(value);
          this.input.focus();
        });
        tag.append(el('span', '', value), remove);
        return tag;
      }));
      $('#keyword-count').textContent = String(this.values.length);
    }
  }

  // ---- 当前页面与阅读器入口 ----

  async function loadCurrentPage() {
    if (!state.isPage) {
      const [tab] = await chrome.tabs.query({active: true, currentWindow: true});
      state.tab = tab || null;
    }
    state.contentActive = false;
    state.currentRecords = [];
    state.pendingTimeCount = 0;
    if (state.tab?.id && Core.isZhihuUrl(state.tab.url)) {
      const response = await sendTabMessage({type: MESSAGES.getState});
      if (response?.active) {
        state.contentActive = true;
        state.currentRecords = Array.isArray(response.records) ? response.records : [];
        state.pendingTimeCount = Number(response.pendingTimeCount || 0);
      }
    }
    renderPageStatus();
    renderReaderLaunch();
    renderRecords();
  }

  async function refreshRecords() {
    const local = await chrome.storage.local.get({[LOCAL_KEYS.history]: []});
    state.history = Array.isArray(local[LOCAL_KEYS.history]) ? local[LOCAL_KEYS.history] : [];
    await loadCurrentPage();
  }

  function renderPageStatus() {
    const element = $('#page-status');
    const hiddenCount = state.currentRecords.filter(record => !record.shownOnce).length;
    let text;
    if (!state.settings.enabled) text = '过滤已暂停';
    else if (state.isPage) text = '设置页 · 修改会立即应用到已打开的知乎页面';
    else if (!state.tab || !Core.isZhihuUrl(state.tab.url)) text = '打开知乎页面后自动过滤';
    else if (!state.contentActive) text = '请刷新当前知乎页面以启用过滤';
    else if (state.pendingTimeCount > 0) text = `本页已隐藏 ${hiddenCount} 条 · 正在读取 ${state.pendingTimeCount} 条发布时间…`;
    else text = hiddenCount ? `本页已隐藏 ${hiddenCount} 条内容` : '本页暂无需要隐藏的内容';
    element.textContent = text;
    element.classList.toggle('paused', !state.settings.enabled);
    $('#paused-banner').hidden = state.settings.enabled;

    const badge = $('#record-badge');
    badge.hidden = !state.currentRecords.length;
    badge.textContent = String(state.currentRecords.length);
    $('#time-status').textContent = state.pendingTimeCount > 0
      ? `正在读取 ${state.pendingTimeCount} 条内容的发布时间…`
      : '隐藏年份范围外的问题与回答；读不到时间的内容保留显示';
  }

  function renderReaderLaunch() {
    const readable = Core.isReadableUrl(state.tab?.url);
    const isAnswer = readable && /\/answer\/\d+/.test(state.tab.url);
    $('#reader-launch').classList.toggle('ready', readable);
    $('#reader-title').textContent = readable ? (isAnswer ? '读取这篇回答' : '读取本页回答') : '回答阅读器';
    $('#reader-hint').textContent = readable
      ? (isAnswer ? '整理成纯文字，可复制或导出 Markdown' : '整理已加载的回答，可继续加载、复制或导出')
      : '进入知乎问题或回答页后，可一键整理回答';
    const button = $('#open-reader');
    button.textContent = readable ? '读取' : '打开';
    button.classList.toggle('btn-primary', readable);
  }

  async function openReader() {
    await chrome.tabs.create({url: Reader.readerPageUrl(READER_PAGE, state.isPage ? null : state.tab)});
    if (!state.isPage) window.close();
  }

  // ---- 过滤规则 ----

  function renderRules() {
    const {settings} = state;
    $('#filter-enabled').checked = settings.enabled;
    $('#block-ads').checked = settings.blockAds;
    $('#include-summary').checked = settings.includeSummary;
    $('#time-enabled').checked = settings.timeEnabled;
    keywordEditor.set(settings.keywords);
    renderTime();
  }

  function presetStart(preset) {
    return preset === 'all' ? MIN_YEAR : Math.max(MIN_YEAR, CURRENT_YEAR - Number(preset));
  }

  function renderTime() {
    const {timeStartYear: start, timeEndYear: end} = state.settings;
    const span = Math.max(1, CURRENT_YEAR - MIN_YEAR);
    for (const input of [$('#time-start'), $('#time-end')]) {
      input.min = String(MIN_YEAR);
      input.max = String(CURRENT_YEAR);
      input.step = '1';
    }
    $('#time-start').value = String(start);
    $('#time-end').value = String(end);
    $('#time-start').setAttribute('aria-valuetext', `${start} 年`);
    $('#time-end').setAttribute('aria-valuetext', `${end} 年`);
    $('#time-label').textContent = start === end ? `${start} 年` : `${start} — ${end}`;
    $('#time-range').style.setProperty('--time-start', `${((start - MIN_YEAR) / span) * 100}%`);
    $('#time-range').style.setProperty('--time-end', `${((end - MIN_YEAR) / span) * 100}%`);
    for (const button of $$('[data-time-years]')) {
      button.setAttribute('aria-pressed', String(start === presetStart(button.dataset.timeYears) && end === CURRENT_YEAR));
    }
  }

  function saveTimeRange(immediate = false) {
    clearTimeout(timeSaveTimer);
    const save = () => saveSync({
      [SYNC_KEYS.timeStartYear]: state.settings.timeStartYear,
      [SYNC_KEYS.timeEndYear]: state.settings.timeEndYear
    }, `时间范围：${state.settings.timeStartYear}—${state.settings.timeEndYear}`);
    if (immediate) return save();
    timeSaveTimer = setTimeout(save, 220);
  }

  function setTimeRange(start, end) {
    const a = normalizeYear(start, state.settings.timeStartYear);
    const b = normalizeYear(end, state.settings.timeEndYear);
    state.settings.timeStartYear = Math.min(a, b);
    state.settings.timeEndYear = Math.max(a, b);
    renderTime();
    saveTimeRange();
  }

  async function openTimeSearch(event) {
    event.preventDefault();
    const input = $('#time-search-query');
    const query = normalizeText(input.value);
    if (!query) {
      toast('请输入要搜索的内容', true);
      input.focus();
      return;
    }
    await saveTimeRange(true);
    const {timeStartYear: start, timeEndYear: end} = state.settings;
    const params = new URLSearchParams({q: `site:zhihu.com/question/ ${query}`, tbs: `cdr:1,cd_min:01/01/${start},cd_max:12/31/${end}`});
    chrome.tabs.create({url: `https://www.google.com/search?${params}`});
  }

  // ---- 记录 ----

  function formatTime(timestamp) {
    if (!timestamp) return '';
    return new Intl.DateTimeFormat('zh-CN', {month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'}).format(new Date(timestamp));
  }

  function authorIsBlocked(record) {
    return Boolean(Core.createAuthorMatcher(state.settings)({name: record.authorName, token: record.authorToken, id: record.authorId}));
  }

  async function blockRecordAuthor(record) {
    const {settings} = state;
    if (record.authorToken || record.authorId) {
      settings.blockedUsers = uniqueProfiles([...settings.blockedUsers, {id: record.authorId, token: record.authorToken, name: record.authorName, source: 'manual'}]);
    } else if (record.authorName && record.authorName !== Core.UNKNOWN_AUTHOR) {
      settings.blockedUserNames = normalizeList([...settings.blockedUserNames, record.authorName]);
    } else {
      toast('这条记录没有可识别的作者', true);
      return;
    }
    await saveUsers(`已屏蔽 ${record.authorName}`);
  }

  function actionButton(label, onClick, disabled = false) {
    const button = el('button', 'link-button', label);
    button.type = 'button';
    button.disabled = disabled;
    button.addEventListener('click', onClick);
    return button;
  }

  function recordItem(record) {
    const current = state.recordMode === 'current';
    const item = el('article', `card item${current && record.shownOnce ? ' shown' : ''}`);
    const kicker = el('div', 'item-kicker');
    kicker.append(el('span', '', record.publishedYear ? `${record.kind || '内容'} · ${record.publishedYear} 年` : record.kind || '内容'));
    if (!current) kicker.append(el('span', '', formatTime(record.matchedAt)));
    else if (record.shownOnce) kicker.append(el('span', '', '本次已显示'));
    const chips = el('div', 'chips');
    for (const reason of record.reasons || []) chips.append(el('span', `chip ${reason.type || ''}`, reason.label));
    item.append(kicker, el('p', 'item-title', record.title || '未读取到标题'), el('p', 'item-sub', record.authorName || Core.UNKNOWN_AUTHOR), chips);

    const actions = el('div', 'item-actions');
    if (record.url) {
      const open = el('a', '', '打开');
      open.href = record.url;
      open.target = '_blank';
      open.rel = 'noopener noreferrer';
      actions.append(open);
    }
    if (Core.isReadableUrl(record.url)) {
      actions.append(actionButton('在阅读器中读取', () => chrome.tabs.create({url: Reader.readerPageUrl(READER_PAGE, {url: record.url})})));
    }
    if (current && state.contentActive) {
      actions.append(actionButton(record.shownOnce ? '已显示' : '本次显示', async event => {
        const response = await sendTabMessage({type: MESSAGES.showOnce, id: record.id});
        if (response?.ok) {
          event.target.textContent = '已显示';
          event.target.disabled = true;
          toast('已在当前页面恢复显示，刷新后重新过滤');
        }
      }, record.shownOnce));
    }
    if (record.authorName && record.authorName !== Core.UNKNOWN_AUTHOR) {
      const blocked = authorIsBlocked(record);
      actions.append(actionButton(blocked ? '作者已屏蔽' : '屏蔽此人', () => blockRecordAuthor(record), blocked));
    }
    item.append(actions);
    return item;
  }

  function renderRecords() {
    const current = state.recordMode === 'current';
    const records = current ? state.currentRecords : state.history;
    for (const button of $$('[data-record-mode]')) button.setAttribute('aria-pressed', String(button.dataset.recordMode === state.recordMode));
    $('#clear-history').hidden = current;
    const list = $('#record-list');
    if (records.length) {
      list.replaceChildren(...records.map(recordItem));
      return;
    }
    const empty = el('div', 'empty');
    if (!current) {
      empty.append(el('strong', '', '还没有屏蔽记录'), '命中规则的内容会出现在这里。');
    } else if (!state.contentActive) {
      empty.append(el('strong', '', '当前不是可过滤的知乎页面'), Core.isZhihuUrl(state.tab?.url) ? '刚安装或更新扩展时，请刷新知乎页面。' : '打开知乎后，这里会列出本页被隐藏的内容。');
    } else {
      empty.append(el('strong', '', '本页没有命中规则的内容'), '添加关键词或屏蔽作者后会立即重新检查。');
    }
    list.replaceChildren(empty);
  }

  // ---- 名单 ----

  function userRows() {
    const {settings} = state;
    return [
      ...settings.blockedUserNames.map(name => ({kind: 'name', name, key: `name:${normalized(name)}`, source: 'manual'})),
      ...settings.blockedUsers.map(profile => ({kind: 'profile', ...profile, key: Core.profileKey(profile)}))
    ];
  }

  async function removeUser(user) {
    const {settings} = state;
    if (user.kind === 'name') settings.blockedUserNames = settings.blockedUserNames.filter(name => normalized(name) !== normalized(user.name));
    else settings.blockedUsers = settings.blockedUsers.filter(profile => Core.profileKey(profile) !== user.key);
    await saveUsers(`已移除 ${user.name || user.token || user.id}`);
  }

  function renderUsers() {
    const query = normalized($('#user-search').value);
    const total = Core.blockedCount(state.settings);
    $('#user-badge').textContent = String(total);
    const rows = userRows()
      .filter(user => !query || normalized(user.name).includes(query) || normalized(user.token).includes(query) || normalizeText(user.id).includes(query))
      .sort((a, b) => normalized(a.name).localeCompare(normalized(b.name), 'zh-CN'));
    const list = $('#user-list');
    if (!rows.length) {
      const empty = el('div', 'empty');
      if (query) empty.append(el('strong', '', '没有匹配的用户'));
      else empty.append(el('strong', '', '名单为空'), '可以手动添加，或导入知乎官方黑名单。');
      list.replaceChildren(empty);
      return;
    }
    list.replaceChildren(...rows.map(user => {
      const label = user.name || user.token || user.id;
      const row = el('div', 'card user-item');
      const copy = el('div', 'user-copy');
      const sub = el('div', 'item-sub');
      sub.append(
        el('span', `chip${user.source === 'zhihu' ? ' warn' : ''}`, user.source === 'zhihu' ? '知乎黑名单' : '手动'),
        el('span', '', user.kind === 'name' ? '按完整名称匹配' : user.token ? `/people/${user.token}` : `ID ${user.id}`)
      );
      copy.append(el('strong', '', label), sub);
      const remove = el('button', 'icon-button', '×');
      remove.type = 'button';
      remove.title = '从名单移除';
      remove.setAttribute('aria-label', `从名单移除 ${label}`);
      remove.addEventListener('click', () => removeUser(user));
      row.append(el('span', 'avatar', Array.from(label)[0] || '?'), copy, remove);
      return row;
    }));
  }

  async function addUser(event) {
    event.preventDefault();
    const input = $('#user-input');
    const parsed = Core.parseProfileInput(input.value);
    if (!parsed) {
      toast('请输入用户名或个人主页链接', true);
      return;
    }
    const {settings} = state;
    if (parsed.type === 'profile') settings.blockedUsers = uniqueProfiles([...settings.blockedUsers, parsed.profile]);
    else settings.blockedUserNames = normalizeList([...settings.blockedUserNames, parsed.name]);
    input.value = '';
    await saveUsers(`已添加 ${parsed.type === 'profile' ? parsed.profile.token : parsed.name}`);
  }

  function mergeUsers(parsed) {
    const {settings} = state;
    const before = Core.blockedCount(settings);
    settings.blockedUserNames = normalizeList([...settings.blockedUserNames, ...parsed.names]);
    settings.blockedUsers = uniqueProfiles([...settings.blockedUsers, ...parsed.profiles]);
    return Core.blockedCount(settings) - before;
  }

  async function syncOfficialBlacklist() {
    const button = $('#sync-zhihu-blacklist');
    button.disabled = true;
    setHint('#import-status', '正在读取知乎屏蔽设置页…');
    try {
      if (!state.isPage) await loadCurrentPage();
      const onSettingsPage = /^https:\/\/www\.zhihu\.com\/settings\/filter(?:[/?#]|$)/.test(state.tab?.url || '');
      if (!onSettingsPage || !state.contentActive) {
        const message = '已打开知乎“设置 → 屏蔽”页，名单显示后会自动导入，再次打开弹窗可查看结果。';
        await chrome.storage.local.set({
          [LOCAL_KEYS.pendingBlacklistImport]: {requestedAt: Date.now()},
          [LOCAL_KEYS.lastBlacklistImport]: {status: 'pending', message, updatedAt: Date.now()}
        });
        setHint('#import-status', message);
        await chrome.tabs.create({url: 'https://www.zhihu.com/settings/filter'});
        return;
      }
      const response = await sendTabMessage({type: MESSAGES.scanBlacklist});
      if (!response?.ok) throw new Error(response?.error || '没有从屏蔽设置页读到用户');
      state.settings.blockedUsers = uniqueProfiles(response.users || state.settings.blockedUsers);
      renderUsers();
      setHint('#import-status', `已导入 ${response.imported || 0} 人，名单共 ${Core.blockedCount(state.settings)} 人。`, 'ok');
      toast('知乎黑名单已导入');
    } catch (error) {
      setHint('#import-status', `导入失败：${error.message}`, 'error');
      toast(`导入失败：${error.message}`, true);
    } finally {
      button.disabled = false;
    }
  }

  function exportUsers() {
    const backup = Core.createBackup(state.settings, chrome.runtime.getManifest().version);
    delete backup.settings;
    download(`${JSON.stringify(backup, null, 2)}\n`, `zhihu-blacklist-${new Date().toISOString().slice(0, 10)}.json`, 'application/json;charset=utf-8');
    setHint('#import-status', `已导出 ${Core.blockedCount(state.settings)} 人。`, 'ok');
  }

  function exportBackup() {
    const backup = Core.createBackup(state.settings, chrome.runtime.getManifest().version);
    download(`${JSON.stringify(backup, null, 2)}\n`, `zhihu-helper-backup-${new Date().toISOString().slice(0, 10)}.json`, 'application/json;charset=utf-8');
    setHint('#backup-status', `已导出：${state.settings.keywords.length} 个关键词，${Core.blockedCount(state.settings)} 位作者。`, 'ok');
  }

  async function importFile(file, purpose) {
    const status = purpose === 'backup' ? '#backup-status' : '#import-status';
    try {
      const parsed = Core.parseImportFile(await file.text());
      const hasSettings = purpose === 'backup' && parsed.settings;
      if (!parsed.names.length && !parsed.profiles.length && !hasSettings) throw new Error('文件中没有识别到用户名、主页链接或设置');
      const added = mergeUsers(parsed);
      await chrome.storage.local.set({
        [LOCAL_KEYS.blockedUserNames]: state.settings.blockedUserNames,
        [LOCAL_KEYS.blockedUsers]: state.settings.blockedUsers
      });
      let message = `导入完成：新增 ${added} 人，名单共 ${Core.blockedCount(state.settings)} 人`;
      if (hasSettings) {
        const values = Core.backupToSyncValues(parsed.settings);
        if (SYNC_KEYS.keywords in values) values[SYNC_KEYS.keywords] = normalizeList([...state.settings.keywords, ...values[SYNC_KEYS.keywords]]);
        await chrome.storage.sync.set(values);
        await reloadSettings();
        message += '；关键词已合并，其余设置已恢复';
      }
      renderUsers();
      setHint(status, `${message}。`, 'ok');
      toast('导入完成');
    } catch (error) {
      setHint(status, `导入失败：${error.message}`, 'error');
      toast(`导入失败：${error.message}`, true);
    }
  }

  function chooseFile(purpose) {
    const input = $('#file-input');
    input.dataset.purpose = purpose;
    input.value = '';
    input.click();
  }

  // ---- 设置 ----

  function renderSettings() {
    const {settings} = state;
    Core.applyTheme(settings.theme);
    for (const button of $$('[data-theme-option]')) button.setAttribute('aria-pressed', String(button.dataset.themeOption === settings.theme));
    $('#reader-hide-blocked').checked = settings.readerHideBlocked;
    $('#reader-strip-ads').checked = settings.readerStripAds;
  }

  async function renderShortcut() {
    const commands = await chrome.commands?.getAll?.() || [];
    const shortcut = commands.find(command => command.name === 'open-reader')?.shortcut;
    $('#shortcut-key').textContent = shortcut || '未设置';
    $('#shortcut-hint').textContent = shortcut
      ? '在知乎问题或回答页直接读取；可在浏览器扩展快捷键页修改'
      : '可在浏览器的扩展快捷键页为“读取当前知乎问题”设置按键';
  }

  async function reloadSettings() {
    state.settings = await Core.loadSettings(chrome.storage);
    renderRules();
    renderSettings();
    renderUsers();
    renderPageStatus();
  }

  // ---- 事件 ----

  function bindToggle(selector, name, labels) {
    $(selector).addEventListener('change', event => {
      state.settings[name] = event.target.checked;
      saveSync({[SYNC_KEYS[name]]: event.target.checked}, labels?.[event.target.checked ? 1 : 0]);
      if (name === 'enabled') renderPageStatus();
    });
  }

  function bindEvents() {
    bindToggle('#filter-enabled', 'enabled', ['过滤已暂停', '过滤已开启']);
    bindToggle('#block-ads', 'blockAds');
    bindToggle('#include-summary', 'includeSummary');
    bindToggle('#time-enabled', 'timeEnabled', ['已停止按时间过滤', '已开始按时间过滤']);
    bindToggle('#reader-hide-blocked', 'readerHideBlocked');
    bindToggle('#reader-strip-ads', 'readerStripAds');

    $('#time-start').addEventListener('input', event => setTimeRange(Math.min(Number(event.target.value), state.settings.timeEndYear), state.settings.timeEndYear));
    $('#time-end').addEventListener('input', event => setTimeRange(state.settings.timeStartYear, Math.max(Number(event.target.value), state.settings.timeStartYear)));
    for (const button of $$('[data-time-years]')) {
      button.addEventListener('click', () => setTimeRange(presetStart(button.dataset.timeYears), CURRENT_YEAR));
    }
    $('#time-search').addEventListener('submit', openTimeSearch);
    $('#clear-keywords').addEventListener('click', () => {
      if (!keywordEditor.values.length) return;
      keywordEditor.set([], true);
      toast('关键词已清空');
    });

    for (const button of $$('[data-record-mode]')) {
      button.addEventListener('click', () => {
        state.recordMode = button.dataset.recordMode;
        renderRecords();
      });
    }
    $('#clear-history').addEventListener('click', async () => {
      state.history = [];
      await chrome.storage.local.set({[LOCAL_KEYS.history]: []});
      renderRecords();
      toast('屏蔽记录已清空');
    });

    $('#user-form').addEventListener('submit', addUser);
    $('#user-search').addEventListener('input', renderUsers);
    $('#sync-zhihu-blacklist').addEventListener('click', syncOfficialBlacklist);
    $('#import-users').addEventListener('click', () => chooseFile('users'));
    $('#export-users').addEventListener('click', exportUsers);
    $('#import-backup').addEventListener('click', () => chooseFile('backup'));
    $('#export-backup').addEventListener('click', exportBackup);
    $('#file-input').addEventListener('change', event => {
      const file = event.target.files?.[0];
      if (file) importFile(file, event.target.dataset.purpose);
    });

    for (const button of $$('[data-theme-option]')) {
      button.addEventListener('click', () => {
        state.settings.theme = button.dataset.themeOption;
        renderSettings();
        saveSync({[SYNC_KEYS.theme]: state.settings.theme}, '主题已切换');
      });
    }
    $('#open-reader').addEventListener('click', openReader);
    $('#open-options').addEventListener('click', () => chrome.runtime.openOptionsPage());

    chrome.runtime.onMessage.addListener((message, sender) => {
      if (message?.type !== MESSAGES.stateChanged || !state.tab?.id || sender.tab?.id !== state.tab.id) return;
      state.contentActive = true;
      state.currentRecords = Array.isArray(message.records) ? message.records : [];
      state.pendingTimeCount = Number(message.pendingTimeCount || 0);
      renderPageStatus();
      renderRecords();
    });

    chrome.storage.onChanged.addListener(async (changes, areaName) => {
      if (areaName !== 'local') return;
      if (changes[LOCAL_KEYS.history]) {
        state.history = Array.isArray(changes[LOCAL_KEYS.history].newValue) ? changes[LOCAL_KEYS.history].newValue : [];
        if (state.recordMode === 'history') renderRecords();
      }
      if (changes[LOCAL_KEYS.lastBlacklistImport]?.newValue?.message) {
        const result = changes[LOCAL_KEYS.lastBlacklistImport].newValue;
        setHint('#import-status', result.message, result.status === 'error' ? 'error' : result.status === 'ok' ? 'ok' : '');
      }
      // 名单可能被知乎页面里的黑名单导入改写。
      if (changes[LOCAL_KEYS.blockedUsers] || changes[LOCAL_KEYS.blockedUserNames]) {
        const latest = await Core.loadSettings(chrome.storage);
        state.settings.blockedUsers = latest.blockedUsers;
        state.settings.blockedUserNames = latest.blockedUserNames;
        renderUsers();
      }
    });
  }

  async function init() {
    state.isPage = Boolean(await chrome.tabs.getCurrent?.());
    document.documentElement.classList.toggle('is-page', state.isPage);
    keywordEditor = new TagEditor($('#keyword-editor'), values => {
      state.settings.keywords = values;
      saveSync({[SYNC_KEYS.keywords]: values}, `关键词已保存，共 ${values.length} 个`);
    });
    setupTabs();
    bindEvents();
    const [settings, local] = await Promise.all([
      Core.loadSettings(chrome.storage),
      chrome.storage.local.get({[LOCAL_KEYS.history]: [], [LOCAL_KEYS.lastBlacklistImport]: null})
    ]);
    state.settings = settings;
    state.history = Array.isArray(local[LOCAL_KEYS.history]) ? local[LOCAL_KEYS.history] : [];
    const lastImport = local[LOCAL_KEYS.lastBlacklistImport];
    if (lastImport?.message) setHint('#import-status', lastImport.message, lastImport.status === 'error' ? 'error' : lastImport.status === 'ok' ? 'ok' : '');
    $('#version').textContent = `知乎助手 ${chrome.runtime.getManifest().version}`;
    renderRules();
    renderSettings();
    renderUsers();
    renderRecords();
    renderShortcut().catch(() => {});
    await loadCurrentPage();
  }

  init().catch(error => {
    $('#page-status').textContent = '扩展初始化失败';
    toast(error.message, true);
  });
})();

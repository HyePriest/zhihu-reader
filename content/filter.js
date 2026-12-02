// 知乎页面内的内容过滤。依赖先加载的 lib/core.js（同一隔离环境）。
(() => {
  'use strict';

  const Core = globalThis.ZhihuCore;
  const {LOCAL_KEYS, MESSAGES, HISTORY_LIMIT, normalizeText, uniqueProfiles, parseProfileToken} = Core;

  const TIME_CACHE_LIMIT = 1200;
  const TIME_ERROR_MAX_AGE = 10 * 60 * 1000;
  const MAX_TIME_FETCHES = 4;
  const HIDDEN_ATTR = 'data-zhf-hidden';
  const CONTENT_CARD_SELECTOR = [
    '.Card.TopstoryItem',
    '.Card.SearchResult-Card',
    '.Card.AnswerCard',
    '.Card.CollectionDetailPageItem',
    '.List-item',
    '.HotItem',
    '.TopicFeedItem'
  ].join(',');
  const COMMENT_CARD_SELECTOR = '.CommentItem, .CommentItemV2';
  const ANY_CARD_SELECTOR = `${CONTENT_CARD_SELECTOR}, ${COMMENT_CARD_SELECTOR}`;
  const TITLE_SELECTORS = [
    'h2.ContentItem-title meta[itemprop="name"]',
    'meta[itemprop="headline"]',
    'h2.ContentItem-title a',
    '.ContentItem-title a',
    'h2.HotItem-title a',
    'h2.HotItem-title',
    '.HotItem-title a',
    '.HotItem-title',
    '.SearchResult-Card a[data-za-detail-view-id]'
  ];
  const AUTHOR_LINK_SELECTORS = [
    '.AuthorInfo-name a.UserLink-link',
    '.AuthorInfo a[data-za-detail-view-element_name="User"]',
    'a.UserLink-link[data-za-detail-view-element_name="User"]',
    'a[href*="/people/"]',
    'a[href*="/org/"]'
  ];
  const SUMMARY_SELECTORS = ['.RichContent-inner', '.ContentItem-excerpt', '.RichText.ztext', '.CommentContent'];
  const CONTENT_LINK_SELECTOR = 'a[href*="/question/"], a[href*="zhuanlan.zhihu.com/p/"], a[href*="/zvideo/"]';
  const AD_CARD_SELECTOR = [
    '.TopstoryItem--advertisement',
    '.TopstoryItem-isAdvertisement',
    '.Pc-card',
    '[data-za-detail-view-path-module="Advertisement"]',
    '[class*="CommercialCard"]',
    '[class*="AdvertisementCard"]'
  ].join(',');
  const AD_INNER_SELECTOR = '.Pc-card, [data-za-detail-view-path-module="Advertisement"], [class*="CommercialCard"], [class*="AdvertisementCard"]';
  const AD_LABEL_SELECTOR = '.Pc-word, .AdvertSign, [class*="AdvertSign"], [class*="Advertisement"], [class*="Commercial"], [data-za-detail-view-element_name]';
  const AD_LABELS = new Set(['广告', '推广', '赞助', 'ad', 'sponsored']);

  let settings = Core.parseSettings();
  let matchAuthor = Core.createAuthorMatcher(settings);
  let matchKeyword = Core.createKeywordMatcher(settings.keywords);
  // 规则或发布时间缓存变化时递增，使所有卡片的缓存结果失效。
  let ruleVersion = 0;
  let history = [];
  let currentRecords = [];
  let hiddenCards = new Set();
  let scheduled = false;
  let historyTimer = 0;
  let timeCacheTimer = 0;
  let lastStateSignature = '';
  let lastUrl = location.href;
  let timeCache = {};
  let activeTimeFetches = 0;
  const evaluated = new WeakMap();
  const timeQueue = [];
  const pendingTime = new Set();
  const sessionRecorded = new Set();
  const temporarilyShown = new Set();

  function applySettings(next) {
    settings = next;
    matchAuthor = Core.createAuthorMatcher(settings);
    matchKeyword = Core.createKeywordMatcher(settings.keywords);
    ruleVersion += 1;
  }

  function absoluteUrl(value) {
    if (!value) return '';
    try { return new URL(value, location.href).href; } catch { return ''; }
  }

  function safeParseJson(value) {
    if (!value || typeof value !== 'string') return null;
    try { return JSON.parse(value); } catch { return null; }
  }

  // ---- 卡片信息读取 ----

  function collectStructuredData(card) {
    const nodes = [];
    if (card.hasAttribute('data-zop') || card.hasAttribute('data-za-extra-module')) nodes.push(card);
    nodes.push(...card.querySelectorAll('[data-zop], [data-za-extra-module]'));
    const values = [];
    for (const node of nodes.slice(0, 8)) {
      const zop = safeParseJson(node.getAttribute('data-zop'));
      const extra = safeParseJson(node.getAttribute('data-za-extra-module'));
      if (zop) values.push(zop);
      if (extra) values.push(extra);
    }
    return values;
  }

  function deepValue(objects, keys) {
    const wanted = new Set(keys.map(key => key.toLocaleLowerCase()));
    const queue = [...objects];
    const visited = new Set();
    let inspected = 0;
    while (queue.length && inspected < 250) {
      const current = queue.shift();
      inspected += 1;
      if (!current || typeof current !== 'object' || visited.has(current)) continue;
      visited.add(current);
      for (const [key, value] of Object.entries(current)) {
        if (wanted.has(key.toLocaleLowerCase()) && (typeof value === 'string' || typeof value === 'number')) {
          const result = normalizeText(value);
          if (result) return result;
        }
        if (value && typeof value === 'object') queue.push(value);
      }
    }
    return '';
  }

  function isCommentCard(card) {
    return card.matches(COMMENT_CARD_SELECTOR);
  }

  function readTitle(card, structured) {
    if (isCommentCard(card)) return {title: '', url: ''};
    for (const selector of TITLE_SELECTORS) {
      const element = card.matches(selector) ? card : card.querySelector(selector);
      if (!element) continue;
      const title = normalizeText(element.getAttribute('content') || element.getAttribute('title') || element.textContent);
      if (!title) continue;
      const link = element.closest('a') || element.querySelector('a') || card.querySelector(CONTENT_LINK_SELECTOR);
      return {title, url: absoluteUrl(link?.getAttribute('href'))};
    }
    return {
      title: deepValue(structured, ['title', 'questionTitle', 'question_title', 'headline']),
      url: absoluteUrl(card.querySelector('meta[itemprop="url"]')?.getAttribute('content'))
    };
  }

  function readAuthor(card, structured) {
    let link = null;
    for (const selector of AUTHOR_LINK_SELECTORS) {
      link = card.querySelector(selector);
      if (link) break;
    }
    const href = absoluteUrl(link?.getAttribute('href'));
    const linkName = normalizeText(link?.getAttribute('aria-label') || link?.getAttribute('title') ||
      link?.textContent || link?.querySelector('img[alt]')?.getAttribute('alt'));
    return {
      name: deepValue(structured, ['authorName', 'author_name', 'userName', 'user_name']) || linkName ||
        normalizeText(card.querySelector('.Avatar[alt]')?.getAttribute('alt')),
      token: deepValue(structured, ['authorUrlToken', 'author_url_token', 'urlToken', 'url_token']) || parseProfileToken(href, location.href),
      id: deepValue(structured, ['authorId', 'author_id', 'memberId', 'member_id']),
      url: href
    };
  }

  function readSummary(card) {
    for (const selector of SUMMARY_SELECTORS) {
      const text = normalizeText(card.querySelector(selector)?.textContent);
      if (text) return text.slice(0, 240);
    }
    return '';
  }

  function isAdvertisement(card) {
    if (isCommentCard(card)) return false;
    if (card.matches(AD_CARD_SELECTOR) || card.querySelector(AD_INNER_SELECTOR)) return true;
    for (const element of card.querySelectorAll(AD_LABEL_SELECTOR)) {
      if (AD_LABELS.has(normalizeText(element.textContent).toLocaleLowerCase())) return true;
    }
    const analytics = [card, ...card.querySelectorAll('[data-za-extra-module], [data-za-detail-view-path-module]')]
      .slice(0, 10)
      .map(element => `${element.getAttribute('data-za-extra-module') || ''} ${element.getAttribute('data-za-detail-view-path-module') || ''}`)
      .join(' ');
    return /"(?:is_ad|ad_id|advertisement|commercial)"|\badvertisement\b|\bcommercial\b/i.test(analytics);
  }

  function contentKind(card, isAd, identity) {
    if (isAd) return '广告';
    if (isCommentCard(card)) return '评论';
    if (card.matches('.HotItem')) return '热榜';
    if (card.querySelector('.ArticleItem') || card.dataset.zaDetailViewPathModule === 'PostItem') return '文章';
    if (identity?.type === 'answer' || card.querySelector('.AnswerItem') || card.matches('.Card.AnswerCard')) return '回答';
    if (identity?.type === 'question') return '问题';
    return '内容';
  }

  // ---- 发布时间 ----

  function normalizeTimestamp(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return 0;
    return numeric > 1e12 ? Math.round(numeric / 1000) : Math.round(numeric);
  }

  function parseVisibleDate(value) {
    const text = normalizeText(value);
    if (!text) return 0;
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed)) return Math.round(parsed / 1000);
    const match = text.match(/(20\d{2})\s*[年\-/]\s*(\d{1,2})?(?:\s*[月\-/]\s*(\d{1,2}))?/);
    if (!match) return 0;
    return Math.round(new Date(Number(match[1]), Number(match[2] || 1) - 1, Number(match[3] || 1)).getTime() / 1000);
  }

  function readDomTimestamp(card) {
    const element = card.querySelector('meta[itemprop="dateCreated"], meta[itemprop="datePublished"], time[datetime], .ContentItem-time');
    if (!element) return 0;
    return normalizeTimestamp(element.getAttribute('content')) || parseVisibleDate(element.getAttribute('content')) ||
      parseVisibleDate(element.getAttribute('datetime')) || parseVisibleDate(element.textContent);
  }

  function readContentIdentity(card, structured, url) {
    const answerMatch = String(url || '').match(/\/question\/(\d+)\/answer\/(\d+)/);
    if (answerMatch) return {type: 'answer', id: answerMatch[2], key: `answer:${answerMatch[2]}`};
    if (card.matches('.Card.AnswerCard') || card.querySelector('.AnswerItem')) {
      const answerId = deepValue(structured, ['answerId', 'answer_id']) || deepValue(structured, ['itemId', 'item_id', 'contentId', 'content_id']);
      if (/^\d+$/.test(answerId)) return {type: 'answer', id: answerId, key: `answer:${answerId}`};
    }
    const questionId = String(url || '').match(/\/question\/(\d+)/)?.[1] || deepValue(structured, ['questionId', 'question_id']);
    if (/^\d+$/.test(questionId)) return {type: 'question', id: questionId, key: `question:${questionId}`};
    return null;
  }

  function cachedTime(identity) {
    const cached = timeCache[identity.key];
    if (cached?.error && Date.now() - Number(cached.fetchedAt || 0) > TIME_ERROR_MAX_AGE) {
      delete timeCache[identity.key];
      return null;
    }
    return cached || null;
  }

  function queueTimeCacheSave() {
    clearTimeout(timeCacheTimer);
    timeCacheTimer = setTimeout(() => {
      timeCache = Object.fromEntries(Object.entries(timeCache)
        .sort((a, b) => Number(b[1]?.fetchedAt || 0) - Number(a[1]?.fetchedAt || 0))
        .slice(0, TIME_CACHE_LIMIT));
      chrome.storage.local.set({[LOCAL_KEYS.timeCache]: timeCache});
    }, 500);
  }

  async function fetchContentTime(identity) {
    try {
      const path = identity.type === 'answer'
        ? `/api/v4/answers/${encodeURIComponent(identity.id)}?include=created_time`
        : `/api/v4/questions/${encodeURIComponent(identity.id)}?include=created`;
      const response = await fetch(`https://www.zhihu.com${path}`, {credentials: 'include', headers: {Accept: 'application/json'}});
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      const publishedAt = normalizeTimestamp(identity.type === 'answer'
        ? payload?.created_time || payload?.created
        : payload?.created || payload?.created_time);
      if (!publishedAt) throw new Error('missing timestamp');
      timeCache[identity.key] = {type: identity.type, publishedAt, fetchedAt: Date.now()};
    } catch (error) {
      timeCache[identity.key] = {type: identity.type, error: true, errorMessage: String(error?.message || error), fetchedAt: Date.now()};
    } finally {
      pendingTime.delete(identity.key);
      activeTimeFetches -= 1;
      ruleVersion += 1;
      queueTimeCacheSave();
      scheduleFilter();
      pumpTimeQueue();
    }
  }

  function pumpTimeQueue() {
    while (activeTimeFetches < MAX_TIME_FETCHES && timeQueue.length) {
      activeTimeFetches += 1;
      fetchContentTime(timeQueue.shift());
    }
  }

  function resolvePublishedTime(card, structured, identity) {
    const domTimestamp = readDomTimestamp(card);
    if (domTimestamp) return domTimestamp;
    if (identity.type === 'answer') {
      const structuredTime = normalizeTimestamp(deepValue(structured, ['createdTime', 'created_time']));
      if (structuredTime) return structuredTime;
    }
    const cached = cachedTime(identity);
    if (cached?.publishedAt) return Number(cached.publishedAt);
    // 读取失败的内容保留显示，避免误删；稍后错误缓存过期会重试。
    if (!cached && !pendingTime.has(identity.key)) {
      pendingTime.add(identity.key);
      timeQueue.push(identity);
      pumpTimeQueue();
    }
    return 0;
  }

  // ---- 规则判断 ----

  function evaluateCard(card) {
    const structured = collectStructuredData(card);
    const comment = isCommentCard(card);
    const title = readTitle(card, structured);
    const author = readAuthor(card, structured);
    const summary = readSummary(card);
    const ad = settings.blockAds && isAdvertisement(card);
    const url = title.url || absoluteUrl(card.querySelector(CONTENT_LINK_SELECTOR)?.getAttribute('href') ||
      card.querySelector('a[href]')?.getAttribute('href'));
    const identity = readContentIdentity(card, structured, url);
    const publishedAt = settings.timeEnabled && identity && !comment && !ad ? resolvePublishedTime(card, structured, identity) : 0;
    const publishedYear = publishedAt ? new Date(publishedAt * 1000).getFullYear() : 0;
    const reasons = [];

    if (ad) reasons.push({type: 'ad', label: '广告或推广内容'});

    const titleKeyword = matchKeyword(title.title);
    if (titleKeyword) {
      reasons.push({type: 'keyword', label: `标题关键词：${titleKeyword}`});
    } else if (settings.includeSummary && !comment) {
      const summaryKeyword = matchKeyword(summary);
      if (summaryKeyword) reasons.push({type: 'keyword', label: `摘要关键词：${summaryKeyword}`});
    }

    const blocked = matchAuthor(author);
    if (blocked) reasons.push({type: 'user', label: `屏蔽用户：${blocked.name || author.name || blocked.token}`});

    if (publishedYear && (publishedYear < settings.timeStartYear || publishedYear > settings.timeEndYear)) {
      reasons.push({type: 'time', label: `${identity.type === 'answer' ? '回答发布于' : '问题创建于'} ${publishedYear} 年`});
    }
    if (!reasons.length) return null;

    const kind = contentKind(card, ad, identity);
    const displayTitle = title.title || summary.slice(0, kind === '评论' ? 90 : 110) || `${kind}内容`;
    const structuredId = deepValue(structured, ['contentId', 'content_id', 'answerId', 'answer_id', 'id']);
    return {
      id: url || structuredId || `${kind}:${author.token || author.id || author.name}:${displayTitle}`,
      title: displayTitle,
      url,
      kind,
      authorName: author.name || Core.UNKNOWN_AUTHOR,
      authorToken: author.token,
      authorId: author.id,
      authorUrl: author.url,
      publishedAt,
      publishedYear,
      reasons,
      matchedAt: Date.now()
    };
  }

  /** 卡片结果按规则版本缓存；卡片内部 DOM 变化时由 MutationObserver 清除缓存。 */
  function cardRecord(card) {
    const cached = evaluated.get(card);
    if (cached && cached.version === ruleVersion) return cached.record;
    const record = evaluateCard(card);
    evaluated.set(card, {version: ruleVersion, record});
    return record;
  }

  function collectCards() {
    const contentCards = [...document.querySelectorAll(CONTENT_CARD_SELECTOR)]
      .filter(card => !card.parentElement?.closest(CONTENT_CARD_SELECTOR));
    return [...new Set([...contentCards, ...document.querySelectorAll(COMMENT_CARD_SELECTOR)])];
  }

  // ---- 记录与状态 ----

  function queueHistorySave() {
    clearTimeout(historyTimer);
    historyTimer = setTimeout(() => chrome.storage.local.set({[LOCAL_KEYS.history]: history}), 300);
  }

  function addToHistory(record) {
    const sessionKey = `${record.id}::${record.reasons.map(reason => `${reason.type}:${reason.label}`).join('|')}`;
    if (sessionRecorded.has(sessionKey)) return;
    sessionRecorded.add(sessionKey);
    history = [record, ...history.filter(item => item.id !== record.id)].slice(0, HISTORY_LIMIT);
    queueHistorySave();
  }

  function statePayload() {
    return {enabled: settings.enabled, pendingTimeCount: pendingTime.size, records: currentRecords, url: location.href};
  }

  function broadcastState() {
    const signature = JSON.stringify({
      enabled: settings.enabled,
      url: location.href,
      pending: pendingTime.size,
      records: currentRecords.map(record => [record.id, record.reasons.length, temporarilyShown.has(record.id)])
    });
    if (signature === lastStateSignature) return;
    lastStateSignature = signature;
    // 弹窗未打开时没有接收方，忽略该错误。
    chrome.runtime.sendMessage({type: MESSAGES.stateChanged, ...statePayload()}, () => void chrome.runtime.lastError);
  }

  function setHidden(card, hidden) {
    if (hidden) {
      card.setAttribute(HIDDEN_ATTR, 'true');
      card.setAttribute('aria-hidden', 'true');
    } else {
      card.removeAttribute(HIDDEN_ATTR);
      card.removeAttribute('aria-hidden');
    }
  }

  function filterPage() {
    scheduled = false;
    document.documentElement.toggleAttribute('data-zhf-block-ads', settings.enabled && settings.blockAds);
    const nextHidden = new Set();
    const records = [];
    if (settings.enabled) {
      for (const card of collectCards()) {
        const record = cardRecord(card);
        if (!record) continue;
        records.push({...record, shownOnce: temporarilyShown.has(record.id)});
        addToHistory(record);
        if (!temporarilyShown.has(record.id)) nextHidden.add(card);
      }
    }
    // 只改动状态发生变化的卡片，避免整页反复改写属性。
    for (const card of hiddenCards) if (!nextHidden.has(card)) setHidden(card, false);
    for (const card of nextHidden) if (!hiddenCards.has(card)) setHidden(card, true);
    hiddenCards = nextHidden;
    currentRecords = records;
    broadcastState();
  }

  function scheduleFilter() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(filterPage);
  }

  function invalidateMutations(mutations) {
    for (const mutation of mutations) {
      const target = mutation.target.nodeType === 1 ? mutation.target : mutation.target.parentElement;
      for (let card = target?.closest(ANY_CARD_SELECTOR); card; card = card.parentElement?.closest(ANY_CARD_SELECTOR)) {
        evaluated.delete(card);
      }
    }
    scheduleFilter();
  }

  function checkUrl() {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    temporarilyShown.clear();
    scheduleFilter();
  }

  // ---- 知乎官方黑名单导入（只读取设置页上显示的名单） ----

  const isSettingsFilterPage = () => location.hostname === 'www.zhihu.com' && /^\/settings\/filter(?:\/|$)/.test(location.pathname);

  function addBlockedProfile(result, value) {
    if (!value || typeof value !== 'object') return;
    const token = normalizeText(value.url_token || value.urlToken || value.token);
    const id = normalizeText(value.id);
    const name = normalizeText(value.name || value.fullname || value.full_name);
    if (token || id || name) result.push({id, token, name: name || token || id, source: 'zhihu'});
  }

  function collectBlockedProfiles(result) {
    const root = document.querySelector('.SettingsMain, [class*="Settings-main"], main') || document.body;
    for (const link of root.querySelectorAll('a[href*="/people/"], a[href*="/org/"]')) {
      const row = link.closest('li, [role="listitem"], .List-item, .Card, [class*="Blocked"], [class*="blocked"]') || link.parentElement;
      const marked = /取消屏蔽|解除屏蔽|移出黑名单|已屏蔽/.test(normalizeText(row?.textContent)) ||
        Boolean(link.closest('[class*="Blocked"], [class*="blocked"]'));
      if (!marked) continue;
      const token = parseProfileToken(link.getAttribute('href'), location.href);
      addBlockedProfile(result, {token, name: normalizeText(link.textContent) || normalizeText(link.querySelector('img')?.getAttribute('alt')) || token});
    }
    for (const script of document.querySelectorAll('#js-initialData, script[type="application/json"]')) {
      const payload = safeParseJson(script.textContent);
      if (!payload) continue;
      const queue = [{value: payload, path: ''}];
      let inspected = 0;
      while (queue.length && inspected < 12000) {
        const current = queue.shift();
        inspected += 1;
        if (!current.value || typeof current.value !== 'object') continue;
        if (/block(?:ed|ing)?.*user|user.*block(?:ed|ing)?|黑名单/i.test(current.path) || current.value.is_blocked === true || current.value.is_blocking === true) {
          addBlockedProfile(result, current.value);
        }
        for (const [key, value] of Object.entries(current.value)) {
          if (value && typeof value === 'object') queue.push({value, path: `${current.path}.${key}`});
        }
      }
    }
  }

  async function scanAndImportBlacklist() {
    if (!isSettingsFilterPage()) throw new Error('请在知乎“设置 → 屏蔽”页面使用此功能');
    const found = [];
    let stableRounds = 0;
    let previousCount = 0;
    for (let round = 0; round < 18 && stableRounds < 4; round += 1) {
      collectBlockedProfiles(found);
      const count = uniqueProfiles(found).length;
      stableRounds = count === previousCount ? stableRounds + 1 : 0;
      previousCount = count;
      const loadMore = [...document.querySelectorAll('button')].find(button => !button.disabled && /加载更多|下一页/.test(normalizeText(button.textContent)));
      if (loadMore) loadMore.click();
      else window.scrollTo({top: document.documentElement.scrollHeight, behavior: 'auto'});
      await new Promise(resolve => setTimeout(resolve, 550));
    }
    const users = uniqueProfiles(found);
    if (!users.length) throw new Error('页面上没有读到被屏蔽用户。请确认已登录，且屏蔽页已显示名单。');
    const {[LOCAL_KEYS.blockedUsers]: saved} = await chrome.storage.local.get({[LOCAL_KEYS.blockedUsers]: []});
    const before = uniqueProfiles(saved);
    const merged = uniqueProfiles([...before, ...users]);
    const imported = Math.max(0, merged.length - before.length);
    const result = {status: 'ok', message: `已从知乎屏蔽设置页导入 ${imported} 人，共 ${merged.length} 人。`, imported, total: merged.length, updatedAt: Date.now()};
    await chrome.storage.local.set({
      [LOCAL_KEYS.blockedUsers]: merged,
      [LOCAL_KEYS.pendingBlacklistImport]: null,
      [LOCAL_KEYS.lastBlacklistImport]: result
    });
    return {...result, users: merged};
  }

  async function maybeAutoImportBlacklist() {
    if (!isSettingsFilterPage()) return;
    const {[LOCAL_KEYS.pendingBlacklistImport]: pending} = await chrome.storage.local.get({[LOCAL_KEYS.pendingBlacklistImport]: null});
    if (!pending) return;
    try {
      await scanAndImportBlacklist();
    } catch (error) {
      await chrome.storage.local.set({
        [LOCAL_KEYS.pendingBlacklistImport]: null,
        [LOCAL_KEYS.lastBlacklistImport]: {status: 'error', message: `导入失败：${String(error?.message || error)}`, updatedAt: Date.now()}
      });
    }
  }

  // ---- 启动 ----

  chrome.storage.onChanged.addListener(async (changes, areaName) => {
    if (!Core.isSettingsChange(changes, areaName)) return;
    applySettings(await Core.loadSettings(chrome.storage));
    scheduleFilter();
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === MESSAGES.getState) {
      sendResponse({active: true, ...statePayload()});
    } else if (message?.type === MESSAGES.showOnce && message.id) {
      temporarilyShown.add(message.id);
      scheduleFilter();
      sendResponse({ok: true});
    } else if (message?.type === MESSAGES.scanBlacklist) {
      scanAndImportBlacklist()
        .then(result => sendResponse({ok: true, ...result}))
        .catch(error => sendResponse({ok: false, error: String(error?.message || error)}));
      return true;
    }
  });

  async function init() {
    const [loaded, local] = await Promise.all([
      Core.loadSettings(chrome.storage),
      chrome.storage.local.get({[LOCAL_KEYS.history]: [], [LOCAL_KEYS.timeCache]: {}})
    ]);
    applySettings(loaded);
    history = Array.isArray(local[LOCAL_KEYS.history]) ? local[LOCAL_KEYS.history] : [];
    timeCache = local[LOCAL_KEYS.timeCache] && typeof local[LOCAL_KEYS.timeCache] === 'object' ? local[LOCAL_KEYS.timeCache] : {};
    maybeAutoImportBlacklist();
    filterPage();
    new MutationObserver(invalidateMutations).observe(document.documentElement, {childList: true, subtree: true});
    window.addEventListener('popstate', checkUrl);
    globalThis.navigation?.addEventListener?.('navigatesuccess', checkUrl);
    setInterval(checkUrl, 1000);
  }

  init().catch(() => document.documentElement.removeAttribute('data-zhf-block-ads'));
})();

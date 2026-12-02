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
    timeCache: 'zhfTimeCache',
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
  const HISTORY_LIMIT = 100;
  const TIME_CACHE_LIMIT = 1200;
  const TIME_ERROR_MAX_AGE = 10 * 60 * 1000;
  const MAX_TIME_FETCHES = 4;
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
  const SUMMARY_SELECTORS = [
    '.RichContent-inner',
    '.ContentItem-excerpt',
    '.RichText.ztext',
    '.CommentContent'
  ];

  let settings = {
    ...DEFAULTS,
    blockedUserNames: [],
    blockedUsers: []
  };
  let history = [];
  let currentRecords = [];
  let scheduled = false;
  let historyTimer = 0;
  let timeCacheTimer = 0;
  let lastStateSignature = '';
  let lastUrl = location.href;
  let timeCache = {};
  let activeTimeFetches = 0;
  const timeQueue = [];
  const pendingTime = new Set();
  const sessionRecorded = new Set();
  const temporarilyShown = new Set();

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

  function normalizeUrl(value) {
    if (!value) {
      return '';
    }
    try {
      return new URL(value, location.href).href;
    } catch {
      return '';
    }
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
      result.set(key, {
        id,
        token,
        name: name || token || id,
        source: item.source === 'zhihu' ? 'zhihu' : 'manual'
      });
    });
    return [...result.values()];
  }

  function safeParseJson(value) {
    if (!value || typeof value !== 'string') {
      return null;
    }
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }

  function collectStructuredData(card) {
    const nodes = [];
    if (card.hasAttribute?.('data-zop') || card.hasAttribute?.('data-za-extra-module')) {
      nodes.push(card);
    }
    card.querySelectorAll?.('[data-zop], [data-za-extra-module]').forEach((node) => nodes.push(node));
    const values = [];
    nodes.slice(0, 8).forEach((node) => {
      const zop = safeParseJson(node.getAttribute('data-zop'));
      const extra = safeParseJson(node.getAttribute('data-za-extra-module'));
      if (zop) {
        values.push(zop);
      }
      if (extra) {
        values.push(extra);
      }
    });
    return values;
  }

  function deepValue(objects, keys) {
    const wanted = new Set(keys.map((key) => key.toLocaleLowerCase()));
    const queue = [...objects];
    const visited = new Set();
    let inspected = 0;
    while (queue.length && inspected < 250) {
      const current = queue.shift();
      inspected += 1;
      if (!current || typeof current !== 'object' || visited.has(current)) {
        continue;
      }
      visited.add(current);
      for (const [key, value] of Object.entries(current)) {
        if (wanted.has(key.toLocaleLowerCase()) && (typeof value === 'string' || typeof value === 'number')) {
          const result = normalizeText(value);
          if (result) {
            return result;
          }
        }
        if (value && typeof value === 'object') {
          queue.push(value);
        }
      }
    }
    return '';
  }

  function normalizeYear(value, fallback) {
    const year = Math.round(Number(value));
    if (!Number.isFinite(year)) {
      return fallback;
    }
    return Math.min(CURRENT_YEAR, Math.max(MIN_YEAR, year));
  }

  function normalizeTimestamp(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      return 0;
    }
    return numeric > 1e12 ? Math.round(numeric / 1000) : Math.round(numeric);
  }

  function parseVisibleDate(value) {
    const text = normalizeText(value);
    if (!text) {
      return 0;
    }
    const parsed = Date.parse(text);
    if (Number.isFinite(parsed)) {
      return Math.round(parsed / 1000);
    }
    const match = text.match(/(20\d{2})\s*[年\-/]\s*(\d{1,2})?(?:\s*[月\-/]\s*(\d{1,2}))?/);
    if (!match) {
      return 0;
    }
    const year = Number(match[1]);
    const month = Number(match[2] || 1) - 1;
    const day = Number(match[3] || 1);
    return Math.round(new Date(year, month, day).getTime() / 1000);
  }

  function readDomTimestamp(card) {
    const element = card.querySelector([
      'meta[itemprop="dateCreated"]',
      'meta[itemprop="datePublished"]',
      'time[datetime]',
      '.ContentItem-time'
    ].join(','));
    if (!element) {
      return 0;
    }
    return normalizeTimestamp(element.getAttribute('content'))
      || parseVisibleDate(element.getAttribute('datetime'))
      || parseVisibleDate(element.textContent);
  }

  function readContentIdentity(card, structured, url) {
    const answerUrlMatch = String(url || '').match(/\/question\/(\d+)\/answer\/(\d+)/);
    if (answerUrlMatch) {
      return { type: 'answer', id: answerUrlMatch[2], questionId: answerUrlMatch[1], key: `answer:${answerUrlMatch[2]}` };
    }

    const answerContainer = card.matches('.Card.AnswerCard') || Boolean(card.querySelector('.AnswerItem'));
    if (answerContainer) {
      const answerId = deepValue(structured, ['answerId', 'answer_id'])
        || deepValue(structured, ['itemId', 'item_id', 'contentId', 'content_id']);
      if (answerId && /^\d+$/.test(answerId)) {
        const questionId = deepValue(structured, ['questionId', 'question_id']);
        return { type: 'answer', id: answerId, questionId, key: `answer:${answerId}` };
      }
    }

    const questionUrlMatch = String(url || '').match(/\/question\/(\d+)/);
    if (questionUrlMatch) {
      return { type: 'question', id: questionUrlMatch[1], questionId: questionUrlMatch[1], key: `question:${questionUrlMatch[1]}` };
    }
    const questionId = deepValue(structured, ['questionId', 'question_id']);
    if (questionId && /^\d+$/.test(questionId)) {
      return { type: 'question', id: questionId, questionId, key: `question:${questionId}` };
    }
    return null;
  }

  function getCachedTime(identity) {
    if (!identity) {
      return null;
    }
    const cached = timeCache[identity.key];
    if (!cached) {
      return null;
    }
    if (cached.error && Date.now() - Number(cached.fetchedAt || 0) > TIME_ERROR_MAX_AGE) {
      delete timeCache[identity.key];
      return null;
    }
    return cached;
  }

  function queueTimeCacheSave() {
    clearTimeout(timeCacheTimer);
    timeCacheTimer = setTimeout(() => {
      const entries = Object.entries(timeCache)
        .sort((a, b) => Number(b[1]?.fetchedAt || 0) - Number(a[1]?.fetchedAt || 0))
        .slice(0, TIME_CACHE_LIMIT);
      timeCache = Object.fromEntries(entries);
      chrome.storage.local.set({ [LOCAL_KEYS.timeCache]: timeCache });
    }, 500);
  }

  async function fetchContentTime(identity) {
    try {
      const path = identity.type === 'answer'
        ? `/api/v4/answers/${encodeURIComponent(identity.id)}?include=created_time%2Cupdated_time%2Cquestion.created`
        : `/api/v4/questions/${encodeURIComponent(identity.id)}?include=created%2Cupdated_time`;
      const response = await fetch(`https://www.zhihu.com${path}`, {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json' }
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const payload = await response.json();
      const publishedAt = identity.type === 'answer'
        ? normalizeTimestamp(payload?.created_time || payload?.created)
        : normalizeTimestamp(payload?.created || payload?.created_time);
      if (!publishedAt) {
        throw new Error('missing timestamp');
      }
      timeCache[identity.key] = {
        type: identity.type,
        publishedAt,
        fetchedAt: Date.now()
      };
    } catch (error) {
      timeCache[identity.key] = {
        type: identity.type,
        error: true,
        errorMessage: String(error?.message || error),
        fetchedAt: Date.now()
      };
    } finally {
      pendingTime.delete(identity.key);
      activeTimeFetches -= 1;
      queueTimeCacheSave();
      scheduleFilter();
      pumpTimeQueue();
    }
  }

  function pumpTimeQueue() {
    while (activeTimeFetches < MAX_TIME_FETCHES && timeQueue.length) {
      const identity = timeQueue.shift();
      activeTimeFetches += 1;
      fetchContentTime(identity);
    }
  }

  function queueTimeFetch(identity) {
    if (!identity || pendingTime.has(identity.key)) {
      return;
    }
    const cached = getCachedTime(identity);
    if (cached) {
      return;
    }
    pendingTime.add(identity.key);
    timeQueue.push(identity);
    pumpTimeQueue();
  }

  function resolvePublishedTime(card, structured, identity) {
    const domTimestamp = readDomTimestamp(card);
    if (domTimestamp) {
      return domTimestamp;
    }
    if (identity?.type === 'answer') {
      const structuredTime = normalizeTimestamp(deepValue(structured, ['createdTime', 'created_time']));
      if (structuredTime) {
        return structuredTime;
      }
    }
    const cached = getCachedTime(identity);
    if (cached?.publishedAt) {
      return Number(cached.publishedAt);
    }
    if (!cached?.error) {
      queueTimeFetch(identity);
    }
    return 0;
  }

  function collectCards() {
    const contentCards = [...document.querySelectorAll(CONTENT_CARD_SELECTOR)].filter((card) => {
      return !card.parentElement?.closest(CONTENT_CARD_SELECTOR);
    });
    const comments = [...document.querySelectorAll(COMMENT_CARD_SELECTOR)];
    return [...new Set([...contentCards, ...comments])];
  }

  function isCommentCard(card) {
    return card.matches(COMMENT_CARD_SELECTOR);
  }

  function readTitle(card, structured) {
    if (isCommentCard(card)) {
      return { title: '', url: '' };
    }
    for (const selector of TITLE_SELECTORS) {
      const element = card.matches(selector) ? card : card.querySelector(selector);
      if (!element) {
        continue;
      }
      const title = normalizeText(
        element.getAttribute?.('content')
        || element.getAttribute?.('title')
        || element.textContent
      );
      if (!title) {
        continue;
      }
      const link = element.closest?.('a') || element.querySelector?.('a') || card.querySelector('a[href*="/question/"], a[href*="zhuanlan.zhihu.com/p/"], a[href*="/zvideo/"]');
      return { title, url: normalizeUrl(link?.getAttribute('href') || '') };
    }

    const structuredTitle = deepValue(structured, ['title', 'questionTitle', 'question_title', 'headline']);
    const metaUrl = card.querySelector('meta[itemprop="url"]')?.getAttribute('content') || '';
    return { title: structuredTitle, url: normalizeUrl(metaUrl) };
  }

  function parseProfileToken(url) {
    if (!url) {
      return '';
    }
    try {
      const parsed = new URL(url, location.href);
      return decodeURIComponent(parsed.pathname.match(/^\/(?:people|org)\/([^/?#]+)/)?.[1] || '');
    } catch {
      return '';
    }
  }

  function readAuthor(card, structured) {
    const dataName = deepValue(structured, ['authorName', 'author_name', 'userName', 'user_name']);
    const dataToken = deepValue(structured, ['authorUrlToken', 'author_url_token', 'urlToken', 'url_token']);
    const dataId = deepValue(structured, ['authorId', 'author_id', 'memberId', 'member_id']);

    let link = null;
    for (const selector of AUTHOR_LINK_SELECTORS) {
      link = card.querySelector(selector);
      if (link) {
        break;
      }
    }
    const href = normalizeUrl(link?.getAttribute('href') || '');
    const linkName = normalizeText(
      link?.getAttribute('aria-label')
      || link?.getAttribute('title')
      || link?.textContent
      || link?.querySelector('img[alt]')?.getAttribute('alt')
    );
    const avatarName = normalizeText(card.querySelector('.Avatar[alt]')?.getAttribute('alt'));
    return {
      name: dataName || linkName || avatarName,
      token: dataToken || parseProfileToken(href),
      id: dataId,
      url: href
    };
  }

  function readSummary(card) {
    for (const selector of SUMMARY_SELECTORS) {
      const element = card.querySelector(selector);
      const text = normalizeText(element?.textContent);
      if (text) {
        return text.slice(0, 240);
      }
    }
    return '';
  }

  function matchesKeyword(text) {
    const source = normalized(text);
    return settings.keywords.find((keyword) => source.includes(normalized(keyword))) || '';
  }

  function profileIsBlocked(author) {
    const token = normalized(author.token);
    const id = normalizeText(author.id);
    const name = normalized(author.name);
    const matchedProfile = settings.blockedUsers.find((item) => {
      return (token && normalized(item.token) === token)
        || (id && normalizeText(item.id) === id)
        || (name && normalized(item.name) === name);
    });
    if (matchedProfile) {
      return matchedProfile;
    }
    const exactName = settings.blockedUserNames.find((item) => normalized(item) === name);
    return exactName ? { name: exactName, token: '', id: '', source: 'manual' } : null;
  }

  function hasAdLabel(card) {
    const selectors = [
      '.Pc-word',
      '.AdvertSign',
      '[class*="AdvertSign"]',
      '[class*="Advertisement"]',
      '[class*="Commercial"]',
      '[data-za-detail-view-element_name]'
    ].join(',');
    return [...card.querySelectorAll(selectors)].some((element) => {
      const label = normalized(element.textContent);
      return ['广告', '推广', '赞助', 'ad', 'sponsored'].includes(label);
    });
  }

  function isAdvertisement(card) {
    if (isCommentCard(card)) {
      return false;
    }
    if (card.matches([
      '.TopstoryItem--advertisement',
      '.TopstoryItem-isAdvertisement',
      '.Pc-card',
      '[data-za-detail-view-path-module="Advertisement"]',
      '[class*="CommercialCard"]',
      '[class*="AdvertisementCard"]'
    ].join(','))) {
      return true;
    }
    if (card.querySelector([
      '.Pc-card',
      '[data-za-detail-view-path-module="Advertisement"]',
      '[class*="CommercialCard"]',
      '[class*="AdvertisementCard"]'
    ].join(','))) {
      return true;
    }
    if (hasAdLabel(card)) {
      return true;
    }
    const analytics = [card, ...card.querySelectorAll('[data-za-extra-module], [data-za-detail-view-path-module]')]
      .slice(0, 10)
      .map((element) => `${element.getAttribute?.('data-za-extra-module') || ''} ${element.getAttribute?.('data-za-detail-view-path-module') || ''}`)
      .join(' ');
    return /"(?:is_ad|ad_id|advertisement|commercial)"|\badvertisement\b|\bcommercial\b/i.test(analytics);
  }

  function getContentKind(card, isAd, identity) {
    if (isAd) {
      return '广告';
    }
    if (isCommentCard(card)) {
      return '评论';
    }
    if (card.matches('.HotItem')) {
      return '热榜';
    }
    if (card.querySelector('.ArticleItem') || card.dataset.zaDetailViewPathModule === 'PostItem') {
      return '文章';
    }
    if (identity?.type === 'answer' || card.querySelector('.AnswerItem') || card.matches('.Card.AnswerCard')) {
      return '回答';
    }
    if (identity?.type === 'question') {
      return '问题';
    }
    return '内容';
  }

  function buildCardInfo(card) {
    const structured = collectStructuredData(card);
    const title = readTitle(card, structured);
    const author = readAuthor(card, structured);
    const summary = readSummary(card);
    const ad = settings.blockAds && isAdvertisement(card);
    const reasons = [];

    const fallbackContentLink = card.querySelector([
      'a[href*="/question/"]',
      'a[href*="zhuanlan.zhihu.com/p/"]',
      'a[href*="/zvideo/"]'
    ].join(','))?.getAttribute('href') || '';
    const fallbackLink = card.querySelector('a[href]')?.getAttribute('href') || '';
    const url = title.url || normalizeUrl(fallbackContentLink || fallbackLink);
    const identity = readContentIdentity(card, structured, url);
    const publishedAt = settings.timeEnabled && identity && !isCommentCard(card) && !ad
      ? resolvePublishedTime(card, structured, identity)
      : 0;
    const publishedYear = publishedAt ? new Date(publishedAt * 1000).getFullYear() : 0;

    if (ad) {
      reasons.push({ type: 'ad', label: '广告或推广内容' });
    }

    const titleKeyword = title.title ? matchesKeyword(title.title) : '';
    if (titleKeyword) {
      reasons.push({ type: 'keyword', label: `标题关键词：${titleKeyword}` });
    } else if (settings.includeSummary && !isCommentCard(card)) {
      const summaryKeyword = matchesKeyword(summary);
      if (summaryKeyword) {
        reasons.push({ type: 'keyword', label: `摘要关键词：${summaryKeyword}` });
      }
    }

    const blockedProfile = profileIsBlocked(author);
    if (blockedProfile) {
      reasons.push({ type: 'user', label: `屏蔽用户：${blockedProfile.name || author.name || blockedProfile.token}` });
    }

    if (settings.timeEnabled && publishedYear
      && (publishedYear < settings.timeStartYear || publishedYear > settings.timeEndYear)) {
      const timeLabel = identity?.type === 'answer' ? '回答发布于' : '问题创建于';
      reasons.push({ type: 'time', label: `${timeLabel} ${publishedYear} 年` });
    }

    const structuredId = deepValue(structured, ['contentId', 'content_id', 'answerId', 'answer_id', 'id']);
    const kind = getContentKind(card, ad, identity);
    const displayTitle = title.title || (kind === '评论' ? summary.slice(0, 90) : summary.slice(0, 110)) || `${kind}内容`;
    const id = url || structuredId || `${kind}:${author.token || author.id || author.name}:${displayTitle}`;
    return {
      id,
      title: displayTitle,
      url,
      kind,
      authorName: author.name || '未读取到作者',
      authorToken: author.token,
      authorId: author.id,
      authorUrl: author.url,
      publishedAt,
      publishedYear,
      reasons,
      matchedAt: Date.now()
    };
  }

  function queueHistorySave() {
    clearTimeout(historyTimer);
    historyTimer = setTimeout(() => {
      chrome.storage.local.set({ [LOCAL_KEYS.history]: history });
    }, 300);
  }

  function addToHistory(record) {
    const reasonKey = record.reasons.map((reason) => `${reason.type}:${reason.label}`).join('|');
    const sessionKey = `${record.id}::${reasonKey}`;
    if (sessionRecorded.has(sessionKey)) {
      return;
    }
    sessionRecorded.add(sessionKey);
    history = [
      record,
      ...history.filter((item) => item.id !== record.id)
    ].slice(0, HISTORY_LIMIT);
    queueHistorySave();
  }

  function broadcastState() {
    const signature = JSON.stringify({
      enabled: settings.enabled,
      url: location.href,
      pendingTimeCount: pendingTime.size,
      records: currentRecords.map((record) => ({
        id: record.id,
        title: record.title,
        reasons: record.reasons
      }))
    });
    if (signature === lastStateSignature) {
      return;
    }
    lastStateSignature = signature;
    chrome.runtime.sendMessage({
      type: 'ZHF_STATE_CHANGED',
      enabled: settings.enabled,
      pendingTimeCount: pendingTime.size,
      records: currentRecords,
      history
    }, () => {
      void chrome.runtime.lastError;
    });
  }

  function filterPage() {
    scheduled = false;
    document.documentElement.toggleAttribute('data-zhf-block-ads', settings.enabled && settings.blockAds);
    document.querySelectorAll('[data-zhf-hidden="true"]').forEach((element) => {
      element.removeAttribute('data-zhf-hidden');
      element.removeAttribute('aria-hidden');
    });

    if (!settings.enabled) {
      currentRecords = [];
      broadcastState();
      return;
    }

    const nextRecords = [];
    collectCards().forEach((card) => {
      const record = buildCardInfo(card);
      if (!record.reasons.length) {
        return;
      }
      nextRecords.push(record);
      addToHistory(record);
      if (!temporarilyShown.has(record.id)) {
        card.setAttribute('data-zhf-hidden', 'true');
        card.setAttribute('aria-hidden', 'true');
      }
    });
    currentRecords = nextRecords;
    broadcastState();
  }

  function scheduleFilter() {
    if (scheduled) {
      return;
    }
    scheduled = true;
    requestAnimationFrame(filterPage);
  }

  async function loadSettings(loadHistory = true) {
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
      [LOCAL_KEYS.timeCache]: {}
    });
    const startYear = normalizeYear(syncData[SYNC_KEYS.timeStartYear], DEFAULTS.timeStartYear);
    const endYear = normalizeYear(syncData[SYNC_KEYS.timeEndYear], DEFAULTS.timeEndYear);
    settings = {
      enabled: syncData[SYNC_KEYS.enabled] !== false,
      keywords: normalizeList(syncData[SYNC_KEYS.keywords]),
      includeSummary: syncData[SYNC_KEYS.includeSummary] === true,
      blockAds: syncData[SYNC_KEYS.blockAds] !== false,
      timeEnabled: syncData[SYNC_KEYS.timeEnabled] === true,
      timeStartYear: Math.min(startYear, endYear),
      timeEndYear: Math.max(startYear, endYear),
      blockedUserNames: normalizeList(localData[LOCAL_KEYS.blockedUserNames]),
      blockedUsers: uniqueProfiles(localData[LOCAL_KEYS.blockedUsers])
    };
    if (loadHistory) {
      history = Array.isArray(localData[LOCAL_KEYS.history]) ? localData[LOCAL_KEYS.history] : [];
      timeCache = localData[LOCAL_KEYS.timeCache] && typeof localData[LOCAL_KEYS.timeCache] === 'object'
        ? localData[LOCAL_KEYS.timeCache]
        : {};
    }
  }

  async function reloadSettings() {
    await loadSettings(false);
    scheduleFilter();
  }

  function addBlockedProfile(result, value) {
    if (!value || typeof value !== 'object') {
      return;
    }
    const token = normalizeText(value.url_token || value.urlToken || value.token);
    const id = normalizeText(value.id);
    const name = normalizeText(value.name || value.fullname || value.full_name);
    if (!token && !id && !name) {
      return;
    }
    result.push({ id, token, name: name || token || id, source: 'zhihu' });
  }

  function collectBlockedProfiles(result) {
    const roots = [
      document.querySelector('.SettingsMain'),
      document.querySelector('[class*="Settings-main"]'),
      document.querySelector('main')
    ].filter(Boolean);
    const root = roots[0] || document.body;
    root.querySelectorAll('a[href*="/people/"], a[href*="/org/"]').forEach((link) => {
      const row = link.closest('li, [role="listitem"], .List-item, .Card, [class*="Blocked"], [class*="blocked"]') || link.parentElement;
      const rowText = normalizeText(row?.textContent);
      const marked = /取消屏蔽|解除屏蔽|移出黑名单|已屏蔽/.test(rowText)
        || Boolean(link.closest('[class*="Blocked"], [class*="blocked"]'));
      if (!marked) {
        return;
      }
      const token = parseProfileToken(link.getAttribute('href'));
      const imageName = link.querySelector('img')?.getAttribute('alt') || '';
      addBlockedProfile(result, {
        token,
        name: normalizeText(link.textContent) || normalizeText(imageName) || token
      });
    });

    document.querySelectorAll('#js-initialData, script[type="application/json"]').forEach((script) => {
      const payload = safeParseJson(script.textContent);
      if (!payload) {
        return;
      }
      const queue = [{ value: payload, path: '' }];
      let inspected = 0;
      while (queue.length && inspected < 12000) {
        const current = queue.shift();
        inspected += 1;
        if (!current.value || typeof current.value !== 'object') {
          continue;
        }
        const looksBlocked = /block(?:ed|ing)?.*user|user.*block(?:ed|ing)?|黑名单/i.test(current.path)
          || current.value.is_blocked === true
          || current.value.is_blocking === true;
        if (looksBlocked) {
          addBlockedProfile(result, current.value);
        }
        Object.entries(current.value).forEach(([key, value]) => {
          if (value && typeof value === 'object') {
            queue.push({ value, path: `${current.path}.${key}` });
          }
        });
      }
    });
  }

  async function scanAndImportBlacklist() {
    if (location.hostname !== 'www.zhihu.com' || !/^\/settings\/filter(?:\/|$)/.test(location.pathname)) {
      throw new Error('请在知乎“设置 → 屏蔽”页面使用此功能');
    }
    const found = [];
    let stableRounds = 0;
    let previousCount = 0;
    for (let round = 0; round < 18 && stableRounds < 4; round += 1) {
      collectBlockedProfiles(found);
      const currentCount = uniqueProfiles(found).length;
      stableRounds = currentCount === previousCount ? stableRounds + 1 : 0;
      previousCount = currentCount;

      const loadMore = [...document.querySelectorAll('button')].find((button) => {
        return !button.disabled && /加载更多|下一页/.test(normalizeText(button.textContent));
      });
      if (loadMore) {
        loadMore.click();
      } else {
        window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'auto' });
      }
      await new Promise((resolve) => setTimeout(resolve, 550));
    }
    const users = uniqueProfiles(found);
    if (!users.length) {
      throw new Error('页面上没有读到被屏蔽用户。请确认已登录，且屏蔽页已显示名单。');
    }
    const before = uniqueProfiles(settings.blockedUsers);
    const merged = uniqueProfiles([...before, ...users]);
    const imported = Math.max(0, merged.length - before.length);
    const result = {
      status: 'ok',
      message: `已从知乎屏蔽设置页导入 ${imported} 人，共 ${merged.length} 人。`,
      imported,
      total: merged.length,
      updatedAt: Date.now()
    };
    await storageSet('local', {
      [LOCAL_KEYS.blockedUsers]: merged,
      [LOCAL_KEYS.pendingBlacklistImport]: null,
      [LOCAL_KEYS.lastBlacklistImport]: result
    });
    settings.blockedUsers = merged;
    scheduleFilter();
    return { ...result, users: merged };
  }

  async function maybeAutoImportBlacklist() {
    if (location.hostname !== 'www.zhihu.com' || !/^\/settings\/filter(?:\/|$)/.test(location.pathname)) {
      return;
    }
    const localData = await storageGet('local', { [LOCAL_KEYS.pendingBlacklistImport]: null });
    if (!localData[LOCAL_KEYS.pendingBlacklistImport]) {
      return;
    }
    try {
      await scanAndImportBlacklist();
    } catch (error) {
      await storageSet('local', {
        [LOCAL_KEYS.pendingBlacklistImport]: null,
        [LOCAL_KEYS.lastBlacklistImport]: {
          status: 'error',
          message: `导入失败：${String(error?.message || error)}`,
          updatedAt: Date.now()
        }
      });
    }
  }

  chrome.storage.onChanged.addListener((changes, areaName) => {
    const syncChanged = areaName === 'sync' && Object.values(SYNC_KEYS).some((key) => changes[key]);
    const localChanged = areaName === 'local' && [
      LOCAL_KEYS.blockedUserNames,
      LOCAL_KEYS.blockedUsers
    ].some((key) => changes[key]);
    if (syncChanged || localChanged) {
      reloadSettings();
    }
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'ZHF_GET_STATE') {
      sendResponse({
        active: true,
        enabled: settings.enabled,
        pendingTimeCount: pendingTime.size,
        records: currentRecords
      });
      return;
    }
    if (message?.type === 'ZHF_SHOW_ONCE' && message.id) {
      temporarilyShown.add(message.id);
      scheduleFilter();
      sendResponse({ ok: true });
      return;
    }
    if (message?.type === 'ZHF_SCAN_ZHIHU_BLACKLIST') {
      scanAndImportBlacklist()
        .then((result) => sendResponse({ ok: true, ...result }))
        .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
      return true;
    }
  });

  async function init() {
    await loadSettings();
    maybeAutoImportBlacklist();
    filterPage();
    const observer = new MutationObserver(scheduleFilter);
    observer.observe(document.documentElement, { childList: true, subtree: true });
    window.addEventListener('popstate', scheduleFilter);
    setInterval(() => {
      if (location.href !== lastUrl) {
        lastUrl = location.href;
        temporarilyShown.clear();
        scheduleFilter();
      }
    }, 1200);
  }

  init().catch(() => {
    document.documentElement.removeAttribute('data-zhf-block-ads');
  });
})();

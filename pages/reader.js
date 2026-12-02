(() => {
  'use strict';

  const Core = globalThis.ZhihuCore;
  const Reader = globalThis.ZhihuReader;
  const {SYNC_KEYS} = Core;
  const $ = id => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const THEME_LABELS = {light: '浅色', dark: '深色', auto: '跟随系统'};
  const NEXT_THEME = {light: 'dark', dark: 'auto', auto: 'light'};

  let sourceId = Number(params.get('tab')) || null;
  let result = null;
  let busy = false;
  let showBlocked = false;
  let settings = Core.parseSettings();
  let matchAuthor = Core.createAuthorMatcher(settings);
  let toastTimer = 0;
  let outlineObserver = null;

  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

  function el(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function message(text, tone = 'info') {
    $('status').textContent = text;
    $('status').dataset.tone = tone;
  }

  function toast(text, isError = false) {
    const element = $('toast');
    clearTimeout(toastTimer);
    element.textContent = text;
    element.classList.toggle('error', isError);
    element.classList.add('show');
    toastTimer = setTimeout(() => element.classList.remove('show'), 2200);
  }

  // ---- 设置 ----

  function applySettings(next) {
    settings = next;
    matchAuthor = Core.createAuthorMatcher(settings);
    Core.applyTheme(settings.theme);
    document.documentElement.dataset.font = settings.readerFontSize;
    $('theme-label').textContent = THEME_LABELS[settings.theme];
    for (const button of document.querySelectorAll('[data-font-option]')) {
      button.setAttribute('aria-pressed', String(button.dataset.fontOption === settings.readerFontSize));
    }
  }

  async function saveSetting(name, value) {
    settings[name] = value;
    applySettings(settings);
    try { await chrome.storage.sync.set({[SYNC_KEYS[name]]: value}); } catch (error) { toast(`保存失败：${error.message}`, true); }
  }

  // ---- 读取 ----

  function controls() {
    const hasAnswers = Boolean(result?.answers.length);
    for (const id of ['read', 'source', 'url']) $(id).disabled = busy;
    $('form').setAttribute('aria-busy', String(busy));
    $('more').disabled = busy || !hasAnswers || Boolean(result?.targetId);
    $('copy').disabled = busy || !visibleAnswers().length;
    $('export').disabled = busy || !visibleAnswers().length;
  }

  async function source(url) {
    if (sourceId) {
      try {
        const tab = await chrome.tabs.get(sourceId);
        if (Reader.normalizeUrl(tab.url || '') === url) return tab;
      } catch {}
    }
    const tabs = await chrome.tabs.query({url: 'https://www.zhihu.com/*'});
    const existing = tabs.find(tab => { try { return Reader.normalizeUrl(tab.url || '') === url; } catch { return false; } });
    const tab = existing || await chrome.tabs.create({url, active: false});
    sourceId = tab.id;
    return tab;
  }

  async function waitLoaded(id) {
    for (let i = 0; i < 40; i++) {
      const tab = await chrome.tabs.get(id);
      if (tab.status === 'complete') return;
      await pause(500);
    }
    throw new Error('页面加载超过 20 秒。请打开原页面检查，再返回重试。');
  }

  async function extract(tabId, mode) {
    await chrome.scripting.executeScript({target: {tabId}, files: ['lib/reader-core.js', 'content/extract.js']});
    const [{result: value}] = await chrome.scripting.executeScript({
      target: {tabId},
      func: (m, options) => globalThis.extractZhihu(m, options),
      args: [mode, {stripAds: settings.readerStripAds}]
    });
    return value;
  }

  async function read(mode = 'read') {
    if (busy) return;
    busy = true;
    controls();
    try {
      const url = Reader.normalizeUrl($('url').value);
      if (result && Reader.normalizeUrl(result.url) !== url) {
        result = null;
        showBlocked = false;
        render();
      }
      message(mode === 'more' ? '正在原页面向下滚动 3 屏并读取，请稍候…' : '正在打开知乎页面并读取…', 'busy');
      const tab = await source(url);
      await waitLoaded(tab.id);
      let next = await extract(tab.id, mode);
      if (!next.answers.length && mode === 'read') {
        await pause(1500);
        next = await extract(tab.id, 'read');
      }
      if (Reader.normalizeUrl(next.url) !== url) throw new Error('原页面跳转到了不同地址，请确认网址后重试。');
      if (next.error) {
        message(next.error + (result?.answers.length ? '\n之前读取的内容仍保留，下方不是本次读取结果。' : ''), 'error');
        return;
      }
      const before = result?.answers.length || 0;
      result = Reader.mergeResults(result, next);
      render();
      const added = result.answers.length - before;
      const scope = result.targetId ? '已按回答编号匹配。' : mode === 'more' ? `本次新增 ${added} 篇，可继续加载。` : '只包含页面上已加载的回答，可继续加载。';
      message(`已读取 ${result.answers.length} 篇回答。${scope}\n完整性未核实；图片链接保留在 Markdown 导出中。`, 'success');
    } catch (error) {
      message(`读取失败：${error.message}${result?.answers.length ? '\n之前读取的内容仍保留。' : ''}`, 'error');
    } finally {
      busy = false;
      controls();
    }
  }

  // ---- 渲染 ----

  function isBlocked(answer) {
    return Boolean(matchAuthor({name: answer.author, token: answer.authorToken}));
  }

  function blockedAnswers() {
    return result ? result.answers.filter(isBlocked) : [];
  }

  function visibleAnswers() {
    if (!result) return [];
    if (!settings.readerHideBlocked || showBlocked) return result.answers;
    return result.answers.filter(answer => !isBlocked(answer));
  }

  function excludedCount() {
    return result ? result.answers.length - visibleAnswers().length : 0;
  }

  function answerCard(answer, index) {
    const blocked = isBlocked(answer);
    const article = el('article', `card answer${blocked ? ' blocked' : ''}`);
    article.id = `answer-${index + 1}`;

    const head = el('header', 'answer-head');
    const who = el('div', 'answer-who');
    const heading = el('h3');
    heading.append(el('span', 'index', `${index + 1}.`), el('span', '', answer.author));
    if (blocked) heading.append(el('span', 'chip user', '屏蔽作者'));
    const meta = [Reader.answerMeta(answer), `${Reader.countChars(answer.text).toLocaleString('zh-CN')} 字`].filter(Boolean).join(' · ');
    who.append(heading, el('p', 'meta', meta));

    const actions = el('div', 'answer-actions');
    const copy = el('button', 'btn btn-ghost btn-sm copy-one', '复制');
    copy.type = 'button';
    copy.addEventListener('click', () => copyText(Reader.answerText(answer), `已复制 ${answer.author} 的回答`));
    const link = el('a', 'btn btn-ghost btn-sm', '原回答');
    link.href = answer.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    actions.append(copy, link);

    head.append(el('span', 'avatar', Array.from(answer.author)[0] || '?'), who, actions);
    article.append(head);
    if (answer.warning) article.append(el('p', 'chip warn notice', answer.warning));
    article.append(el('pre', 'body', answer.text));
    return article;
  }

  function renderOutline(answers) {
    outlineObserver?.disconnect();
    $('outline-count').textContent = String(answers.length);
    const links = answers.map((answer, index) => {
      const item = el('li');
      const link = el('a');
      link.href = `#answer-${index + 1}`;
      link.append(el('span', 'name', `${index + 1}. ${answer.author}`), el('small', '', `${Reader.countChars(answer.text).toLocaleString('zh-CN')} 字${answer.warning ? ' · 可能不完整' : ''}`));
      item.append(link);
      return item;
    });
    $('outline-list').replaceChildren(...links);
    if (!('IntersectionObserver' in globalThis)) return;
    outlineObserver = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        for (const link of $('outline-list').querySelectorAll('a')) link.classList.toggle('active', link.hash === `#${entry.target.id}`);
      }
    }, {rootMargin: '-130px 0px -65% 0px'});
    document.querySelectorAll('#answers .answer').forEach(card => outlineObserver.observe(card));
  }

  function render() {
    const has = Boolean(result);
    document.body.classList.toggle('has-result', has);
    $('workspace').hidden = !has;
    if (!has) {
      document.title = '回答阅读器 · 知乎助手';
      controls();
      return;
    }
    const answers = visibleAnswers();
    const blocked = blockedAnswers().length;
    const excluded = excludedCount();
    document.title = `${result.title} · 知乎助手`;
    $('title').textContent = result.title;
    $('summary').textContent = [
      result.targetId ? '指定回答' : '问题页已加载回答',
      `${answers.length} 篇`,
      excluded ? `已隐藏 ${excluded} 篇屏蔽作者的回答` : '',
      new Date(result.capturedAt).toLocaleString('zh-CN')
    ].filter(Boolean).join(' · ');

    const cards = answers.map(answerCard);
    if (excluded) {
      const note = el('div', 'hidden-note');
      note.append(el('span', '', `已隐藏 ${excluded} 篇来自屏蔽作者的回答，复制和导出也会跳过它们。`));
      const show = el('button', 'link-button', '显示');
      show.type = 'button';
      show.addEventListener('click', () => { showBlocked = true; render(); });
      note.append(show);
      cards.push(note);
    }
    if (!cards.length) {
      cards.push(el('div', 'empty', '没有可显示的回答。'));
    }
    $('answers').replaceChildren(...cards);

    const toggle = $('toggle-blocked');
    toggle.hidden = !settings.readerHideBlocked || !blocked;
    toggle.textContent = showBlocked ? `隐藏屏蔽作者（${blocked}）` : `显示屏蔽作者（${blocked}）`;
    renderOutline(answers);
    controls();
  }

  // ---- 复制与导出 ----

  async function copyText(text, success) {
    try {
      await navigator.clipboard.writeText(text);
      toast(success);
    } catch {
      toast('复制失败，请选中正文手动复制', true);
    }
  }

  function exportResult() {
    return {...result, answers: visibleAnswers()};
  }

  function exportMarkdown() {
    const url = URL.createObjectURL(new Blob([Reader.output(exportResult(), true, {excluded: excludedCount()})], {type: 'text/markdown;charset=utf-8'}));
    const link = el('a');
    link.href = url;
    link.download = Reader.filename(result.title);
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast('Markdown 已交给浏览器下载');
  }

  // ---- 启动 ----

  $('form').addEventListener('submit', event => { event.preventDefault(); read(); });
  $('more').addEventListener('click', () => read('more'));
  $('source').addEventListener('click', async () => {
    try {
      const tab = await source(Reader.normalizeUrl($('url').value));
      await chrome.tabs.update(tab.id, {active: true});
    } catch (error) {
      message(error.message, 'error');
    }
  });
  $('copy').addEventListener('click', () => copyText(Reader.output(exportResult(), false, {excluded: excludedCount()}), '正文已复制，可以粘贴到聊天或笔记中'));
  $('export').addEventListener('click', exportMarkdown);
  $('toggle-blocked').addEventListener('click', () => { showBlocked = !showBlocked; render(); });
  $('theme-toggle').addEventListener('click', () => saveSetting('theme', NEXT_THEME[settings.theme] || 'light'));
  for (const button of document.querySelectorAll('[data-font-option]')) {
    button.addEventListener('click', () => saveSetting('readerFontSize', button.dataset.fontOption));
  }

  chrome.storage.onChanged.addListener(async (changes, areaName) => {
    if (!Core.isSettingsChange(changes, areaName)) return;
    applySettings(await Core.loadSettings(chrome.storage));
    render();
  });

  $('url').value = params.get('url') || '';
  $('version').textContent = `v${chrome.runtime.getManifest().version}`;

  Core.loadSettings(chrome.storage)
    .catch(() => Core.parseSettings())
    .then(loaded => {
      applySettings(loaded);
      render();
      if (params.get('url')) read();
    });
})();

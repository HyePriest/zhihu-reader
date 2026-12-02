// 注入测试页面的 chrome.* 扩展 API 模拟。可在此脚本之前设置 window.__mockConfig = {storage: {sync, local}}。
(() => {
  const config = window.__mockConfig || {};
  const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  const storageListeners = [];
  const messageListeners = [];
  const sent = [];

  function area(name) {
    const data = clone(config.storage?.[name]) || {};
    return {
      _data: data,
      get(defaults, callback) {
        const result = {};
        if (defaults == null) Object.assign(result, clone(data));
        else if (typeof defaults === 'string') { if (defaults in data) result[defaults] = clone(data[defaults]); }
        else if (Array.isArray(defaults)) defaults.forEach(key => { if (key in data) result[key] = clone(data[key]); });
        else for (const key of Object.keys(defaults)) result[key] = key in data ? clone(data[key]) : clone(defaults[key]);
        if (callback) setTimeout(() => callback(result));
        return Promise.resolve(result);
      },
      set(values, callback) {
        const changes = {};
        for (const [key, value] of Object.entries(values)) {
          changes[key] = {oldValue: clone(data[key]), newValue: clone(value)};
          data[key] = clone(value);
        }
        setTimeout(() => storageListeners.forEach(listener => listener(changes, name)));
        if (callback) setTimeout(callback);
        return Promise.resolve();
      }
    };
  }

  window.chrome = {
    storage: {
      sync: area('sync'),
      local: area('local'),
      onChanged: {addListener: listener => storageListeners.push(listener)}
    },
    runtime: {
      lastError: undefined,
      getManifest: () => ({version: '2.0.0'}),
      getURL: path => `https://ext.test/${path}`,
      sendMessage(message, callback) { sent.push(message); if (callback) setTimeout(callback); return Promise.resolve(); },
      onMessage: {addListener: listener => messageListeners.push(listener)},
      openOptionsPage() { window.__openedOptions = true; }
    },
    tabs: {
      created: [],
      async getCurrent() { return undefined; },
      async query() { return window.__activeTab ? [window.__activeTab] : []; },
      async create(info) { window.chrome.tabs.created.push(info); return {id: 99, status: 'complete', ...info}; },
      async get(id) { return {id, status: 'complete', url: window.__activeTab?.url || ''}; },
      async update(id) { return {id}; },
      sendMessage(_id, message, callback) {
        const handler = window.__tabMessageHandler;
        setTimeout(() => callback(handler ? handler(message) : undefined));
      }
    },
    scripting: {async executeScript() { return [{result: null}]; }},
    commands: {async getAll() { return [{name: 'open-reader', shortcut: 'Alt+Shift+R'}]; }}
  };

  window.__chrome = {
    sent,
    storage: () => ({sync: window.chrome.storage.sync._data, local: window.chrome.storage.local._data}),
    // 模拟弹窗等扩展页面向内容脚本发送消息，返回 sendResponse 的值。
    dispatch(message) {
      return new Promise(resolve => {
        let async = false;
        for (const listener of messageListeners) async = listener(message, {tab: {id: 1}}, resolve) === true || async;
        if (!async) setTimeout(() => resolve(undefined), 50);
      });
    },
    // 模拟内容脚本发给弹窗的广播。
    broadcast(message, tabId = 1) { messageListeners.forEach(listener => listener(message, {tab: {id: tabId}}, () => {})); }
  };
})();

// 快捷键入口：在阅读器中读取当前知乎问题或回答页。
importScripts('lib/reader-core.js');

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'open-reader') return;
  chrome.tabs.create({url: globalThis.ZhihuReader.readerPageUrl(chrome.runtime.getURL('pages/reader.html'), tab)});
});

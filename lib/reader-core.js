// 阅读器的纯函数：网址校验、结果合并、导出与文件名。页面提取脚本也会注入这一份文件。
(function(root) {
  'use strict';

  function normalizeUrl(value) {
    let url;
    try { url = new URL(String(value).trim()); } catch { throw new Error('请输入有效的知乎问题或回答网址。'); }
    if (url.protocol !== 'https:' || url.hostname !== 'www.zhihu.com' || url.port || url.username || url.password ||
        !/^\/question\/\d+(?:\/answer\/\d+)?\/?$/.test(url.pathname)) {
      throw new Error('请输入 https://www.zhihu.com/question/数字 或其 /answer/数字 链接。');
    }
    return url.origin + url.pathname.replace(/\/$/, '');
  }

  function answerKey(answer) {
    return answer.id || answer.url + answer.author;
  }

  /**
   * 同一回答读到两次时选哪一份：成功展开的优先于仍折叠的；同等状态下保留更长的正文。
   * 这样虚拟列表回收或重新折叠的卡片不会覆盖此前读到的完整内容。
   */
  function preferAnswer(saved, next) {
    if (!saved) return next;
    if (saved.warning && !next.warning) return next;
    if (Boolean(saved.warning) === Boolean(next.warning) && next.text.length >= saved.text.length) return next;
    return saved;
  }

  function mergeResults(previous, next) {
    if (!previous || normalizeUrl(previous.url) !== normalizeUrl(next.url)) return next;
    const answers = new Map();
    for (const answer of [...previous.answers, ...next.answers]) {
      const key = answerKey(answer);
      answers.set(key, preferAnswer(answers.get(key), answer));
    }
    return {...next, answers: [...answers.values()]};
  }

  function escapeMarkdown(value) {
    return String(value).replace(/([\\`*_{}\[\]<>#+.!|~\-])/g, '\\$1');
  }

  function countChars(text) {
    return String(text || '').replace(/\s+/g, '').length;
  }

  function formatDate(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const pad = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  function answerMeta(answer) {
    return [
      Number.isFinite(answer.upvotes) && answer.upvotes >= 0 ? `赞同 ${answer.upvotes}` : '',
      formatDate(answer.createdAt) ? `发布于 ${formatDate(answer.createdAt)}` : ''
    ].filter(Boolean).join(' · ');
  }

  /**
   * 生成复制或导出的全文。options.excluded 为被排除的回答数（例如屏蔽作者），会写进范围说明。
   */
  function output(result, markdown, options = {}) {
    const label = value => markdown ? escapeMarkdown(String(value).replace(/[\r\n]+/g, ' ')) : value;
    const scope = (result.targetId ? '指定回答' : '已加载回答，非全部回答') +
      (options.excluded ? `；已排除 ${options.excluded} 篇屏蔽作者的回答` : '');
    return `# ${label(result.title)}\n\n来源：${result.url}\n读取时间：${result.capturedAt}\n范围：${scope}；完整性未核实\n\n` +
      result.answers.map((answer, i) => {
        const meta = answerMeta(answer);
        return `## ${i + 1}. ${label(answer.author)}\n\n原回答：${answer.url}${meta ? '\n' + meta : ''}\n\n` +
          `${answer.warning ? '提示：' + label(answer.warning) + '\n\n' : ''}${markdown ? answer.markdown : answer.text}`;
      }).join('\n\n---\n\n');
  }

  /** 单篇回答的纯文本，用于“复制本篇”。 */
  function answerText(answer) {
    const meta = answerMeta(answer);
    return `${answer.author}\n原回答：${answer.url}${meta ? '\n' + meta : ''}\n\n${answer.text}`;
  }

  function filename(title) {
    const name = String(title || '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim()
      .replace(/[. ]+$/g, '').slice(0, 80).replace(/[. ]+$/g, '') || '知乎回答';
    return (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) ? '_' + name : name) + '.md';
  }

  /**
   * 阅读页地址：目标是问题或回答页时附带网址（以及已打开的标签编号），阅读页打开后会自动读取。
   * target 可以是标签对象 {id, url}，也可以只有 {url}。
   */
  function readerPageUrl(base, target) {
    const url = new URL(base);
    let readable = false;
    try { normalizeUrl(target?.url || ''); readable = true; } catch {}
    if (readable) {
      if (Number.isInteger(target.id) && target.id >= 0) url.searchParams.set('tab', target.id);
      url.searchParams.set('url', target.url);
    }
    return url.href;
  }

  root.ZhihuReader = Object.freeze({normalizeUrl, answerKey, preferAnswer, mergeResults, escapeMarkdown, countChars, formatDate, answerMeta, output, answerText, filename, readerPageUrl});
  if (typeof module !== 'undefined') module.exports = root.ZhihuReader;
})(globalThis);

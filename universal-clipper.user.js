// ==UserScript==
// @name         万能剪藏 · Universal Clipper
// @namespace    https://github.com/BErrybearl/UniversalClipper
// @version      1.5.0
// @description  通用网页剪藏：一键把文章、社区帖、文档、论坛内容转为本地 Markdown（含完整元数据与图片本地化）。内置站点适配器，可扩展。
// @author       BErrybearl
// @match        *://*/*
// @exclude      *://localhost/*
// @exclude      *://127.0.0.1/*
// @exclude      *://*.google.com/search*
// @exclude      *://*.bing.com/search*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      *
// @noframes
// @run-at       document-idle
// ==/UserScript==

/* ================================================================== *
 *  万能剪藏 · Universal Clipper
 *  四层结构：Kernel（通用能力）→ Adapters（站点配置）→ Output（Markdown/HTML）
 *  → UI（面板/设置/快捷键）。适配器以声明为主：content 正文选择器、
 *  meta 元数据、scroll 滚动策略，可选 source() 提供站点专属数据源。
 *  未命中适配器时走内核启发式兜底。
 * ================================================================== */

(function () { 'use strict';

  const NS = 'univ_clipper_';

  /* ============================ 配置 ============================ */

  const DEFAULTS = { outputFormat: 'md',        // md | html | both
    imageMode: 'local',        // local | base64 | link
    maxImageKB: 1200,          // 单图超过则保留链接而非内联
    imageConcurrency: 4, localizeTimeout: 20000, frontmatter: true, addSourceBlock: true, includeTags: true, collectInteractions: true, // 记录点赞/评论/转发数
    dedupe: true,              // 同 URL 已剪过则提示
    autoScroll: true, scrollMaxSteps: 60, scrollStableCount: 3, scrollDelay: 650,
    // 接口翻页仅对提供 async source 的适配器生效（如雪球时间线/专栏）
    apiPaging: false,          // 默认关闭，避免额外请求
    apiMaxPages: 3, apiMaxItems: 100, apiDelay: 1200, floatingBtn: true, floatingPosition: null,    // 归一化位置，跨页面保存并适应窗口尺寸
    shortcut: 'Alt+Shift+S', debug: false
  };

  const cfg = Object.assign({}, DEFAULTS, GM_getValue(NS + 'cfg', {}));
  const saveCfg = () => GM_setValue(NS + 'cfg', cfg);
  const state = { busy: false, abort: false, lastClip: null };
  const history = GM_getValue(NS + 'history', {}) || {}; // url -> {at, title, n}
  const saveHistory = () => GM_setValue(NS + 'history', history);
  const HISTORY_LIMIT = 300;
  // 历史只保留最近 300 条，避免无限增长
  function trimHistory() { const keys = Object.keys(history);
    if (keys.length <= HISTORY_LIMIT) return;
    keys.sort((a, b) => (history[a]?.at || 0) - (history[b]?.at || 0))
      .slice(0, keys.length - HISTORY_LIMIT).forEach(k => delete history[k]);
  }

  /* ============================ 工具 ============================ */

  const log = (...a) => { if (cfg.debug) console.log('[万能剪藏]', ...a); };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const nowSec = () => Date.now() / 1000;
  const finiteNum = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };

  function escFilename(s) { let out = String(s || '')
      .replace(/[\\/:*?"<>|#%]/g, '-')
      .replace(/[\u0000-\u001f]/g, '')
      .replace(/\s+/g, ' ')
      .replace(/^[\s.\-]+|[\s.\-]+$/g, '');
    // 按 Unicode 码点截断，避免劈开 emoji 代理对
    out = Array.from(out).slice(0, 100).join('') || 'untitled';
    // Windows 保留设备名加下划线，避免无法创建文件
    return /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(out) ? '_' + out : out;
  }

  function fmtDate(ts, withTime) { const value = Number(ts);
    const d = ts == null ? new Date() : new Date(Math.abs(value) >= 1e12 ? value : value * 1000);
    const p = n => String(n).padStart(2, '0');
    const date = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
    return withTime ? date + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) : date;
  }

  function absUrl(u) { if (!u) return '';
    try { return new URL(u, location.href).href; } catch (e) { return u; }
  }

  // 图片地址里的空格、括号、尖括号、引号和换行会破坏 ![alt](url) 语法
  function imageSrc(url) { return String(url || '')
      .replace(/[\r\n\t]+/g, '')
      .replace(/ /g, '%20')
      .replace(/\(/g, '%28').replace(/\)/g, '%29')
      .replace(/</g, '%3C').replace(/>/g, '%3E')
      .replace(/"/g, '%22').replace(/'/g, '%27');
  }

  function responsiveImages(img) { const sets = [img.getAttribute('srcset'), img.getAttribute('data-srcset')];
    const picture = img.closest('picture');
    if (picture) picture.querySelectorAll('source').forEach(s => sets.push(s.getAttribute('srcset')));
    return sets.filter(Boolean).flatMap(set => set.startsWith('data:') ? [] : set.split(','))
      .map(item => item.trim().match(/^(\S+)(?:\s+(\d+(?:\.\d+)?)([wx]))?$/))
      .filter(Boolean).sort((a, b) => (Number(b[2]) || 1) - (Number(a[2]) || 1)).map(item => item[1]);
  }

  function absAllUrls(root) { if (!root) return root;
    root.querySelectorAll('img').forEach(el => { const lazy = el.getAttribute('data-original') || el.getAttribute('data-src') || el.getAttribute('data-lazy-src') || el.getAttribute('data-actualsrc');
      const responsive = responsiveImages(el); // 只取一次，供 src 兜底与候选列表复用
      const src = lazy || el.getAttribute('src') || el.currentSrc || responsive[0];
      if (src) el.setAttribute('src', absUrl(src));
      const alternatives = responsive.map(absUrl).filter(u => /^https?:/i.test(u));
      if (alternatives.length) el.setAttribute('data-uclip-image-candidates', JSON.stringify(alternatives));
      const picture = el.closest('picture');
      if (picture) picture.querySelectorAll('source').forEach(source => source.remove());
      ['srcset','data-srcset','data-src','data-original','data-lazy-src','data-actualsrc','loading']
        .forEach(a => el.removeAttribute(a));
    });
    root.querySelectorAll('a[href]').forEach(el => el.setAttribute('href', absUrl(el.getAttribute('href'))));
    return root;
  }

  function yamlStr(s) { return JSON.stringify(String(s == null ? '' : s).replace(/\r?\n/g, ' ').trim());
  }

  function pathOf(u) { try { return new URL(u, location.href).pathname; } catch { return ''; }
  }

  function hostOf(u) { try { return new URL(u || location.href).hostname.replace(/^www\./, ''); } catch (e) { return ''; }
  }

  /* ================================================================== *
   *  内核 1：自动滚动加载
   * ================================================================== */

  async function autoScroll(adapter) { if (!cfg.autoScroll) return { limited: false };
    const scrollCfg = adapter && adapter.scroll;
    const candidate = scrollCfg && scrollCfg.container && document.querySelector(scrollCfg.container);
    const scrollable = candidate && candidate.scrollHeight > candidate.clientHeight + 4 && /auto|scroll|overlay/.test(window.getComputedStyle(candidate).overflowY);
    const target = scrollable ? candidate : document.scrollingElement || document.documentElement;
    if (!target) return { limited: false };
    const more = scrollCfg && scrollCfg.moreSelector;
    // 短页没有可滚动内容时直接跳过，不必空等
    if (!(more && document.querySelector(more)) && target.scrollHeight <= target.clientHeight + 4) { return { limited: false };
    }
    const isWindow = target === document.scrollingElement || target === document.documentElement;
    let stable = 0;
    for (let i = 1; i <= cfg.scrollMaxSteps && !state.abort; i++) { const before = target.scrollHeight;
      if (isWindow) window.scrollBy(0, Math.round(window.innerHeight * 0.9));
      else target.scrollTop += Math.round(target.clientHeight * 0.9);
      await sleep(cfg.scrollDelay);
      const btn = more && document.querySelector(more);
      if (btn && !btn.disabled) { btn.click(); await sleep(cfg.scrollDelay); }
      const after = target.scrollHeight;
      const viewport = isWindow ? window.innerHeight : target.clientHeight;
      const pos = isWindow ? window.scrollY : target.scrollTop;
      stable = pos + viewport >= after - 4 && after === before ? stable + 1 : 0;
      ui.status('滚动加载中… 第 ' + i + ' 步，底部连续 ' + stable + ' 次无新增');
      if (stable >= cfg.scrollStableCount) return { limited: false };
    }
    return { limited: true };
  }

  /* ================= 内核 2：正文提取（五级降级链） ================= */

  // 命中选择器即整体排除的噪音容器
  const NEGATIVE = [ 'nav', 'aside', '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]', '.comment', '.comments', '.comment-list', '.comment-section', '.comment-area', '.comment-thread', '.comments-area', '.reply-list', '.replies', '.CommentList', '.Comments-container', '.ReplyList', '#comments', '#comment', '#comment-list', '#disqus_thread', '[data-testid="comment"]', '[data-testid="comment-list"]', '.sidebar', '.advertisement', '.ad', '.ads', '.recommend', '.recommendations', '.related', '.related-posts', '.recommended-posts', '.toolbar', '.breadcrumb', '.nav', '.navbar', '.site-header', '.site-footer', '.share', '.social', '#uclip-panel', '#uclip-fab'
  ];
  const NOISE_SELECTOR = NEGATIVE.join(', ');
  // Class/id 提示只识别明确的 UI 容器，避免误删代码注释等正常内容
  const NOISE_HINT_RE = /^(?:comments?|replies|reply|recommend(?:ations|ed)?|related|sidebar|advertisement)(?:[-_]|list|section|area|thread|container|box|item|s$|$)/i;
  const HIDDEN_SELECTOR = '[hidden], [aria-hidden="true"], [style*="display: none"], [style*="display:none"]';
  const KILL_SELECTOR = ['script','style','noscript','iframe','object','embed','svg','canvas','video','audio', 'form','button','input','select','textarea','[hidden]','[aria-hidden="true"]','.hidden','.sr-only','.visually-hidden'].join(', ');
  const SAFE_ATTR_RE = /^on/i;
  const URL_ATTR_RE = /^(?:href|src|xlink:href|action|formaction)$/i;
  const SCRIPT_URL_RE = /^\s*(?:javascript|vbscript):/i;

  function isNoiseElement(el) { if (!el || !el.closest) return false;
    try { if (el.closest(NOISE_SELECTOR)) return true; } catch (e) { /* 选择器异常时退回逐级判断 */ }
    for (let cur = el; cur; cur = cur.parentElement) { if (cur.id && NOISE_HINT_RE.test(cur.id)) return true;
      for (const cls of cur.classList) if (NOISE_HINT_RE.test(cls)) return true;
    }
    return false;
  }

  function removeNoise(root, adapter) {
    // kill + NEGATIVE + adapter.exclude 合成一次逗号选择器遍历
    const extra = (adapter && adapter.exclude) || [];
    const combined = extra.length ? KILL_SELECTOR + ', ' + NOISE_SELECTOR + ', ' + extra.join(', ')
      : KILL_SELECTOR + ', ' + NOISE_SELECTOR;
    try { root.querySelectorAll(combined).forEach(el => el.remove());
    } catch (e) { log('invalid noise selector, fallback', e.message);
      for (const sel of [KILL_SELECTOR, NOISE_SELECTOR, ...extra]) { try { root.querySelectorAll(sel).forEach(el => el.remove()); } catch (err) { log('invalid noise selector', sel); }
      }
    }
    root.querySelectorAll('[class],[id]').forEach(el => { let hit = Boolean(el.id && NOISE_HINT_RE.test(el.id));
      if (!hit) for (const cls of el.classList) if (NOISE_HINT_RE.test(cls)) { hit = true; break; }
      if (hit) el.remove();
    });
    // 去掉事件属性、srcdoc 与 javascript: 链接
    root.querySelectorAll('*').forEach(el => { for (let i = el.attributes.length - 1; i >= 0; i--) { const attr = el.attributes[i];
        if (SAFE_ATTR_RE.test(attr.name) || attr.name === 'srcdoc' || (URL_ATTR_RE.test(attr.name) && SCRIPT_URL_RE.test(attr.value))) el.removeAttribute(attr.name);
      }
    });
  }

  function cleanContent(el, adapter) { const clean = el.cloneNode(true);
    if (adapter?.name === '微信公众号') {
      // 公众号音频无法离线保存，转为带原链接的文字说明
      clean.querySelectorAll('mpvoice, qqmusic, wx-audio, audio, [data-voiceid]').forEach(audio => { const note = document.createElement('p');
        const label = audio.getAttribute('name') || audio.getAttribute('data-name') || audio.getAttribute('title') || audio.textContent.trim() || '正文音频';
        const byline = audio.getAttribute('singer') || audio.getAttribute('author');
        const url = absUrl(audio.getAttribute('src') || audio.getAttribute('data-src') || audio.querySelector('source[src]')?.getAttribute('src'));
        note.textContent = '音频：' + label + (byline ? ' · ' + byline : '');
        if (/^https?:/i.test(url)) { const link = document.createElement('a'); link.href = url; link.textContent = '播放原音频';
          note.append(' · ', link);
        } else note.append('（请在原文播放）');
        audio.replaceWith(note);
      });
    }
    removeNoise(clean, adapter);
    absAllUrls(clean);
    return clean;
  }

  // 统一用 textContent，避免 innerText 触发强制重排
  function textLen(el) { return (el.textContent || '').trim().length; }

  /** 链接密度：正文链接占比低，导航/列表页链接密度高 */
  function linkDensity(el) { const total = textLen(el);
    if (!total) return 1;
    let linkText = 0;
    for (const a of el.querySelectorAll('a')) linkText += (a.textContent || '').trim().length;
    return linkText / total;
  }

  /** 段落得分：p/pre/blockquote 数量与总字数加权，命中典型的正文特征 */
  function paragraphScore(el) { const t = textLen(el);
    let s = el.querySelectorAll('p').length * 12 + el.querySelectorAll('pre').length * 8 + el.querySelectorAll('h1,h2,h3,h4').length * 4 + Math.min(t / 100, 40);
    s -= linkDensity(el) * 30;   // 链接密度惩罚
    if (t < 120) s -= 60;        // 太短不像正文
    return s;
  }

  /**
   * 提取正文。降级链：适配器 source → 适配器选择器 → JSON-LD → 语义选择器 → 启发式。
   * 适配器 source 可同步或异步返回 {items:[...]}。
   */
  async function extractContent(adapter, mode = 'auto', scene = pageScene()) { if (mode === 'page') return { el: cleanContent(document.body, adapter), via: 'manual:page', confidence: 0.2, warnings: ['已按你的选择提取整页，请核对范围。'] };
    const selection = window.getSelection && window.getSelection();
    if (mode === 'auto' && selection && selection.rangeCount && selection.toString().trim().length >= 20 && !isNoiseElement(selection.anchorNode && selection.anchorNode.parentElement)) { const holder = document.createElement('div');
      holder.appendChild(selection.getRangeAt(0).cloneContents());
      const clean = cleanContent(holder, adapter);
      if (textLen(clean) >= 20) return { el: clean, via: 'selection', confidence: 1, warnings: [] };
    }
    if (mode && typeof mode === 'object') { const choices = mode.type === 'thread' ? scene.thread : scene.candidates;
      const chosen = choices?.filter(entry => mode.entries.some(item => item.id === entry.id && item.node === entry.node && entry.node.isConnected)) || [];
      if (!chosen.length || chosen.length !== mode.entries.length) return null;
      if (mode.type === 'thread') return { entries: chosen, via: 'thread', confidence: 0.95, warnings: ['串文只包含已选中的同作者可见帖子，请核对是否有未加载的后续。'] };
      return detailResult(chosen[0], adapter, 'candidate');
    }
    if (scene.collection && mode === 'auto') return null;
    const useSource = mode === 'collection' || scene.postId || adapter?.name !== '雪球';
    if (useSource && typeof adapter?.source === 'function') { try { const custom = await adapter.source(adapter);
        if (custom && Array.isArray(custom.items) && custom.items.length) { return { items: custom.items, via: 'source:' + (adapter.name || 'custom'), confidence: 1, warnings: custom.warnings || [], coverage: custom.coverage || 'source' };
        }
      } catch (e) { log('adapter source failed:', e); }
    }
    if (mode === 'collection') return null;
    if (scene.detail) { if (!scene.node) return null;
      return detailResult(scene, adapter, 'detail');
    }
    if (scene.strict) return null;

    // 先在原 DOM 上粗排（字数 + 链接密度），只清理头部候选，避免重复清理与强制重排
    const bestFrom = (sel, min) => { let nodes;
      try { nodes = document.querySelectorAll(sel); } catch (e) { return null; }
      const ranked = [];
      for (const el of nodes) { if (isNoiseElement(el)) continue;
        const text = el.textContent || '';
        if (text.trim().length < min) continue;
        let linkChars = 0;
        for (const a of el.querySelectorAll('a')) linkChars += (a.textContent || '').length;
        ranked.push({ el, len: text.length, density: linkChars / (text.length || 1) });
        if (ranked.length >= 100) break;
      }
      if (!ranked.length) return null;
      ranked.sort((a, b) => (a.density - b.density) || (b.len - a.len));
      let best = null, bestScore = -Infinity;
      for (const cand of ranked.slice(0, 6)) { const clean = cleanContent(cand.el, adapter);
        if (textLen(clean) < min) continue;
        const score = paragraphScore(clean);
        if (score > bestScore) { best = clean; bestScore = score; }
      }
      if (!best) return null;
      return { el: best, warnings: ranked.length > 1 ? ['页面有多个正文候选，已选择得分最高的一处；可选中文字后重新剪藏。'] : [] };
    };

    if (adapter && adapter.content) { for (const sel of [].concat(adapter.content)) { const best = bestFrom(sel, 80);
        if (best) return Object.assign(best, { via: 'adapter:' + sel, confidence: 0.95 });
      }
    }
    const ld = extractFromJsonLd();
    if (ld) return ld;
    const semantic = ['.article-content','.post-content','.entry-content','.rich_media_content', '#article','.markdown-body','.article-body','.post-body','article','main','[role="main"]'];
    for (const sel of semantic) { const best = bestFrom(sel, 200);
      if (best && linkDensity(best.el) < 0.5) return Object.assign(best, { via: 'semantic:' + sel, confidence: 0.8 });
    }
    const body = document.body && cleanContent(document.body, adapter);
    if (!body) return null;
    const cands = [...body.querySelectorAll('div,section,td,article,main')]
      .filter(el => textLen(el) > 200 && el.children.length < 200);
    let best = null, bestScore = 0;
    for (const el of cands) { const score = paragraphScore(el);
      if (score > bestScore) { best = el; bestScore = score; }
    }
    if (best && bestScore > 30) return { el: best, via: 'heuristic', confidence: Math.min(bestScore / 100, 0.7), warnings: ['正文由通用规则识别，请核对范围。'] };
    return null;
  }

  /** 从 JSON-LD 提取文章正文（很多新闻站直接给 articleBody） */
  function extractFromJsonLd() { const articles = [];
    const visit = obj => { if (Array.isArray(obj)) return obj.forEach(visit);
      if (!obj || typeof obj !== 'object') return;
      if (obj['@graph']) visit(obj['@graph']);
      const types = [].concat(obj['@type'] || []);
      if (types.some(t => ['Article','NewsArticle','BlogPosting','TechArticle'].includes(t)) && typeof obj.articleBody === 'string' && obj.articleBody.trim().length > 200) articles.push(obj);
    };
    document.querySelectorAll('script[type="application/ld+json"]').forEach(el => { try { visit(JSON.parse(el.textContent)); } catch (e) {}
    });
    if (!articles.length) return null;
    const title = firstText(document, ['meta[property="og:title"]','h1']) || document.title;
    const score = a => (a.headline && title.includes(a.headline) ? 1e7 : 0) + a.articleBody.length;
    articles.sort((a, b) => score(b) - score(a));
    const a = articles[0], holder = document.createElement('div');
    holder.textContent = a.articleBody;
    return { el: holder, rawMarkdown: a.articleBody, via: 'json-ld', confidence: 0.9, warnings: [], meta: { title: a.headline, author: typeof a.author === 'string' ? a.author : (a.author && (a.author.name || a.author[0]?.name)), datePublished: a.datePublished, dateModified: a.dateModified } };
  }

  /* ================= 内核 3：HTML → Markdown ================= */

  const BLOCKISH = new Set(['P','DIV','SECTION','ARTICLE','BLOCKQUOTE','UL','OL', 'LI','TABLE','TR','PRE','H1','H2','H3','H4','H5','H6','HR','FIGURE','FIGCAPTION']);

  function escapeMd(s) { return String(s)
      .replace(/([\\`*_[\]<>])/g, '\\$1')
      // 行首标记转义：以真正的新行开头为界（(?:^|\n)），
      // 不能用 /m + $ 锚点 —— 传入的常是单个文本节点片段，
      // 用 $ 会在片段末尾产生意外换行，把内联元素拆成多行。
      .replace(/(^|\n)(#{1,6})([ \t])/g, '$1\\$2$3')
      .replace(/(^|\n)(\d+)\./g, '$1$2\\.')
      .replace(/(^|\n)([-*+])([ \t])/g, '$1\\$2$3');
  }

  // 行内标签 → 包裹符；null 表示只保留内容
  const INLINE_WRAP = { STRONG:'**', B:'**', EM:'*', I:'*', DEL:'~~', S:'~~', STRIKE:'~~', INS:null };
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
  const MAX_WALK_DEPTH = 120;

  function html2md(htmlOrNode) { let root = htmlOrNode;
    if (typeof htmlOrNode === 'string') { const tpl = document.createElement('template');
      tpl.innerHTML = htmlOrNode;
      root = tpl.content;
    }
    const out = [];
    walk(root, out);
    // 必须用 join('')：out 里混合「行内片段」与「块级分隔符」，
    // 行内片段首尾相连，换行只由块级元素显式 push。
    return tidy(out.join(''));
  }

  function walk(node, out) { walkDeep(node, out, 0); }

  function walkDeep(node, out, depth) {
    // 防御异常深的嵌套（评论树/深层布局）导致栈溢出
    if (depth > MAX_WALK_DEPTH) { out.push(escapeMd((node.textContent || '').replace(/\s+/g, ' '))); return;
    }
    for (const c of node.childNodes) { if (c.nodeType === Node.TEXT_NODE) { out.push(escapeMd(c.nodeValue.replace(/\s+/g, ' '))); continue; }
      if (c.nodeType !== Node.ELEMENT_NODE) continue;
      const tag = c.tagName.toUpperCase();
      if (SKIP_TAGS.has(tag)) continue;
      const wrap = INLINE_WRAP[tag];
      if (wrap !== undefined) { const inner = []; walkDeep(c, inner, depth + 1);
        if (wrap === null) out.push(inner.join(''));
        else { const t = inner.join('').trim(); out.push(t ? wrap + t + wrap : ''); }
        continue;
      }
      switch (tag) { case 'BR': out.push('\n'); break;
        case 'HR': out.push('\n\n---\n\n'); break;
        case 'IMG': { const src = imageSrc(c.getAttribute('src'));
          const alt = escapeMd((c.getAttribute('alt') || '').trim());
          const title = (c.getAttribute('title') || '').trim().replace(/"/g, '\\"');
          if (src) out.push(`\n\n![${alt}](${src}${title ? ' "' + title + '"' : ''})\n\n`);
          break;
        }
        case 'A': { const inner = []; walkDeep(c, inner, depth + 1);
          const txt = inner.join('').trim(), href = absUrl(c.getAttribute('href') || '');
          if (!href || /^javascript:/i.test(href)) out.push(txt);
          else if (!txt) out.push(href);
          else out.push(`[${txt}](${href})`);
          break;
        }
        case 'CODE': { if (c.parentElement && c.parentElement.tagName.toUpperCase() === 'PRE') break;
          const inner = []; walkDeep(c, inner, depth + 1);
          const raw = inner.join('').replace(/\n/g, ' ');
          // 内容自身含反引号时用双反引号包裹，避免破坏代码段
          const fence = raw.includes('`') ? '``' : '`';
          const pad = raw.startsWith('`') || raw.endsWith('`') ? ' ' : '';
          out.push(fence + pad + raw + pad + fence);
          break;
        }
        case 'PRE': { const code = (c.textContent || '').replace(/\n+$/, '');
          const lang = ((c.querySelector('code') || {}).className || '').match(/language-([\w+#-]+)/)?.[1] || '';
          out.push(`\n\n\`\`\`${lang}\n${code}\n\`\`\`\n\n`);
          break;
        }
        case 'BLOCKQUOTE': { const inner = []; walkDeep(c, inner, depth + 1);
          out.push('\n\n' + tidy(inner.join('')).split('\n').map(l => '> ' + l).join('\n') + '\n\n');
          break;
        }
        case 'UL': case 'OL': { let n = Number(c.getAttribute('start')) || 1;
          out.push('\n\n');
          for (const li of c.children) { if (li.tagName.toUpperCase() !== 'LI') continue;
            const parts = []; walkDeep(li, parts, depth + 1);
            const lines = tidy(parts.join('')).split('\n');
            const marker = tag === 'OL' ? n + '. ' : '- ';
            out.push(marker + (lines.shift() || '') + '\n');
            for (const line of lines) out.push(line ? ' '.repeat(marker.length) + line + '\n' : '\n');
            n++;
          }
          out.push('\n');
          break;
        }
        case 'TABLE': {
          // 嵌套表格只取直接属于当前表格的行，内层表格留给它自己的 TABLE 分支
          const rows = [...c.querySelectorAll('tr')].filter(tr => tr.closest('table') === c)
            .map(tr => [...tr.children].map(td => { const o = []; walkDeep(td, o, depth + 1);
              return tidy(o.join(' ')).replace(/\|/g, '\\|');
            })).filter(r => r.length && r.some(x => x.trim()));
          if (!rows.length) break;
          const width = Math.max(...rows.map(r => r.length));
          const pad = r => { const x = r.slice(); while (x.length < width) x.push(''); return x; };
          const head = pad(rows[0]);
          out.push('\n\n| ' + head.join(' | ') + ' |\n');
          out.push('| ' + head.map(() => '---').join(' | ') + ' |\n');
          for (const r of rows.slice(1)) out.push('| ' + pad(r).join(' | ') + ' |\n');
          out.push('\n');
          break;
        }
        case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6': { const inner = []; walkDeep(c, inner, depth + 1);
          const t = tidy(inner.join(' '));
          if (t) out.push(`\n\n${'#'.repeat(Number(tag[1]))} ${t}\n\n`);
          break;
        }
        default: if (BLOCKISH.has(tag)) { out.push('\n\n'); walkDeep(c, out, depth + 1); out.push('\n\n'); }
          else walkDeep(c, out, depth + 1);
      }
    }
  }

  function tidy(s) { return String(s)
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+$/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  /* ================= 内核 4：元数据提取 ================= */

  function firstText(root, sels) { if (!root) return '';
    for (const s of sels) { let el = null;
      try { el = root.querySelector(s); } catch (e) { continue; }
      if (!el) continue;
      const v = (el.getAttribute('content') || el.getAttribute('datetime') || el.textContent || '').trim();
      if (v) return v;
    }
    return '';
  }

  function extractMeta(adapter, ldMeta, scope = document) { const m = Object.assign({}, ldMeta || {});
    const adapterMeta = adapter?.meta?.(scope);
    const og = n => firstText(document, [`meta[property="og:${n}"]`, `meta[name="og:${n}"]`]);

    m.title = (m.title || og('title') || firstText(document, ['h1']) || document.title || '').trim();
    // 单条回答使用该回答的作者与日期，其他页面优先使用页面元数据
    m.author = m.author
      || (scope !== document && adapterMeta?.author)
      || (scope === document && og('article:author'))
      || firstText(scope, [ 'meta[name="author"]', 'meta[property="article:author"]', '[rel="author"]', '.author-name', '.author', '.byline', '.post-author', '[itemprop="author"] [itemprop="name"]'
      ]);
    m.description = m.description || og('description')
      || firstText(document, ['meta[name="description"]', 'meta[property="og:description"]']);
    m.siteName = m.siteName || og('site_name') || hostOf(location.href);
    m.datePublished = m.datePublished
      || (scope !== document && adapterMeta?.datePublished)
      || firstText(document, ['meta[property="article:published_time"]', 'meta[name="publishdate"]', 'meta[itemprop="datePublished"]'])
      || firstText(scope, ['time[datetime]', 'time']);
    m.dateModified = m.dateModified || firstText(document, ['meta[property="article:modified_time"]']);
    for (const [key, value] of Object.entries(adapterMeta || {})) if (value && !m[key]) m[key] = value;
    m.url = m.url || location.href;
    m.domain = hostOf(m.url);
    return m;
  }

  function parseDate(s) { if (!s) return null;
    const t = Date.parse(s);
    if (!isNaN(t)) return t / 1000;
    // 相对时间：3小时前 / 昨天 / 2天前
    const rel = String(s).match(/(\d+)\s*(秒|分钟|小时|天|周|个月|月|年)前/);
    if (rel) { const unit = { '秒':1,'分钟':60,'小时':3600,'天':86400,'周':604800, '个月':2592000,'月':2592000,'年':31536000 }[rel[2]];
      if (unit) return nowSec() - Number(rel[1]) * unit;
    }
    if (/今天/.test(s)) return nowSec();
    if (/昨天/.test(s)) return nowSec() - 86400;
    return null;
  }

  function extractTags(meta, contentText, root) { const tags = new Set();
    if (cfg.includeTags) { (root || document).querySelectorAll('a[href*="/tag/"], a[href*="/category/"], a[href*="/labels/"], .tag, .tags a, .category a')
        .forEach(el => { const t = (el.textContent || '').trim();
          if (t && t.length <= 20 && t.length > 1) tags.add(t);
        });
    }
    const re = /#([^#\n<>]{1,30})#/g;
    let m;
    const text = contentText || '';
    while ((m = re.exec(text))) tags.add(m[1].trim());
    return [...tags].filter(Boolean).slice(0, 12);
  }

  /* ================= 内核 5：图片本地化 ================= */

  function guessExt(ct, url) { const map = { 'image/jpeg':'jpg', 'image/jpg':'jpg', 'image/png':'png', 'image/gif':'gif', 'image/webp':'webp', 'image/svg+xml':'svg', 'image/avif':'avif', 'image/tiff':'tif', 'image/x-icon':'ico', 'image/vnd.microsoft.icon':'ico', 'image/apng':'apng', 'image/bmp':'bmp', 'image/heic':'heic', 'image/jxl':'jxl' };
    const subtype = /^image\/([a-z0-9]+)$/i.exec(ct)?.[1];
    const ext = /\.(jpe?g|png|gif|webp|svg|avif)$/i.exec(url.split('?')[0])?.[1];
    return '.' + (map[ct] || subtype || ext || 'img').toLowerCase();
  }

  // 拦截内网/回环地址，避免脚本被页面诱导去读本地资源
  const PRIVATE_HOST_RE = /^(?:localhost|0\.|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|\[?::1\]?$|\[?(?:f[cd]|fe80)[0-9a-f]{2}:)/i;
  function isPrivateUrl(raw) { let u;
    try { u = new URL(raw, location.href); } catch (e) { return true; }
    if (!/^https?:$/.test(u.protocol)) return true;
    const host = u.hostname.toLowerCase();
    return !host || PRIVATE_HOST_RE.test(host) || /\.(?:local|internal|localhost|home|lan)$/.test(host);
  }

  function fetchBlob(url, timeout) { if (isPrivateUrl(url)) return Promise.reject(new Error('blocked private address'));
    return new Promise((resolve, reject) => { GM_xmlhttpRequest({ method: 'GET', url, timeout, responseType: 'blob', anonymous: false, onload: r => { const match = (r.responseHeaders || '').match(/content-type:\s*([^\r\n;]+)/i);
          const type = (match ? match[1] : r.response && r.response.type || '').trim().toLowerCase();
          if (r.status < 200 || r.status >= 300) return reject(new Error('HTTP ' + r.status));
          if (!/^image\//.test(type)) return reject(new Error('response is not an image'));
          if (!r.response || !(r.response instanceof Blob || r.response instanceof ArrayBuffer)) { return reject(new Error('response is not binary'));
          }
          const blob = r.response instanceof Blob && r.response.type === type ? r.response : new Blob([r.response], { type });
          if (!blob.size) return reject(new Error('empty image'));
          resolve({ blob, type });
        }, onerror: () => reject(new Error('network error')), ontimeout: () => reject(new Error('timeout'))
      });
    });
  }

  // CRC-32 查表（ZIP 需要），256 项预计算，比逐位循环快约 8 倍
  const CRC_TABLE = (() => { const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) { let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }

  // 同一 Blob 只读一次二进制、只算一次 CRC
  const blobMetaCache = new WeakMap();
  async function blobMeta(blob) { let meta = blobMetaCache.get(blob);
    if (!meta) { const bytes = new Uint8Array(await blob.arrayBuffer());
      meta = { bytes, crc: crc32(bytes) };
      blobMetaCache.set(blob, meta);
    }
    return meta;
  }

  const dataUrlCache = new WeakMap();
  async function blobToDataUrl(blob) { const cached = dataUrlCache.get(blob);
    if (cached) return cached;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const parts = [];
    // 分块拼接，避免 String.fromCharCode 参数过多
    for (let i = 0; i < bytes.length; i += 8192) parts.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
    const url = 'data:' + (blob.type || 'application/octet-stream') + ';base64,' + btoa(parts.join(''));
    dataUrlCache.set(blob, url);
    return url;
  }

  const MD_IMAGE_RE = /!\[(?:\\.|[^\]\\])*\]\(((?:https?:|data:image\/|blob:)[^\s)]+)(?:\s+"(?:\\.|[^"])*")?\)/gi;
  const markdownImage = () => MD_IMAGE_RE;
  const pictureNumber = index => String(index).padStart(2, '0');
  const missingMarker = index => '（图片 #' + pictureNumber(index) + ' 未保存）';

  function imageAlternatives(contentEl) { const alternatives = new Map();
    for (const img of contentEl.querySelectorAll('img[src]')) { const src = imageSrc(img.getAttribute('src'));
      const candidates = alternatives.get(src) || new Set();
      try { const u = new URL(src);
        if (u.hostname === 'pbs.twimg.com' && u.pathname.startsWith('/media/')) { u.searchParams.set('name', 'orig');
          candidates.add(u.href);
        } else if (/(?:^|\.)sinaimg\.cn$/.test(u.hostname) && /^\/(?:thumbnail|bmiddle|mw\d+|orj\d+)\//.test(u.pathname)) { u.pathname = u.pathname.replace(/^\/[^/]+\//, '/large/');
          candidates.add(u.href);
        }
        const responsive = JSON.parse(img.getAttribute('data-uclip-image-candidates') || '[]');
        if (Array.isArray(responsive)) responsive.filter(url => typeof url === 'string' && /^https?:/i.test(url))
          .forEach(url => candidates.add(url));
      } catch (e) { log('image candidates', e.message); }
      alternatives.set(src, candidates);
    }
    return alternatives;
  }

  async function getImage(url) { if (/^(?:data:image\/|blob:)/i.test(url)) { const res = await fetch(url);
      const blob = await res.blob();
      if (!blob.size || !/^image\//i.test(blob.type)) throw new Error('invalid inline image');
      return { blob, type: blob.type.split(';')[0] };
    }
    return fetchBlob(url, cfg.localizeTimeout);
  }

  async function localizeImages(markdown, meta, contentEl, hooks, previous) { const cached = previous?.cached || new Map();
    const originals = imageAlternatives(contentEl);
    const imageRe = markdownImage();
    imageRe.lastIndex = 0;
    const matches = [...markdown.matchAll(imageRe)].filter(match => originals.has(match[1]));
    const indexed = new Map();
    for (const [i, match] of matches.entries()) { if (!indexed.has(match[1])) indexed.set(match[1], []);
      indexed.get(match[1]).push(i + 1);
    }
    const assets = [], failed = [], replacements = new Map();
    const total = matches.length;
    if (cfg.imageMode === 'link') return { md: markdown, assets, failed, replacements, total, localized: 0, cached };
    const queue = [...indexed.keys()].filter(url => !cached.has(url));
    const goal = queue.length;
    let done = 0, qi = 0;
    const work = async () => {
      // 游标代替 shift，避免队列头部反复搬移
      while (qi < queue.length) {
        const src = queue[qi++];
        // 候选地址去重；只有一个地址时保留一次重试
        const unique = [...new Set([...(originals.get(src) || []), src])];
        const attempts = unique.length > 1 ? unique : [src, src];
        for (const [i, url] of attempts.entries()) { try { const image = await getImage(url);
            if (image.blob.size > Number(cfg.maxImageKB) * 1024) throw new Error('image exceeds size limit');
            cached.set(src, image);
            break;
          } catch (e) { log('img fail', url, e.message);
            if (i === attempts.length - 2) await sleep(250);
          }
        }
        if (hooks?.onProgress) hooks.onProgress(++done, goal);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(cfg.imageConcurrency, 6)) }, work));
    const folder = filenameFor(meta) + '.assets', byChecksum = new Map();
    let localized = 0;
    const order = [...indexed].sort(([urlA], [urlB]) => Number(previous?.replacements.has(urlB) || false) - Number(previous?.replacements.has(urlA) || false));
    for (const [url, indices] of order) { const image = cached.get(url);
      if (!image) { for (const index of indices) failed.push({ index, url });
        continue;
      }
      localized += indices.length;
      const { blob, type } = image;
      if (cfg.imageMode === 'base64') { replacements.set(url, await blobToDataUrl(blob));
        continue;
      }
      const { bytes, crc } = await blobMeta(blob);
      const key = bytes.length + ':' + crc;
      const seen = byChecksum.get(key) || [];
      let asset = seen.find(item => bytes.every((byte, i) => item.bytes[i] === byte))?.asset;
      if (!asset) { const name = 'img' + pictureNumber(indices[0]) + guessExt(type, url);
        asset = { name, path: folder + '/' + name, blob, url, bytes, crc };
        assets.push(asset);
        seen.push({ bytes, asset });
        byChecksum.set(key, seen);
      }
      replacements.set(url, encodeURI(asset.path).replace(/\(/g, '%28').replace(/\)/g, '%29'));
    }
    assets.sort((a, b) => indexed.get(a.url)[0] - indexed.get(b.url)[0]);
    failed.sort((a, b) => a.index - b.index);
    let index = 0;
    const md = markdown.replace(markdownImage(), (full, url) => { if (!indexed.has(url)) return full;
      index++;
      const path = replacements.get(url);
      return path ? full.replace('(' + url, '(' + path) : full + missingMarker(index);
    });
    return { md, assets, failed, replacements, total, localized, cached };
  }

  /* ================= 输出层：Markdown 组装 ================= */

  function buildMarkdown(meta, contentMd, quoteMd, tickers, options = {}) { const parts = [];
    // 数值字段统一归一：非有限数不裸插值，避免 YAML/正文被意外值污染
    const likes = meta.likes == null ? null : finiteNum(meta.likes);
    const replies = meta.replies == null ? null : finiteNum(meta.replies);
    const retweets = meta.retweets == null ? null : finiteNum(meta.retweets);
    const words = meta.wordCount == null ? null : finiteNum(meta.wordCount);
    const itemCount = meta.itemCount == null ? null : finiteNum(meta.itemCount);

    if (options.frontmatter == null ? cfg.frontmatter : options.frontmatter) { const y = ['---'];
      y.push(`title: ${yamlStr(meta.title)}`);
      y.push(`url: ${yamlStr(meta.url)}`);
      y.push(`source: ${yamlStr(meta.domain)}`);
      if (meta.author) y.push(`author: ${yamlStr(meta.author)}`);
      if (meta.postId) y.push('postId: ' + yamlStr(meta.postId));
      if (meta.authorId) y.push(`authorId: ${yamlStr(meta.authorId)}`);
      if (meta.datePublished) y.push(`published: ${yamlStr(meta.datePublished)}`);
      if (meta.dateModified && meta.dateModified !== meta.datePublished) { y.push(`modified: ${yamlStr(meta.dateModified)}`);
      }
      if (meta.siteName) y.push(`site: ${yamlStr(meta.siteName)}`);
      if (meta.tags && meta.tags.length) y.push(`tags: [${meta.tags.map(yamlStr).join(', ')}]`);
      if (tickers && tickers.length) y.push(`tickers: [${tickers.join(', ')}]`);
      if (cfg.collectInteractions) { if (likes != null) y.push(`likes: ${likes}`);
        if (replies != null) y.push(`replies: ${replies}`);
        if (retweets != null) y.push(`retweets: ${retweets}`);
      }
      if (meta.retweetedStatus) y.push(`retweetOf: ${yamlStr(meta.retweetedStatus)}`);
      if (meta.type) y.push(`type: ${yamlStr(meta.type)}`);
      if (itemCount) y.push('items: ' + itemCount);
      if (words) y.push(`words: ${words}`);
      if (meta.clipVia) y.push(`clippedVia: ${yamlStr(meta.clipVia)}`);
      y.push('clippedAt: ' + yamlStr(fmtDate(nowSec(), true)));
      if (meta.extractVia) y.push('extraction: ' + yamlStr(meta.extractVia));
      if (meta.captureStatus) y.push('captureStatus: ' + yamlStr(meta.captureStatus));
      if (meta.captureWarnings && meta.captureWarnings.length) y.push('captureWarnings: [' + meta.captureWarnings.map(yamlStr).join(', ') + ']');
      y.push('---');
      parts.push(y.join('\n'));
    }

    let body = '';
    if (options.sourceBlock == null ? cfg.addSourceBlock : options.sourceBlock) { body += `> **${meta.title || '无标题'}**\n`;
      if (meta.author) body += `> 作者：${meta.author}\n`;
      if (meta.datePublished) body += `> 发布：${meta.datePublished}\n`;
      if (meta.description) body += `> 摘要：${meta.description}\n`;
      body += `> 来源：[${meta.domain}](${meta.url})\n\n`;
      if (cfg.collectInteractions && likes != null) { body += '> 点赞：' + likes + ' · 评论：' + (replies || 0) + ' · 转发：' + (retweets || 0) + '\n\n';
      }
    }

    body += contentMd;

    if (quoteMd) { body += `\n\n## 转发原文\n\n${quoteMd}`;
    }

    if (tickers && tickers.length) { body += `\n\n---\n\n\`\`\`\`${tickers.map(t => '$' + t + '$').join(' ')}\`\`\`\`\n`;
    }

    parts.push(body);
    return parts.join('\n\n').replace(/\n{3,}/g, '\n\n') + '\n';
  }

  function buildHtml(meta, contentEl, images) {
    // contentEl 已经过 cleanContent（噪音移除 + 绝对地址），此处不再重复处理
    const clone = contentEl.cloneNode(true);
    let imageIndex = 0;
    clone.querySelectorAll('img[src]').forEach(img => { img.removeAttribute('data-uclip-image-candidates');
      const key = imageSrc(img.getAttribute('src'));
      if (!/^(?:https?:|data:image\/|blob:)/i.test(key)) return;
      imageIndex++;
      const path = images?.replacements.get(key);
      if (path) img.setAttribute('src',path);
      else if (images?.failed.some(fail=>fail.url === key)) { const label = document.createElement('small');
        label.textContent = missingMarker(imageIndex);
        img.after(label);
        img.dataset.uclipMissing = pictureNumber(imageIndex);
      }
    });

    const title = meta.title || document.title;
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data: http: https:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<meta name="clipped-from" content="${escapeHtml(meta.url)}">
${meta.author ? `<meta name="author" content="${escapeHtml(meta.author)}">` : ''}
${meta.datePublished ? `<meta name="published" content="${escapeHtml(meta.datePublished)}">` : ''}
<style>
  :root{--fg:#1f2328;--bg:#fff;--muted:#6b7280;--bd:#d1d9e0;--ac:#0969da}
  @media (prefers-color-scheme:dark){:root{--fg:#e6edf3;--bg:#0d1117;--bd:#30363d;--muted:#8b949e;--ac:#4493f8}}
  *{box-sizing:border-box}
  body{max-width:46em;margin:0 auto;padding:48px 24px 96px;
    font:16px/1.75 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;
    color:var(--fg);background:var(--bg);-webkit-font-smoothing:antialiased}
  h1,h2,h3,h4{line-height:1.3;margin:1.6em 0 .6em;font-weight:600}
  h1{font-size:1.9em;margin-top:0}h2{font-size:1.45em;padding-bottom:.3em;border-bottom:1px solid var(--bd)}
  h3{font-size:1.2em}
  p{margin:1em 0}
  a{color:var(--ac);text-decoration:none}a:hover{text-decoration:underline}
  img{max-width:100%;height:auto;border-radius:6px;margin:.4em 0}
  pre{background:color-mix(in srgb,var(--fg) 7%,transparent);padding:16px;border-radius:8px;
    overflow:auto;font:13px/1.6 ui-monospace,SFMono-Regular,Consolas,monospace}
  code{background:color-mix(in srgb,var(--fg) 8%,transparent);padding:.15em .4em;border-radius:4px;
    font:13px ui-monospace,SFMono-Regular,Consolas,monospace}
  pre code{background:none;padding:0}
  blockquote{margin:1em 0;padding:.2em 1em;border-left:3px solid var(--bd);color:var(--muted)}
  table{border-collapse:collapse;width:100%;margin:1em 0;font-size:.94em}
  th,td{border:1px solid var(--bd);padding:8px 12px;text-align:left}
  th{background:color-mix(in srgb,var(--fg) 5%,transparent)}
  hr{border:none;border-top:1px solid var(--bd);margin:2em 0}
  .meta{color:var(--muted);font-size:.92em;border-bottom:1px solid var(--bd);padding-bottom:16px;margin-bottom:28px}
  .meta a{color:var(--muted)}
</style>
</head>
<body>
<article>
<div class="meta">
  ${meta.author ? `<div>作者：${escapeHtml(meta.author)}</div>` : ''}
  ${meta.datePublished ? `<div>发布：${escapeHtml(meta.datePublished)}</div>` : ''}
  <div>来源：<a href="${escapeHtml(meta.url)}">${escapeHtml(meta.domain)}</a></div>
  <div>剪藏于 ${fmtDate(nowSec(), true)}</div>
</div>
${clone.innerHTML}
</article>
</body>
</html>`;
  }

  function escapeHtml(s) { return String(s || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /* ================= 站点适配器注册表 =================
   *  每个适配器只需声明选择器与滚动策略：content 正文选择器、meta 元数据、
   *  scroll 滚动策略，可选 source 专属数据源。hosts 按域名后缀匹配；
   *  未声明 hosts 的用 match 正则（fallback 排最后）。新增站点改这里即可。 */

  const ADAPTERS = [
    /* ---------- 中文社区 ---------- */
    { name: '知乎', hosts: ['zhihu.com'], content: ['.RichContent-inner', '.Post-RichTextContainer', '.QuestionAnswer-content', '.RichText', 'article.Post', '.List-item .RichContent-inner'], meta: scope => ({ author: firstText(scope, ['.AuthorInfo-name', '.Profile-name', '.name']), datePublished: firstText(scope, ['time[itemprop="dateCreated"]', '.ContentItem-time'])
      }), scroll: { container: '.ContentTimeline-list, .List' }
    }, { name: '微信公众号', hosts: ['mp.weixin.qq.com'], exclude: ['#js_pc_qr_code', '#js_profile_qrcode', '#js_sponsor_ad_area', '#js_bottom_ad_area', '#js_share_appmsg', '#js_read_area3', '#js_read_area', '#js_like_area', '#js_toobar3', '#js_toolbar', '#js_comment_area', '#js_recommend_area', '.rich_media_tool', '.weui-wa-hotarea', '.wx_follow', '.js_wx_follow', '.wx_profile_card', '.js_ad_link', '.weapp_display_element', 'mp-common-profile', 'mp-miniprogram'], content: ['#js_content', '.rich_media_content', '#img-content'], meta: () => ({ author: firstText(document, ['#js_author_name', '.rich_media_meta_text.author', '#js_name', '.rich_media_meta_nickname', '.wx_follow_nickname']), title: firstText(document, ['#activity-name', '.rich_media_title']), datePublished: firstText(document, ['#publish_time', '.rich_media_meta_text em']), siteName: firstText(document, ['#js_profile_qrcode_title', '.profile_nickname']) || '微信公众号'
      })
    }, { name: '小红书', hosts: ['xiaohongshu.com', 'xhslink.com'], content: ['#noteContainer .note-content', '.note-content', '#detail-desc', '.desc'], meta: () => ({ author: firstText(document, ['.author-wrapper .username', '.user-name', '.author .name']), datePublished: firstText(document, ['.bottom-container .date', '.date', 'span.date']), title: firstText(document, ['#detail-title', '.title'])
      })
    }, { name: '哔哩哔哩', hosts: ['bilibili.com'], content: ['.article-holder', '.video-desc-container', '#viewbox_report', '.rich_text_area'], meta: () => ({ title: firstText(document, ['h1.video-title', '.video-title', 'h1']), author: firstText(document, ['.up-name', '.username']), datePublished: firstText(document, ['.pubdate', '.video-pubdate', 'time'])
      }), scroll: { container: '#app .video-info-v1' }
    }, { name: '豆瓣', hosts: ['douban.com'], content: ['.note-content', '.topic-content', '#main .article', '.bb-nc'], meta: () => ({ author: firstText(document, ['.author .name', '.note-author']), title: firstText(document, ['.note-title h1', 'h1.title'])
      })
    }, { name: '雪球', hosts: ['xueqiu.com'], content: ['.status-content', '.status-body', '.article__bd__detail', '.detail-body'], meta: () => ({ author: firstText(document, ['.status-name', '.name']), datePublished: firstText(document, ['a.status-time', '.status-time', 'time'])
      }), scroll: { container: '#timeline' },
      // 雪球专属数据源：单帖按地址选中内嵌数据，批量模式读取当前列表。
      // 比 DOM 干净得多（标题/正文/时间/互动数齐全），是雪球的最优路径。
      // 开启「接口翻页」且本页无内嵌数据时，退回同源接口分页（自动带登录 cookie）：
      //   /v4/statuses/user_timeline.json  用户时间线；/statuses/column.json  专栏列表
      source: async (adapter) => { const fromSnowman = () => { const pageWindow = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
          const arr = pageWindow.SNOWMAN_STATUS;
          if (!Array.isArray(arr) || !arr.length) return null;
          const items = arr
            .filter(x => x && (x.article || x.text))
            .map(x => { const html = x.article || x.text || '';
              const plain = html.replace(/<[^>]+>/g, '');
              return { id: x.id, url: x.user && x.id ? 'https://xueqiu.com/' + (x.user.id || x.user.uid) + '/' + x.id : location.href, title: x.title || plain.slice(0, 40), html, createdAt: x.created_at, author: x.user && (x.user.screen_name || x.user.name), authorId: x.user && (x.user.id || x.user.uid), likes: x.like_count, replies: x.reply_count, retweets: x.retweet_count, retweetedStatus: x.retweet_status && x.retweet_status.user
                  ? `https://xueqiu.com/${x.retweet_status.user.id || x.retweet_status.user.uid}/${x.retweet_status.id}`
                  : '', quoteHtml: x.retweet_status ? (x.retweet_status.article || x.retweet_status.text || '') : '', type: x.type === 3 ? 'article' : 'status'
              };
            })
            .filter(x => x.html);
          return items.length ? items : null;
        };

        const direct = fromSnowman();
        const detail = location.pathname.match(/^\/(\d+)\/(\d+)\/?$/);
        if (detail) { const item = direct && direct.find(item => String(item.id) === detail[2]);
          return item ? { items: [item] } : null;
        }
        if (direct || !cfg.apiPaging) return direct ? { items: direct } : null;

        // ---- 接口翻页 ----
        const m = location.pathname.match(/^\/(?:u\/|column\/|c\/)?(\d+)\/?$/);
        const userId = m && m[1];
        if (!userId) return null;

        const isColumn = /^\/(?:column|c)\//.test(location.pathname);
        const seen = new Set();
        const out = [];
        const warnings = [];
        let exhausted = false, lastPage = 0;
        const fetchPage = async path => { const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(),cfg.localizeTimeout || 20000);
          try { const res = await fetch(path,{credentials:'include',headers:{Accept:'application/json'},signal:controller.signal});
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return await res.json();
          } finally { clearTimeout(timer); }
        };

        for (let page = 1; page <= cfg.apiMaxPages && out.length < cfg.apiMaxItems; page++) { const path = isColumn
            ? `/statuses/column.json?uid=${encodeURIComponent(userId)}&page=${page}&size=30`
            : `/v4/statuses/user_timeline.json?user_id=${encodeURIComponent(userId)}&page=${page}&size=30`;
          try { lastPage = page;
            const json = await fetchPage(path);
            if (json.error_description) throw new Error(json.error_description);

            const list = json && (json.list || (json.items && json.items.map(it => it.status)) || json.statuses);
            if (!list || !list.length) { exhausted = true; break; }

            for (const s0 of list) { const s = s0 && s0.status ? s0.status : s0;
              if (!s || !s.id || seen.has(s.id)) continue;
              const html = s.article || s.text || '';
              if (!html) continue;
              seen.add(s.id);
              out.push({ id: s.id, url: s.user && s.id ? 'https://xueqiu.com/' + (s.user.id || s.user.uid) + '/' + s.id : location.href, title: s.title || html.replace(/<[^>]+>/g, '').slice(0, 40), html, createdAt: s.created_at, author: s.user && (s.user.screen_name || s.user.name), authorId: s.user && (s.user.id || s.user.uid), likes: s.like_count, replies: s.reply_count != null ? s.reply_count : s.comment_count, retweets: s.retweet_count, retweetedStatus: s.retweet_status && s.retweet_status.user
                  ? `https://xueqiu.com/${s.retweet_status.user.id || s.retweet_status.user.uid}/${s.retweet_status.id}`
                  : '', quoteHtml: s.retweet_status ? (s.retweet_status.article || s.retweet_status.text || '') : '', type: s.article ? 'article' : 'status'
              });
              if (out.length >= cfg.apiMaxItems) break;
            }
            ui.status(`接口翻页 ${page}/${cfg.apiMaxPages}，已取 ${out.length} 条`);
            if (page < cfg.apiMaxPages && out.length < cfg.apiMaxItems) await sleep(cfg.apiDelay);
          } catch (e) { warnings.push('接口翻页提前中断：' + e.message);
            log('xueqiu api page fail:', e);
            break;
          }
        }
        if (out.length >= cfg.apiMaxItems) warnings.push('已达到条数上限，结果可能不是全部历史。');
        else if (!exhausted && lastPage >= cfg.apiMaxPages) warnings.push('已达到翻页上限，结果可能不是全部历史。');
        return out.length ? { items: out, warnings, coverage: 'paged' } : null;
      }
    },

    { name: '微博', hosts: ['weibo.com', 'weibo.cn'], content: ['[node-type="feed_list_content_full"]', '[node-type="feed_list_content"]', '[data-testid="weibo-text"]', '.WB_text', '.weibo-text', '.detail_wbtext_4CRf9', '[class*="detail_wbtext_"]'], exclude: ['.WB_feed_handle', '.WB_func', '[class*="toolbar_"]', '[class*="woo-avatar-"]', '[action-type="fl_unfold"]', '[data-testid="show-more"]'], meta: scope => ({ author: firstText(scope, ['[data-testid="weibo-author"]', '.WB_info [nick-name]', '.WB_info', '[class*="head_name_"]', '.authorinfo .name', '.author']), datePublished: firstText(scope, ['time', '.WB_from a[date]', '.time', '.date'])
      })
    },

    /* ---------- 海外 ---------- */
    { name: 'Twitter/X', hosts: ['twitter.com', 'x.com'], content: ['[data-testid="tweetText"]', '.tweet-text'], exclude: ['[role="group"]', '[data-testid="socialContext"]', '[data-testid="Tweet-User-Avatar"]', '[data-testid="UserAvatar-Container"]', '[data-testid="tweet-show-more-link"]', '[data-testid="showMore"]'], meta: scope => ({ author: firstText(scope, ['[data-testid="User-Name"] a span', '[data-testid="User-Name"]', '.fullname']), datePublished: firstText(scope, ['time[datetime]', 'time']), title: firstText(scope, ['[data-testid="twitter-article-title"]', 'h1'])
      })
    }, { name: 'Reddit', hosts: ['reddit.com', 'redd.it'], content: ['[data-testid="post-container"] .md', '.usertext-body .md', 'div[slot="text-body"]', '.expando .md'], meta: () => ({ title: firstText(document, ['[data-testid="post-content"] h1', 'h1']), author: firstText(document, ['[data-testid="author"]']), datePublished: firstText(document, ['faceplate-time', 'time'])
      })
    }, { name: 'YouTube', hosts: ['youtube.com', 'youtu.be'], content: ['#above-the-fold #description', 'ytd-watch-metadata #description', '#description-inline-expander', 'ytd-text-video #description'], meta: () => ({ title: firstText(document, ['h1.ytd-watch-metadata', '#title h1', 'h1.title yt-formatted-string']), author: firstText(document, ['#owner #channel-name', 'ytd-channel-name']), datePublished: firstText(document, ['#date-text', 'meta[itemprop="uploadDate"]', '#upload-date'])
      })
    },

    /* ---------- 技术文档 ---------- */
    { name: 'GitHub', hosts: ['github.com'], content: ['.markdown-body', '.js-comment-container .markdown-body', 'article.markdown-body', '.Box-body'], meta: () => ({ title: firstText(document, ['bdi.js-issue-title', '.js-issue-title', 'h1']), author: firstText(document, ['.author', '.Link--primary'])
      })
    }, { name: 'MDN', hosts: ['developer.mozilla.org'], content: ['.main-page-content', 'article', '.article-content'], meta: () => ({ title: firstText(document, ['h1']) })
    }, { name: 'Stack Overflow', hosts: ['stackoverflow.com'], content: ['.s-prose.js-post-body', '#question .s-prose', '.js-post-body'], meta: () => ({ title: firstText(document, ['h1 a', '.question-hyperlink', 'h1']), author: firstText(document, ['.user-details a', '.post-signature .user-details a'])
      })
    }, { name: '通用技术文档', fallback: true, match: /(readthedocs\.io|developer\..*\.(com|org|io)|docs\.[a-z0-9-]+\.[a-z]{2,}|\.readthedocs\.)/, content: ['.document', '.rst-content', 'article[role="main"]', 'main', '.markdown-body'], meta: () => ({ title: firstText(document, ['h1']) })
    },

    /* ---------- 资讯/博客/新闻 ---------- */
    { name: '少数派', hosts: ['sspai.com'], content: ['.article-content', '.wwarticle', 'article'], meta: () => ({ author: firstText(document, ['.author-name', '.author']), datePublished: firstText(document, ['time', '.created', '[title]'])
      })
    }, { name: '掘金', hosts: ['juejin.cn'], content: ['.article-content', '.markdown-body', 'article'], meta: () => ({ author: firstText(document, ['.author-name', '.username']), datePublished: firstText(document, ['time', '.article-suspended'])
      })
    }, { name: '阮一峰/常见博客', hosts: ['ruanyifeng.com', 'guokun.wang', 'xiaolai.com', 'houzhi.me'], content: ['#main-content', '.entry-content', '.post-content', 'article'], meta: () => ({ datePublished: firstText(document, ['time', '.date']) })
    }, { name: 'Substack', hosts: ['substack.com'], content: ['.available-content', '.post-content', 'article'], meta: () => ({ author: firstText(document, ['.byline-names', '.byline']), datePublished: firstText(document, ['time', '.pencraft'])
      })
    }, { name: 'Medium', hosts: ['medium.com'], content: ['article section', '.post-content', 'article'], meta: () => ({ author: firstText(document, ['a[data-testid="authorLink"]', '.byline a']), datePublished: firstText(document, ['time'])
      })
    }
  ];

  function findAdapter(url) { let u;
    try { u = new URL(url); } catch (e) { return null; }
    const hostname = u.hostname.toLowerCase();
    const hits = ADAPTERS.filter(a => a.hosts
      ? a.hosts.some(h => hostname === h || hostname.endsWith('.' + h))
      : a.match.test(hostname));
    hits.sort((a, b) => Number(!!a.fallback) - Number(!!b.fallback));
    return hits[0] || null;
  }
  const X_QUOTE_BASE = '[data-testid="quoteTweet"], [data-testid="quotedTweet"]';
  // :has() 在旧内核可能抛错，启动时探测一次并降级
  const HAS_SELECTOR = (() => { try { document.querySelector(':has(*)'); return true; } catch (e) { return false; } })();
  const X_QUOTE = HAS_SELECTOR ? X_QUOTE_BASE + ', div[role="link"]:has([data-testid="tweetText"])' : X_QUOTE_BASE;
  const WB_QUOTE = '[node-type="feed_list_forwardContent"], .WB_feed_expand, [data-testid="weibo-forward"], [class*="retweet_"]';
  const X_ARTICLE = '[data-testid="twitterArticleReadView"], [data-testid="twitterArticleRichTextView"], .longform-article';
  const WB_ARTICLE = '#article_content, .article-content, .WB_artical .main_editor, .WB_editor_iframe, .article-body';
  const ZH_ANSWER = '.AnswerItem';
  const X_POST = 'article[data-testid="tweet"]';
  const WB_POST = '[data-testid="weibo-post"], [action-type="feed_list_item"], [mid], article, [class*="Feed_wrap_"]';
  const WB_FALLBACK = '[node-type="feed_list_content_full"], [node-type="feed_list_content"]';

  function visibleRoots(root, selector) { const nodes = [...root.querySelectorAll(selector)].filter(el => !isNoiseElement(el) && !el.closest(HIDDEN_SELECTOR) && (el.textContent.trim() || el.querySelector('img,mpvoice,audio,qqmusic')));
    if (nodes.length < 2) return nodes;
    // 只保留最外层节点：沿 parentElement 用 Set 判断，O(n·depth) 代替 O(n²)
    const keep = new Set(nodes);
    return nodes.filter(el => { for (let p = el.parentElement; p; p = p.parentElement) if (keep.has(p)) return false;
      return true;
    });
  }

  function findVisibleBody(root, selector) { const nodes = visibleRoots(root, selector);
    return nodes.length === 1 ? nodes[0] : null;
  }

  // 唯一命中则取之；未命中且有唯一未标识候选时才降级
  function pickOne(matches, entries, hasId) { if (matches.length === 1) return matches[0];
    if (matches.length) return null;
    return entries.length === 1 && !hasId(entries[0]) ? entries[0] : null;
  }

  function detailScene(entry, rest = {}) { return { strict: true, detail: true, ...entry, ...rest, canClip: Boolean(entry?.node || rest.hasPost) };
  }

  function captureWarnings(root, site) { const selectors = { x: '[data-testid="tweet-show-more-link"], [data-testid="showMore"], [data-testid="article-paywall"]', weibo: '[action-type="fl_unfold"], [node-type="feed_list_content"] [action-type="fl_unfold"], [class*="expand_"], [data-testid="show-more"]', zhihu: '.ContentItem-expandButton, .RichContent-cover, .PaidContent', xueqiu: '.status-expand a, .status-expand button, [data-testid="show-more"]', wechat: '[data-testid="article-paywall"], .js_pay_read_area, #js_pay_read_area'
    };
    const found = selectors[site] && root?.querySelector(selectors[site]);
    if (found && !found.closest(HIDDEN_SELECTOR)) { return ['正文仍有折叠或访问限制，只保存当前页面可读的部分。请先在原文展开或登录后重剪。'];
    }
    return [];
  }

  function socialBody(root, node, quoteSelector, mediaSelector, quoteLabel, textSelector) { const holder = document.createElement('div');
    const quoteRoots = visibleRoots(root, quoteSelector);
    const body = node.cloneNode(true);
    body.querySelectorAll(quoteSelector).forEach(el => el.remove());
    holder.appendChild(body);
    const insertMedia = (target, scope, skip) => visibleRoots(scope, mediaSelector)
      .filter(el => !skip.some(other => other === el || other.contains(el)))
      .forEach(el => target.appendChild(el.cloneNode(true)));
    insertMedia(holder, root, [node, ...quoteRoots]);
    quoteRoots.forEach(source => { const quote = document.createElement('blockquote');
      const label = document.createElement('p'); label.textContent = quoteLabel; quote.appendChild(label);
      const texts = visibleRoots(source, textSelector);
      const author = firstText(source, ['[data-testid="User-Name"]', '[nick-name]', '.WB_info', '[class*="head_name_"]']);
      const url = [...source.querySelectorAll('a[href]')].find(a => /\/(?:status|detail)\/[A-Za-z0-9]+(?:[/?#]|$)/.test(a.getAttribute('href')))?.href;
      if (author || url) { const attribution = document.createElement('p');
        if (url) { const link = document.createElement('a'); link.href = url; link.textContent = author || '原帖';
          attribution.appendChild(link);
        } else attribution.textContent = author;
        quote.appendChild(attribution);
      }
      const nodes = texts.length ? texts : [source];
      nodes.forEach(el => quote.appendChild(el.cloneNode(true)));
      insertMedia(quote, source, nodes);
      holder.appendChild(quote);
    });
    return holder;
  }

  function detailResult(entry, adapter, via) { const { node, root, site } = entry;
    const scope = root || node;
    const warnings = captureWarnings(site === 'x' && entry.kind === 'article' ? node : scope, site);
    let body = node;
    if (site === 'x' && entry.kind === 'status') { body = socialBody(scope, node, X_QUOTE, '[data-testid="tweetPhoto"], figure', '引用原帖', '[data-testid="tweetText"], .tweet-text');
    } else if (site === 'weibo' && entry.kind === 'status') { body = socialBody(scope, node, WB_QUOTE, '.WB_media_wrap, [node-type="feed_list_media_prev"], [data-testid="weibo-media"], [class*="picture_"], figure', '转发原文', [].concat(adapter?.content || WB_FALLBACK).join(', '));
    }
    if (site === 'weibo' && node.matches('[node-type="feed_list_content_full"]')) warnings.length = 0;
    const meta = {};
    if (entry.title) meta.title = entry.title;
    if (entry.author) meta.author = entry.author;
    if (entry.authorId) meta.authorId = entry.authorId;
    if (entry.kind) meta.type = entry.kind;
    if (entry.id) meta.postId = entry.id;
    if (entry.url) meta.url = entry.url;
    return { el: cleanContent(body, adapter), via, confidence: 0.95, warnings, meta, entry };
  }

  function xEntry(root) { const own = el => !el.closest(X_QUOTE) && el.closest(X_POST) === root;
    const statusLinks = [...root.querySelectorAll('a[href*="/status/"]')].filter(own);
    const statusLink = statusLinks.find(a => a.querySelector('time')) || statusLinks.find(a => a.matches('[data-testid="tweet-permalink"]'));
    const path = statusLink && pathOf(statusLink.href);
    const match = path && path.match(/^\/([^/]+)\/status\/(\d+)(?:\/|$)/);
    const id = match?.[2] || root.getAttribute('data-tweet-id') || root.dataset.statusId;
    const nameBox = root.querySelector('[data-testid="User-Name"]');
    const handle = [...(nameBox?.querySelectorAll('a[href]') || [])]
      .map(a => pathOf(a.href).match(/^\/([A-Za-z0-9_]+)\/?$/)?.[1]).find(Boolean);
    const article = [...root.querySelectorAll(X_ARTICLE)].find(own);
    const node = article || [...root.querySelectorAll('[data-testid="tweetText"], .tweet-text')].find(own) || [...root.querySelectorAll('[data-testid="tweetPhoto"]')].find(own);
    if (!node) return null;
    const articleTitle = article && firstText(root, ['[data-testid="twitter-article-title"]', 'h1']);
    return { id, node, root, site: 'x', kind: article ? 'article' : 'status', authorId: match?.[1] || handle, author: firstText(root, ['[data-testid="User-Name"] a span', '[data-testid="User-Name"]']), title: articleTitle || (node.textContent.trim() || 'X 图片帖').slice(0, 90), url: statusLink?.href };
  }

  function xScene(path) { const article = path.match(/^\/(?:i|[^/]+)\/article\/(\d+)\/?$/);
    if (article) { const node = findVisibleBody(document, X_ARTICLE);
      const root = node?.closest('article') || node?.parentElement;
      return detailScene(node && { root, node, site: 'x', kind: 'article', id: article[1], title: firstText(root || node, ['[data-testid="twitter-article-title"]', 'h1']) });
    }
    const match = path.match(/^\/(?:[^/]+|i\/web)\/status\/(\d+)(?:\/(?:photo|video)\/\d+)?\/?$/);
    if (!match) return { strict: true };
    const entries = visibleRoots(document, X_POST).map(xEntry).filter(Boolean);
    const matches = entries.filter(entry => entry.id === match[1]);
    const entry = pickOne(matches, entries, e => e.id);
    const eligible = entry?.authorId
      ? entries.filter(item => item.id && item.authorId?.toLowerCase() === entry.authorId.toLowerCase()) : [];
    const unique = [...new Map(eligible.map(item => [item.id, item])).values()];
    const thread = unique.length > 1 && unique.some(item => item.id === match[1]) ? unique : [];
    return detailScene(entry && { ...entry, id: match[1] }, { thread });
  }

  function weiboScene(path) { if (/\/(?:ttarticle|article)(?:\/|$)/.test(path)) { const node = findVisibleBody(document, WB_ARTICLE);
      const root = node?.closest('.WB_artical, article') || node?.parentElement;
      return detailScene(node && { root, node, site: 'weibo', kind: 'article', id: new URLSearchParams(location.search).get('id') || path.match(/\/id\/([^/]+)/)?.[1], title: firstText(root || node, ['h1', '.title', '[class*="title_"]']) });
    }
    const match = path.match(/^\/(?:(?:detail|status|[0-9]+)\/)([A-Za-z0-9]+)\/?$/);
    if (!match && !/^\/detail\/?$/.test(path)) return { strict: true };
    const id = match?.[1] || new URLSearchParams(location.search).get('id');
    if (!id) return { strict: true };
    const adapter = findAdapter(location.href);
    const selector = [].concat(adapter?.content || WB_FALLBACK).join(', ');
    const bodies = visibleRoots(document, selector).filter(el => !el.closest(WB_QUOTE));
    const roots = [...new Set(bodies.map(el => el.closest(WB_POST) || el.parentElement))];
    const entries = roots.map(root => { const own = bodies.filter(el => root.contains(el));
      const node = own.find(el => el.matches('[node-type="feed_list_content_full"]')) || own[0];
      const marked = root.getAttribute('mid') || root.dataset.mid || root.dataset.statusId;
      const links = [...root.querySelectorAll('a[href]')].filter(a => !a.closest(WB_QUOTE))
        .map(a => pathOf(a.href).match(/\/(?:detail|status|\d+)\/([A-Za-z0-9]+)\/?$/)?.[1]).filter(Boolean);
      return { root, node, id: marked, urlIds: links, site: 'weibo', kind: 'status', title: node.textContent.trim().slice(0, 90) };
    });
    const matches = entries.filter(entry => entry.id === id || entry.urlIds.includes(id));
    const entry = pickOne(matches, entries, e => e.id || e.urlIds.length);
    return detailScene(entry && { ...entry, id });
  }

  function answerId(item) { const canonical = item.querySelector('meta[itemprop="url"]')?.content;
    const id = canonical?.match(/\/answer\/(\d+)(?:[/?#]|$)/)?.[1] || item.dataset.answerId;
    if (id) return id;
    try { return JSON.parse(item.dataset.zop || '{}').itemId?.toString(); }
    catch { return undefined; }
  }

  function zhihuScene(path) { const post = path.match(/^\/p\/(\d+)\/?$/);
    if (post) {
      // 知乎专栏：zhuanlan.zhihu.com/p/ID，以及 www.zhihu.com/p/ID
      const node = findVisibleBody(document, '.Post-RichTextContainer, .Post-Main .RichText, article.Post .RichText');
      const root = node?.closest('.Post-Main, article.Post') || node?.parentElement;
      return detailScene(node && { root, node, site: 'zhihu', kind: 'article', id: post[1], title: firstText(root || node, ['.Post-Title', 'h1']) });
    }
    const question = path.match(/^\/question\/(\d+)(?:\/answer\/(\d+))?\/?$/);
    if (!question) return { strict: true };
    const entries = visibleRoots(document, ZH_ANSWER).map(root => { const node = findVisibleBody(root, '.RichContent-inner, .RichText');
      const id = answerId(root);
      return { root, node, id, site: 'zhihu', kind: 'answer', url: id && location.origin + '/question/' + question[1] + '/answer/' + id, title: firstText(document, ['h1.QuestionHeader-title', 'h1']), author: firstText(root, ['.AuthorInfo-name', '.author']) };
    }).filter(entry => entry.node);
    if (!question[2]) return entries.length === 1 ? detailScene(entries[0]) : { strict: true, candidates: entries };
    const matches = entries.filter(entry => entry.id === question[2]);
    const entry = pickOne(matches, entries, e => e.id);
    const unknown = entries.filter(entry => !entry.id);
    return detailScene(entry && { ...entry, id: question[2] }, { candidates: matches.length > 1 ? matches : matches.length ? [] : unknown
    });
  }

  function pageScene() { const host = location.hostname, path = location.pathname;
    if (host === 'mp.weixin.qq.com') { if (!/^\/s(?:\/[^/]+)?\/?$/.test(path)) return { strict: true };
      const node = findVisibleBody(document, '#js_content, .rich_media_content');
      return detailScene(node && { node, root: document, site: 'wechat', kind: 'article', title: firstText(document, ['#activity-name', '.rich_media_title']) });
    }
    if (/(?:^|\.)xueqiu\.com$/.test(host)) { const detail = path.match(/^\/\d+\/(\d+)\/?$/);
      if (!detail) return { strict: true, collection: /^\/(?:u\/|column\/|c\/)?\d+\/?$/.test(path) };
      const postId = detail[1];
      const bodies = visibleRoots(document, '.article__bd__detail, .status-content, .status-body, .detail-body');
      const ownerOf = el => el.closest('[data-status-id], [data-post-id], [data-id]');
      const idOf = el => ownerOf(el)?.dataset.statusId || ownerOf(el)?.dataset.postId || ownerOf(el)?.dataset.id;
      const matches = bodies.filter(el => idOf(el) === postId);
      const node = pickOne(matches, bodies, idOf);
      const pageWindow = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;
      const embeddedPosts = pageWindow.SNOWMAN_STATUS;
      const hasPost = Array.isArray(embeddedPosts) && embeddedPosts.some(item => item && String(item.id) === postId && (item.article || item.text));
      return detailScene(node && { node, root: ownerOf(node) || document, site: 'xueqiu', kind: 'status', id: postId }, { postId, hasPost });
    }
    if (/(?:^|\.)zhihu\.com$/.test(host)) return zhihuScene(path);
    if (/(?:^|\.)(?:x|twitter)\.com$/.test(host)) return xScene(path);
    if (/(?:^|\.)weibo\.(?:com|cn)$/.test(host)) return weiboScene(path);
    return {};
  }

  function hasUnloadedImages(node) { if (!node) return false;
    return [...node.querySelectorAll('img')].some(img => { const deferredSrc = img.dataset.src || img.dataset.original || img.dataset.lazySrc;
      return (deferredSrc && absUrl(deferredSrc) !== img.src) || (img.getAttribute('loading') === 'lazy' && !img.complete);
    });
  }

  /** 识别 $SH600519$ / $2400.HK$ 这类股票标记（雪球常见） */
  function extractTickers(text) { if (!text) return [];
    const out = new Set();
    const re = /\$([A-Za-z]{0,2}\d{4,6}(?:\.[A-Za-z]{1,3})?)\$/g;
    let m;
    while ((m = re.exec(text))) out.add(m[1]);
    return [...out];
  }

  /** 把适配器数据源返回的条目，转成内核统一的 item 结构 */
  function normalizeItem(o, fallbackHtml) { const holder = document.createElement('div');
    if (o.html || o.article || fallbackHtml) holder.innerHTML = o.html || o.article || fallbackHtml;
    else holder.textContent = o.text || '';
    const clean = cleanContent(holder);
    const contentMd = html2md(clean);
    const quote = document.createElement('div');
    quote.innerHTML = o.quoteHtml || '';
    const cleanQuote = cleanContent(quote);
    const ts = Number(o.createdAt);
    return { id: o.id, title: o.title || textLen(clean) && (clean.textContent || '').trim().slice(0, 40) || '无标题', contentMd, contentEl: clean, quoteMd: (o.retweetedStatus ? '[原文](' + o.retweetedStatus + ')\n\n' : '') + html2md(cleanQuote), quoteEl: cleanQuote, author: o.author || '', authorId: o.authorId || '', url: o.url || location.href, created: Number.isFinite(ts) && ts > 0 ? fmtDate(ts, true) : '', likes: Number(o.likes) || 0, replies: Number(o.replies) || 0, retweets: Number(o.retweets) || 0, retweetedStatus: o.retweetedStatus || '', tickers: extractTickers(contentMd), topics: extractTags(null, contentMd, clean), type: o.type || 'status' };
  }

  /* ================================================================== *
   *  剪藏主流程
   * ================================================================== */

  async function clip(mode = 'auto') { if (state.busy) { ui.warn('正在处理中，请稍候'); return; }
    state.busy = true; state.abort = false;
    ui.setBusy(true);ui.toggle(true);
    try { const adapter = findAdapter(location.href);
      const warnings = [];
      const selection = window.getSelection && window.getSelection();
      const selected = selection && selection.toString().trim().length >= 20 && !isNoiseElement(selection.anchorNode && selection.anchorNode.parentElement);
      const scene = pageScene();
      const startUrl = location.href;
      ui.clearScope();
      if (mode === 'collection' && !scene.collection) return ui.warn('请在雪球个人主页或专栏选择多条收集。');
      const shouldScroll = cfg.autoScroll && !selected && (mode === 'collection' || (mode === 'auto' && !scene.hasPost && hasUnloadedImages(scene.node)));
      if (shouldScroll) { const scroll = await autoScroll(adapter);
        if (scroll.limited) warnings.push('滚动达到上限，懒加载内容可能未全部加载。');
      }
      ui.status('提取正文…');
      if (location.href !== startUrl) return ui.warn('页面已切换，请在当前页面重新剪藏。');
      const contentScene = pageScene();
      const found = await extractContent(adapter, mode, contentScene);
      if (location.href !== startUrl) return ui.warn('页面已切换，请在当前页面重新剪藏。');
      if (!found && mode === 'collection') return ui.warn('未找到可收集的帖子，可选中正文后剪藏，或在设置中开启接口翻页。');
      if (!found) return ui.chooseScope(contentScene);
      warnings.push(...(found.warnings || []));
      let meta, contentEl, body, tickers = [];
      const threadItems = found.entries?.map(entry => { const take = detailResult(entry,adapter,'detail');
        const itemMeta = extractMeta(adapter,take.meta,entry.root);
        warnings.push(...take.warnings.filter(w => !warnings.includes(w)));
        return { id:entry.id,title:itemMeta.title,url:itemMeta.url,html:take.el.innerHTML, author:itemMeta.author,authorId:itemMeta.authorId, createdAt:parseDate(itemMeta.datePublished),type:itemMeta.type };
      });
      const sourceItems = found.items || threadItems;
      if (sourceItems?.length) { const items = sourceItems.map(o=>normalizeItem(o)).filter(x => x.contentMd.length > (contentScene.postId || threadItems ? 0 : 10));
        if (!items.length) throw new Error('自定义数据源返回的条目内容为空');
        const metas = items.map(it=>({ title:it.title,postId:it.id,url:it.url,domain:hostOf(it.url),author:it.author,authorId:it.authorId, datePublished:it.created,siteName:adapter.name,tags:[...it.topics,...it.tickers].slice(0,12), likes:it.likes,replies:it.replies,retweets:it.retweets,retweetedStatus:it.retweetedStatus, type:it.type,clipVia:adapter.name,extractVia:found.via, wordCount:it.contentMd.replace(/\s+/g,'').length
        }));
        meta = Object.assign({},metas[0]);
        if (items.length > 1) { meta.title = items.length + (threadItems ? ' 条串文 · ' : ' 条剪藏 · ') + (meta.author || meta.title);
          meta.url = location.href; meta.datePublished = ''; meta.type = threadItems ? 'thread' : 'collection'; delete meta.postId;
          meta.itemCount = items.length;
          meta.tags = [...new Set(metas.flatMap(m=>m.tags))].slice(0,12);
          if (!metas.every(m=>m.author === meta.author)) { meta.author=''; meta.authorId=''; }
          ['likes','replies','retweets','retweetedStatus'].forEach(k=>delete meta[k]);
        }
        meta.wordCount = items.reduce((n,x)=>n+x.contentMd.replace(/\s+/g,'').length,0);
        body = metas.map((m,i)=> (items.length > 1 ? '## ' + (i+1) + '. ' + escapeMd(m.title) + '\n\n' : '') + buildMarkdown(m,items[i].contentMd,items[i].quoteMd,items[i].tickers, {frontmatter:false,sourceBlock:items.length > 1 && cfg.addSourceBlock})).join('\n\n---\n\n');
        contentEl = document.createElement('div');
        items.forEach((it,i)=>{ const section = document.createElement('section'), title = document.createElement('h1');
          title.textContent = it.title; section.appendChild(title);
          if (items.length > 1) { const details = document.createElement('p');
            details.textContent = [it.author && '作者：'+it.author, it.created && '发布：'+it.created, cfg.collectInteractions && '点赞：'+it.likes+' · 评论：'+it.replies+' · 转发：'+it.retweets].filter(Boolean).join('；');
            section.appendChild(details);
          }
          if (items.length > 1) { const source = document.createElement('p'), link = document.createElement('a');
            link.href = it.url; link.textContent = '原文：' + it.url; source.appendChild(link); section.appendChild(source);
          }
          section.appendChild(it.contentEl.cloneNode(true));
          if (it.quoteMd) { const h = document.createElement('h2'); h.textContent = '转发原文';
            section.appendChild(h);
            if (it.retweetedStatus) { const a = document.createElement('a'); a.href=it.retweetedStatus; a.textContent='转发原文地址'; section.appendChild(a); }
            section.appendChild(it.quoteEl.cloneNode(true));
          }
          contentEl.appendChild(section);
        });
      } else { contentEl = cleanContent(found.el,adapter);
        body = found.rawMarkdown ? tidy(found.rawMarkdown) : html2md(contentEl);
        if (!body || (mode === 'auto' && !contentScene.detail && body.length < 20)) throw new Error('正文内容过短，请选中文字后重试');
        meta = extractMeta(adapter, found.meta, found.entry?.root || contentScene.root || document);
        meta.clipVia = adapter ? adapter.name : '通用启发式';
        meta.extractVia = found.via;
        meta.wordCount = body.replace(/\s+/g,'').length;
        tickers = extractTickers(body);
        meta.tags = [...new Set([...extractTags(meta,body,contentEl),...tickers])].slice(0,12);
      }
      meta.capturedAt = nowSec();
      const prev = history[startUrl];
      if (cfg.dedupe && prev) warnings.push('此页面于 ' + fmtDate(prev.at,true) + ' 已提取过，请注意重复。');
      const result = await prepareCapture({body,contentEl,meta,tickers,adapter,found,warnings});
      if (location.href !== startUrl) return ui.warn('页面已切换，请重新剪藏。');
      history[startUrl] = {at:nowSec(),title:meta.title,n:((prev && prev.n)||0)+1};
      trimHistory();
      saveHistory();
      state.lastClip = result;
      await ui.showResult(result,contentScene);
    } catch (e) { ui.warn('失败：' + e.message); log(e); }
    finally { state.busy = false; state.abort = false; ui.setBusy(false); }
  }

  const captureDetails = new WeakMap();

  async function prepareCapture(capture, previous) { const {body,contentEl,tickers,adapter,found} = capture;
    const meta = {...capture.meta}, warnings = [...capture.warnings];
    const images = await localizeImages(body,meta,contentEl, {onProgress:(d,t)=>ui.status('图片处理 ' + d + '/' + t + '…')},previous);
    if (images.failed.length) { const list = images.failed.map(f=> '#' + pictureNumber(f.index)).join('、');
      warnings.push(images.failed.length + ' 张图片未能保存（' + list + '），保留了原始链接。');
    }
    if (cfg.imageMode === 'link' && images.total) warnings.push('保留了 ' + images.total + ' 张远程图片链接，离线可能无法显示。');
    meta.captureStatus = warnings.length || found.confidence < 0.75 ? 'needs-review' : 'captured';
    meta.captureWarnings = warnings;
    let md = buildMarkdown(meta,images.md,'',tickers);
    const htmlContent = contentEl.cloneNode(true);
    if (warnings.length) { const note = '剪藏提示：' + warnings.join('；');
      md += '\n> ' + note + '\n';
      const label = document.createElement('p');
      label.textContent = note; htmlContent.appendChild(label);
    }
    const previewHtml = buildHtml(meta,htmlContent,images);
    const html = cfg.outputFormat === 'html' || cfg.outputFormat === 'both' ? previewHtml : null;
    const plain = (contentEl.innerText || contentEl.textContent || '').replace(/\s+/g,' ').trim();
    const edges = plain.length > 150 ? [plain.slice(0,75),plain.slice(-75)] : [plain].filter(Boolean);
    const result = {md,html,previewHtml,imageMode:cfg.imageMode,assets:images.assets,meta,adapter,via:found.via, warnings,edges,imageFailures:images.failed, imageSummary:{total:images.total,localized:images.localized,failed:images.failed.length}};
    captureDetails.set(result,{capture,images});
    return result;
  }

  function applyImageRetry(edited, previous, result) { const changes = captureDetails.get(result).images.replacements;
    const pattern = new RegExp(markdownImage().source + '(（图片 #\\d+ 未保存）)?','gi');
    let text = edited.replace(pattern,(full,url,marker) => { const replacement = marker && changes.get(url);
      return replacement ? full.slice(0,-marker.length).replace('(' + url,'(' + replacement) : full;
    });
    for (const prefix of ['captureStatus: ','captureWarnings: ','> 剪藏提示：']) { const oldLine = previous.md.split('\n').find(line=>line.startsWith(prefix));
      const newLine = result.md.split('\n').find(line=>line.startsWith(prefix));
      if (oldLine) text = text.replace(oldLine,newLine || '');
    }
    return text;
  }

  /* ================================================================== *
   *  下载
   * ================================================================== */

  function filenameFor(meta) { const date = parseDate(meta.datePublished) || meta.capturedAt || nowSec();
    return escFilename(String(fmtDate(date)) + '-' + (meta.title || 'untitled'));
  }

  const ZIP_MAX_ENTRIES = 65535;
  const ZIP_MAX_BYTES = 0xffffffff; // 4GB - 1

  async function buildZip(files) { if (!files.length) throw new Error('压缩包没有可写入的文件');
    if (files.length > ZIP_MAX_ENTRIES) throw new Error('ZIP 条目过多（上限 ' + ZIP_MAX_ENTRIES + '）');
    const encoder = new TextEncoder(), locals = [], central = [];
    let offset = 0, centralSize = 0;
    const now = new Date();
    const time = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2);
    const date = ((Math.max(1980, now.getFullYear()) - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    for (const file of files) { const name = encoder.encode(file.name);
      // 图片附件在本地化阶段已读过字节、算过 CRC，直接复用不重复计算
      const bytes = file.bytes || (typeof file.data === 'string' ? encoder.encode(file.data)
        : new Uint8Array(await file.data.arrayBuffer()));
      const crc = file.crc != null ? file.crc : crc32(bytes);
      const local = new Uint8Array(30), centralEntry = new Uint8Array(46);
      const l = new DataView(local.buffer), c = new DataView(centralEntry.buffer);
      l.setUint32(0, 0x04034b50, true); l.setUint16(4, 20, true); l.setUint16(6, 0x800, true);
      l.setUint16(10, time, true); l.setUint16(12, date, true); l.setUint32(14, crc, true);
      l.setUint32(18, bytes.length, true); l.setUint32(22, bytes.length, true); l.setUint16(26, name.length, true);
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x800, true);
      c.setUint16(12, time, true); c.setUint16(14, date, true); c.setUint32(16, crc, true);
      c.setUint32(20, bytes.length, true); c.setUint32(24, bytes.length, true); c.setUint16(28, name.length, true);
      c.setUint32(42, offset, true);
      locals.push(local, name, bytes); central.push(centralEntry, name);
      offset += local.length + name.length + bytes.length;
      centralSize += centralEntry.length + name.length;
      if (offset > ZIP_MAX_BYTES) throw new Error('ZIP 超过 4GB 上限');
    }
    if (offset + centralSize + 22 > ZIP_MAX_BYTES) throw new Error('ZIP 超过 4GB 上限');
    const end = new Uint8Array(22), e = new DataView(end.buffer);
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
    e.setUint32(12, centralSize, true); e.setUint32(16, offset, true);
    return new Blob([...locals, ...central, end], { type: 'application/zip' });
  }

  async function saveFiles({md, html, assets, meta}) { const base = filenameFor(meta);
    const files = [];
    if (md && (cfg.outputFormat === 'md' || cfg.outputFormat === 'both')) files.push({ name: base + '.md', data: md });
    if (html && (cfg.outputFormat === 'html' || cfg.outputFormat === 'both')) files.push({ name: base + '.html', data: html });
    if (!files.length) throw new Error('当前结果没有所选格式的正文');
    if (assets && assets.length) { for (const a of assets) files.push({ name: a.path, data: a.blob, bytes: a.bytes, crc: a.crc });
      downloadBlob(base + '.zip', await buildZip(files));
      ui.ok('已发起 ZIP 下载（正文与 ' + assets.length + ' 张图片）；解压后阅读');
    } else { for (const file of files) downloadText(file.name, file.data);
      ui.ok('已发起 ' + files.length + ' 个正文文件下载');
    }
  }

  function downloadBlob(name,blob) { const url = URL.createObjectURL(blob), a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(()=>URL.revokeObjectURL(url),10000);
  }

  function downloadText(name,text) { downloadBlob(name,new Blob([text],{type:name.endsWith('.html') ? 'text/html;charset=utf-8' : 'text/markdown;charset=utf-8'}));
  }

  async function copyText(text) { try { await navigator.clipboard.writeText(text); return true; }
    catch (e) { const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(ta); ta.select();
      const okd = document.execCommand('copy');
      ta.remove();
      return okd;
    }
  }

  /* ================================================================== *
   *  UI
   * ================================================================== */


  const ui = (() => { let panel, elStatus, elPreview, elBtn, elOut, current=null;
    let busy=false, captureKey='', suppressEntryClick=false;
    const CSS = `
#uclip-panel{all:initial;position:fixed;z-index:2147483647;display:none;flex-direction:column;overflow:hidden;right:24px;bottom:24px;width:428px;max-width:calc(100vw - 32px);height:min(742px,calc(100dvh - 48px));max-height:calc(100dvh - 48px);border:1px solid #d6dce4;border-radius:14px;background:#fff;color:#202630;box-shadow:0 16px 52px #26344926,0 2px 8px #26344912;font:13px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color-scheme:light}
#uclip-panel,#uclip-panel *{box-sizing:border-box}#uclip-panel [hidden]{display:none!important}#uclip-panel button,#uclip-panel select,#uclip-panel input,#uclip-panel textarea{font-family:inherit}#uclip-panel button:disabled{opacity:.45;cursor:not-allowed}#uclip-panel :focus-visible{outline:2px solid #93bcfc;outline-offset:2px}
#uclip-panel .uclip-hd{display:flex;align-items:center;cursor:move;user-select:none;touch-action:none;flex:0 0 auto;padding:12px 18px;background:#fff;gap:10px;border-bottom:1px solid #e8ebef;min-height:66px}#uclip-panel .uclip-hd b{flex:1;font-weight:600;font-size:15px;color:#202630;line-height:1.45}#uclip-panel .uclip-hd b small{display:block;font-size:11px;font-weight:400;color:#687283;margin-top:2px}#uclip-panel .uclip-ic{display:flex;align-items:center;justify-content:center;flex:0 0 auto;width:30px;height:30px;font-size:14px;border-radius:8px;background:#1f6feb;color:#fff}#uclip-panel .uclip-btn{display:flex;align-items:center;justify-content:center;border:0;background:transparent;cursor:pointer;width:40px;height:34px;font-size:12px;line-height:1.4;color:#606b7b;border-radius:6px}#uclip-panel .uclip-btn:hover{background:#f0f3f7;color:#222}#uclip-panel #uclip-hide{font-size:22px;width:30px}#uclip-panel .uclip-act{padding:7px 9px;border:1px solid #d6dee8;border-radius:6px;background:#fff;color:#42546d;cursor:pointer;font-size:12px;line-height:1.5}#uclip-panel .uclip-act.pri{background:#1f6feb;border-color:#1f6feb;color:#fff}#uclip-panel .uclip-row{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px}#uclip-panel .uclip-row button{flex:1}
#uclip-panel .uclip-bd{padding:0;display:flex;flex-direction:column;flex:1;min-height:0;height:auto;overflow:hidden;overscroll-behavior:contain}#uclip-panel .uclip-review{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;display:flex;flex-direction:column;padding-bottom:8px}
#uclip-panel .review-top{padding:18px 20px 12px;flex:0 0 auto}#uclip-panel .review-context{display:flex;gap:10px;align-items:center;flex-wrap:wrap;color:#647084;font-size:11px}#uclip-panel .scope-label{background:#edf4ff;color:#1b59b7;padding:2px 7px;border-radius:4px;font-size:11px}#uclip-panel #review-title{font-size:20px;font-weight:600;line-height:1.45;letter-spacing:-.3px;margin:13px 0 8px;color:#202630;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}#uclip-panel .review-source{font-size:11px;color:#657082;white-space:normal;overflow-wrap:anywhere}#uclip-panel .review-source a{color:#526784;text-decoration:none}#uclip-panel .review-source a:hover{text-decoration:underline}#uclip-panel .review-tools{margin-top:15px;display:flex;gap:10px;align-items:center;justify-content:space-between}#uclip-panel #scope-help{font-size:11px;line-height:1.6;max-width:242px;color:#677183}#uclip-panel #clip-slot{flex:0 0 auto}#uclip-panel #uclip-clip{font-size:11px;min-width:84px;padding:5px 9px;color:#3c4a5f;border:1px solid #dbe1e9;background:#fff}#uclip-panel #uclip-clip:hover{background:#f3f6fa}
#uclip-panel .review-notice{margin:0 20px 12px;background:#fff7e9;border:1px solid #efdebf;border-radius:7px;color:#815016;padding:10px 12px;font-size:12px;flex:0 0 auto}#uclip-panel .notice-head{display:flex;gap:12px;align-items:center;justify-content:space-between}#uclip-panel .notice-head strong{font-weight:550}#uclip-panel #notice-detail{border:0;background:none;color:#815016;padding:0;font-size:11px;text-decoration:underline;text-underline-offset:3px}#uclip-panel #notice-list{padding-left:17px;margin:8px 0 0;font-size:11px;line-height:1.7}#uclip-panel #replace-gate p,#uclip-panel #scope-choice p{font-size:11px;margin:3px 0 9px}#uclip-panel #scope-options{display:grid;gap:6px;max-height:148px;overflow:auto;margin:6px 0}#uclip-panel #scope-options label{display:flex;align-items:flex-start;gap:6px;font-size:12px}#uclip-panel #scope-options .uclip-act{text-align:left}#uclip-panel #scope-extra{padding:0 20px 8px;justify-content:flex-start}#uclip-panel #preview-edges{white-space:pre-line;padding:0 20px;font-size:11px;color:#55647a;margin:0 0 8px}#uclip-panel .gate-actions{display:flex;gap:8px}#uclip-panel .gate-actions button{padding:4px 9px;border:1px solid #d4bc93;border-radius:5px;font-size:11px;background:#fff;color:#744914}
#uclip-panel .preview-deck{margin:0 20px;min-height:150px;flex:1 0 180px;display:flex;flex-direction:column;border:1px solid #e1e5eb;border-radius:8px;overflow:hidden}#uclip-panel .view-tabs{padding:0 13px;display:flex;gap:20px;align-items:center;border-bottom:1px solid #e5e9ef;background:#fafbfc;min-height:42px;flex:0 0 auto}#uclip-panel .view-tabs button{background:none;border:0;border-bottom:2px solid transparent;align-self:stretch;padding:9px 0 7px;color:#687285;font-size:12px}#uclip-panel .view-tabs button[aria-selected="true"]{color:#1c5ab5;border-bottom-color:#1f6feb;font-weight:550}#uclip-panel #edit-badge{color:#8b5b24;font-size:10px;margin-left:auto}#uclip-panel #read-view{position:relative;flex:1;min-height:150px;display:flex}#uclip-panel #read-frame{border:0;width:100%;height:100%;min-height:150px;flex:1;background:#fff}#uclip-panel .read-empty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;flex-direction:column;background:#fff;color:#4f5f73}#uclip-panel .read-empty strong{font-size:14px;font-weight:550}#uclip-panel .read-empty p{font-size:12px;color:#718095}#uclip-panel #edit-view{flex:1;min-height:150px;display:flex;flex-direction:column;background:#fbfcfd}#uclip-panel .edit-hint{margin:0;padding:9px 12px;border-bottom:1px solid #e8ecf0;color:#6c7787;font-size:10px;line-height:1.6}#uclip-panel #editor-slot{flex:1;min-height:110px;display:flex}#uclip-panel #uclip-preview{width:100%;height:100%;min-height:110px;margin:0;resize:none;border:0;border-radius:0;padding:14px;font:12px/1.65 Consolas,ui-monospace,monospace;background:#fbfcfd;color:#253247;flex:1}#uclip-panel .edit-note{margin:7px 20px 0;color:#855b29;font-size:10px}
#uclip-panel .review-footer{padding:14px 20px 16px;flex:0 0 auto;border-top:1px solid #edf0f4;background:#fff}#uclip-panel .export-choice{display:flex;gap:7px;align-items:center;flex-wrap:wrap;font-size:11px;color:#647084;margin-bottom:12px}#uclip-panel .export-choice label{flex:0 0 auto}#uclip-panel #export-format{border:0;background:#f0f3f7;color:#40536f;padding:4px 6px;border-radius:4px;font-size:11px}#uclip-panel #export-package{margin-left:auto;color:#667387;font-size:10px}#uclip-panel .export-actions{display:flex;gap:9px;align-items:stretch}#uclip-panel #copy-slot{flex:0 0 104px}#uclip-panel #export-slot{flex:1}#uclip-panel #uclip-cp,#uclip-panel #uclip-openmd{width:100%;min-height:42px;border-radius:7px;font-size:13px}#uclip-panel #uclip-cp{background:#fff;border-color:#d6dee8;color:#42546d}#uclip-panel #uclip-openmd{background:#1f6feb;border-color:#1f6feb;color:#fff;font-weight:550}#uclip-panel #uclip-openmd:hover{background:#1a5fd0}#uclip-panel .uclip-st{font-size:11px;min-height:0;margin:8px 0 0;color:#647084;line-height:1.6}#uclip-panel .uclip-st.warn{color:#86551c}#uclip-panel .uclip-st.ok{color:#357152}#uclip-panel .export-caption{display:block;font-size:10px;color:#667387;margin-top:5px}
#uclip-panel .uclip-set{display:none}#uclip-panel .uclip-set.on{display:block;position:absolute;inset:66px 0 0;background:#fff;overflow:auto;padding:16px 20px 30px;z-index:2}#uclip-panel .uclip-set label{display:block;font-size:12px;color:#43536b;margin:16px 0 5px}#uclip-panel .uclip-set input,#uclip-panel .uclip-set select{display:block;width:100%;font:12px/1.5 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;padding:8px 9px;min-height:35px;color:#35445a;background:#fff;border:1px solid #d5dee9}#uclip-panel .uclip-set .uclip-hint{margin-top:6px;font-size:11px;line-height:1.65;color:#657489}#uclip-panel .settings-head{display:flex;align-items:center;justify-content:space-between;padding-bottom:10px;border-bottom:1px solid #e5eaf1}#uclip-panel .settings-head strong{font-size:15px;font-weight:600}#uclip-panel .settings-head button{background:#f0f3f8;border:0;border-radius:5px;color:#475d7a;padding:5px 9px;font-size:12px}
#uclip-fab{display:none;position:fixed;z-index:2147483646;border:0;color:#fff;cursor:grab;align-items:center;justify-content:center;box-sizing:border-box;touch-action:none;user-select:none;width:42px;min-width:0;height:42px;border-radius:12px;right:24px;bottom:24px;background:#1f6feb;box-shadow:0 3px 12px #1f6feb2b;padding:0}#uclip-fab svg{display:block;width:22px;height:22px;pointer-events:none}#uclip-fab:hover{background:#1a5fd0}#uclip-fab:focus-visible{outline:2px solid #93bcfc;outline-offset:3px}#uclip-fab[data-dragging="true"]{cursor:grabbing;box-shadow:0 5px 18px #1f6feb45}
@media(max-width:600px){#uclip-panel{right:12px;bottom:12px;max-width:calc(100vw - 24px);height:min(742px,calc(100dvh - 24px));max-height:calc(100dvh - 24px)}#uclip-fab{right:12px;bottom:12px}#uclip-panel .review-top{padding:15px 16px 11px}#uclip-panel .preview-deck{margin:0 16px}#uclip-panel .review-footer{padding:12px 16px 14px}#uclip-panel .review-notice{margin:0 16px 10px}#uclip-panel #export-package{margin-left:0}#uclip-panel #review-title{font-size:18px}}
@media(max-height:640px){#uclip-panel .preview-deck{flex-basis:130px;min-height:130px}#uclip-panel .review-top{padding-top:12px;padding-bottom:9px}#uclip-panel .review-footer{padding-top:10px;padding-bottom:10px}#uclip-panel .export-caption{display:none}}
@media(prefers-reduced-motion:no-preference){#uclip-panel{animation:uclip-panel-in .18s ease-out}@keyframes uclip-panel-in{from{opacity:.4;transform:translateY(7px)}to{opacity:1;transform:translateY(0)}}}
`;
    const layout = `
<div class="uclip-review"><div class="review-top">
<div class="review-context"><span id="scope-label" class="scope-label">自动识别正文</span><span id="review-count">准备剪藏</span></div>
<h2 id="review-title">先核对，再留下</h2>
<div class="review-source" id="review-source">正文、原始来源和必要图片</div>
<div class="review-tools"><span id="scope-help">范围不对？在原网页选中文字后重剪。</span><span id="clip-slot"></span></div>
</div>
<div class="review-notice" id="review-notice" hidden><div class="notice-head"><strong id="notice-title"></strong><button id="notice-detail" type="button" aria-expanded="false">详情</button></div><ul id="notice-list" hidden></ul></div>
<div id="scope-choice" class="review-notice" hidden><p id="scope-instruction"></p><div id="scope-options"></div><div class="gate-actions"><button type="button" id="scope-action" class="uclip-act"></button><button type="button" id="scope-whole" class="uclip-act">剪藏整页</button></div></div>
<div id="scope-extra" class="review-tools" hidden><button type="button" id="scope-thread" class="uclip-act" hidden>选择串文帖子</button><button type="button" id="scope-page" class="uclip-act">剪藏整页</button></div>
<p id="preview-edges" hidden></p>
<div id="missing-actions" class="review-notice" hidden><button type="button" id="retry-images" class="uclip-act">重试缺失图片</button></div>
<div id="replace-gate" class="review-notice" hidden><strong>正文有修改。</strong><p>重新提取会替换这些修改。</p><div class="gate-actions"><button type="button" id="replace-cancel">保留修改</button><button type="button" id="replace-confirm">替换并重剪</button></div></div>
<div class="preview-deck">
<div class="view-tabs" role="tablist" aria-label="核对方式"><button type="button" id="read-tab" role="tab" aria-selected="true" aria-controls="read-view">正文预览</button><button type="button" id="edit-tab" role="tab" aria-selected="false" aria-controls="edit-view">编辑内容</button><span id="edit-badge" hidden>已编辑</span></div>
<div id="read-view" role="tabpanel" aria-labelledby="read-tab"><iframe id="read-frame" title="提取正文预览" sandbox=""></iframe><div class="read-empty" id="read-empty"><strong>把值得留下的内容收好</strong><p>剪藏后在这里核对正文与图片。</p></div></div>
<div id="edit-view" role="tabpanel" aria-labelledby="edit-tab" hidden><p class="edit-hint">这里是 Markdown 格式；修改会写入 Markdown 导出。</p><div id="editor-slot"></div></div>
</div>
<div id="edit-note" class="edit-note" hidden>正文有修改；HTML 快照仍为提取时的内容。</div>
</div><div class="review-footer"><div class="export-choice"><label for="export-format">保存为</label><select id="export-format"><option value="md">Markdown</option><option value="both">Markdown + HTML</option><option value="html">HTML 快照</option></select><span id="export-package">含图片时打包 ZIP</span></div><div class="export-actions"><span id="copy-slot"></span><span id="export-slot"></span></div><div id="status-slot"></div><span class="export-caption">下载发起后，可在浏览器下载记录中查看。</span></div>
<div id="settings-slot"></div>`;
    const $ = id => panel.querySelector('#'+id);
    function configKey() { const keys=['imageMode','maxImageKB','autoScroll','apiPaging', 'apiMaxPages','apiMaxItems','apiDelay','frontmatter','addSourceBlock','includeTags','collectInteractions','dedupe'];
      return JSON.stringify(keys.map(key=>cfg[key]));
    }
    const modified=()=>!!current && elPreview.value!==current.md;
    function stale(){return !!current && captureKey!==configKey();}
    function build() { const style=document.createElement('style');style.textContent=CSS;document.head.appendChild(style);
      elBtn=document.createElement('button');elBtn.id='uclip-fab';elBtn.type='button';
      elBtn.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="6" cy="6" r="3"></circle><circle cx="6" cy="18" r="3"></circle><path d="m8.12 8.12 12.88 12.88M14 10l7-7M8.12 15.88 12 12"></path></svg>';
      elBtn.title='Clip · 点击剪藏正文（'+cfg.shortcut+'）；拖动调整位置';
      elBtn.setAttribute('aria-label','Clip · 剪藏本页');
      elBtn.onclick=e=>{ if(suppressEntryClick && e && e.detail!==0){suppressEntryClick=false;e.preventDefault();return;}
        suppressEntryClick=false;return requestClip();
      };
      document.body.appendChild(elBtn);draggableEntry();
      panel=document.createElement('section');panel.id='uclip-panel';
      panel.setAttribute('aria-label','万能剪藏');panel.setAttribute('data-screen-label','浮动剪藏面板');
      const header=document.createElement('div');header.className='uclip-hd';
      header.innerHTML='<span class="uclip-ic">剪</span><b>万能剪藏<small>正文与来源，一起留下</small></b>'+ '<button type="button" class="uclip-btn" id="uclip-setbtn" aria-label="打开剪藏设置">设置</button>'+ '<button type="button" class="uclip-btn" id="uclip-hide" aria-label="收起剪藏面板">×</button>';
      const body=document.createElement('div');body.className='uclip-bd';body.innerHTML=layout;
      panel.append(header,body);document.body.appendChild(panel);
      elStatus=document.createElement('div');elStatus.id='uclip-status';elStatus.className='uclip-st';
      elStatus.setAttribute('role','status');elStatus.setAttribute('aria-live','polite');$('status-slot').appendChild(elStatus);
      elPreview=document.createElement('textarea');elPreview.id='uclip-preview';elPreview.className='uclip-pre';
      elPreview.setAttribute('aria-label','编辑剪藏 Markdown');elPreview.spellcheck=false;
      elPreview.placeholder='剪藏结果会显示在这里，可编辑后导出。';$('editor-slot').appendChild(elPreview);
      const clipButton=document.createElement('button');clipButton.id='uclip-clip';clipButton.type='button';
      clipButton.className='uclip-act';clipButton.textContent='剪藏本页';$('clip-slot').appendChild(clipButton);
      clipButton.onclick=requestClip;
      clipButton.addEventListener('mousedown',e=>{ const selection=window.getSelection();
        if(selection && selection.toString().trim().length>=20 && !panel.contains(selection.anchorNode))e.preventDefault();
      });
      const exportButton=document.createElement('button');exportButton.id='uclip-openmd';exportButton.type='button';
      exportButton.className='uclip-act pri';exportButton.textContent='保存正文';$('export-slot').appendChild(exportButton);
      exportButton.onclick=async()=>{ if(!current){warn('请先剪藏');return;}
        if(busy){warn('正在处理中，请稍候');return;}
        if(stale()){warn('设置已更改，请重新剪藏后导出。');return;}
        try {await saveFiles(Object.assign({},current,{md:elPreview.value,html:current.previewHtml || current.html}));}
        catch(e){warn('导出失败：'+e.message);}
      };
      const copyButton=document.createElement('button');copyButton.id='uclip-cp';copyButton.type='button';
      copyButton.className='uclip-act';copyButton.textContent='复制内容';$('copy-slot').appendChild(copyButton);
      copyButton.onclick=async()=>{ if(!elPreview.value)return warn('内容为空');
        const copied=await copyText(elPreview.value);status(copied?'已复制到剪贴板':'复制失败',copied?'ok':'warn');
      };
      const settings=document.createElement('div');settings.id='uclip-settings';settings.className='uclip-set';
      $('settings-slot').appendChild(settings);
      $('uclip-setbtn').onclick=()=>{ if(settings.classList.contains('on'))settings.classList.remove('on');
        else openSettings();
      };
      $('uclip-hide').onclick=()=>toggle(false);
      elOut=$('export-format');elOut.value=cfg.outputFormat;
      elOut.onchange=()=>{cfg.outputFormat=elOut.value;saveCfg();updateControls();
        if(settings.dataset.built)settings.querySelector('#s_fmt').value=cfg.outputFormat;};
      $('read-tab').onclick=()=>switchView('read');
      $('edit-tab').onclick=()=>switchView('edit');
      [$('read-tab'),$('edit-tab')].forEach(tab=>tab.addEventListener('keydown',e=>{ if(!['ArrowLeft','ArrowRight'].includes(e.key) || !current)return;
        e.preventDefault();const which=tab.id==='read-tab'?'edit':'read';switchView(which);
        $(which+'-tab').focus();
      }));
      elPreview.addEventListener('input',updateControls);
      $('notice-detail').onclick=()=>{ const open=$('notice-list').hidden;$('notice-list').hidden=!open;
        $('notice-detail').setAttribute('aria-expanded',String(open));$('notice-detail').textContent=open?'收起':'详情';
      };
      $('retry-images').onclick=async()=>{ if (!current || busy || stale()) return;
        const previous=current, details=captureDetails.get(previous);
        if (!details || !previous.imageFailures.length) return;
        const edited=modified() ? elPreview.value : null;
        state.busy=true; setBusy(true);
        try { const result=await prepareCapture(details.capture,details.images);
          state.lastClip=result;
          await showResult(result);
          if (edited !== null) { elPreview.value=applyImageRetry(edited,previous,result); updateControls(); }
        } catch(e) { warn('重试图片失败：'+e.message); }
        finally { state.busy=false; setBusy(false); }
      };
      $('scope-page').onclick=()=>requestClip(null,'page');
      $('scope-whole').onclick=()=>requestClip(null,'page');
      $('scope-thread').onclick=()=>chooseScope(pageScene(),true);
      $('replace-cancel').onclick=()=>{$('replace-gate').hidden=true;$('uclip-clip').focus();};
      $('replace-confirm').onclick=()=>{$('replace-gate').hidden=true;return clip(replacementMode);};
      document.addEventListener('keydown',e=>{ if(e.key!=='Escape' || panel.style.display==='none')return;
        if(settings.classList.contains('on')){settings.classList.remove('on');$('uclip-setbtn').focus();}
        else if(!$('replace-gate').hidden){$('replace-gate').hidden=true;$('uclip-clip').focus();}
        else toggle(false);
      });
      draggablePanel(header,panel);
      switchView('read');updateControls();updateFloatingButton();
      window.addEventListener('resize',applyFloatingPosition);
      if (pageScene().strict) { let scheduled = false;
        function refreshEntry() { if (scheduled) return;
          scheduled = true;
          requestAnimationFrame(() => { scheduled = false;
            updateFloatingButton();
          });
        }
        const observer = new MutationObserver(records => { if (records.some(({target}) => !panel.contains(target) && !elBtn.contains(target))) refreshEntry();
        });
        // 只看节点增删：characterData/attributes 会在输入和多站高频动画里引发全 DOM 扫描
        observer.observe(document.body, { childList: true, subtree: true });
        window.addEventListener('popstate', refreshEntry);
        window.navigation?.addEventListener('currententrychange', refreshEntry);
        if (!window.navigation) { let previous = location.href;
          setInterval(() => { if (previous !== location.href) { previous = location.href; refreshEntry(); } }, 400);
        }
      }
      if(typeof GM_registerMenuCommand==='function'){ GM_registerMenuCommand('剪藏本页（'+cfg.shortcut+'）',requestClip);
        GM_registerMenuCommand('查看剪藏结果',()=>toggle(true));
        GM_registerMenuCommand('剪藏设置',openSettings);
        GM_registerMenuCommand('显示 / 隐藏浮动入口',()=>{ cfg.floatingBtn=!cfg.floatingBtn;saveCfg();updateFloatingButton();
          if(settings.dataset.built)settings.querySelector('#s_floating').value=cfg.floatingBtn?'1':'0';
          status(cfg.floatingBtn?'将在可识别的正文页显示浮动入口':'已隐藏浮动入口，可用快捷键或菜单剪藏','ok');
        });
      }
    }
    function openSettings(){ if(busy)return warn('正在处理中，请稍候');
      toggle(true);
      const settings=$('uclip-settings');
      if(!settings.dataset.built){buildSettings(settings);settings.dataset.built='1';}
      settings.classList.add('on');settings.scrollTop=0;
    }
    function entryBounds(){ const right=Math.max(0,innerWidth-42-12),bottom=Math.max(0,innerHeight-42-12);
      return {left:Math.min(12,right),top:Math.min(12,bottom),right,bottom};
    }
    function applyFloatingPosition(){ const pos=cfg.floatingPosition;
      if(!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)){ elBtn.style.left='';elBtn.style.top='';elBtn.style.right='';elBtn.style.bottom='';return;
      }
      const b=entryBounds(),clamp=n=>Math.max(0,Math.min(1,n));
      elBtn.style.left=(b.left+clamp(pos.x)*(b.right-b.left))+'px';
      elBtn.style.top=(b.top+clamp(pos.y)*(b.bottom-b.top))+'px';
      elBtn.style.right='auto';elBtn.style.bottom='auto';
    }
    let fabState=null;
    function updateFloatingButton(force){
      // 面板打开时无需扫描页面；结果不变时也不重复写样式
      const can=panel.style.display!=='flex' && cfg.floatingBtn && pageScene().canClip;
      const next=can?'flex':'none';
      if(!force && next===fabState)return;
      fabState=next;elBtn.style.display=next;applyFloatingPosition();
    }
    // 浮动入口与面板共用拖拽逻辑，差异只在边界与结束回调
    function makeDraggable(target,handle,opts={}){ let drag=null;
      const move=(left,top)=>{ const p=opts.limit?opts.limit(left,top):{left,top};
        target.style.left=p.left+'px';target.style.top=p.top+'px';
        target.style.right='auto';target.style.bottom='auto';
      };
      handle.addEventListener('pointerdown',e=>{ if(e.button!==0 || e.isPrimary===false || (opts.ignore && e.target.closest(opts.ignore)))return;
        const r=target.getBoundingClientRect();
        drag={id:e.pointerId,x:e.clientX,y:e.clientY,left:r.left,top:r.top,moved:false};
        if(opts.onStart)opts.onStart();
        e.preventDefault();
        if(handle.setPointerCapture)handle.setPointerCapture(e.pointerId);
      });
      handle.addEventListener('pointermove',e=>{ if(!drag || drag.id!==e.pointerId)return;
        const dx=e.clientX-drag.x,dy=e.clientY-drag.y;
        if(!drag.moved){ if(Math.hypot(dx,dy)<(opts.threshold||0))return;
          drag.moved=true;if(opts.onMove)opts.onMove();
        }
        move(drag.left+dx,drag.top+dy);e.preventDefault();
      });
      const finish=()=>{const d=drag;drag=null;if(opts.onEnd)opts.onEnd(d);};
      handle.addEventListener('pointerup',e=>{if(drag && e.pointerId===drag.id)finish();});
      // pointercancel 视为放弃拖拽：复位抑制标记，避免吞掉后续点击
      handle.addEventListener('pointercancel',()=>{drag=null;if(opts.onCancel)opts.onCancel();});
      handle.addEventListener('lostpointercapture',e=>{if(drag && e.pointerId===drag.id)finish();});
    }
    function clampToViewport(el,left,top){ const r=el.getBoundingClientRect();
      const w=r.width || el.offsetWidth || 0,h=r.height || el.offsetHeight || 0;
      return {left:Math.max(0,Math.min(Math.max(0,innerWidth-w),left)), top:Math.max(0,Math.min(Math.max(0,innerHeight-h),top))};
    }
    function clampEntry(left,top){ const b=entryBounds();
      return {left:Math.max(b.left,Math.min(b.right,left)),top:Math.max(b.top,Math.min(b.bottom,top))};
    }
    function draggableEntry(){ makeDraggable(elBtn,elBtn,{ threshold:6,limit:clampEntry, onStart:()=>{suppressEntryClick=false;}, onMove:()=>{elBtn.dataset.dragging='true';}, onEnd:d=>{ delete elBtn.dataset.dragging;
          if(!d || !d.moved)return;
          suppressEntryClick=true;
          const b=entryBounds(),left=parseFloat(elBtn.style.left),top=parseFloat(elBtn.style.top);
          cfg.floatingPosition={x:(left-b.left)/Math.max(1,b.right-b.left),y:(top-b.top)/Math.max(1,b.bottom-b.top)};
          saveCfg();
        }, onCancel:()=>{delete elBtn.dataset.dragging;suppressEntryClick=false;}
      });
    }
    function switchView(which) { const read=which==='read';$('read-view').hidden=!read;$('edit-view').hidden=read;
      $('read-tab').setAttribute('aria-selected',String(read));$('edit-tab').setAttribute('aria-selected',String(!read));
      $('read-tab').tabIndex=read?0:-1;$('edit-tab').tabIndex=read?-1:0;
      if(!read)elPreview.focus();
    }
    function updateControls() { if(!panel)return;
      $('uclip-clip').disabled=busy;$('uclip-openmd').disabled=busy || !current || stale();
      $('uclip-cp').disabled=busy || !current;$('edit-tab').disabled=!current;
      $('retry-images').disabled=busy || stale();
      $('scope-page').disabled=busy;$('scope-thread').disabled=busy;$('scope-whole').disabled=busy;
      const missing=Boolean(current?.imageSummary.failed);
      $('missing-actions').hidden=!missing;
      $('uclip-openmd').textContent=missing?'带缺图保存':'保存正文';
      $('uclip-setbtn').disabled=busy;elOut.disabled=busy;
      const edited=modified();$('edit-badge').hidden=!edited;$('edit-note').hidden=!edited;
      $('edit-note').textContent=cfg.outputFormat==='html'?'当前仅导出 HTML，编辑内容不会写入此次导出。': cfg.outputFormat==='md'?'预览显示提取时的正文；修改会进入 Markdown 文件。': '修改会进入 Markdown；HTML 快照仍为提取时的内容。';
      $('export-package').textContent=current && current.assets.length?'ZIP · '+current.assets.length+' 张图片': current && current.imageMode==='base64'?'图片内嵌在正文中':'不含本地图片附件';
      if(stale())warn('设置已更改，请重新剪藏后导出。');
    }
    function setBusy(value){busy=value;updateControls();}
    let replacementMode = 'auto';
    function requestClip(_event, mode = 'auto') { toggle(true);
      if(busy)return warn('正在处理中，请稍候');
      if (modified()) { replacementMode = mode;
        $('replace-gate').hidden = false;
        $('replace-cancel').focus();
        return;
      }
      return clip(mode);
    }
    async function renderPreview(result) { try { const doc=new DOMParser().parseFromString(result.previewHtml || result.html || '','text/html');
        doc.querySelectorAll('script,iframe,object,embed,link,.meta,meta[http-equiv]').forEach(node=>node.remove());
        const title=doc.querySelector('h1');if(title && title.textContent.trim()===result.meta.title)title.remove();
        const assets=new Map();
        await Promise.all(result.assets.map(async asset=>assets.set(asset.path,await blobToDataUrl(asset.blob))));
        doc.querySelectorAll('img').forEach(img=>{ let src=img.getAttribute('src') || '';try{src=decodeURI(src);}catch(e){}
          if(assets.has(src))img.src=assets.get(src);
          else if(!/^data:image\//i.test(src)){ const placeholder=doc.createElement('p');placeholder.className='uclip-image-missing';
            const missing = img.dataset.uclipMissing;
            placeholder.textContent=(missing?'图片 #'+missing+' 未保存：':'图片保留为原始链接：')+(img.alt || '正文图片');
            img.replaceWith(placeholder);
          }
        });
        doc.querySelectorAll('a').forEach(a=>a.removeAttribute('href'));
        const csp=doc.createElement('meta');csp.httpEquiv='Content-Security-Policy';
        csp.content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
        doc.head.prepend(csp);
        const style=doc.createElement('style');
        style.textContent=':root{color-scheme:light}body{padding:8px 19px 28px;max-width:none;margin:0;background:#fff;color:#344054;font:14px/1.85 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}h1{font-size:18px;line-height:1.5;margin:12px 0 16px}h2{font-size:16px;border:0;padding:0;margin:22px 0 10px}p{margin:12px 0}img{max-width:100%;height:auto;border-radius:0}figure{margin:18px 0}figcaption{font-size:11px;color:#67758b}blockquote{color:#607089;border-color:#d1dce9;padding:0 12px;margin:20px 0}table{max-width:100%}pre{overflow:auto}.uclip-image-missing{padding:20px 12px;border:1px dashed #dbbe8f;color:#8a611f;background:#fff9ef;font-size:12px}';
        doc.head.appendChild(style);
        $('read-frame').srcdoc='<!doctype html>'+doc.documentElement.outerHTML;$('read-empty').hidden=true;
      } catch(e) { $('read-empty').hidden=false;$('read-empty').textContent='预览不可用，请切换到编辑内容核对。';
      }
    }
    async function showResult(result, scene = pageScene()) { current=result;captureKey=configKey();elPreview.value=result.md;
      $('review-title').textContent=result.meta.title || '未命名剪藏';
      $('review-count').textContent='约 '+result.meta.wordCount+' 字 · '+result.imageSummary.total+' 张图片';
      $('review-source').replaceChildren();
      const detail=document.createElement('span');detail.textContent=[result.meta.author,result.meta.datePublished].filter(Boolean).join(' · ');
      $('review-source').appendChild(detail);
      const source=document.createElement('a');source.href=result.meta.url;source.target='_blank';source.rel='noopener noreferrer';
      source.textContent=(detail.textContent?' · ':'')+(result.meta.domain || hostOf(result.meta.url) || '原文');
      $('review-source').appendChild(source);
      const selected=result.via==='selection';
      $('scope-label').textContent=({selection:'已选中的正文','manual:page':'整页内容', thread:'同作者串文',candidate:'已选正文'})[result.via] || '自动识别正文';
      $('scope-extra').hidden=false;$('scope-thread').hidden=!scene.thread?.length;
      const edges = $('preview-edges');
      edges.textContent = result.edges?.length ? '开头 · ' + result.edges[0] + (result.edges.length > 1 ? '\n结尾 · ' + result.edges.at(-1) : '') : '';
      edges.hidden = !edges.textContent;
      $('scope-help').textContent=selected?'只保留选中的范围；可在原网页重新选择。':'范围不对？在原网页选中文字后重剪。';
      $('uclip-clip').textContent='重新剪藏';$('replace-gate').hidden=true;
      const warnings=[...(result.warnings || [])];
      if(!warnings.length && result.meta.captureStatus==='needs-review')warnings.push('正文范围仍需人工核对。');
      $('review-notice').hidden=!warnings.length;$('notice-list').replaceChildren();
      warnings.forEach(w=>{const li=document.createElement('li');li.textContent=w;$('notice-list').appendChild(li);});
      $('notice-title').textContent=result.imageSummary.failed?result.imageSummary.failed+' 张图片未保存，离线显示可能受影响':'剪藏范围或完整性需要核对';
      $('notice-list').hidden=true;$('notice-detail').setAttribute('aria-expanded','false');$('notice-detail').textContent='详情';
      switchView('read');await renderPreview(result);updateControls();
      if(result.imageSummary.failed)warn(result.imageSummary.failed+' 张图片未能保存，请核对上方提示。');
      else if(warnings.length)warn('提取完成，请核对上方提示。');
      else ok('提取完成，可编辑后导出');
    }
    function status(t,k) {if(!elStatus)return;elStatus.textContent=t;elStatus.className='uclip-st'+(k?' '+k:'');}
    const warn=t=>status(t,'warn'),ok=t=>status(t,'ok');
    function toggle(show) { if(!panel)return;panel.style.display=show?'flex':'none';
      updateFloatingButton();
      if(show && panel.style.left)constrainPanel(panel);
      if(!show && elBtn.style.display==='flex')elBtn.focus();
    }
    function constrainPanel(box) { if(box.style.display==='none')return;
      const r=box.getBoundingClientRect(),p=clampToViewport(box,r.left,r.top);
      box.style.left=p.left+'px';box.style.top=p.top+'px';
      box.style.right='auto';box.style.bottom='auto';
    }
    function draggablePanel(header,box) { makeDraggable(box,header,{ignore:'button',limit:(left,top)=>clampToViewport(box,left,top), onStart:()=>{box.style.animation='none';}});
      window.addEventListener('resize',()=>{if(box.style.left)constrainPanel(box);});
    }
    function buildSettings(box) { box.innerHTML = `
        <label>浮动剪藏入口</label>
        <select id="s_floating"><option value="1">在可识别的正文页显示剪刀</option><option value="0">隐藏（使用快捷键或脚本菜单）</option></select>
        <div class="uclip-hint">点击图标直接剪藏；拖动可调整位置并跨页面保留。快捷键：Alt+Shift+S。</div>
        <div class="uclip-row"><button class="uclip-act" id="s_position" type="button">恢复图标默认位置</button></div>
        <label>输出格式</label>
        <select id="s_fmt"><option value="md">Markdown（推荐）</option><option value="both">Markdown + HTML 快照</option><option value="html">仅 HTML 快照</option></select>
        <label>图片处理</label>
        <select id="s_img"><option value="local">正文与图片打包 ZIP（推荐）</option><option value="base64">内嵌图片（文件较大）</option><option value="link">保留原始链接（文件最小）</option></select>
        <div class="uclip-hint">base64 会内联到正文；超限或失败的图片保留远程链接，并提示核对。</div>
        <label>单图上限（KB）</label>
        <input id="s_maxkb" type="number" min="50" step="50">
        <div class="uclip-hint">超过此大小的图片不做本地化，避免卡住和体积膨胀。</div>
        <label>自动滚动加载</label>
        <select id="s_scroll"><option value="1">开启（懒加载正文或多条收集）</option><option value="0">关闭（短页面更快）</option></select>
        <label>接口翻页（批量）</label>
        <select id="s_apipg"><option value="0">关闭（默认，按当前页剪藏）</option><option value="1">开启（按上限获取更多内容）</option></select>
        <div class="uclip-hint">仅对提供了接口数据源的站点有效（目前是雪球）。开启后会按下面的页数与间隔请求，结果受页数与条数上限限制。默认关闭。在雪球个人主页或专栏明确选择“收集多条帖子”后生效。</div>
        <label>翻页页数上限</label>
        <input id="s_apipp" type="number" min="1" max="50" step="1">
        <div class="uclip-hint">每页条数由站点决定；达到上限会保留提示。</div>
        <label>翻页最多取条数</label>
        <input id="s_apimi" type="number" min="10" step="10">
        <label>翻页请求间隔（毫秒）</label>
        <input id="s_apidl" type="number" min="600" step="100">
        <div class="uclip-hint">请求之间的最短等待时间，默认 1200 毫秒。</div>
        <label>同链接重复剪藏提醒</label>
        <select id="s_dedupe"><option value="1">提醒</option><option value="0">不提醒</option></select>
        <div class="uclip-row" style="margin-top:12px"><button class="uclip-act pri" id="s_save">保存设置</button><button class="uclip-act" id="s_reset">恢复默认</button><button class="uclip-act" id="s_clear">清空历史</button></div>`;

      const head = document.createElement('div'); head.className='settings-head';
      const title=document.createElement('strong');title.textContent='剪藏设置';
      const back=document.createElement('button');back.type='button';back.textContent='返回正文';
      back.onclick=()=>{box.classList.remove('on');panel.querySelector('#uclip-setbtn').focus();};
      head.append(title,back);box.prepend(head);
      box.querySelectorAll('label').forEach(label=>{ const input=label.nextElementSibling;
        if(input && input.id) label.htmlFor=input.id;
      });
      const $ = id => box.querySelector(id);
      const initial={s_floating:cfg.floatingBtn?'1':'0',s_fmt:cfg.outputFormat,s_img:cfg.imageMode, s_maxkb:cfg.maxImageKB,s_scroll:cfg.autoScroll?'1':'0',s_apipg:cfg.apiPaging?'1':'0', s_apipp:cfg.apiMaxPages,s_apimi:cfg.apiMaxItems,s_apidl:cfg.apiDelay,s_dedupe:cfg.dedupe?'1':'0'};
      for(const [id,value] of Object.entries(initial)) $('#'+id).value=value;
      $('#s_position').onclick=()=>{ cfg.floatingPosition=null;saveCfg();applyFloatingPosition();status('图标位置已恢复默认','ok');
      };
      $('#s_save').onclick = () => { cfg.floatingBtn = $('#s_floating').value === '1';
        cfg.outputFormat = $('#s_fmt').value;
        cfg.imageMode = $('#s_img').value;
        cfg.maxImageKB = Math.max(50, Number($('#s_maxkb').value) || DEFAULTS.maxImageKB);
        cfg.autoScroll = $('#s_scroll').value === '1';
        cfg.apiPaging = $('#s_apipg').value === '1';
        cfg.apiMaxPages = Math.min(50, Math.max(1, Number($('#s_apipp').value) || DEFAULTS.apiMaxPages));
        cfg.apiMaxItems = Math.max(10, Number($('#s_apimi').value) || DEFAULTS.apiMaxItems);
        cfg.apiDelay = Math.max(600, Number($('#s_apidl').value) || DEFAULTS.apiDelay);
        cfg.dedupe = $('#s_dedupe').value === '1';
        saveCfg();status('设置已保存','ok');
        box.classList.remove('on');elOut.value=cfg.outputFormat;updateControls();updateFloatingButton();
      };
      $('#s_reset').onclick = () => { Object.assign(cfg, DEFAULTS);saveCfg();
        box.innerHTML='';delete box.dataset.built;box.classList.remove('on');
        status('已恢复默认','ok');elOut.value=cfg.outputFormat;updateControls();updateFloatingButton();
      };
      $('#s_clear').onclick = () => { Object.keys(history).forEach(k => delete history[k]);
        saveHistory();status('历史已清空','ok');
      };
    }


    function clearScope() { $('scope-choice').hidden = true; }
    function chooseScope(scene, thread = false) { const url = location.href;
      const action = $('scope-action'), options = $('scope-options');
      const entries = thread ? scene.thread || [] : scene.candidates || [];
      const submit = mode => location.href === url ? requestClip(null,mode) : requestClip();
      $('scope-choice').hidden = false;
      options.replaceChildren();
      $('scope-instruction').textContent = thread ? '勾选要保存的同作者帖子，按页面顺序预览。' : entries.length ? '选择一条正文核对，或在原网页选中至少 20 字后重剪。' : '可在原网页选中至少 20 字后重剪。';
      $('scope-whole').hidden = !(entries.length || scene.collection);
      action.hidden = !thread && entries.length > 0;
      action.disabled = false;
      action.textContent = thread ? '预览选中串文' : scene.collection ? '收集多条帖子' : '剪藏整页';
      const checked = [];
      const update = () => { action.disabled = checked.filter(c=>c.input.checked).length < 2; };
      const threadTarget = location.pathname.match(/\/status\/(\d+)/)?.[1];
      for (const entry of entries) { const preview = entry.node.textContent.trim().replace(/\s+/g,' ').slice(0,90) || '图片正文';
        const label = [entry.author || entry.authorId,entry.id && '#' + entry.id,preview].filter(Boolean).join(' · ');
        if (thread) { const row = document.createElement('label'), input = document.createElement('input');
          input.type = 'checkbox'; input.checked = entry.id === threadTarget; input.disabled = input.checked;
          input.onchange = update;
          checked.push({input,entry}); row.append(input,document.createTextNode(label)); options.appendChild(row);
        } else { const button = document.createElement('button');
          button.type = 'button'; button.className = 'uclip-act'; button.textContent = label;
          button.onclick = () => submit({type:'candidate',entries:[entry]}); options.appendChild(button);
        }
      }
      if (thread) update();
      action.onclick = () => submit(thread ? {type:'thread',entries:checked.filter(c=>c.input.checked).map(c=>c.entry)} : scene.collection ? 'collection' : 'page');
      warn(entries.length || scene.collection ? '请选择剪藏范围。' : '未能定位正文，请选择剪藏范围。');
    }
    return {build,status,warn,ok,showResult,toggle,setBusy,requestClip,clearScope,chooseScope};
  })();

  /* ============================ 快捷键 ============================ */

  // 缓存解析结果，避免每次按键都 split
  let shortcutCache = '', shortcutMods = new Set(), shortcutKey = '';
  function shortcutSpec() { if (shortcutCache !== cfg.shortcut) { shortcutCache = cfg.shortcut;
      const parts = String(cfg.shortcut).toLowerCase().split('+');
      shortcutKey = parts.pop();
      shortcutMods = new Set(parts);
    }
    return shortcutKey;
  }

  document.addEventListener('keydown', e => { if (e.key.toLowerCase() !== shortcutSpec()) return;
    const meta = shortcutMods.has('meta') || shortcutMods.has('cmd');
    if (e.altKey !== shortcutMods.has('alt') || e.shiftKey !== shortcutMods.has('shift')) return;
    if (e.ctrlKey !== shortcutMods.has('ctrl') || e.metaKey !== meta) return;
    e.preventDefault();
    ui.requestClip();
  });

  /* ============================ 启动 ============================ */

  if (document.body) ui.build();
  else document.addEventListener('DOMContentLoaded', () => ui.build());

  // 便于排错
  window.__universalClipper = { clip, extractContent, findAdapter, html2md, getLastClip: () => state.lastClip, ADAPTERS, cfg, version: '1.5.0'
  };
  log('已启动 · 适配器', ADAPTERS.map(a => a.name).join(', '));
})();
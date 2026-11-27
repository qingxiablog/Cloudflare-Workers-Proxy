addEventListener('fetch', event => {
  event.respondWith(handleRequest(event.request));
});

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// 改写响应体后这些头必须去掉，否则浏览器会按旧的长度/编码解析
const DROPPED_RESPONSE_HEADERS = [
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'content-security-policy',
  'content-security-policy-report-only',
  'x-frame-options'
];

async function handleRequest(request) {
  const url = new URL(request.url);

  // 根路径返回入口页
  if (url.pathname === '/' || url.pathname === '') {
    return new Response(getRootHtml(), {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      }
    });
  }

  const targetUrl = parseTarget(url, request.headers.get('Cookie'));
  if (!targetUrl) {
    return jsonResponse({ error: '无法解析目标地址，请检查 URL 是否完整' }, 400);
  }

  try {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const response = await fetch(targetUrl, {
      method: request.method,
      headers: buildUpstreamHeaders(request.headers, url.origin, targetUrl),
      body: (request.method === 'GET' || request.method === 'HEAD') ? undefined : request.body,
      redirect: 'manual'
    });

    if (REDIRECT_STATUSES.has(response.status)) {
      return handleRedirect(response, targetUrl);
    }

    const headers = new Headers(response.headers);
    for (const name of DROPPED_RESPONSE_HEADERS) headers.delete(name);
    headers.set('Cache-Control', 'no-store');
    addCorsHeaders(headers);

    const status = response.status;
    const contentType = (response.headers.get('Content-Type') || '').toLowerCase();
    const finalUrl = /^https?:/i.test(response.url || '') ? response.url : targetUrl;
    const bodyAllowed = request.method !== 'HEAD' && status !== 204 && status !== 304;

    if (bodyAllowed && (contentType.includes('text/html') || contentType.includes('application/xhtml+xml'))) {
      const html = await readTextBody(response, contentType);
      headers.set('Content-Type', contentType.split(';')[0].trim() + '; charset=utf-8');
      // 记住当前站点，供路径不完整（pushState / location.href / 漏改资源）的请求补全
      headers.append('Set-Cookie',
        TARGET_COOKIE + '=' + encodeURIComponent(new URL(finalUrl).origin) + '; Path=/; HttpOnly; SameSite=Lax');
      return new Response(rewriteHtml(html, finalUrl, url.origin), {
        status,
        statusText: response.statusText,
        headers
      });
    }

    if (bodyAllowed && contentType.includes('text/css')) {
      const css = await readTextBody(response, contentType);
      headers.set('Content-Type', 'text/css; charset=utf-8');
      return new Response(rewriteCssUrls(css, finalUrl, url.origin), {
        status,
        statusText: response.statusText,
        headers
      });
    }

    return new Response(bodyAllowed ? response.body : null, {
      status,
      statusText: response.statusText,
      headers
    });
  } catch (error) {
    return jsonResponse({
      error: String((error && error.message) || error),
      target: targetUrl
    }, 502);
  }
}

/* ---------------- 目标 URL 解析 ---------------- */

// 代理地址形如 https://worker/https%3A%2F%2Fexample.com%2Fpath
// 也兼容未编码的 /https://example.com/path 和 /example.com/path
function parseTarget(url, cookieHeader) {
  const encodedPath = url.pathname.slice(1);
  const raw = safeDecode(encodedPath);
  const explicit = /^https?%3A%2F%2F/i.test(encodedPath) || /^https?:\/\//i.test(encodedPath);

  const fallback = getCookie(cookieHeader, TARGET_COOKIE);
  let fallbackOrigin = null;
  if (fallback && /^https?:\/\//i.test(fallback)) {
    try {
      fallbackOrigin = new URL(fallback).origin;
    } catch (e) {
      fallbackOrigin = null;
    }
  }

  // 明确写成完整地址、或者一眼就是域名（如直接访问 worker/a.com）时，当成新目标；
  // 其余裸路径（/favicon.ico、/about.html 等）才用记住的站点补全
  if (raw && (explicit || looksLikeHost(raw) || (!fallbackOrigin && looksLikeTarget(raw)))) {
    const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
      ? raw
      : 'https://' + raw.replace(/^\/+/, '');

    let target;
    try {
      target = new URL(candidate);
    } catch (e) {
      return null;
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;

    // 目标地址里的查询串可能被编码在路径里，也可能落在真实 query 上
    if (url.search && !/[?#]/.test(raw)) target.search = url.search;

    return target.toString();
  }

  // 路径本身不是完整地址（SPA 的 pushState、location.href、漏改的资源请求），
  // 用最近一次代理过的站点补全，而不是当成新的主机名
  if (!fallbackOrigin) return null;

  return fallbackOrigin + url.pathname + url.search;
}

const TARGET_COOKIE = 'proxy_target';

function looksLikeTarget(raw) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return true;
  const host = raw.split(/[/?#]/)[0];
  return /[.:]/.test(host);
}

// 资源文件常见后缀，用来和“裸域名”区分：/app.js、/about.html 是路径，a.com 是域名
const FILE_EXTENSIONS = new Set([
  'ico', 'js', 'mjs', 'css', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'bmp',
  'woff', 'woff2', 'ttf', 'otf', 'eot', 'mp4', 'webm', 'mp3', 'm4a', 'm3u8', 'ts',
  'pdf', 'json', 'xml', 'txt', 'html', 'htm', 'shtml', 'map', 'php', 'asp', 'aspx',
  'jsp', 'cgi', 'rss', 'atom', 'apk', 'zip'
]);

function looksLikeHost(raw) {
  // 只接受“单纯一个域名”（允许结尾斜杠和端口），避免把站内的多段路径误判成域名
  const value = raw.replace(/\/+$/, '');
  if (!value || value.includes('/') || /\s/.test(value)) return false;

  const hostname = value.replace(/:\d+$/, '');
  if (hostname.toLowerCase() === 'localhost') return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return true;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(hostname)) return false;

  const tld = hostname.split('.').pop().toLowerCase();
  // 顶级域必须是字母；带常见资源后缀（且不是真域名）的按路径处理
  return /^[a-z]{2,}$/.test(tld) && !FILE_EXTENSIONS.has(tld);
}

function getCookie(header, name) {
  if (!header) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return safeDecode(part.slice(index + 1).trim());
  }
  return null;
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch (e) {
    try {
      return decodeURI(value);
    } catch (e2) {
      return value;
    }
  }
}

// response.text() 一律按 UTF-8 解码，GBK 等老页面会乱码，这里按声明的 charset 解码
async function readTextBody(response, contentType) {
  const match = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType || '');
  const charset = match ? match[1].toLowerCase() : '';
  if (charset && charset !== 'utf-8' && charset !== 'utf8') {
    const buffer = await response.arrayBuffer();
    try {
      return new TextDecoder(charset).decode(buffer);
    } catch (e) {
      return new TextDecoder('utf-8').decode(buffer);
    }
  }
  return response.text();
}

/* ---------------- 请求 / 响应头 ---------------- */

function buildUpstreamHeaders(incoming, workerOrigin, targetUrl) {
  const headers = new Headers();
  for (const [name, value] of incoming) {
    const lower = name.toLowerCase();
    if (lower.startsWith('cf-') || lower === 'host' || lower === 'accept-encoding' || lower === 'content-length') {
      continue;
    }
    headers.set(name, value);
  }

  // 不把代理自己的记录 cookie 转发给源站
  const cookie = headers.get('Cookie');
  if (cookie) {
    const cleaned = cookie.split(';')
      .filter(part => !part.trim().startsWith(TARGET_COOKIE + '='))
      .join(';')
      .trim();
    if (cleaned) headers.set('Cookie', cleaned);
    else headers.delete('Cookie');
  }

  // 把代理地址还原成目标地址，避免源站的防盗链 / CSRF 校验拒绝
  const referer = headers.get('Referer');
  if (referer) {
    const mapped = unproxyUrl(referer, workerOrigin);
    if (mapped) headers.set('Referer', mapped);
  }

  const origin = headers.get('Origin');
  if (origin) {
    if (origin === workerOrigin) {
      headers.set('Origin', new URL(targetUrl).origin);
    } else {
      const mapped = unproxyUrl(origin, workerOrigin);
      if (mapped) headers.set('Origin', mapped);
    }
  }

  return headers;
}

function unproxyUrl(value, workerOrigin) {
  if (!value || !value.startsWith(workerOrigin + '/')) return null;
  const raw = safeDecode(value.slice(workerOrigin.length + 1));
  return /^https?:\/\//i.test(raw) ? raw : null;
}

function handleRedirect(response, targetUrl) {
  const headers = new Headers(response.headers);
  for (const name of DROPPED_RESPONSE_HEADERS) headers.delete(name);

  const location = headers.get('Location');
  if (location) {
    try {
      headers.set('Location', '/' + encodeURIComponent(new URL(location, targetUrl).toString()));
    } catch (e) {
      headers.delete('Location');
    }
  }

  headers.set('Cache-Control', 'no-store');
  addCorsHeaders(headers);

  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

function corsHeaders() {
  const headers = new Headers();
  addCorsHeaders(headers);
  return headers;
}

function addCorsHeaders(headers) {
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
  headers.set('Access-Control-Allow-Headers', '*');
  headers.set('Access-Control-Expose-Headers', '*');
}

function jsonResponse(data, status) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });
}

/* ---------------- HTML / CSS 链接改写 ---------------- */

const URL_ATTRIBUTE_RE = /\b(href|src|action|formaction|poster|data-src|data-original|data-href|srcset)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"'`]+))/gi;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hostNames(hostname) {
  const host = hostname.toLowerCase();
  const bare = host.replace(/^www\./, '');
  return Array.from(new Set([host, bare, 'www.' + bare])).sort((a, b) => b.length - a.length);
}

function rewriteHtml(html, pageUrl, workerOrigin) {
  const page = new URL(pageUrl);
  const prefix = workerOrigin + '/' + encodeURIComponent(page.origin);

  // <meta> CSP 会拦掉注入脚本；<base> 会把相对链接重新指向源站
  html = html.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, '');
  html = html.replace(/<base\b[^>]*>/gi, '');

  // 源站绝对地址整体替换（脚本里的绝对 URL 也要换，否则脚本会直接访问源站）
  html = replaceOriginUrls(html, page, workerOrigin);

  // <script> 内容原样保留：只在标签段和内联样式里改写，
  // 否则会把内联 JS 里的字符串拼接（如 '... href="' + u + '"'）改坏
  const blockRe = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
  let result = '';
  let last = 0;
  let match;
  while ((match = blockRe.exec(html))) {
    result += rewriteMarkup(html.slice(last, match.index), prefix, page, workerOrigin);
    result += rewriteBlock(match[0], prefix, page, workerOrigin);
    last = blockRe.lastIndex;
  }
  result += rewriteMarkup(html.slice(last), prefix, page, workerOrigin);

  return injectRuntime(result, pageUrl, workerOrigin);
}

function replaceOriginUrls(text, page, workerOrigin) {
  const hostPattern = hostNames(page.hostname).map(escapeRegExp).join('|');
  return text
    .replace(new RegExp('https?://(?:' + hostPattern + ')(?![\\w.-])', 'gi'),
      match => workerOrigin + '/' + encodeURIComponent(match))
    .replace(new RegExp('(?<![\\w:.-])//(?:' + hostPattern + ')(?![\\w.-])', 'gi'),
      match => workerOrigin + '/' + encodeURIComponent(page.protocol + match));
}

// 普通 HTML 片段：改写标签属性，以及内联 style 里的 url(...)
function rewriteMarkup(segment, prefix, page, workerOrigin) {
  segment = rewriteAttributeList(segment, prefix, page);
  return rewriteCssUrls(segment, page.href, workerOrigin);
}

// <script> / <style> 块：属性照常改写，样式内容改写 url()，脚本内容不动
function rewriteBlock(block, prefix, page, workerOrigin) {
  const match = /^<(script|style)\b([^>]*)>([\s\S]*?)<\/\1\s*>$/i.exec(block);
  if (!match) return block;

  const tag = match[1];
  const attrs = rewriteAttributeList(match[2], prefix, page);
  const content = tag.toLowerCase() === 'style'
    ? rewriteCssUrls(match[3], page.href, workerOrigin)
    : match[3];

  return '<' + tag + attrs + '>' + content + '</' + tag + '>';
}

function rewriteAttributeList(text, prefix, page) {
  return text.replace(URL_ATTRIBUTE_RE, (match, name, doubleQuoted, singleQuoted, unquoted) => {
    if (doubleQuoted !== undefined) return name + '="' + rewriteAttribute(name, doubleQuoted, prefix, page) + '"';
    if (singleQuoted !== undefined) return name + "='" + rewriteAttribute(name, singleQuoted, prefix, page) + "'";
    return name + '=' + rewriteAttribute(name, unquoted, prefix, page);
  });
}

function rewriteAttribute(name, value, prefix, page) {
  if (!value) return value;

  if (name.toLowerCase() === 'srcset') {
    return value.split(',').map(part => {
      const trimmed = part.trim();
      if (!trimmed || /^data:/i.test(trimmed)) return part;
      const match = /^(\S+)([\s\S]*)$/.exec(trimmed);
      const mapped = mapLocalUrl(match[1], prefix, page);
      return mapped === match[1] ? part : mapped + match[2];
    }).join(',');
  }

  return mapLocalUrl(value.trim(), prefix, page);
}

// 相对 / 根相对地址统一解析成“代理前缀 + 路径”，顺带保留查询串和锚点
function mapLocalUrl(value, prefix, page) {
  if (!value) return value;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return value;         // 带协议或其他 scheme
  if (value.startsWith('//')) return value;                       // 协议相对
  if (value.startsWith('#') || value.startsWith('\\')) return value;
  try {
    const abs = new URL(value, page);
    return prefix + abs.pathname + abs.search + abs.hash;
  } catch (e) {
    return value;
  }
}

const CSS_URL_RE = /url\(\s*(["']?)([^"')\s][^"')]*?)\1\s*\)/gi;

function rewriteCssUrls(css, baseUrl, workerOrigin) {
  const base = new URL(baseUrl);
  const prefix = workerOrigin + '/' + encodeURIComponent(base.origin);
  const hostPattern = hostNames(base.hostname).map(escapeRegExp).join('|');

  css = css.replace(new RegExp('https?://(?:' + hostPattern + ')(?![\\w.-])', 'gi'),
    match => workerOrigin + '/' + encodeURIComponent(match));
  css = css.replace(new RegExp('(?<![\\w:.-])//(?:' + hostPattern + ')(?![\\w.-])', 'gi'),
    match => workerOrigin + '/' + encodeURIComponent(base.protocol + match));

  return css
    .replace(CSS_URL_RE, (match, quote, value) => {
      const mapped = mapCssUrl(value, prefix, base);
      return mapped === value ? match : 'url(' + quote + mapped + quote + ')';
    })
    .replace(/(@import\s+)(["'])([^"']+)\2/gi, (match, head, quote, value) => {
      const mapped = mapCssUrl(value, prefix, base);
      return mapped === value ? match : head + quote + mapped + quote;
    });
}

function mapCssUrl(value, prefix, base) {
  if (!value) return value;
  if (/^(data:|blob:|about:|javascript:|#)/i.test(value)) return value;
  if (value.startsWith('//')) return value;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return value;           // 外站绝对地址
  try {
    const abs = new URL(value, base);
    return prefix + abs.pathname + abs.search + abs.hash;
  } catch (e) {
    return value;
  }
}

/* ---------------- 注入运行时代码 ---------------- */

// 兜住 JS 动态生成的请求和链接：fetch / XHR / window.open / 点击事件
function runtime(cfg) {
  var WORKER = cfg.worker;
  var TARGET = cfg.target;
  var BASE = cfg.base;
  var targetHost = new URL(TARGET).hostname.toLowerCase().replace(/^www\./, '');

  function isTarget(u) {
    return (u.protocol === 'http:' || u.protocol === 'https:') &&
      u.hostname.toLowerCase().replace(/^www\./, '') === targetHost;
  }

  function proxify(u) {
    return WORKER + '/' + encodeURIComponent(u);
  }

  function parse(u) {
    try {
      return new URL(u, BASE);
    } catch (e) {
      return null;
    }
  }

  function mapUrl(u) {
    if (typeof u !== 'string') return u;
    var abs = parse(u);
    if (!abs) return u;

    // 已经指向代理自身的地址不再处理（包括已经改写过的链接）
    if (abs.origin === window.location.origin) {
      var raw = abs.pathname.slice(1);
      try {
        raw = decodeURIComponent(raw);
      } catch (e) {
        raw = '';
      }
      if (/^https?:\/\//i.test(raw)) return u;
    }

    return isTarget(abs) ? proxify(abs.href) : u;
  }

  var nativeFetch = window.fetch;
  if (nativeFetch) {
    window.fetch = function (input, init) {
      try {
        if (typeof input === 'string' || input instanceof URL) {
          return nativeFetch.call(this, mapUrl(String(input)), init);
        }
        if (typeof Request !== 'undefined' && input instanceof Request) {
          var mapped = mapUrl(input.url);
          if (mapped !== input.url) return nativeFetch.call(this, new Request(mapped, input), init);
        }
      } catch (e) {}
      return nativeFetch.apply(this, arguments);
    };
  }

  var nativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    if (typeof url === 'string') {
      try {
        arguments[1] = mapUrl(url);
      } catch (e) {}
    }
    return nativeOpen.apply(this, arguments);
  };

  var nativeWindowOpen = window.open;
  if (nativeWindowOpen) {
    window.open = function (url) {
      if (typeof url === 'string') {
        try {
          arguments[0] = mapUrl(url);
        } catch (e) {}
      }
      return nativeWindowOpen.apply(window, arguments);
    };
  }

  document.addEventListener('click', function (event) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    var el = event.target;
    while (el && el.tagName !== 'A') el = el.parentNode;
    if (!el || !el.getAttribute) return;

    var href = el.getAttribute('href');
    if (!href || /^(#|javascript:|mailto:|tel:|data:|blob:)/i.test(href)) return;

    var mapped = mapUrl(href);
    if (mapped !== href) {
      event.preventDefault();
      if (el.target && el.target !== '_self') {
        window.open(mapped, el.target);
      } else {
        window.location.href = mapped;
      }
    }
  }, true);
}

function injectRuntime(html, pageUrl, workerOrigin) {
  const cfg = JSON.stringify({
    worker: workerOrigin,
    target: new URL(pageUrl).origin,
    base: pageUrl
  });
  const tag = '<script>(' + runtime.toString() + ')(' + cfg + ');</script>';
  const head = /<head\b[^>]*>/i.exec(html);
  if (head) {
    const at = head.index + head[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  }
  return tag + html;
}

/* ---------------- 入口页 ---------------- */

function getRootHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>代理中转</title>
  <meta name="description" content="输入域名，经由 Cloudflare Workers 中转打开网站。">
  <link rel="icon" href="data:,">
  <style>
    :root {
      --bg: #e8ebe9;
      --ink: #101619;
      --muted: #5d6a6d;
      --line: #b9c3c0;
      --accent: #d6402c;
      --btn-bg: #101619;
      --btn-fg: #f5f7f5;
      --btn-hover: #243035;
      color-scheme: light dark;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0d1214;
        --ink: #e9eeec;
        --muted: #94a1a3;
        --line: #2b3538;
        --accent: #ff6b52;
        --btn-bg: #e9eeec;
        --btn-fg: #0d1214;
        --btn-hover: #cfd7d4;
      }
    }
    * { box-sizing: border-box; }
    html, body { height: 100%; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--ink);
      font-family: "PingFang SC", "Microsoft YaHei", "Noto Sans SC", system-ui, -apple-system, sans-serif;
      display: grid;
      grid-template-rows: auto 1fr auto;
      min-height: 100%;
      -webkit-font-smoothing: antialiased;
    }
    ::selection { background: var(--accent); color: #fff; }
    .bar, .stage, .foot { padding-inline: clamp(20px, 5vw, 56px); }
    .bar {
      display: flex;
      align-items: center;
      gap: 10px;
      padding-block: 22px;
      font-size: 15px;
      font-weight: 600;
      letter-spacing: 0.02em;
    }
    .bar svg { display: block; }
    .stage {
      display: flex;
      flex-direction: column;
      justify-content: center;
      width: 100%;
      max-width: 1080px;
      margin-inline: auto;
      padding-block: clamp(24px, 6vh, 64px);
    }
    .headline {
      margin: 0;
      font-size: clamp(2.5rem, 7vw, 4.75rem);
      font-weight: 700;
      letter-spacing: -0.045em;
      line-height: 1.04;
    }
    .sub {
      margin: 18px 0 0;
      max-width: 32em;
      font-size: clamp(0.95rem, 1.4vw, 1.0625rem);
      line-height: 1.7;
      color: var(--muted);
    }
    .route { margin-top: clamp(40px, 8vh, 72px); }
    .field-row { display: flex; align-items: stretch; gap: 14px; }
    .field {
      flex: 1 1 auto;
      min-width: 0;
      display: flex;
      align-items: baseline;
      gap: 2px;
      padding: 6px 0 8px;
    }
    .scheme, #target {
      font-family: ui-monospace, "SF Mono", "Cascadia Mono", Consolas, "Liberation Mono", monospace;
      font-size: clamp(1.375rem, 3vw, 2rem);
      line-height: 1.3;
    }
    .scheme { color: var(--muted); user-select: none; white-space: nowrap; }
    .scheme[hidden] { display: none; }
    #target {
      flex: 1 1 auto;
      min-width: 0;
      border: 0;
      background: transparent;
      color: var(--ink);
      caret-color: var(--accent);
      padding: 0;
      outline: none;
    }
    #target::placeholder { color: var(--muted); opacity: 0.65; }
    .go {
      flex: none;
      align-self: stretch;
      border: 0;
      border-radius: 2px;
      background: var(--btn-bg);
      color: var(--btn-fg);
      font: inherit;
      font-size: 16px;
      font-weight: 600;
      padding: 0 clamp(22px, 3vw, 34px);
      cursor: pointer;
      transition: transform 120ms ease, background-color 120ms ease;
    }
    .go:hover { background: var(--btn-hover); }
    .go:active { transform: translateY(1px); }
    .go:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
    .rail {
      position: relative;
      height: 2px;
      margin-top: 12px;
      background: var(--line);
      transition: background-color 160ms ease;
    }
    .rail .node {
      position: absolute;
      top: 50%;
      width: 7px;
      height: 7px;
      border-radius: 50%;
      transform: translateY(-50%);
      background: var(--line);
      transition: background-color 160ms ease, border-color 160ms ease;
    }
    .rail .node:first-child { left: 0; }
    .rail .node:last-child {
      right: 0;
      width: 9px;
      height: 9px;
      background: transparent;
      border: 2px solid var(--line);
    }
    .rail.ready { background: var(--ink); }
    .rail.ready .node:first-child { background: var(--ink); }
    .rail.ready .node:last-child { background: var(--accent); border-color: var(--accent); }
    .route:focus-within .rail:not(.ready) { background: var(--accent); }
    .route:focus-within .rail:not(.ready) .node:first-child { background: var(--accent); }
    .hint {
      margin: 14px 0 0;
      font-family: ui-monospace, "SF Mono", "Cascadia Mono", Consolas, "Liberation Mono", monospace;
      font-size: 0.8125rem;
      color: var(--muted);
      overflow-wrap: anywhere;
    }
    .hint b { color: var(--ink); font-weight: 500; }
    .foot {
      display: flex;
      flex-wrap: wrap;
      gap: 8px 28px;
      justify-content: space-between;
      padding-block: 22px 26px;
      font-size: 0.8125rem;
      color: var(--muted);
    }
    .sr-only {
      position: absolute;
      width: 1px;
      height: 1px;
      margin: -1px;
      padding: 0;
      overflow: hidden;
      clip: rect(0 0 0 0);
      white-space: nowrap;
      border: 0;
    }
    .reveal { animation: rise 420ms cubic-bezier(0.2, 0.7, 0.3, 1) both; }
    .reveal.delay { animation-delay: 80ms; }
    @keyframes rise {
      from { opacity: 0; transform: translateY(10px); }
      to { opacity: 1; transform: translateY(0); }
    }
    @media (prefers-reduced-motion: reduce) {
      .reveal, .reveal.delay { animation: none; }
      .go, .rail, .rail .node { transition: none; }
    }
    @media (max-width: 560px) {
      .field-row { flex-direction: column; gap: 18px; }
      .go { padding-block: 14px; }
    }
  </style>
</head>
<body>
  <header class="bar">
    <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
      <rect x="1.5" y="1.5" width="13" height="13" rx="2" fill="none" stroke="currentColor" stroke-width="1.6"></rect>
      <rect x="6.5" y="6.5" width="12" height="12" rx="2" fill="currentColor"></rect>
    </svg>
    <span>代理中转</span>
  </header>

  <main class="stage">
    <h1 class="headline reveal">打开任意网站</h1>
    <p class="sub reveal delay">直接输入域名就好，协议会自动补齐；需要 http:// 的站点请写全。</p>

    <form id="open-form" class="route reveal delay" autocomplete="off" novalidate>
      <label class="sr-only" for="target">目标地址</label>
      <div class="field-row">
        <div class="field">
          <span class="scheme" id="scheme">https://</span>
          <input id="target" name="target" type="text" inputmode="url" enterkeyhint="go" spellcheck="false" autocapitalize="off" autocomplete="off" placeholder="a.com" aria-describedby="hint">
        </div>
        <button class="go" type="submit" title="在新标签页打开">打开</button>
      </div>
      <div class="rail" id="rail" aria-hidden="true"><span class="node"></span><span class="node"></span></div>
      <p class="hint" id="hint"><span id="hint-lead">输入域名后按回车</span> <b id="preview" hidden>a.com</b></p>
    </form>
  </main>

  <footer class="foot">
    <span>新标签页打开，内容不经过服务器存储</span>
    <span>经由 Cloudflare Workers 转发</span>
  </footer>

  <script>
    (function () {
      var form = document.getElementById('open-form');
      var input = document.getElementById('target');
      var scheme = document.getElementById('scheme');
      var preview = document.getElementById('preview');
      var lead = document.getElementById('hint-lead');
      var rail = document.getElementById('rail');

      function schemeEnd(value) {
        var at = value.indexOf('://');
        if (at < 1) return 0;
        var head = value.slice(0, at);
        if (!/^[a-z][a-z0-9+.-]*$/i.test(head)) return 0;
        return at + 3;
      }

      function destination() {
        var value = input.value.trim();
        if (!value) return '';
        return schemeEnd(value) ? value : 'https://' + value;
      }

      function sync() {
        var value = input.value;
        scheme.hidden = schemeEnd(value) !== 0;
        var dest = destination();
        if (dest) {
          lead.textContent = '将打开';
          preview.textContent = dest;
          preview.hidden = false;
          rail.classList.add('ready');
        } else {
          lead.textContent = '输入域名后按回车';
          preview.hidden = true;
          rail.classList.remove('ready');
        }
      }

      form.addEventListener('submit', function (event) {
        event.preventDefault();
        var dest = destination();
        if (!dest) {
          input.focus();
          return;
        }
        window.open(window.location.origin + '/' + encodeURIComponent(dest), '_blank');
      });

      input.addEventListener('input', sync);
      sync();
      input.focus();
    })();
  </script>
</body>
</html>`;
}

/**
 * The gateway dashboard (ADR 0024), served at GET /dashboard: choose the model for each route, and see tokens used,
 * tokens remaining and cost. One self-contained page (no external files), so the strict Content-Security-Policy
 * below applies. The page holds no data itself; it calls /v1/admin/* with the token the operator types in.
 * The client script avoids template literals so it can live inside this one.
 */

export function dashboardCsp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "connect-src 'self'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

const STYLE = `
:root {
  --bg: #f6f7f9; --panel: #ffffff; --text: #1b1f24; --muted: #5d6673; --line: #dfe3e8;
  --accent: #2f6fde; --accent-soft: #e6eefc; --good: #1f8a4c; --warn: #b86e00; --bad: #c2362f; --bar: #2f6fde;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #111418; --panel: #1a1e24; --text: #e7eaee; --muted: #9aa3ae; --line: #2c323a;
    --accent: #6c9cf0; --accent-soft: #1f2b40; --good: #4cc27f; --warn: #e3a440; --bad: #f07068; --bar: #6c9cf0;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
header { padding: 20px 16px 8px; max-width: 1100px; margin: 0 auto; display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; }
h1 { font-size: 20px; margin: 0; }
h1 small { display: block; font-size: 13px; font-weight: 400; color: var(--muted); }
h2 { font-size: 16px; margin: 0 0 4px; }
main { max-width: 1100px; margin: 0 auto; padding: 8px 16px 40px; display: grid; gap: 16px; }
section { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 16px; min-width: 0; }
.hint { color: var(--muted); font-size: 13px; margin: 0 0 12px; }
.row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
input, select, button { font: inherit; color: var(--text); background: var(--panel); border: 1px solid var(--line); border-radius: 6px; padding: 6px 10px; }
button { cursor: pointer; }
button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.tabs button[aria-pressed="true"] { background: var(--accent-soft); border-color: var(--accent); }
#token { width: 260px; max-width: 100%; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin: 12px 0; }
.card { border: 1px solid var(--line); border-radius: 8px; padding: 12px; }
.card .label { color: var(--muted); font-size: 13px; }
.card .value { font-size: 22px; font-weight: 600; font-variant-numeric: tabular-nums; }
.card .sub { color: var(--muted); font-size: 12px; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
th, td { text-align: left; padding: 8px 6px; border-bottom: 1px solid var(--line); vertical-align: middle; }
th { color: var(--muted); font-weight: 500; font-size: 13px; }
td.num, th.num { text-align: right; }
.meter { height: 8px; background: var(--line); border-radius: 4px; overflow: hidden; min-width: 90px; }
.meter > span { display: block; height: 100%; background: var(--good); }
.meter.warn > span { background: var(--warn); }
.meter.over > span { background: var(--bad); }
.tag { display: inline-block; white-space: nowrap; font-size: 12px; padding: 1px 6px; border-radius: 4px; background: var(--accent-soft); color: var(--accent); }
.tag.bad { background: transparent; color: var(--bad); border: 1px solid var(--bad); }
.status { min-height: 20px; font-size: 13px; color: var(--muted); }
.status.error { color: var(--bad); }
#chart { width: 100%; height: 120px; display: block; border-bottom: 1px solid var(--line); }
#chart rect { fill: var(--bar); }
.axis { display: flex; justify-content: space-between; color: var(--muted); font-size: 12px; margin-top: 4px; }
td select { width: 100%; max-width: 440px; }
tr.group th { padding-top: 14px; font-size: 13px; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
table.catalogue td.hint { min-width: 220px; }
.nowrap { white-space: nowrap; }
td .hint { margin: 4px 0 0; }
.row .hint { margin: 0; }
@media (max-width: 600px) {
  table.stack, table.stack tbody, table.stack tr, table.stack td { display: block; width: 100%; }
  table.stack thead { display: none; }
  table.stack td { border-bottom: 0; padding: 4px 0; }
  table.stack tr { border-bottom: 1px solid var(--line); padding: 8px 0; }
  table.stack td:first-child { font-weight: 600; }
  table.stack td[data-label]::before { content: attr(data-label) ": "; color: var(--muted); font-size: 13px; }
  table.stack td.empty { display: none; }
  table.catalogue td.hint { min-width: 0; }
  table.stack tr.group th { display: block; }
}
.hidden { display: none; }
.mt { margin-top: 16px; }
.spread { justify-content: space-between; }
#app { display: grid; gap: 16px; }
#app.hidden { display: none; }
`;

const SCRIPT = `
(function () {
  var KEY = 'cw-gateway-token';
  var ROUTE_LABELS = { default: 'Default (any task without its own)', author: 'AI Author', heal: 'Healing agent', triage: 'Triage agent' };
  var view = 'month';
  var models = [];
  var timer = null;
  var $ = function (id) { return document.getElementById(id); };
  var nf = new Intl.NumberFormat('en-US');
  function money(n) { return n === 0 ? '$0.00' : n < 0.01 ? '<$0.01' : '$' + n.toFixed(2); }
  function token() { try { return sessionStorage.getItem(KEY) || ''; } catch (e) { return ''; } }
  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === 'text') node.textContent = attrs[k]; else if (k === 'class') node.className = attrs[k]; else node.setAttribute(k, attrs[k]);
    });
    (children || []).forEach(function (c) { if (c) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return node;
  }
  function status(message, isError) { var s = $('status'); s.textContent = message || ''; s.className = 'status' + (isError ? ' error' : ''); }
  function api(method, path, body) {
    var init = { method: method, headers: { authorization: 'Bearer ' + token() } };
    if (body !== undefined) { init.headers['content-type'] = 'application/json'; init.body = JSON.stringify(body); }
    return fetch(path, init).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) throw new Error((data.error && data.error.message) || ('HTTP ' + res.status));
        return data;
      });
    });
  }
  function isFree(m) { return Boolean(m.price) && m.price.input === 0 && m.price.output === 0; }
  function priceText(m) {
    if (!m.price) return 'no price set';
    if (isFree(m)) return 'free';
    return '$' + m.price.input + ' in / $' + m.price.output + ' out per million tokens';
  }
  function shortPrice(m) { return !m.price ? 'no price' : isFree(m) ? 'free' : '$' + m.price.input + ' / $' + m.price.output; }
  function optionText(m) { return m.label + ' (' + shortPrice(m) + ')' + (m.available ? '' : ' - key missing'); }
  // Groups in the order they first appear, each with its models.
  function grouped(list) {
    var order = [], by = {};
    list.forEach(function (m) {
      if (!by[m.group]) { by[m.group] = []; order.push(m.group); }
      by[m.group].push(m);
    });
    return order.map(function (g) { return { group: g, models: by[g] }; });
  }

  function renderModels(data) {
    models = data.models;
    var body = $('routes'); body.textContent = '';
    Object.keys(ROUTE_LABELS).forEach(function (route) {
      var current = data.routes[route];
      var select = el('select', { 'aria-label': 'Model for ' + ROUTE_LABELS[route] });
      if (route !== 'default') select.appendChild(el('option', { value: '', text: 'Same as default' }));
      grouped(models).forEach(function (g) {
        var og = el('optgroup', { label: g.group });
        g.models.forEach(function (m) {
          var o = el('option', { value: m.name, text: optionText(m) });
          if (m.name === current) o.selected = true;
          og.appendChild(o);
        });
        select.appendChild(og);
      });
      select.addEventListener('change', function () {
        var chosen = select.value || null;
        api('PUT', '/v1/admin/routes/' + route, { model: chosen }).then(function (r) {
          status('Saved: ' + ROUTE_LABELS[route] + ' now uses ' + (chosen ? labelOf(chosen) : 'the default model') + '.');
          renderModels({ models: models, routes: r.routes });
        }).catch(function (e) { status(e.message, true); load(); });
      });
      var m = current ? models.filter(function (x) { return x.name === current; })[0] : null;
      var note = m && !m.available ? el('span', { class: 'tag bad', text: 'Set ' + m.keyEnv + ' on the gateway' }) : null;
      var about = m && m.note ? el('div', { class: 'hint', text: m.note }) : null;
      body.appendChild(el('tr', {}, [el('td', { text: ROUTE_LABELS[route] }), el('td', {}, [select, ' ', note, about])]));
    });
    renderCatalogue();
  }
  function renderCatalogue() {
    var onlyReady = $('only-ready').checked;
    var shown = models.filter(function (m) { return m.available || !onlyReady; });
    var ready = models.filter(function (m) { return m.available; }).length;
    $('catalogue-count').textContent = ready + ' of ' + models.length + ' models have their key set';
    var list = $('catalogue'); list.textContent = '';
    if (shown.length === 0) list.appendChild(el('tr', {}, [el('td', { colspan: '4', text: 'No model has its key set on the gateway yet.' })]));
    grouped(shown).forEach(function (g) {
      list.appendChild(el('tr', { class: 'group' }, [el('th', { colspan: '4', scope: 'colgroup', text: g.group })]));
      g.models.forEach(function (m) {
        list.appendChild(el('tr', {}, [
          el('td', {}, [el('strong', { text: m.label }), isFree(m) ? ' ' : null, isFree(m) ? el('span', { class: 'tag', text: 'free' }) : null, el('div', { class: 'hint', text: m.model })]),
          el('td', { 'data-label': 'Price per million tokens, in / out', class: 'nowrap', text: shortPrice(m) }),
          el('td', { 'data-label': 'Key' }, [m.available ? el('span', { class: 'tag', text: 'ready' }) : el('span', { class: 'tag bad', text: (m.keyEnv || 'key') + ' not set' })]),
          m.note ? el('td', { class: 'hint', text: m.note }) : el('td', { class: 'empty' }),
        ]));
      });
    });
  }
  function labelOf(name) { var m = models.filter(function (x) { return x.name === name; })[0]; return m ? m.label : name; }

  function card(label, value, sub) {
    return el('div', { class: 'card' }, [el('div', { class: 'label', text: label }), el('div', { class: 'value', text: value }), sub ? el('div', { class: 'sub', text: sub }) : null]);
  }
  function meter(budget) {
    var ratio = budget.tokens > 0 ? budget.used / budget.tokens : 1;
    var m = el('div', { class: 'meter' + (ratio >= 1 ? ' over' : ratio >= 0.8 ? ' warn' : ''), role: 'img', 'aria-label': Math.round(ratio * 100) + '% of budget used' }, [el('span')]);
    m.firstChild.style.width = Math.min(100, Math.round(ratio * 100)) + '%';
    return m;
  }
  function chart(days) {
    var svg = $('chart'); while (svg.firstChild) svg.removeChild(svg.firstChild);
    var ns = 'http://www.w3.org/2000/svg';
    // Bars stretch to the full width (preserveAspectRatio none); the day labels are HTML below the chart.
    var w = days.length * 10, h = 100, max = Math.max.apply(null, days.map(function (d) { return d.tokens; }).concat([1]));
    svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
    svg.setAttribute('preserveAspectRatio', 'none');
    days.forEach(function (d, i) {
      var bh = h * d.tokens / max;
      var r = document.createElementNS(ns, 'rect');
      r.setAttribute('x', String(i * 10 + 1)); r.setAttribute('y', String(h - bh));
      r.setAttribute('width', '8'); r.setAttribute('height', String(d.tokens > 0 ? Math.max(1, bh) : 0));
      var t = document.createElementNS(ns, 'title'); t.textContent = d.day + ': ' + nf.format(d.tokens) + ' tokens, ' + money(d.cost);
      r.appendChild(t); svg.appendChild(r);
    });
    $('axis-from').textContent = days.length ? days[0].day : '';
    $('axis-to').textContent = days.length > 1 ? days[days.length - 1].day : '';
  }
  function renderUsage(r) {
    var t = r.totals;
    var cards = $('cards'); cards.textContent = '';
    cards.appendChild(card('Tokens used', nf.format(t.tokens), nf.format(t.inputTokens) + ' in, ' + nf.format(t.outputTokens) + ' out'));
    cards.appendChild(t.remaining === undefined
      ? card('Tokens remaining', 'No budget', 'Set budget: in the gateway file')
      : card('Tokens remaining', nf.format(t.remaining), 'of ' + nf.format(t.budgeted) + ' budgeted, current periods'));
    cards.appendChild(card('Cost', money(t.cost), r.unpricedUse ? 'Some models have no price, so this is a minimum' : 'US dollars, from model prices'));
    cards.appendChild(card('Calls', nf.format(t.calls), nf.format(t.cachedCalls) + ' from cache, ' + nf.format(t.failedCalls) + ' failed or refused'));
    $('range').textContent = r.from === r.to ? r.from + ' (UTC)' : r.from + ' to ' + r.to + ' (UTC)';
    chart(r.days);

    var pb = $('projects'); pb.textContent = '';
    if (r.projects.length === 0) pb.appendChild(el('tr', {}, [el('td', { colspan: '5', text: 'No calls in this period yet.' })]));
    r.projects.forEach(function (p) {
      var b = p.budget;
      pb.appendChild(el('tr', {}, [
        el('td', { text: p.project === '-' ? '(no project named)' : p.project }),
        el('td', { class: 'num', text: nf.format(p.calls) }),
        el('td', { class: 'num', text: nf.format(p.tokens) }),
        el('td', { class: 'num', text: money(p.cost) }),
        el('td', {}, b ? [meter(b), el('div', { class: 'hint', text: nf.format(b.used) + ' of ' + nf.format(b.tokens) + ' per ' + b.per + ', ' + nf.format(b.remaining) + ' left, resets ' + b.resets.slice(0, 10) })] : [el('span', { class: 'hint', text: 'no budget' })]),
      ]));
    });
    var mb = $('models'); mb.textContent = '';
    if (r.models.length === 0) mb.appendChild(el('tr', {}, [el('td', { colspan: '5', text: 'No calls in this period yet.' })]));
    r.models.forEach(function (m) {
      mb.appendChild(el('tr', {}, [
        el('td', { text: m.label }),
        el('td', { class: 'num', text: nf.format(m.calls) }),
        el('td', { class: 'num', text: nf.format(m.inputTokens) }),
        el('td', { class: 'num', text: nf.format(m.outputTokens) }),
        el('td', { class: 'num', text: m.priced ? money(m.cost) : 'no price' }),
      ]));
    });
  }

  function load() {
    if (!token()) { $('app').classList.add('hidden'); status('Enter the gateway token (CW_GATEWAY_TOKEN) to see models and usage.'); return; }
    $('app').classList.remove('hidden');
    Promise.all([api('GET', '/v1/admin/models'), api('GET', '/v1/admin/usage?view=' + view)]).then(function (res) {
      renderModels(res[0]); renderUsage(res[1]);
      $('updated').textContent = 'Updated ' + new Date().toLocaleTimeString();
      if ($('status').className.indexOf('error') >= 0) status('');
    }).catch(function (e) { status(e.message, true); });
  }

  $('connect').addEventListener('click', function () {
    try { sessionStorage.setItem(KEY, $('token').value.trim()); } catch (e) { /* private mode: keep for this page only */ }
    $('token').value = ''; status(''); load();
  });
  $('only-ready').addEventListener('change', function () { if (models.length) renderCatalogue(); });
  $('token').addEventListener('keydown', function (e) { if (e.key === 'Enter') $('connect').click(); });
  $('signout').addEventListener('click', function () { try { sessionStorage.removeItem(KEY); } catch (e) { /* ignore */ } load(); });
  Array.prototype.forEach.call(document.querySelectorAll('.tabs button'), function (b) {
    b.addEventListener('click', function () {
      view = b.getAttribute('data-view');
      Array.prototype.forEach.call(document.querySelectorAll('.tabs button'), function (x) { x.setAttribute('aria-pressed', String(x === b)); });
      load();
    });
  });
  load();
  timer = setInterval(load, 30000);
})();
`;

export function dashboardHtml(nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI Gateway</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<header>
  <h1>Chainwright AI gateway<small>Models, tokens and cost</small></h1>
  <div class="row">
    <input id="token" type="password" placeholder="Gateway token" autocomplete="off" aria-label="Gateway token">
    <button id="connect" class="primary">Connect</button>
    <button id="signout">Forget token</button>
  </div>
</header>
<main>
  <div id="status" class="status" role="status"></div>
  <div id="app" class="hidden">
    <section aria-labelledby="models-h">
      <h2 id="models-h">AI model</h2>
      <p class="hint">Choose the model that answers each kind of call. Changes apply to the next call and are saved on the gateway.</p>
      <div class="table-wrap"><table class="stack"><thead><tr><th>Used for</th><th>Model</th></tr></thead><tbody id="routes"></tbody></table></div>
      <details class="mt"><summary>All models</summary>
        <div class="row spread mt"><span class="hint" id="catalogue-count"></span><label class="hint"><input type="checkbox" id="only-ready"> Only models whose key is set</label></div>
        <div class="table-wrap"><table class="catalogue stack"><thead><tr><th>Model</th><th>Price per million tokens (in / out)</th><th>Key</th><th>Good to know</th></tr></thead><tbody id="catalogue"></tbody></table></div>
        <p class="hint">Add models or change prices under <code>models:</code> in the gateway file. Keys are set on the gateway, never here.</p>
      </details>
    </section>
    <section aria-labelledby="usage-h">
      <div class="row spread">
        <h2 id="usage-h">Usage</h2>
        <div class="row tabs" role="group" aria-label="Period">
          <button data-view="today" aria-pressed="false">Today</button>
          <button data-view="month" aria-pressed="true">This month</button>
          <button data-view="30d" aria-pressed="false">Last 30 days</button>
        </div>
      </div>
      <p class="hint"><span id="range"></span> <span id="updated"></span></p>
      <div id="cards" class="cards"></div>
      <svg id="chart" role="img" aria-label="Tokens per day"></svg>
      <div class="axis"><span id="axis-from"></span><span id="axis-to"></span></div>
      <h2 class="mt">By project</h2>
      <div class="table-wrap"><table><thead><tr><th>Project</th><th class="num">Calls</th><th class="num">Tokens</th><th class="num">Cost</th><th>Budget (current period)</th></tr></thead><tbody id="projects"></tbody></table></div>
      <h2 class="mt">By model</h2>
      <div class="table-wrap"><table><thead><tr><th>Model</th><th class="num">Calls</th><th class="num">Input tokens</th><th class="num">Output tokens</th><th class="num">Cost</th></tr></thead><tbody id="models"></tbody></table></div>
    </section>
  </div>
</main>
<script nonce="${nonce}">${SCRIPT}</script>
</body>
</html>
`;
}

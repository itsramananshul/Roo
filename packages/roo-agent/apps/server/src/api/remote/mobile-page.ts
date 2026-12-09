/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The phone page served by the remote gateway at /remote.
 *
 * It is a single self-contained document on purpose: the gateway must work on
 * a plain LAN address with no build step, no bundler and no CDN, and the page
 * talks only to the allowlisted /remote/api/* proxy. The JavaScript is written
 * without template literals so the whole document stays one readable TS string.
 */
export const REMOTE_MOBILE_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#f7f8fb">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="Roo">
<link rel="manifest" href="/remote/manifest.webmanifest">
<title>Roo Remote</title>
<style>
  :root{color-scheme:light dark;--bg:#f7f8fb;--card:#fff;--ink:#16202f;--muted:#5b6676;--line:#e3e7ee;--brand:#0254ec;--danger:#c02626}
  @media (prefers-color-scheme:dark){:root{--bg:#0e1116;--card:#161b23;--ink:#eef2f7;--muted:#9aa5b5;--line:#242c38;--brand:#5b8dff}}
  *{box-sizing:border-box}
  html,body{height:100%}
  body{margin:0;font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--ink)}
  header{position:sticky;top:0;display:flex;align-items:center;gap:8px;padding:12px 16px;background:var(--card);border-bottom:1px solid var(--line);z-index:5}
  header b{font-size:17px}
  header .spacer{flex:1}
  button{font:inherit;border:1px solid var(--line);background:var(--card);color:var(--ink);border-radius:9px;padding:8px 12px;cursor:pointer}
  button.primary{background:var(--brand);border-color:var(--brand);color:#fff}
  button.danger{background:transparent;border-color:var(--danger);color:var(--danger)}
  button:disabled{opacity:.45;cursor:default}
  input,textarea,select{font:inherit;width:100%;padding:10px;border:1px solid var(--line);border-radius:9px;background:var(--card);color:var(--ink)}
  main{max-width:760px;margin:0 auto;padding:14px;padding-bottom:96px}
  .row{display:flex;gap:8px;align-items:center}
  .card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px;margin-bottom:10px}
  .muted{color:var(--muted);font-size:12px}
  .item{display:block;width:100%;text-align:left;background:var(--card);border:1px solid var(--line);border-radius:11px;padding:11px 12px;margin-bottom:8px}
  .item b{display:block;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .pill{display:inline-block;font-size:11px;padding:2px 8px;border-radius:999px;background:#0254ec1a;color:var(--brand)}
  .pill.run{background:#0f7a4d1a;color:#0f7a4d}
  .bubble{max-width:92%;padding:10px 12px;border-radius:12px;margin:8px 0;white-space:pre-wrap;overflow-wrap:anywhere}
  .user{background:var(--brand);color:#fff;margin-left:auto}
  .bot{background:var(--card);border:1px solid var(--line)}
  .tools{font:12px/1.4 ui-monospace,Menlo,monospace;color:var(--muted);border:1px solid var(--line);border-radius:8px;padding:6px 8px;margin:6px 0}
  footer{position:fixed;left:0;right:0;bottom:0;background:var(--bg);padding:10px 14px calc(10px + env(safe-area-inset-bottom));border-top:1px solid var(--line)}
  footer .inner{max-width:760px;margin:0 auto;display:flex;gap:8px;align-items:flex-end}
  footer textarea{resize:none;max-height:120px;min-height:44px}
  .hidden{display:none!important}
  .err{color:var(--danger);font-size:13px;margin:6px 0}
  .title{font-size:15px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .center{text-align:center;margin:30vh auto 0;max-width:340px;padding:0 16px}
  #asks{max-width:760px;margin:10px auto 0;padding:0 14px}
  .ask{border-color:var(--brand);box-shadow:0 0 0 1px var(--brand) inset}
  .ask .q{margin:6px 0 8px;white-space:pre-wrap;overflow-wrap:anywhere;font-weight:600}
  .ask .actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
</style>
</head>
<body>
<header>
  <b>Roo</b><span class="spacer"></span>
  <span class="muted" id="conn"></span>
  <button id="screenBtn" class="hidden">Screen</button>
  <button id="unpair" class="hidden">Unpair</button>
</header>

<section id="asks" class="hidden" aria-live="polite"></section>

<main id="pairView" class="hidden">
  <div class="card">
    <h3 style="margin:4px 0 8px">Pair this phone</h3>
    <p class="muted">On the computer, open Settings &rarr; Phone control, show the QR code, then scan it or type the code here.</p>
    <label class="muted">Pairing code</label>
    <input id="pairCode" inputmode="numeric" placeholder="6-digit code" autocomplete="one-time-code">
    <label class="muted" style="display:block;margin-top:8px">Device name</label>
    <input id="pairName" placeholder="My phone">
    <div style="margin-top:10px"><button class="primary" id="pairBtn">Pair</button></div>
    <div class="err" id="pairErr"></div>
  </div>
</main>

<main id="listView" class="hidden">
  <div class="card">
    <div class="row" style="margin-bottom:8px">
      <div style="flex:1">
        <div style="font-weight:600">New conversation</div>
        <div class="muted">Pick the agent this chat stays pinned to.</div>
      </div>
    </div>
    <select id="targetPick"></select>
    <div style="margin-top:8px"><button class="primary" id="newChat">Start</button></div>
  </div>
  <div class="row" style="margin:0 0 8px">
    <span class="muted" style="flex:1">Conversations</span>
    <button id="refresh">Refresh</button>
  </div>
  <div id="sessions"></div>
  <div class="err" id="listErr"></div>
</main>

<main id="chatView" class="hidden">
  <div class="row" style="margin-bottom:8px">
    <button id="back">&larr;</button>
    <span class="title" id="chatTitle">Conversation</span>
    <span class="spacer" style="flex:1"></span>
    <span class="pill hidden" id="runPill">running</span>
  </div>
  <div id="messages"></div>
  <div id="tools"></div>
  <div class="err" id="chatErr"></div>
</main>

<footer id="composer" class="hidden">
  <div class="inner">
    <textarea id="input" rows="1" placeholder="Ask or tell the agent what to do&#8230;"></textarea>
    <button class="primary" id="send">Send</button>
    <button id="stop" class="hidden">Stop</button>
  </div>
</footer>

<div id="screenView" class="hidden" style="position:fixed;inset:0;z-index:20;display:flex;flex-direction:column;gap:10px;padding:12px;background:var(--bg)">
  <div class="row">
    <button id="screenClose">&larr;</button>
    <span class="title" style="flex:1">Screen</span>
    <select id="screenMode" style="width:auto">
      <option value="tab">Tab</option>
      <option value="desktop">Whole screen</option>
    </select>
  </div>
  <img id="screenImg" alt="Live screen" style="flex:1;width:100%;min-height:0;object-fit:contain;background:#000;border:1px solid var(--line);border-radius:10px">
  <div class="err" id="screenErr"></div>
</div>

<script>
(function(){
  var DEG = 576;
  var $ = function(id){ return document.getElementById(id); };
  var token = localStorage.getItem('bos.remote.token');
  var current = null;      // conversation id
  var currentTarget = null; // {type, agentId|providerId}
  var streaming = false;
  var abortStream = null;

  function authHeaders(extra){
    var headers = extra || {};
    headers.authorization = 'Bearer ' + token;
    if (!headers['content-type']) headers['content-type'] = 'application/json';
    return headers;
  }

  function show(view){
    var views = ['pairView','listView','chatView'];
    for (var i=0;i<views.length;i++) $(views[i]).classList.add('hidden');
    $(view).classList.remove('hidden');
    $('composer').classList.toggle('hidden', view !== 'chatView');
    $('unpair').classList.toggle('hidden', view === 'pairView');
    $('screenBtn').classList.toggle('hidden', view === 'pairView');
    $('conn').textContent = view === 'pairView' ? 'not paired' : 'paired';
  }

  /* ---------- screen view ---------- */

  var screenTimer = null;
  var screenObjectUrl = null;
  var screenOpen = false;

  function screenStop(){
    screenOpen = false;
    if (screenTimer) { clearTimeout(screenTimer); screenTimer = null; }
    if (screenObjectUrl) { URL.revokeObjectURL(screenObjectUrl); screenObjectUrl = null; }
    $('screenView').classList.add('hidden');
    $('screenImg').removeAttribute('src');
    $('screenErr').textContent = '';
  }

  /* Pulls one still per tick. The token travels in the header, never the URL. */
  function screenStart(){
    if (screenTimer) { clearTimeout(screenTimer); screenTimer = null; }
    var tick = async function(){
      if (!screenOpen) return;
      var mode = $('screenMode').value;
      try {
        var response = await fetch('/remote/screen/' + (mode === 'desktop' ? 'desktop' : 'tab'), {
          headers: { authorization: 'Bearer ' + token },
          cache: 'no-store'
        });
        if (response.status === 401) { logout(); screenStop(); return; }
        if (!response.ok) {
          var body = {};
          try { body = await response.json(); } catch (e) {}
          throw new Error(body.error || ('screen failed (' + response.status + ')'));
        }
        var blob = await response.blob();
        var next = URL.createObjectURL(blob);
        $('screenImg').src = next;
        if (screenObjectUrl) URL.revokeObjectURL(screenObjectUrl);
        screenObjectUrl = next;
        $('screenErr').textContent = '';
      } catch (error) {
        $('screenErr').textContent = error.message;
      }
      if (screenOpen) screenTimer = setTimeout(tick, $('screenMode').value === 'desktop' ? 400 : 650);
    };
    tick();
  }

  $('screenBtn').onclick = function(){
    screenOpen = true;
    $('screenView').classList.remove('hidden');
    $('screenErr').textContent = '';
    screenStart();
  };
  $('screenClose').onclick = screenStop;
  $('screenMode').onchange = function(){ if (screenOpen) screenStart(); };

  function logout(){
    localStorage.removeItem('bos.remote.token');
    token = null;
    asksKey = '';
    $('asks').innerHTML = '';
    $('asks').classList.add('hidden');
    show('pairView');
  }

  async function api(path, options){
    options = options || {};
    var response = await fetch(path, { method: options.method || 'GET', headers: authHeaders(options.headers), body: options.body });
    if (response.status === 401) { logout(); throw new Error('pairing required'); }
    if (!response.ok) {
      var message = 'Request failed (' + response.status + ')';
      try { var body = await response.json(); message = body.error || message; } catch (e) {}
      throw new Error(message);
    }
    if (response.status === 204) return null;
    return response.json();
  }

  function esc(text){
    var div = document.createElement('div');
    div.textContent = text == null ? '' : String(text);
    return div.innerHTML;
  }

  /* crypto.randomUUID needs a secure context, which a plain LAN address is
     not; getRandomValues works there, so fall back to a v4 layout by hand. */
  function newId(){
    if (window.crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    var bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    var hex = '0123456789abcdef';
    var out = '';
    for (var i=0;i<16;i++) {
      if (i===4 || i===6 || i===8 || i===10) out += '-';
      out += hex[bytes[i] >> 4] + hex[bytes[i] & 15];
    }
    return out;
  }

  function scrollBottom(){ window.scrollTo(0, document.body.scrollHeight); }

  /* ---------- pairing ---------- */

  async function pair(){
    $('pairErr').textContent = '';
    try {
      var response = await fetch('/remote/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: $('pairCode').value, name: $('pairName').value || 'Phone' })
      });
      var body = await response.json().catch(function(){ return {}; });
      if (!response.ok) {
        throw new Error(body.error || (body.enabled === false ? 'Remote access is off on the computer' : 'pairing failed'));
      }
      token = body.token;
      localStorage.setItem('bos.remote.token', token);
      show('listView');
      await loadTargets();
      await loadSessions();
    } catch (error) {
      $('pairErr').textContent = error.message;
    }
  }
  $('pairBtn').onclick = pair;
  $('unpair').onclick = function(){ if (confirm('Unpair this phone?')) logout(); };

  /* ---------- targets ---------- */

  async function loadTargets(){
    var pick = $('targetPick');
    var options = [];
    try {
      var agents = await api('/remote/api/agents');
      var list = agents.agents || [];
      for (var i=0;i<list.length;i++) {
        var agent = list[i];
        options.push({
          value: JSON.stringify({ type: agent.type, agentId: agent.id }),
          label: agent.name + ' (' + agent.type + ')' + (agent.modelId ? ' · ' + agent.modelId : '')
        });
      }
    } catch (error) { /* providers can still be listed */ }
    try {
      var providers = await api('/remote/api/providers');
      var rows = providers.providers || [];
      for (var j=0;j<rows.length;j++) {
        var provider = rows[j];
        if (provider.kind !== 'llm') continue;
        options.push({
          value: JSON.stringify({ type: 'browseros', providerId: provider.id }),
          label: provider.name + (provider.modelId ? ' · ' + provider.modelId : '')
        });
      }
    } catch (error) { /* agents alone are enough */ }
    if (!options.length) {
      pick.innerHTML = '<option value="">No agents or providers connected</option>';
      return;
    }
    var html = '';
    for (var k=0;k<options.length;k++) {
      html += '<option value="' + esc(options[k].value) + '">' + esc(options[k].label) + '</option>';
    }
    pick.innerHTML = html;
  }

  /* ---------- conversation list ---------- */

  function targetLabel(conv){
    var target = conv.targetType + (conv.agentId ? ' · ' + conv.agentId.slice(0,8) : '');
    if (conv.providerId) target += ' · ' + conv.providerId;
    if (conv.modelId) target += ' · ' + conv.modelId;
    return target;
  }

  async function loadSessions(){
    try {
      var data = await api('/remote/api/conversations');
      var running = {};
      try {
        var runs = await api('/remote/api/chat/runs');
        var ids = runs.conversationIds || [];
        for (var r=0;r<ids.length;r++) running[ids[r]] = true;
      } catch (error) {}
      var conversations = data.conversations || [];
      var html = '';
      for (var i=0;i<conversations.length;i++) {
        var conv = conversations[i];
        var title = conv.lastUserMessage || 'New conversation';
        html += '<button class="item" data-id="' + esc(conv.id) + '">' +
          '<b>' + esc(title) + '</b>' +
          '<span class="muted">' + esc(targetLabel(conv)) + '</span> ' +
          (running[conv.id] ? '<span class="pill run">running</span>' : '') +
          '</button>';
      }
      $('sessions').innerHTML = html || '<p class="muted">No conversations yet.</p>';
      var buttons = document.querySelectorAll('#sessions .item');
      for (var b=0;b<buttons.length;b++) {
        buttons[b].onclick = function(){ openConversation(this.getAttribute('data-id')); };
      }
      $('listErr').textContent = '';
    } catch (error) {
      if (String(error.message).indexOf('pairing') >= 0) return;
      $('listErr').textContent = error.message;
    }
  }
  $('refresh').onclick = loadSessions;

  /* ---------- rendering ---------- */

  function renderToolLine(part){
    var name = part.toolName || String(part.type || 'tool').replace(/^tool-/, '');
    var state = part.state || '';
    return '<div class="tools">' + esc(name) + (state ? ' · ' + esc(state) : '') + '</div>';
  }

  function renderMessages(messages){
    var out = '';
    for (var i=0;i<(messages || []).length;i++) {
      var message = messages[i];
      if (message.role !== 'user' && message.role !== 'assistant') continue;
      var parts = message.parts || [];
      var text = '';
      var tools = '';
      for (var j=0;j<parts.length;j++) {
        var part = parts[j];
        if (part.type === 'text' && part.text) text += part.text;
        else if (String(part.type).indexOf('tool-') === 0 || part.type === 'dynamic-tool') tools += renderToolLine(part);
      }
      if (!text && !tools) continue;
      out += '<div class="bubble ' + (message.role === 'user' ? 'user' : 'bot') + '">' + tools + esc(text) + '</div>';
    }
    $('messages').innerHTML = out || '<p class="muted">No messages yet.</p>';
    scrollBottom();
  }

  function addLiveBubble(){
    var live = document.createElement('div');
    live.className = 'bubble bot';
    live.textContent = '…';
    $('messages').appendChild(live);
    scrollBottom();
    return live;
  }

  function setRunUi(running){
    streaming = running;
    $('send').disabled = running;
    $('stop').classList.toggle('hidden', !running);
    $('runPill').classList.toggle('hidden', !running);
  }

  /* ---------- chat ---------- */

  async function openConversation(id){
    current = id;
    show('chatView');
    $('chatTitle').textContent = 'Conversation';
    $('messages').innerHTML = '';
    $('tools').innerHTML = '';
    setRunUi(false);

    try {
      var saved = await api('/remote/api/conversations/' + id);
      var conv = saved.conversation;
      if (conv) {
        currentTarget = targetFromConversation(conv);
        $('chatTitle').textContent = conv.lastUserMessage || 'Conversation';
      }
    } catch (error) { /* a brand-new conversation has no stored row yet */ }

    try {
      var snapshot = await api('/remote/api/chat/' + id + '/state');
      if (snapshot && snapshot.messages && snapshot.messages.length) {
        renderMessages(snapshot.messages);
      } else if (!$('messages').innerHTML) {
        $('messages').innerHTML = '<p class="muted">No messages yet.</p>';
      }
      if (snapshot && snapshot.status === 'running' && snapshot.runId) {
        setRunUi(true);
        followStream('/remote/api/chat/' + id + '/stream?runId=' + encodeURIComponent(snapshot.runId));
      }
    } catch (error) {
      if (!$('messages').innerHTML) $('messages').innerHTML = '<p class="muted">No messages yet.</p>';
    }
  }

  function targetFromConversation(conv){
    if (conv.targetType === 'browseros') {
      return conv.providerId ? { type: 'browseros', providerId: conv.providerId } : null;
    }
    if (!conv.agentId) return null;
    return { type: conv.targetType, agentId: conv.agentId };
  }

  /* Parses the AI SDK UI-message stream and paints it into one live bubble. */
  async function followStream(url, live){
    abortStream = new AbortController();
    try {
      var response = await fetch(url, { headers: { authorization: 'Bearer ' + token }, signal: abortStream.signal });
      if (response.status === 401) { logout(); return; }
      if (response.status === 204) return;
      if (!response.ok) throw new Error('stream failed (' + response.status + ')');
      var reader = response.body.getReader();
      var decoder = new TextDecoder();
      var buffer = '';
      var text = '';
      for (;;) {
        var read = await reader.read();
        if (read.done) break;
        buffer += decoder.decode(read.value, { stream: true });
        var at;
        while ((at = buffer.indexOf('\\n\\n')) >= 0) {
          var chunk = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          var lines = chunk.split('\\n');
          for (var i=0;i<lines.length;i++) {
            if (lines[i].indexOf('data:') !== 0) continue;
            var data = lines[i].slice(5).trim();
            if (!data || data === '[DONE]') continue;
            var event;
            try { event = JSON.parse(data); } catch (e) { continue; }
            if (event.type === 'text-delta') {
              text += event.delta || '';
              if (live) { live.textContent = text; scrollBottom(); }
            } else if (event.type === 'tool-input-start' || event.type === 'tool-input-available') {
              if (event.toolName) {
                $('tools').insertAdjacentHTML('beforeend', '<div class="tools">' + esc(event.toolName) + '</div>');
                scrollBottom();
              }
            } else if (event.type === 'error') {
              $('chatErr').textContent = event.errorText || 'The run failed';
            }
          }
        }
      }
    } catch (error) {
      if (String(error.name) !== 'AbortError') $('chatErr').textContent = error.message;
    } finally {
      abortStream = null;
      setRunUi(false);
    }
  }

  async function send(){
    var text = $('input').value.trim();
    if (!text || streaming || !current) return;
    if (!currentTarget) {
      $('chatErr').textContent = 'Pick an agent for this conversation first.';
      return;
    }
    $('input').value = '';
    $('chatErr').textContent = '';
    var messages = $('messages');
    if (messages.querySelector('.muted')) messages.innerHTML = '';
    messages.insertAdjacentHTML('beforeend', '<div class="bubble user">' + esc(text) + '</div>');
    scrollBottom();
    var live = addLiveBubble();
    setRunUi(true);

    try {
      var response = await fetch('/remote/api/chat', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          target: currentTarget,
          conversationId: current,
          message: text,
          memoryEnabled: true
        })
      });
      if (response.status === 401) { logout(); return; }
      if (!response.ok) {
        var body = await response.json().catch(function(){ return {}; });
        throw new Error((body.error && body.error.message) || body.error || ('request failed (' + response.status + ')'));
      }
      // The POST response is the live stream; feed it through the same parser.
      abortStream = new AbortController();
      var reader = response.body.getReader();
      var decoder = new TextDecoder();
      var buffer = '';
      var accumulated = '';
      for (;;) {
        var read = await reader.read();
        if (read.done) break;
        buffer += decoder.decode(read.value, { stream: true });
        var at;
        while ((at = buffer.indexOf('\\n\\n')) >= 0) {
          var chunk = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          var lines = chunk.split('\\n');
          for (var i=0;i<lines.length;i++) {
            if (lines[i].indexOf('data:') !== 0) continue;
            var data = lines[i].slice(5).trim();
            if (!data || data === '[DONE]') continue;
            var event;
            try { event = JSON.parse(data); } catch (e) { continue; }
            if (event.type === 'text-delta' || event.type === 'reasoning-delta') {
              if (event.type === 'text-delta' && event.delta) {
                accumulated += event.delta;
                live.textContent = accumulated;
                scrollBottom();
              }
            } else if (event.type === 'tool-input-start' || event.type === 'tool-input-available') {
              if (event.toolName) $('tools').insertAdjacentHTML('beforeend', '<div class="tools">' + esc(event.toolName) + '</div>');
            } else if (event.type === 'error') {
              $('chatErr').textContent = event.errorText || 'The run failed';
            }
          }
        }
      }
    } catch (error) {
      $('chatErr').textContent = error.message;
    } finally {
      abortStream = null;
      setRunUi(false);
      await openConversation(current);
    }
  }
  $('send').onclick = send;
  $('input').addEventListener('keydown', function(event){
    if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); send(); }
  });
  $('stop').onclick = async function(){
    if (!current) return;
    try { await api('/remote/api/chat/' + current + '/stop', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); }
    catch (error) { $('chatErr').textContent = error.message; }
    if (abortStream) abortStream.abort();
    setRunUi(false);
  };
  $('back').onclick = function(){
    if (abortStream) abortStream.abort();
    current = null;
    currentTarget = null;
    show('listView');
    loadSessions();
  };
  $('newChat').onclick = async function(){
    var pick = $('targetPick');
    if (!pick.value) return;
    try {
      var target = JSON.parse(pick.value);
      var id = newId();
      current = id;
      currentTarget = target;
      show('chatView');
      $('chatTitle').textContent = 'New conversation';
      $('messages').innerHTML = '<p class="muted">No messages yet.</p>';
      $('tools').innerHTML = '';
      $('chatErr').textContent = '';
      setRunUi(false);
      $('input').focus();
    } catch (error) {
      $('listErr').textContent = error.message;
    }
  };

  /* ---------- questions from the agent (ask_user) ----------
     The agent's run is paused until one of these is answered, here or in
     the side panel. Polled through the allowlisted proxy; the cards are
     rebuilt only when the set of open questions changes, so typing into
     one is never interrupted by a refresh. */

  var asksKey = '';
  var asksSeen = {};

  async function loadAsks(){
    if (!token) return;
    try {
      var data = await api('/remote/api/ask-user/pending');
      renderAsks(data.requests || []);
    } catch (error) { /* the next tick retries */ }
  }

  function askLabel(kind){
    if (kind === 'approval') return 'Approval needed';
    if (kind === 'takeover') return 'Take over a tab';
    return 'Question';
  }

  function renderAsks(requests){
    var box = $('asks');
    var key = requests.map(function(r){ return r.id; }).join(',');
    if (key === asksKey) return;
    asksKey = key;
    var fresh = false;
    var html = '';
    for (var i=0;i<requests.length;i++) {
      var r = requests[i];
      if (!asksSeen[r.id]) { asksSeen[r.id] = true; fresh = true; }
      html += '<div class="card ask" data-id="' + esc(r.id) + '" data-kind="' + esc(r.kind) + '">';
      html += '<span class="pill">' + esc(askLabel(r.kind)) + '</span>';
      html += '<div class="q">' + esc(r.question) + '</div>';
      if (r.page && (r.page.title || r.page.url)) {
        html += '<div class="muted">' + esc(r.page.title || r.page.url) + '</div>';
      }
      if (r.kind === 'question') {
        if (r.choices && r.choices.length) {
          html += '<div class="actions">';
          for (var c=0;c<r.choices.length;c++) {
            html += '<button data-act="choice" data-choice="' + esc(r.choices[c]) + '">' + esc(r.choices[c]) + '</button>';
          }
          html += '</div>';
        }
        html += '<textarea rows="2" placeholder="Type an answer" style="margin-top:8px"></textarea>';
        html += '<div class="actions"><button class="primary" data-act="send">Send</button><button data-act="skip">Skip</button></div>';
      } else if (r.kind === 'approval') {
        html += '<textarea rows="1" placeholder="Optional note"></textarea>';
        html += '<div class="actions"><button class="primary" data-act="approve">Approve</button><button class="danger" data-act="deny">Deny</button></div>';
      } else {
        html += '<div class="muted">Finish it in the tab on the computer (Screen shows it here), then press Done.</div>';
        html += '<textarea rows="1" placeholder="Optional note" style="margin-top:8px"></textarea>';
        html += '<div class="actions"><button class="primary" data-act="done">Done</button><button data-act="cant">I can&#8217;t</button></div>';
      }
      html += '<div class="err"></div></div>';
    }
    box.innerHTML = html;
    box.classList.toggle('hidden', !requests.length);
    if (fresh && navigator.vibrate) { try { navigator.vibrate(200); } catch (e) {} }
  }

  async function answerAsk(card, body){
    var id = card.getAttribute('data-id');
    var err = card.querySelector('.err');
    err.textContent = '';
    var buttons = card.querySelectorAll('button');
    for (var b=0;b<buttons.length;b++) buttons[b].disabled = true;
    try {
      await api('/remote/api/ask-user/' + id + '/answer', { method: 'POST', body: JSON.stringify(body) });
      card.parentNode.removeChild(card);
      if (!$('asks').children.length) $('asks').classList.add('hidden');
      asksKey = '';
      loadAsks();
    } catch (error) {
      for (var k=0;k<buttons.length;k++) buttons[k].disabled = false;
      err.textContent = error.message;
      if (String(error.message).indexOf('no longer open') >= 0) { asksKey = ''; loadAsks(); }
    }
  }

  $('asks').addEventListener('click', function(event){
    var button = event.target.closest ? event.target.closest('button[data-act]') : null;
    if (!button) return;
    var card = button.closest('.ask');
    var note = card.querySelector('textarea');
    var text = note ? note.value.trim() : '';
    var act = button.getAttribute('data-act');
    if (act === 'choice') return answerAsk(card, { choice: button.getAttribute('data-choice') });
    if (act === 'send') {
      if (!text) { card.querySelector('.err').textContent = 'Type an answer or pick a choice.'; return; }
      return answerAsk(card, { text: text });
    }
    if (act === 'skip') return answerAsk(card, { declined: true });
    if (act === 'approve') return answerAsk(card, { approved: true, text: text || undefined });
    if (act === 'deny') return answerAsk(card, { approved: false, text: text || undefined });
    if (act === 'done') return answerAsk(card, { done: true, text: text || undefined });
    if (act === 'cant') return answerAsk(card, { declined: true, text: text || undefined });
  });

  /* ---------- boot ---------- */

  (async function boot(){
    // Runs from the start (it no-ops while unpaired) so pairing later in
    // this page load still shows questions without a reload.
    setInterval(loadAsks, 3000);
    loadAsks();
    var params = new URLSearchParams(location.search);
    if (params.get('code')) {
      show('pairView');
      $('pairCode').value = params.get('code');
    }
    if (!token) { show('pairView'); return; }
    show('listView');
    try {
      await loadTargets();
      await loadSessions();
    } catch (error) {
      if (String(error.message).indexOf('pairing') < 0) $('listErr').textContent = error.message;
    }
    setInterval(function(){ if (!$('listView').classList.contains('hidden')) loadSessions(); }, 15000);
  })();
})();
</script>
</body>
</html>`

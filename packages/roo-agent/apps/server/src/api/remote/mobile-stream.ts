/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The phone page's reading of a run: folding AI SDK UI-message stream chunks
 * into a message, and summarising its tool steps.
 *
 * Shipped as browser JavaScript for the same reason as mobile-markdown.ts:
 * the page has no build step, and the tests evaluate this exact text.
 *
 * A step counts as failed when its final state is `output-error`, unless that
 * error is the server's note that Stop cut it short, or when its result says
 * `isError`, which is how an MCP tool reports a failure. A
 * stream can report an error for a step and then its real result (ACP agents
 * once sent a tool-input-error before every tool's output), so a later input
 * or output for the same call clears the earlier error.
 *
 * A stored message can also hold one call twice, as a static `tool-<name>`
 * part and a `dynamic-tool` part, when the stream announced it one way and
 * finished it the other; the copy left behind was then closed as interrupted.
 * `mergeToolParts` keeps one part per call, the one that got furthest.
 *
 * ACP agents report a step as acpx text, one "<title> (<status>): <summary>"
 * per update, run together. `acpText` splits that back into what the step was
 * given and what it returned.
 */
import { STOPPED_TOOL_ERROR_TEXT } from '@roo/shared/constants/tool-results'

export const REMOTE_STREAM_SCRIPT = `
var RooStream = (function(){
  'use strict';

  var STOPPED_TEXT = ${JSON.stringify(STOPPED_TOOL_ERROR_TEXT)};

  function createLive(){
    return { id: null, role: 'assistant', parts: [], texts: {}, tools: {}, error: '' };
  }

  function isToolPart(part){
    var type = String(part && part.type || '');
    return type.indexOf('tool-') === 0 || type === 'dynamic-tool';
  }

  function isFailed(part){
    if (!part || !isToolPart(part)) return false;
    if (part.state === 'output-available') return !!part.output && part.output.isError === true;
    return part.state === 'output-error' && part.errorText !== STOPPED_TEXT;
  }

  /* Cut short by Stop: the server records it with STOPPED_TEXT, and a step
     still unfinished once its message is no longer live stopped as well. */
  function isStopped(part, live){
    if (!part || !isToolPart(part)) return false;
    if (part.state === 'output-error') return part.errorText === STOPPED_TEXT;
    return !live && (part.state === 'input-streaming' || part.state === 'input-available');
  }

  /* The server sends provider failures as a JSON envelope with a title and a
     readable message; older servers and plain failures send prose. */
  function readableError(raw, fallback){
    if (typeof raw !== 'string' || !raw) return fallback || '';
    try {
      var parsed = JSON.parse(raw);
      var error = parsed && parsed.error;
      if (error && typeof error === 'object' && typeof error.title === 'string' && typeof error.message === 'string') {
        var title = error.title.trim();
        var message = error.message.trim();
        if (title && message) return title === message ? message : title + ': ' + message;
        if (message || title) return message || title;
      }
    } catch (e) {}
    return raw;
  }

  function livePart(live, id, type){
    var key = (type === 'reasoning' ? 'r:' : 't:') + (id == null ? '_' : id);
    var part = live.texts[key];
    if (!part) {
      part = { type: type, text: '' };
      live.texts[key] = part;
      live.parts.push(part);
    }
    return part;
  }

  /* Ids are unique only within one turn, and a run chains several turns into
     one stream; a start always opens a fresh part for the new turn. */
  function openLivePart(live, id, type){
    var key = (type === 'reasoning' ? 'r:' : 't:') + (id == null ? '_' : id);
    var part = { type: type, text: '' };
    live.texts[key] = part;
    live.parts.push(part);
    return part;
  }

  function liveTool(live, event){
    var id = event.toolCallId == null ? '_' : String(event.toolCallId);
    var part = live.tools[id];
    if (!part) {
      part = { type: 'dynamic-tool', toolCallId: event.toolCallId, toolName: event.toolName, state: 'input-streaming' };
      live.tools[id] = part;
      live.parts.push(part);
    }
    if (event.toolName) part.toolName = event.toolName;
    if (event.title) part.title = event.title;
    return part;
  }

  /* Folds one chunk into the live message. Returns whether anything a reader
     sees changed. */
  function applyChunk(live, event){
    if (!event || typeof event.type !== 'string') return false;
    var part;
    switch (event.type) {
      case 'start':
        if (event.messageId) live.id = event.messageId;
        return false;
      case 'text-start':
        openLivePart(live, event.id, 'text');
        return false;
      case 'text-delta':
        livePart(live, event.id, 'text').text += event.delta || event.textDelta || '';
        return true;
      case 'reasoning-start':
        openLivePart(live, event.id, 'reasoning');
        return false;
      case 'reasoning-delta':
        livePart(live, event.id, 'reasoning').text += event.delta || '';
        return true;
      case 'tool-input-start':
        liveTool(live, event);
        return true;
      case 'tool-input-delta':
        part = live.tools[event.toolCallId == null ? '_' : String(event.toolCallId)];
        if (!part || typeof event.inputTextDelta !== 'string') return false;
        part.inputText = (part.inputText || '') + event.inputTextDelta;
        return true;
      case 'tool-input-available':
        part = liveTool(live, event);
        part.input = event.input;
        if (part.state !== 'output-available') part.state = 'input-available';
        delete part.errorText;
        return true;
      case 'tool-input-error':
        part = liveTool(live, event);
        if (event.input !== undefined) part.input = event.input;
        part.state = 'output-error';
        part.errorText = readableError(event.errorText, 'The step could not start');
        return true;
      case 'tool-output-available':
        part = liveTool(live, event);
        part.output = event.output;
        part.state = 'output-available';
        delete part.errorText;
        return true;
      case 'tool-output-error':
        part = liveTool(live, event);
        part.state = 'output-error';
        part.errorText = readableError(event.errorText, 'The step failed');
        return true;
      case 'tool-output-denied':
        part = liveTool(live, event);
        part.state = 'output-denied';
        return true;
      case 'file':
        live.parts.push({ type: 'file', url: event.url, mediaType: event.mediaType });
        return true;
      case 'error':
        live.error = readableError(event.errorText, 'The run failed');
        return true;
      default:
        return false;
    }
  }

  var TOOL_RANK = { 'input-streaming': 1, 'input-available': 2, 'approval-requested': 2, 'output-denied': 3, 'output-error': 3, 'output-available': 4 };
  function rank(part){ return TOOL_RANK[part.state] || 0; }

  /* One part per tool call, in first-seen order. */
  function mergeToolParts(parts){
    var out = [];
    var seen = {};
    for (var i = 0; i < (parts || []).length; i++) {
      var part = parts[i];
      if (!isToolPart(part) || part.toolCallId == null) { out.push(part); continue; }
      var key = String(part.toolCallId);
      if (!Object.prototype.hasOwnProperty.call(seen, key)) { seen[key] = out.length; out.push(part); continue; }
      var kept = out[seen[key]];
      var best = rank(part) > rank(kept) ? part : kept;
      var other = best === part ? kept : part;
      var merged = {};
      for (var k in best) if (Object.prototype.hasOwnProperty.call(best, k)) merged[k] = best[k];
      if (merged.input == null && other.input != null) merged.input = other.input;
      if (!merged.toolName && other.toolName) merged.toolName = other.toolName;
      out[seen[key]] = merged;
    }
    return out;
  }

  var ACP_STATES = ['pending', 'in_progress', 'completed', 'failed', 'cancelled'];
  function headBefore(text, at, heads, min){
    for (var i = 0; i < heads.length; i++) {
      var start = at - heads[i].length;
      if (start >= min && text.slice(start, at) === heads[i]) return heads[i];
    }
    return '';
  }

  /* {input, output, state} from acpx step text, or null when it is not that. */
  function acpText(text, title){
    if (typeof text !== 'string' || !text) return null;
    var heads = title && title !== 'tool call' ? [String(title), 'tool call'] : ['tool call'];
    var segments = [];
    var pos = 0;
    for (;;) {
      var found = -1;
      var state = '';
      var head = '';
      for (var s = 0; s < ACP_STATES.length; s++) {
        var marker = ' (' + ACP_STATES[s] + ')';
        var from = pos;
        for (;;) {
          var at = text.indexOf(marker, from);
          if (at < 0 || (found >= 0 && at > found)) break;
          var h = headBefore(text, at, heads, pos);
          if (h) { found = at; state = ACP_STATES[s]; head = h; break; }
          from = at + 1;
        }
      }
      if (found < 0) break;
      var start = found - head.length;
      if (!segments.length && start !== 0) return null;
      if (segments.length) segments[segments.length - 1].text = text.slice(segments[segments.length - 1].body, start);
      var body = found + state.length + 3;
      if (text.slice(body, body + 2) === ': ') body += 2;
      segments.push({ state: state, body: body, text: '' });
      pos = body;
    }
    if (!segments.length) return null;
    var last = segments[segments.length - 1];
    last.text = text.slice(last.body);
    var input = '';
    for (var j = 0; j < segments.length; j++) {
      var seg = segments[j];
      if ((seg.state === 'pending' || seg.state === 'in_progress') && seg.text.trim()) { input = seg.text.trim(); break; }
    }
    var done = last.state === 'completed' || last.state === 'failed' || last.state === 'cancelled';
    return { input: input, output: done ? last.text.trim() : '', state: last.state };
  }

  /* The one-line summary of a run of steps. */
  function summarize(items, running){
    var tools = (items || []).filter(isToolPart);
    var failed = tools.filter(isFailed).length;
    var stopped = tools.filter(function(part){ return isStopped(part, running); }).length;
    var count = tools.length;
    var label = running ? 'Working…' : (count ? 'Worked' : 'Thought');
    if (count) label += ' · ' + count + (count === 1 ? ' step' : ' steps');
    if (failed) label += ' · ' + failed + ' failed';
    if (stopped) label += ' · stopped';
    return { label: label, count: count, failed: failed, stopped: stopped };
  }

  return {
    createLive: createLive,
    applyChunk: applyChunk,
    summarize: summarize,
    isToolPart: isToolPart,
    isFailed: isFailed,
    isStopped: isStopped,
    errorMessage: function(raw){ return readableError(raw, ''); },
    mergeToolParts: mergeToolParts,
    acpText: acpText
  };
})();
`

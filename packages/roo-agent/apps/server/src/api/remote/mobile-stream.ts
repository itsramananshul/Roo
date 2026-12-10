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
 * A step counts as failed only when its final state is `output-error`. A
 * stream can report an error for a step and then its real result (ACP agents
 * once sent a tool-input-error before every tool's output), so a later input
 * or output for the same call clears the earlier error.
 */
export const REMOTE_STREAM_SCRIPT = `
var RooStream = (function(){
  'use strict';

  function createLive(){
    return { id: null, role: 'assistant', parts: [], texts: {}, tools: {}, error: '' };
  }

  function isToolPart(part){
    var type = String(part && part.type || '');
    return type.indexOf('tool-') === 0 || type === 'dynamic-tool';
  }

  function isFailed(part){
    return !!part && isToolPart(part) && part.state === 'output-error';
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
        livePart(live, event.id, 'text');
        return false;
      case 'text-delta':
        livePart(live, event.id, 'text').text += event.delta || event.textDelta || '';
        return true;
      case 'reasoning-start':
        livePart(live, event.id, 'reasoning');
        return false;
      case 'reasoning-delta':
        livePart(live, event.id, 'reasoning').text += event.delta || '';
        return true;
      case 'tool-input-start':
        liveTool(live, event);
        return true;
      case 'tool-input-delta':
        return false;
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
        part.errorText = event.errorText || 'The step could not start';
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
        part.errorText = event.errorText || 'The step failed';
        return true;
      case 'tool-output-denied':
        part = liveTool(live, event);
        part.state = 'output-denied';
        return true;
      case 'file':
        live.parts.push({ type: 'file', url: event.url, mediaType: event.mediaType });
        return true;
      case 'error':
        live.error = event.errorText || 'The run failed';
        return true;
      default:
        return false;
    }
  }

  /* The one-line summary of a run of steps. */
  function summarize(items, running){
    var tools = (items || []).filter(isToolPart);
    var failed = tools.filter(isFailed).length;
    var count = tools.length;
    var label = running ? 'Working…' : (count ? 'Worked' : 'Thought');
    if (count) label += ' · ' + count + (count === 1 ? ' step' : ' steps');
    if (failed) label += ' · ' + failed + ' failed';
    return { label: label, count: count, failed: failed };
  }

  return { createLive: createLive, applyChunk: applyChunk, summarize: summarize, isToolPart: isToolPart, isFailed: isFailed };
})();
`

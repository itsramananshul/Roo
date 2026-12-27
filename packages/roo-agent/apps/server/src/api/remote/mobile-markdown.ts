/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The phone page's markdown renderer, shipped as browser JavaScript.
 *
 * It is a string rather than a TS module because the page has no build step:
 * mobile-page.ts inlines it into a script tag, and the tests evaluate the very
 * same text with `new Function`, so what is tested is what the phone runs.
 *
 * Safety model: every piece of source text is HTML-escaped before it reaches
 * the output, markup is only ever produced by this file, and URLs pass
 * `safeUrl`, which admits http(s) and mailto links and http(s) or base64
 * raster data images, nothing else. Raw HTML in a reply is shown as text.
 * A picture from the internet becomes a link: it would be fetched as soon as
 * it is drawn, and a page the agent read could have it write an address with
 * private text in it.
 *
 * Layout model: the output never widens the page. Code blocks and tables are
 * wrapped in their own horizontally scrolling boxes, and prose (including
 * long URLs) wraps; the page's CSS supplies those rules for the class names
 * produced here.
 *
 * Written as String.raw so regular expressions read as they run. The script
 * avoids backticks and dollar-brace sequences; \x60 stands for a backtick.
 */
export const REMOTE_MARKDOWN_SCRIPT = String.raw`
var RooMarkdown = (function(){
  'use strict';

  var HOLD = /\u0000(\d+)\u0000/g;

  function escapeHtml(value){
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /* Returns a URL that is safe to put in an attribute, or null. The protocol
     is judged with control characters and whitespace removed, which is how a
     browser reads "java\tscript:" too. */
  function safeUrl(raw, kind){
    var url = String(raw == null ? '' : raw).trim();
    if (!url) return null;
    var probe = url.replace(/[\u0000-\u0020\u007f-\u009f]+/g, '').toLowerCase();
    if (kind === 'image' && /^data:image\/(png|jpe?g|gif|webp|avif);base64,[a-z0-9+\/=]+$/i.test(probe)) {
      return url.replace(/\s+/g, '');
    }
    if (/[\s<>"'\u0000-\u001f\u007f]/.test(url)) return null;
    if (/^https?:\/\/[^\/]/.test(probe)) return url;
    if (kind !== 'image' && /^mailto:[^\/]/.test(probe)) return url;
    return null;
  }

  /* Bold, italic and strikethrough over text that is escaped here. Held
     placeholders (\u0000n\u0000) pass through untouched. */
  function emphasis(text){
    return escapeHtml(text)
      .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, '$1<strong>$2</strong>')
      .replace(/(^|[^*\w])\*(?![\s*])([^*\n]*?[^\s*])\*(?![*\w])/g, '$1<em>$2</em>')
      .replace(/(^|[^\w_])_(?![\s_])([^_\n]*?[^\s_])_(?![\w_])/g, '$1<em>$2</em>')
      .replace(/~~(?=\S)([^~\n]*?\S)~~/g, '<del>$1</del>');
  }

  function linkHtml(url, labelHtml){
    return '<a href="' + escapeHtml(url) + '" target="_blank" rel="noopener noreferrer nofollow">' + labelHtml + '</a>';
  }

  /* Trailing punctuation after a bare URL belongs to the sentence, and a
     closing parenthesis only belongs to the URL when it opened one. */
  function splitBareUrl(match){
    var url = match;
    var tail = '';
    for (;;) {
      var last = url.charAt(url.length - 1);
      if (/[.,;:!?'"*_~]/.test(last)) { tail = last + tail; url = url.slice(0, -1); continue; }
      if (last === ')' && (url.split('(').length < url.split(')').length)) { tail = last + tail; url = url.slice(0, -1); continue; }
      break;
    }
    return [url, tail];
  }

  var LINK_TARGET = '\\(\\s*<?([^\\s()<>]+(?:\\([^\\s()<>]*\\))*[^\\s()<>]*)>?(?:\\s+(?:"[^"\\n]*"|\'[^\'\\n]*\'))?\\s*\\)';
  var IMAGE_RE = new RegExp('!\\[([^\\]\\n]*)\\]' + LINK_TARGET, 'g');
  var LINK_RE = new RegExp('\\[((?:[^\\[\\]\\n]|\\[[^\\]\\n]*\\])+)\\]' + LINK_TARGET, 'g');

  function inline(source){
    var held = [];
    var pictureNames = {};
    var hold = function(html){ held.push(html); return '\u0000' + (held.length - 1) + '\u0000'; };
    var text = String(source == null ? '' : source).replace(/\u0000/g, '');

    text = text.replace(/\\([\\\x60*_{}\[\]()#+\-.!|~<>])/g, function(m, ch){ return hold(escapeHtml(ch)); });
    text = text.replace(/(\x60+)([^\x60]|[^\x60][\s\S]*?[^\x60])\1(?!\x60)/g, function(m, ticks, code){
      var body = code.replace(/\n/g, ' ');
      if (/^ [\s\S]* $/.test(body) && /\S/.test(body)) body = body.slice(1, -1);
      return hold('<code>' + escapeHtml(body) + '</code>');
    });
    text = text.replace(IMAGE_RE, function(m, alt, url){
      var safe = safeUrl(url, 'image');
      if (!safe) return hold('<span class="md-img-blocked">' + escapeHtml(alt ? 'Image: ' + alt : 'Image') + '</span>');
      if (!/^data:/i.test(safe)) {
        var name = escapeHtml(alt || safe);
        pictureNames[held.length] = name;
        return hold(linkHtml(safe, name));
      }
      return hold('<img src="' + escapeHtml(safe) + '" alt="' + escapeHtml(alt) + '" loading="lazy" decoding="async">');
    });
    text = text.replace(LINK_RE, function(m, label, url){
      var safe = safeUrl(url, 'link');
      /* A link cannot hold another one: a picture in it is only named. */
      if (safe) label = label.replace(HOLD, function(mark, index){ return pictureNames[index] ? hold(pictureNames[index]) : mark; });
      return hold(safe ? linkHtml(safe, emphasis(label)) : emphasis(label));
    });
    text = text.replace(/<((?:https?:\/\/|mailto:)[^\s<>]+)>/gi, function(m, url){
      var safe = safeUrl(url, 'link');
      return safe ? hold(linkHtml(safe, escapeHtml(url))) : m;
    });
    text = text.replace(/\bhttps?:\/\/[^\s<>\u0000]+/gi, function(m){
      var parts = splitBareUrl(m);
      var safe = safeUrl(parts[0], 'link');
      return (safe ? hold(linkHtml(safe, escapeHtml(parts[0]))) : parts[0]) + parts[1];
    });

    var html = emphasis(text);
    var guard = 0;
    while (html.indexOf('\u0000') >= 0 && guard++ < 8) {
      html = html.replace(HOLD, function(m, index){ return held[Number(index)] || ''; });
    }
    return html.replace(/\u0000/g, '');
  }

  /* ---------- blocks ---------- */

  var FENCE_RE = /^ {0,3}(\x60{3,}|~{3,})\s*([^\s\x60]*)[^\x60]*$/;
  var HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
  var HR_RE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
  var QUOTE_RE = /^ {0,3}> ?/;
  var LIST_RE = /^( *)([-*+]|\d{1,9}[.)])(\s+|$)(.*)$/;
  var TABLE_RULE_RE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

  function isTableStart(lines, i){
    return i + 1 < lines.length && lines[i].indexOf('|') >= 0 && TABLE_RULE_RE.test(lines[i + 1]) && lines[i + 1].indexOf('-') >= 0;
  }

  function startsBlock(lines, i){
    var line = lines[i];
    return FENCE_RE.test(line) || HEADING_RE.test(line) || HR_RE.test(line) || QUOTE_RE.test(line) || LIST_RE.test(line) || isTableStart(lines, i);
  }

  function splitRow(line){
    var row = line.trim();
    if (row.charAt(0) === '|') row = row.slice(1);
    if (row.charAt(row.length - 1) === '|' && row.charAt(row.length - 2) !== '\\') row = row.slice(0, -1);
    var cells = [];
    var cell = '';
    var inCode = false;
    for (var i = 0; i < row.length; i++) {
      var ch = row.charAt(i);
      if (ch === '\\' && row.charAt(i + 1) === '|') { cell += '|'; i++; continue; }
      if (ch === '\x60') inCode = !inCode;
      if (ch === '|' && !inCode) { cells.push(cell.trim()); cell = ''; continue; }
      cell += ch;
    }
    cells.push(cell.trim());
    return cells;
  }

  function codeBlock(lang, body){
    var label = (lang || '').replace(/[^\w+#.-]/g, '').slice(0, 24);
    return '<div class="md-code"><div class="md-code-bar"><span>' + escapeHtml(label || 'code') + '</span>' +
      '<button type="button" class="md-copy" data-copy-code aria-label="Copy code">Copy</button></div>' +
      '<pre><code>' + escapeHtml(body) + '</code></pre></div>';
  }

  function table(lines){
    var head = splitRow(lines[0]);
    var align = splitRow(lines[1]).map(function(spec){
      var left = spec.charAt(0) === ':';
      var right = spec.charAt(spec.length - 1) === ':';
      return left && right ? 'center' : right ? 'right' : left ? 'left' : '';
    });
    var cell = function(tag, text, index){
      var a = align[index] ? ' style="text-align:' + align[index] + '"' : '';
      return '<' + tag + a + '>' + inline(text) + '</' + tag + '>';
    };
    var html = '<div class="md-table"><table><thead><tr>';
    for (var h = 0; h < head.length; h++) html += cell('th', head[h], h);
    html += '</tr></thead><tbody>';
    for (var r = 2; r < lines.length; r++) {
      var cells = splitRow(lines[r]);
      html += '<tr>';
      for (var c = 0; c < head.length; c++) html += cell('td', cells[c] || '', c);
      html += '</tr>';
    }
    return html + '</tbody></table></div>';
  }

  /* One list, items possibly nested. An item owns the lines indented past
     its marker; a blank line followed by such a line continues the item. */
  function list(lines, start){
    var first = LIST_RE.exec(lines[start]);
    var baseIndent = first[1].length;
    var ordered = /\d/.test(first[2]);
    var items = [];
    var i = start;
    var loose = false;
    while (i < lines.length) {
      var match = LIST_RE.exec(lines[i]);
      if (!match || match[1].length !== baseIndent || /\d/.test(match[2]) !== ordered) {
        if (match && match[1].length < baseIndent) break;
        if (!match && items.length && /^\s*$/.test(lines[i])) {
          var next = i + 1;
          while (next < lines.length && /^\s*$/.test(lines[next])) next++;
          var nextMatch = next < lines.length ? LIST_RE.exec(lines[next]) : null;
          var continues = next < lines.length && /^\s+\S/.test(lines[next]) && (!nextMatch || nextMatch[1].length > baseIndent);
          var sibling = nextMatch && nextMatch[1].length === baseIndent && /\d/.test(nextMatch[2]) === ordered;
          if (continues || sibling) {
            if (sibling) loose = true;
            items[items.length - 1].lines.push('');
            i = next;
            continue;
          }
          break;
        }
        if (items.length && (match ? match[1].length > baseIndent : /^\s+\S/.test(lines[i]) || !startsBlock(lines, i))) {
          var contentIndent = items[items.length - 1].indent;
          var raw = lines[i];
          var strip = Math.min(contentIndent, raw.length - raw.replace(/^ +/, '').length);
          items[items.length - 1].lines.push(raw.slice(strip));
          i++;
          continue;
        }
        break;
      }
      items.push({
        marker: match[2],
        indent: match[1].length + match[2].length + Math.max(1, Math.min(match[3].length, 4)),
        lines: [match[4]]
      });
      i++;
    }
    var tag = ordered ? 'ol' : 'ul';
    var startAttr = '';
    if (ordered) {
      var n = parseInt(first[2], 10);
      if (n !== 1) startAttr = ' start="' + n + '"';
    }
    var html = '<' + tag + startAttr + '>';
    for (var k = 0; k < items.length; k++) {
      var itemLines = items[k].lines;
      var task = '';
      var taskMatch = /^\[([ xX])\]\s+/.exec(itemLines[0]);
      if (!ordered && taskMatch) {
        task = '<span class="md-task' + (taskMatch[1] === ' ' ? '' : ' done') + '" aria-hidden="true"></span>';
        itemLines = [itemLines[0].slice(taskMatch[0].length)].concat(itemLines.slice(1));
      }
      var inner = blocks(itemLines.join('\n'));
      var body = inner.join('');
      if (!loose && inner.length && inner[0].indexOf('<p>') === 0) {
        body = inner[0].slice(3, -4) + inner.slice(1).join('');
      }
      html += '<li' + (task ? ' class="md-task-item"' : '') + '>' + task + body + '</li>';
    }
    return { html: html + '</' + tag + '>', next: i };
  }

  /* Renders markdown into an array of top-level HTML blocks, each a single
     element, so a streaming view can replace only the blocks that changed. */
  function blocks(source){
    var lines = String(source == null ? '' : source).replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
    var out = [];
    var i = 0;
    while (i < lines.length) {
      var line = lines[i];
      if (/^\s*$/.test(line)) { i++; continue; }

      var fence = FENCE_RE.exec(line);
      if (fence) {
        var marker = fence[1];
        var body = [];
        var indent = line.length - line.replace(/^ +/, '').length;
        i++;
        while (i < lines.length) {
          var close = lines[i].trim();
          if (close.charAt(0) === marker.charAt(0) && close.length >= marker.length && close.replace(new RegExp('\\' + marker.charAt(0), 'g'), '') === '') { i++; break; }
          body.push(indent ? lines[i].replace(new RegExp('^ {0,' + indent + '}'), '') : lines[i]);
          i++;
        }
        out.push(codeBlock(fence[2], body.join('\n')));
        continue;
      }

      var heading = HEADING_RE.exec(line);
      if (heading) {
        var level = heading[1].length;
        out.push('<h' + level + '>' + inline(heading[2] || '') + '</h' + level + '>');
        i++;
        continue;
      }

      if (HR_RE.test(line)) { out.push('<hr>'); i++; continue; }

      if (QUOTE_RE.test(line)) {
        var quoted = [];
        while (i < lines.length && !/^\s*$/.test(lines[i]) && (QUOTE_RE.test(lines[i]) || quoted.length)) {
          if (!QUOTE_RE.test(lines[i]) && startsBlock(lines, i)) break;
          quoted.push(lines[i].replace(QUOTE_RE, ''));
          i++;
        }
        out.push('<blockquote>' + blocks(quoted.join('\n')).join('') + '</blockquote>');
        continue;
      }

      if (isTableStart(lines, i)) {
        var rows = [lines[i], lines[i + 1]];
        i += 2;
        while (i < lines.length && !/^\s*$/.test(lines[i]) && lines[i].indexOf('|') >= 0) { rows.push(lines[i]); i++; }
        out.push(table(rows));
        continue;
      }

      if (LIST_RE.test(line) && !/^\s*$/.test(LIST_RE.exec(line)[4])) {
        var rendered = list(lines, i);
        out.push(rendered.html);
        i = rendered.next;
        continue;
      }

      var para = [line];
      i++;
      while (i < lines.length && !/^\s*$/.test(lines[i]) && !startsBlock(lines, i)) { para.push(lines[i]); i++; }
      out.push('<p>' + inline(para.map(function(p){ return p.trim(); }).join('\n')).replace(/\n/g, '<br>') + '</p>');
    }
    return out;
  }

  function render(source){ return blocks(source).join(''); }

  return { render: render, blocks: blocks, inline: inline, escapeHtml: escapeHtml, safeUrl: safeUrl };
})();
`

/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The phone page served by the remote gateway at /remote.
 *
 * It is a single self-contained document on purpose: the gateway must work on
 * a plain LAN address with no build step, no bundler and no CDN, and the page
 * talks only to the allowlisted /remote/api/* proxy and /remote/screen/*.
 *
 * The document is a String.raw template so its JavaScript reads exactly as it
 * runs. Inside it the script uses no backticks and no dollar-brace sequences;
 * the only interpolation is the shared markdown renderer (mobile-markdown.ts),
 * which the tests evaluate directly.
 *
 * Layout contract: the page never scrolls sideways. The app is one fixed
 * column sized to the visual viewport (so the composer rides above the iOS
 * keyboard), the thread scrolls vertically only, and anything wide (code,
 * tables, tool output) scrolls inside its own box.
 */
import { REMOTE_MARKDOWN_SCRIPT } from './mobile-markdown'
import { REMOTE_STREAM_SCRIPT } from './mobile-stream'

export const REMOTE_MOBILE_PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#181716" media="(prefers-color-scheme: dark)">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="Roo">
<meta name="format-detection" content="telephone=no">
<link rel="manifest" href="/remote/manifest.webmanifest">
<link rel="icon" type="image/png" href="/remote/icon.png">
<link rel="apple-touch-icon" href="/remote/icon.png">
<title>Roo</title>
<style>
  :root{
    color-scheme:light dark;
    --bg:#ffffff;--surface:#f4f3f1;--surface-2:#e9e7e4;--ink:#1b1a19;--muted:#6b6661;--faint:#9b958f;--line:#e6e3df;
    --bubble:#f1efec;--brand:#e96f37;--brand-ink:#b8521f;--brand-soft:#fbe9df;--on-brand:#ffffff;
    --danger:#c3362b;--danger-bg:#fdeeec;--ok:#22895a;--code-bg:#f8f7f5;--code-bar:#efedea;
    --scrim:rgba(20,18,16,.38);--shadow:0 10px 30px rgba(30,20,10,.14);--ring:rgba(233,111,55,.45);
    --font:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
    --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"Roboto Mono",monospace;
    --safe-top:env(safe-area-inset-top,0px);--safe-bottom:env(safe-area-inset-bottom,0px);
  }
  @media (prefers-color-scheme:dark){
    :root{
      --bg:#181716;--surface:#252321;--surface-2:#312e2b;--ink:#efedea;--muted:#aaa49d;--faint:#7f7972;--line:#34312e;
      --bubble:#2d2a28;--brand:#f07a41;--brand-ink:#ff9e6e;--brand-soft:#3a271d;--on-brand:#ffffff;
      --danger:#ff7b70;--danger-bg:#3a201d;--ok:#4cc38a;--code-bg:#100f0e;--code-bar:#1f1d1b;
      --scrim:rgba(0,0,0,.6);--shadow:0 12px 34px rgba(0,0,0,.55);--ring:rgba(240,122,65,.55);
    }
  }
  *,*::before,*::after{box-sizing:border-box}
  html,body{margin:0;height:100%;overflow:hidden;background:var(--bg);overscroll-behavior:none}
  body{font:16px/1.5 var(--font);color:var(--ink);-webkit-text-size-adjust:100%;text-size-adjust:100%;-webkit-font-smoothing:antialiased}
  button,input,textarea{font:inherit;color:inherit}
  button{background:none;border:0;padding:0;margin:0;cursor:pointer;-webkit-tap-highlight-color:transparent;touch-action:manipulation}
  button:disabled{cursor:default}
  :focus{outline:none}
  :focus-visible{outline:2px solid var(--ring);outline-offset:2px}
  svg{display:block;flex:none}
  .hidden{display:none!important}

  #app{position:fixed;left:0;right:0;top:0;height:100%;display:flex;flex-direction:column;overflow:hidden;background:var(--bg)}

  /* ---------- pairing ---------- */
  .pair{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;display:flex;align-items:center;justify-content:center;
    padding:calc(var(--safe-top) + 24px) 20px calc(var(--safe-bottom) + 24px)}
  .pair-card{width:100%;max-width:380px;text-align:center}
  .pair-logo{width:76px;height:76px;border-radius:50%;margin:0 auto 18px;background:#fff;box-shadow:0 0 0 1px var(--line),var(--shadow);overflow:hidden}
  .pair-logo img{width:100%;height:100%;display:block}
  .pair h1{font-size:26px;line-height:1.2;margin:0 0 8px;letter-spacing:-.01em}
  .pair .lead{color:var(--muted);margin:0 0 24px;font-size:16px}
  .field{text-align:left;margin:0 0 14px}
  .field label{display:block;font-size:14px;font-weight:600;margin:0 0 6px}
  .field input{width:100%;height:52px;border:1px solid var(--line);border-radius:14px;background:var(--surface);padding:0 16px;font-size:17px}
  .field input:focus{border-color:var(--brand);box-shadow:0 0 0 3px var(--ring)}
  .code-input{text-align:center;font-size:26px!important;letter-spacing:.4em;font-variant-numeric:tabular-nums;font-weight:600;padding-left:calc(16px + .4em)!important}
  .code-input::placeholder{color:var(--faint);font-weight:500}
  .btn-primary{width:100%;height:52px;border-radius:14px;background:var(--brand);color:var(--on-brand);font-size:17px;font-weight:600;display:flex;align-items:center;justify-content:center;gap:8px}
  .btn-primary:disabled{opacity:.6}
  .btn-primary:active:not(:disabled){filter:brightness(.94)}
  .fine{color:var(--muted);font-size:14px;margin:18px 0 0}
  .alert{display:flex;gap:10px;align-items:flex-start;text-align:left;background:var(--danger-bg);color:var(--danger);border-radius:14px;padding:12px 14px;font-size:15px;line-height:1.4;margin:0 0 14px;overflow-wrap:anywhere}
  .alert svg{margin-top:1px}
  .alert .alert-text{flex:1;min-width:0}
  .alert .alert-close{width:32px;height:32px;margin:-6px -8px -6px 0;display:grid;place-items:center;color:inherit;border-radius:8px}
  .notice{background:var(--surface);color:var(--ink)}

  /* ---------- chat shell ---------- */
  .chat{flex:1;min-height:0;display:flex;flex-direction:column;position:relative}
  .topbar{flex:none;display:flex;align-items:center;gap:2px;padding:calc(var(--safe-top) + 4px) 6px 4px;min-height:calc(var(--safe-top) + 56px);background:var(--bg);position:relative;z-index:4}
  .topbar::after{content:"";position:absolute;left:0;right:0;bottom:-1px;height:1px;background:var(--line);opacity:0;transition:opacity .2s}
  .topbar.scrolled::after{opacity:1}
  .icon-btn{width:44px;height:44px;border-radius:12px;display:grid;place-items:center;color:var(--ink);flex:none}
  .icon-btn:active{background:var(--surface)}
  .title-btn{flex:1;min-width:0;min-height:44px;display:flex;flex-direction:column;justify-content:center;align-items:flex-start;text-align:left;padding:2px 8px;border-radius:12px}
  .title-btn:disabled{opacity:1}
  .title-main{max-width:100%;font-size:17px;font-weight:600;line-height:1.25;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .title-sub{max-width:100%;display:flex;align-items:center;gap:4px;font-size:13px;line-height:1.3;color:var(--muted);white-space:nowrap;overflow:hidden}
  .title-sub span{overflow:hidden;text-overflow:ellipsis}
  .title-sub .chev{flex:none;color:var(--muted)}
  .title-btn.pick .title-sub{color:var(--ink);font-weight:500}
  .title-btn:active{background:var(--surface)}
  .live-dot{width:8px;height:8px;border-radius:50%;background:var(--brand);flex:none;animation:pulse 1.6s ease-in-out infinite}
  @keyframes pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.35;transform:scale(.8)}}

  .main{flex:1;min-height:0;position:relative}
  .scroller{position:absolute;inset:0;overflow-y:auto;overflow-x:hidden;-webkit-overflow-scrolling:touch;overscroll-behavior:contain}
  .thread{max-width:768px;min-height:100%;margin:0 auto;padding:8px 16px 20px;display:flex;flex-direction:column}
  #messages{min-width:0}
  .loading{display:flex;justify-content:center;padding:40px 0;color:var(--faint)}

  .jump{position:absolute;left:50%;bottom:12px;width:40px;height:40px;margin-left:-20px;border-radius:50%;background:var(--bg);color:var(--ink);
    border:1px solid var(--line);box-shadow:var(--shadow);display:grid;place-items:center;z-index:3;transition:opacity .18s,transform .18s}
  .jump.off{opacity:0;transform:translateY(8px);pointer-events:none}

  /* ---------- empty state ---------- */
  .empty{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:24px 0 8px}
  .empty-logo{width:60px;height:60px;border-radius:50%;background:#fff;box-shadow:0 0 0 1px var(--line);overflow:hidden;margin:0 0 16px}
  .empty-logo img{width:100%;height:100%;display:block}
  .empty h2{font-size:24px;line-height:1.25;margin:0 0 6px;letter-spacing:-.01em;font-weight:650}
  .empty p{margin:0 0 22px;color:var(--muted);max-width:320px}
  .running-banner{display:inline-flex;align-items:center;gap:8px;min-height:40px;padding:0 14px;border-radius:999px;background:var(--brand-soft);color:var(--brand-ink);font-size:14.5px;font-weight:600;margin:0 0 20px}
  .chips{display:grid;grid-template-columns:1fr 1fr;gap:10px;width:100%;max-width:520px}
  .chip{min-height:64px;text-align:left;border:1px solid var(--line);border-radius:16px;padding:11px 13px;display:flex;flex-direction:column;justify-content:center;gap:1px;min-width:0}
  .chip:active{background:var(--surface)}
  .chip b{font-size:15px;font-weight:600;line-height:1.3}
  .chip span{font-size:13.5px;color:var(--muted);line-height:1.3}

  /* ---------- messages ---------- */
  .msg{margin:0 0 22px;min-width:0}
  .msg.user{display:flex;flex-direction:column;align-items:flex-end}
  .bubble{background:var(--bubble);padding:10px 16px;border-radius:22px;max-width:86%;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;line-height:1.5}
  .bubble-imgs{display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end;margin:0 0 6px;max-width:86%}
  .bubble-imgs img{max-width:160px;max-height:160px;border-radius:14px;object-fit:cover}
  .parts{min-width:0;overflow-wrap:anywhere;word-break:break-word;line-height:1.62}
  .parts > *{max-width:100%}
  .parts p{margin:0 0 12px}
  .parts > :last-child,.parts li > :last-child,.parts blockquote > :last-child{margin-bottom:0}
  .parts h1,.parts h2,.parts h3,.parts h4,.parts h5,.parts h6{line-height:1.3;margin:22px 0 10px;font-weight:650;letter-spacing:-.01em}
  .parts > :first-child{margin-top:0}
  .parts h1{font-size:22px}.parts h2{font-size:20px}.parts h3{font-size:18px}.parts h4,.parts h5,.parts h6{font-size:16px}
  .parts ul,.parts ol{margin:0 0 12px;padding-left:26px}
  .parts li{margin:4px 0}
  .parts li > ul,.parts li > ol{margin:4px 0 0}
  .parts a{color:var(--brand-ink);text-decoration:underline;text-decoration-thickness:1px;text-underline-offset:2px}
  .parts strong{font-weight:650}
  .parts code{font-family:var(--mono);font-size:.86em;background:var(--surface);padding:.12em .38em;border-radius:6px}
  .parts blockquote{margin:0 0 12px;padding:2px 0 2px 14px;border-left:3px solid var(--line);color:var(--muted)}
  .parts hr{border:0;border-top:1px solid var(--line);margin:20px 0}
  .parts img{display:block;max-width:100%;height:auto;border-radius:14px;margin:6px 0;background:var(--surface)}
  .md-img-blocked{color:var(--muted);font-style:italic}
  .md-code{margin:0 0 14px;border:1px solid var(--line);border-radius:14px;overflow:hidden;background:var(--code-bg)}
  .md-code-bar{display:flex;align-items:center;justify-content:space-between;height:40px;padding:0 2px 0 14px;background:var(--code-bar);font:12.5px/1 var(--font);color:var(--muted)}
  .md-copy{min-width:64px;height:40px;padding:0 12px;border-radius:10px;font-size:13px;font-weight:500;color:var(--muted);display:inline-flex;align-items:center;justify-content:center;gap:6px}
  .md-copy:active{background:var(--surface-2)}
  .md-code pre{margin:0;padding:12px 14px 14px;overflow-x:auto;-webkit-overflow-scrolling:touch;font:13.5px/1.55 var(--mono);white-space:pre;word-break:normal;overflow-wrap:normal;tab-size:2}
  .md-code pre code{background:none;padding:0;font-size:inherit;border-radius:0}
  .md-table{overflow-x:auto;-webkit-overflow-scrolling:touch;margin:0 0 14px;border:1px solid var(--line);border-radius:14px}
  .md-table table{border-collapse:collapse;width:max-content;min-width:100%;font-size:14.5px;line-height:1.45}
  .md-table th,.md-table td{padding:9px 12px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top;overflow-wrap:break-word;word-break:normal;max-width:260px}
  .md-table th{background:var(--surface);font-weight:600;white-space:nowrap}
  .md-table tr:last-child td{border-bottom:0}
  .md-table a{word-break:break-all}
  .md-task-item{list-style:none;margin-left:-22px}
  .md-task{display:inline-block;width:16px;height:16px;border:1.5px solid var(--faint);border-radius:5px;vertical-align:-2px;margin-right:8px;position:relative}
  .md-task.done{background:var(--brand);border-color:var(--brand)}
  .md-task.done::after{content:"";position:absolute;left:4px;top:1px;width:4px;height:8px;border:solid #fff;border-width:0 2px 2px 0;transform:rotate(45deg)}

  .msg-actions{display:flex;gap:2px;margin:6px 0 0 -10px}
  .act{height:36px;min-width:44px;padding:0 10px;border-radius:10px;color:var(--muted);display:inline-flex;align-items:center;gap:6px;font-size:13px}
  .act:active{background:var(--surface)}
  .msg-error{margin:8px 0 0}

  .typing{display:flex;gap:5px;align-items:center;height:28px}
  .typing i{width:8px;height:8px;border-radius:50%;background:var(--faint);animation:blink 1.2s infinite ease-in-out}
  .typing i:nth-child(2){animation-delay:.15s}.typing i:nth-child(3){animation-delay:.3s}
  @keyframes blink{0%,80%,100%{opacity:.25;transform:translateY(0)}40%{opacity:1;transform:translateY(-2px)}}

  /* tool and step activity */
  .steps{margin:0 0 10px;min-width:0}
  .steps-head{width:100%;min-height:44px;display:flex;align-items:center;gap:8px;text-align:left;color:var(--muted);font-size:15px;border-radius:12px;padding:0 2px}
  .steps-head:active{background:var(--surface)}
  .steps-label{flex:none;font-weight:500;color:var(--muted)}
  .steps.running .steps-label{color:var(--ink);background:linear-gradient(90deg,var(--muted) 0%,var(--ink) 40%,var(--muted) 80%);background-size:200% 100%;-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;animation:shimmer 1.8s linear infinite}
  @keyframes shimmer{from{background-position:100% 0}to{background-position:-100% 0}}
  .steps-current{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--faint);font-size:14px}
  .steps .chev{transition:transform .2s;color:var(--faint)}
  .steps.open > .steps-head .chev{transform:rotate(180deg)}
  .steps-list{display:none;margin:0 0 6px 9px;padding:2px 0 2px 14px;border-left:2px solid var(--line)}
  .steps.open .steps-list{display:block}
  .step-head{width:100%;min-height:40px;display:flex;align-items:center;gap:10px;text-align:left;font-size:14.5px;border-radius:10px;padding:0 2px}
  .step-head:active{background:var(--surface)}
  .step-name{flex:none;max-width:60%;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .step-detail{flex:1;min-width:0;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:13.5px}
  .step-icon{width:16px;height:16px;display:grid;place-items:center;color:var(--faint);flex:none}
  .step-icon.ok{color:var(--ok)}.step-icon.bad{color:var(--danger)}
  .step-body{margin:2px 0 10px}
  .step-body .k{font-size:12px;font-weight:600;color:var(--muted);text-transform:uppercase;letter-spacing:.04em;margin:8px 0 4px}
  .step-body pre{margin:0;max-height:260px;overflow:auto;-webkit-overflow-scrolling:touch;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;
    font:12.5px/1.5 var(--mono);background:var(--surface);border-radius:10px;padding:10px 12px}
  .spin{width:14px;height:14px;border-radius:50%;border:2px solid var(--surface-2);border-top-color:var(--brand);animation:spin .8s linear infinite}
  @keyframes spin{to{transform:rotate(360deg)}}

  /* ---------- dock: questions, queue, composer ---------- */
  .dock{flex:none;padding:0 10px calc(var(--safe-bottom) + 8px);background:var(--bg);position:relative;z-index:2}
  #app.kb .dock{padding-bottom:8px}
  .dock-inner{max-width:768px;margin:0 auto}
  .asks{max-height:min(56vh,460px);overflow-y:auto;overflow-x:hidden;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;padding:4px 2px 2px;margin:0 -2px}
  .ask{background:var(--bg);border:1px solid var(--line);border-radius:22px;padding:16px;margin:0 0 10px;box-shadow:0 1px 3px rgba(0,0,0,.06);min-width:0}
  .ask-kind{display:flex;align-items:center;gap:8px;font-size:13.5px;font-weight:600;color:var(--brand-ink);margin:0 0 8px}
  .ask-kind .other{margin-left:auto;font-weight:500;color:var(--muted);min-height:32px;padding:0 4px;display:inline-flex;align-items:center;gap:4px}
  .ask-q{font-size:17px;font-weight:600;line-height:1.4;white-space:pre-wrap;overflow-wrap:anywhere;margin:0 0 6px}
  .ask-page{font-size:13.5px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin:0 0 8px}
  .ask-close{font-size:13.5px;color:var(--muted);max-height:160px;overflow-y:auto;margin:0 0 8px;padding-left:18px}
  .ask-close li{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .ask-help{font-size:14.5px;color:var(--muted);margin:0 0 8px}
  .ask-choices{display:flex;flex-direction:column;gap:8px;margin:10px 0}
  .ask-choice{min-height:50px;width:100%;text-align:left;padding:12px 16px;border:1px solid var(--line);border-radius:14px;font-size:16px;line-height:1.35;overflow-wrap:anywhere;background:var(--surface)}
  .ask-choice:active{border-color:var(--brand);background:var(--brand-soft)}
  .ask textarea{width:100%;min-height:50px;max-height:140px;resize:none;border:1px solid var(--line);border-radius:14px;background:var(--surface);padding:12px 14px;font-size:16px;line-height:1.4;margin:4px 0 0;display:block}
  .ask textarea:focus{border-color:var(--brand);box-shadow:0 0 0 3px var(--ring)}
  .ask-actions{display:flex;gap:8px;margin-top:10px}
  .ask-actions button{flex:1;min-height:50px;border-radius:14px;font-size:16px;font-weight:600;padding:0 12px}
  .b-primary{background:var(--brand);color:var(--on-brand)}
  .b-secondary{background:var(--surface);color:var(--ink);border:1px solid var(--line)}
  .b-danger{background:var(--danger-bg);color:var(--danger)}
  .ask-actions button:disabled{opacity:.55}
  .ask .alert{margin:10px 0 0}

  .queue{display:flex;flex-direction:column;gap:6px;margin:0 0 8px}
  .queue-item{display:flex;align-items:center;gap:8px;background:var(--surface);border-radius:16px;padding:6px 6px 6px 12px;min-width:0}
  .queue-tag{flex:none;font-size:12px;font-weight:600;color:var(--brand-ink);background:var(--brand-soft);padding:3px 8px;border-radius:999px}
  .queue-text{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:14.5px}
  .queue-now{flex:none;min-height:36px;padding:0 12px;border-radius:12px;font-size:13.5px;font-weight:600;color:var(--brand-ink)}
  .queue-now:active{background:var(--surface-2)}

  .composer-box{display:flex;flex-direction:column;background:var(--surface);border:1px solid var(--line);border-radius:26px;padding:4px 5px 5px;transition:border-color .15s,box-shadow .15s}
  .composer-box:focus-within{border-color:var(--faint)}
  .composer-box textarea{width:100%;min-width:0;border:0;background:transparent;resize:none;font-size:16px;line-height:24px;padding:10px 12px 6px;margin:0;height:40px;max-height:176px;overflow-y:auto;display:block}
  .composer-row{display:flex;align-items:center;gap:6px;min-width:0}
  .composer-row .grow{flex:1;min-width:0}
  .pill{height:40px;min-width:0;display:inline-flex;align-items:center;gap:6px;padding:0 10px 0 9px;border-radius:999px;border:1px solid var(--line);background:var(--bg);font-size:14px;font-weight:500;color:var(--ink);flex:none;max-width:100%}
  .pill span{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .pill svg{color:var(--muted)}
  .pill:active{background:var(--surface-2)}
  #targetPill{flex:0 1 auto}
  .pill.full{color:var(--brand-ink);border-color:var(--ring);background:var(--brand-soft)}
  .pill.full svg{color:var(--brand-ink)}
  .composer-box textarea::placeholder{color:var(--faint)}
  .round{width:44px;height:44px;border-radius:50%;display:grid;place-items:center;flex:none;transition:background .15s,opacity .15s}
  .round.send{background:var(--brand);color:var(--on-brand)}
  .round.send:disabled{background:var(--surface-2);color:var(--faint)}
  .round.stop{background:var(--ink);color:var(--bg)}
  .round:active:not(:disabled){transform:scale(.95)}
  .steer-hint{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--muted);padding:0 6px 6px}

  /* ---------- drawer, sheet, screen ---------- */
  .scrim{position:absolute;inset:0;background:var(--scrim);opacity:0;pointer-events:none;transition:opacity .25s;z-index:20}
  .scrim.open{opacity:1;pointer-events:auto}
  .drawer{position:absolute;top:0;bottom:0;left:0;width:min(86%,340px);background:var(--bg);z-index:21;transform:translateX(-100%);visibility:hidden;
    transition:transform .3s cubic-bezier(.2,.8,.2,1),visibility 0s linear .3s;display:flex;flex-direction:column;padding-top:var(--safe-top)}
  .drawer.open{transform:none;visibility:visible;box-shadow:var(--shadow);transition:transform .3s cubic-bezier(.2,.8,.2,1)}
  .drawer-top{flex:none;display:flex;align-items:center;gap:6px;padding:8px 8px 6px 12px}
  .search{flex:1;min-width:0;height:44px;display:flex;align-items:center;gap:8px;background:var(--surface);border-radius:14px;padding:0 12px;color:var(--faint)}
  .search input{flex:1;min-width:0;border:0;background:transparent;font-size:16px;height:100%;color:var(--ink)}
  .search input::placeholder{color:var(--faint)}
  .drawer-actions{flex:none;padding:4px 8px}
  .row-btn{width:100%;min-height:46px;display:flex;align-items:center;gap:12px;padding:0 12px;border-radius:12px;text-align:left;font-size:16px;font-weight:500}
  .row-btn:active,.conv:active{background:var(--surface)}
  .drawer-list{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;padding:0 8px 12px}
  .group-label{font-size:13px;font-weight:600;color:var(--muted);padding:16px 12px 6px}
  .conv{width:100%;min-height:44px;display:flex;align-items:center;gap:10px;padding:9px 12px;border-radius:12px;text-align:left}
  .conv.active{background:var(--surface)}
  .conv-title{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:15.5px}
  .conv-run{flex:none;display:flex;align-items:center;gap:6px;font-size:12.5px;color:var(--brand-ink);font-weight:600}
  .drawer-empty{color:var(--muted);font-size:15px;padding:24px 12px;text-align:center}
  .drawer-foot{flex:none;border-top:1px solid var(--line);padding:8px 8px calc(var(--safe-bottom) + 8px);display:flex;align-items:center;gap:10px}
  .drawer-foot .who{flex:1;min-width:0;display:flex;align-items:center;gap:10px;padding-left:6px}
  .drawer-foot .who img{width:32px;height:32px;border-radius:50%;background:#fff;box-shadow:0 0 0 1px var(--line)}
  .drawer-foot .who b{display:block;font-size:15px;line-height:1.2}
  .drawer-foot .who span{display:block;font-size:12.5px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .ghost{min-height:40px;padding:0 12px;border-radius:12px;font-size:14px;font-weight:500;color:var(--muted)}
  .ghost:active{background:var(--surface)}

  .sheet{position:absolute;left:0;right:0;bottom:0;max-height:78%;display:flex;flex-direction:column;background:var(--bg);border-radius:22px 22px 0 0;z-index:21;
    transform:translateY(100%);visibility:hidden;transition:transform .3s cubic-bezier(.2,.8,.2,1),visibility 0s linear .3s;padding-bottom:calc(var(--safe-bottom) + 10px)}
  .sheet.open{transform:none;visibility:visible;box-shadow:var(--shadow);transition:transform .3s cubic-bezier(.2,.8,.2,1)}
  .grabber{width:36px;height:5px;border-radius:3px;background:var(--surface-2);margin:8px auto 4px}
  .sheet-head{display:flex;align-items:center;gap:8px;padding:2px 10px 4px 20px}
  .sheet-head h3{flex:1;margin:0;font-size:18px}
  .sheet-done{min-height:44px;padding:0 14px;border-radius:12px;font-weight:600;color:var(--brand-ink)}
  .sheet-done:active{background:var(--surface)}
  .sheet-list{overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;padding:0 8px 6px}
  .sec{font-size:13px;font-weight:600;color:var(--muted);padding:14px 12px 4px;display:flex;align-items:center;gap:8px}
  .sub-opts{margin:0 0 6px 24px;padding-left:10px;border-left:2px solid var(--line)}
  .sub-opt{width:100%;min-height:44px;display:flex;align-items:center;gap:10px;padding:6px 10px;border-radius:12px;text-align:left;font-size:15px}
  .sub-opt:active{background:var(--surface)}
  .sub-opt .opt-text span{font-size:13px}
  .sub-opt .check{color:var(--brand);visibility:hidden}
  .sub-opt.sel .check{visibility:visible}
  .sub-note{font-size:14px;color:var(--muted);padding:10px;display:flex;align-items:center;gap:10px}
  .sub-note button{color:var(--brand-ink);font-weight:600;min-height:36px}
  .opt-icon{width:36px;height:36px;border-radius:10px;background:var(--surface);display:grid;place-items:center;flex:none;color:var(--muted)}
  .opt.sel .opt-icon{background:var(--brand-soft);color:var(--brand-ink)}
  .opt{width:100%;min-height:56px;display:flex;align-items:center;gap:12px;padding:8px 12px;border-radius:14px;text-align:left}
  .opt:active{background:var(--surface)}
  .opt-text{flex:1;min-width:0}
  .opt-text b{display:block;font-size:16px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .opt-text span{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;font-size:13.5px;line-height:1.35;color:var(--muted);overflow:hidden;overflow-wrap:anywhere}
  .opt .check{color:var(--brand);visibility:hidden}
  .opt.sel .check{visibility:visible}

  .screen{position:absolute;inset:0;z-index:30;display:flex;flex-direction:column;background:var(--bg)}
  .screen-stage{flex:1;min-height:0;margin:0 10px;border-radius:16px;overflow:hidden;background:#0b0b0b;position:relative;display:flex;align-items:center;justify-content:center}
  .screen-stage img{width:100%;height:100%;object-fit:contain;display:block}
  .screen-msg{position:absolute;left:16px;right:16px;bottom:16px;text-align:center;color:#fff;background:rgba(0,0,0,.6);border-radius:12px;padding:10px 12px;font-size:14.5px}
  .screen-wait{position:absolute;color:#aaa;font-size:14.5px;display:flex;align-items:center;gap:10px}
  .seg{display:flex;background:var(--surface);border-radius:12px;padding:3px;margin:0 6px 0 auto;flex:none}
  .seg button{min-height:38px;padding:0 12px;border-radius:9px;font-size:14px;font-weight:500;color:var(--muted)}
  .seg button.on{background:var(--bg);color:var(--ink);box-shadow:0 1px 3px rgba(0,0,0,.12)}
  .screen-foot{flex:none;padding:10px 16px calc(var(--safe-bottom) + 10px);font-size:13px;color:var(--muted);display:flex;align-items:center;gap:8px}
  .screen-foot .live-dot{background:var(--ok)}

  .toast{position:absolute;left:50%;top:calc(var(--safe-top) + 64px);transform:translate(-50%,-8px);background:var(--ink);color:var(--bg);font-size:14px;font-weight:500;padding:8px 14px;border-radius:999px;opacity:0;transition:opacity .2s,transform .2s;pointer-events:none;z-index:50;white-space:nowrap}
  .toast.show{opacity:1;transform:translate(-50%,0)}

  @media (min-width:600px){.chips{grid-template-columns:1fr 1fr}.thread{padding-left:24px;padding-right:24px}}
  @media (prefers-reduced-motion:reduce){*{animation-duration:.01ms!important;transition-duration:.01ms!important}}
</style>
</head>
<body>
<div id="app">

<section id="pairView" class="pair hidden" aria-labelledby="pairTitle">
  <form class="pair-card" id="pairForm" novalidate>
    <div class="pair-logo"><img src="/remote/icon.png" alt=""></div>
    <h1 id="pairTitle">Pair this phone</h1>
    <p class="lead">On your computer, open Roo, go to Settings &rarr; Phone control and scan the QR code. Or type the code shown there.</p>
    <div id="pairNotice" class="alert notice hidden" role="status"></div>
    <div class="field">
      <label for="pairCode">Pairing code</label>
      <input id="pairCode" class="code-input" inputmode="numeric" pattern="[0-9]*" maxlength="12" autocomplete="one-time-code" placeholder="000000" enterkeyhint="next">
    </div>
    <div class="field">
      <label for="pairName">Device name</label>
      <input id="pairName" maxlength="80" autocomplete="off" autocapitalize="words" placeholder="My phone" enterkeyhint="go">
    </div>
    <div id="pairErr" class="alert hidden" role="alert"></div>
    <button type="submit" class="btn-primary" id="pairBtn">Pair</button>
    <p class="fine">Your phone and computer need to be on the same network.</p>
  </form>
</section>

<section id="chatView" class="chat hidden">
  <header class="topbar" id="topbar">
    <button class="icon-btn" id="menuBtn" aria-label="Open conversations">
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 8h16M4 16h10"/></svg>
    </button>
    <button class="title-btn" id="titleBtn" aria-label="Conversation">
      <span class="title-main" id="chatTitle">Roo</span>
      <span class="title-sub"><i id="titleDot" class="live-dot hidden"></i><span id="chatSub"></span>
        <svg class="chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg></span>
    </button>
    <button class="icon-btn" id="screenBtn" aria-label="View the computer screen">
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2.5"/><path d="M8 20h8M12 16v4"/></svg>
    </button>
    <button class="icon-btn" id="newBtn" aria-label="New chat">
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4H7a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-5"/><path d="M17.6 3.6a1.9 1.9 0 0 1 2.8 2.8L13 13.8l-3.6.8.8-3.6z"/></svg>
    </button>
  </header>

  <div class="main">
    <div class="scroller" id="scroller">
      <div class="thread">
        <div class="empty hidden" id="empty">
          <div class="empty-logo"><img src="/remote/icon.png" alt=""></div>
          <h2>What should Roo do?</h2>
          <p>Roo works in the browser on your computer. Ask it anything, then watch it here.</p>
          <button class="running-banner hidden" id="runningBanner"><i class="live-dot"></i><span id="runningText"></span></button>
          <div class="chips">
            <button class="chip" data-suggest="Summarize the page I have open, with the key points first."><b>Summarize</b><span>the page I have open</span></button>
            <button class="chip" data-suggest="Check my inbox and tell me what needs a reply today."><b>Check my inbox</b><span>for anything urgent</span></button>
            <button class="chip" data-suggest="Find the best-reviewed options for "><b>Research</b><span>and compare options</span></button>
            <button class="chip" data-suggest="Fill in the form on the current page using my details, but ask before submitting."><b>Fill in a form</b><span>and ask before submitting</span></button>
          </div>
        </div>
        <div class="loading hidden" id="loading"><div class="spin"></div></div>
        <div id="messages" aria-live="polite"></div>
      </div>
    </div>
    <button class="jump off" id="jumpBtn" aria-label="Jump to latest">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M6 13l6 6 6-6"/></svg>
    </button>
  </div>

  <div class="dock" id="dock">
    <div class="dock-inner">
      <div class="asks hidden" id="asks" aria-live="polite"></div>
      <div id="chatErr" class="alert hidden" role="alert"></div>
      <div class="queue hidden" id="queue"></div>
      <div class="steer-hint hidden" id="steerHint"><i class="live-dot"></i><span>Roo is working. Anything you send now steers it.</span></div>
      <form class="composer-box" id="composer">
        <textarea id="input" rows="1" placeholder="Message Roo" enterkeyhint="enter" aria-label="Message"></textarea>
        <div class="composer-row">
        <button type="button" class="pill" id="targetPill" aria-label="Choose model or agent">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="5" width="14" height="14" rx="3"/><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/></svg>
          <span id="targetPillText">Choose agent</span>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
        </button>
        <button type="button" class="pill" id="accessPill" aria-label="Access mode">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 5 6v5c0 4.5 3 8.3 7 10 4-1.7 7-5.5 7-10V6z"/></svg>
          <span id="accessPillText">Full access</span>
        </button>
        <span class="grow"></span>
        <button type="button" class="round stop hidden" id="stopBtn" aria-label="Stop">
          <svg width="14" height="14" viewBox="0 0 14 14"><rect width="14" height="14" rx="3" fill="currentColor"/></svg>
        </button>
        <button type="submit" class="round send" id="sendBtn" aria-label="Send" disabled>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5.5 11.5 12 5l6.5 6.5"/></svg>
        </button>
        </div>
      </form>
    </div>
  </div>
</section>

<div class="scrim" id="scrim"></div>

<nav class="drawer" id="drawer" aria-label="Conversations" aria-hidden="true">
  <div class="drawer-top">
    <label class="search">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
      <input id="search" type="search" placeholder="Search" autocomplete="off" enterkeyhint="search" aria-label="Search conversations">
    </label>
  </div>
  <div class="drawer-actions">
    <button class="row-btn" id="drawerNew">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4H7a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-5"/><path d="M17.6 3.6a1.9 1.9 0 0 1 2.8 2.8L13 13.8l-3.6.8.8-3.6z"/></svg>
      New chat
    </button>
    <button class="row-btn" id="drawerScreen">
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2.5"/><path d="M8 20h8M12 16v4"/></svg>
      View screen
    </button>
  </div>
  <div class="drawer-list" id="drawerList"></div>
  <div class="drawer-foot">
    <div class="who"><img src="/remote/icon.png" alt=""><div style="min-width:0"><b>Roo</b><span id="connText">Paired with this computer</span></div></div>
    <button class="ghost" id="unpair">Unpair</button>
  </div>
</nav>

<div class="sheet" id="sheet" role="dialog" aria-modal="true" aria-labelledby="sheetTitle" aria-hidden="true">
  <div class="grabber"></div>
  <div class="sheet-head"><h3 id="sheetTitle">Model and access</h3><button type="button" class="sheet-done" id="sheetDone">Done</button></div>
  <div class="sheet-list" id="targetList"></div>
</div>

<div class="screen hidden" id="screenView" role="dialog" aria-label="Computer screen">
  <header class="topbar">
    <button class="icon-btn" id="screenClose" aria-label="Back">
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>
    </button>
    <span class="title-main" style="padding-left:4px">Screen</span>
    <div class="seg" role="tablist">
      <button class="on" data-mode="tab" role="tab">Tab</button>
      <button data-mode="desktop" role="tab">Whole screen</button>
    </div>
  </header>
  <div class="screen-stage">
    <div class="screen-wait" id="screenWait"><div class="spin"></div>Connecting</div>
    <img id="screenImg" alt="Live view of the computer" class="hidden">
    <div class="screen-msg hidden" id="screenErr"></div>
  </div>
  <div class="screen-foot"><i class="live-dot"></i><span id="screenNote">Live view, refreshed a few times a second</span></div>
</div>

<div class="toast" id="toast" role="status"></div>
</div>

<script>
${REMOTE_MARKDOWN_SCRIPT}
${REMOTE_STREAM_SCRIPT}
</script>
<script>
(function(){
  'use strict';
  var $ = function(id){ return document.getElementById(id); };
  var md = RooMarkdown;
  var esc = md.escapeHtml;
  var TOKEN_KEY = 'bos.remote.token';
  var TARGET_KEY = 'roo.remote.target';
  var ACCESS_KEY = 'roo.remote.access';
  var MODEL_PREFS_KEY = 'roo.remote.agentModels';
  var CHOICES_KEY = 'roo.remote.choices';
  var MAX_INPUT_HEIGHT = 176;

  function storeGet(key){ try { return localStorage.getItem(key); } catch (e) { return null; } }
  function storeSet(key, value){ try { localStorage.setItem(key, value); } catch (e) {} }
  function storeDel(key){ try { localStorage.removeItem(key); } catch (e) {} }

  var token = storeGet(TOKEN_KEY);
  var S = {
    current: null,        // conversation id
    target: null,         // {type, agentId|providerId}
    isNew: false,
    title: '',
    messages: [],
    running: false,
    abort: null,          // controller for the stream this view is reading
    live: null,           // assistant message being streamed
    liveEl: null,
    loadSeq: 0,
    openFailed: false,
    stick: true,
    targets: [],
    names: { agents: {}, providers: {} },
    access: 'full',       // the chat's access mode (a new chat's first message sets it)
    accessSeq: 0,         // counts picks, so an older answer cannot undo one
    modelId: undefined,   // a coding agent's model override; undefined = agent default
    agentModels: {},      // agentId -> {status, models}
    agentDefaults: {},    // agentId -> model the agent is saved with
    providerModels: {},   // providerId -> its model
    conversations: [],
    searchMatched: null,  // ids the computer found for the text in the search box
    searching: false,
    searchFailed: false,
    runningIds: {},
    openGroups: {},
    openSteps: {},
    groups: {},
    steers: [],
    overlay: null
  };

  var ICON = {
    stop: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="9"/><rect x="9" y="9" width="6" height="6" rx="1" fill="currentColor" stroke="none"/></svg>',
    term: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7 9 3 3-3 3M13 15h4"/></svg>',
    spark: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6"/></svg>',
    shieldFull: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 5 6v5c0 4.5 3 8.3 7 10 4-1.7 7-5.5 7-10V6z"/><path d="m9 12 2 2 4-4"/></svg>',
    shieldHalf: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 5 6v5c0 4.5 3 8.3 7 10 4-1.7 7-5.5 7-10V6z"/><path d="M12 3v18"/></svg>',
    shield: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 5 6v5c0 4.5 3 8.3 7 10 4-1.7 7-5.5 7-10V6z"/></svg>',
    check: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
    x: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>',
    dot: '<svg width="8" height="8" viewBox="0 0 8 8"><circle cx="4" cy="4" r="3" fill="currentColor"/></svg>',
    chev: '<svg class="chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
    tools: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h10M4 12h16M4 17h7"/></svg>',
    copy: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6.5A2.5 2.5 0 0 0 13.5 4h-7A2.5 2.5 0 0 0 4 6.5v7A2.5 2.5 0 0 0 6.5 16H8"/></svg>',
    alert: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5v.5"/></svg>',
    info: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.5v.5"/></svg>',
    ask: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8.5 8.5 0 0 1-12.4 7.6L3 21l1.4-5.4A8.5 8.5 0 1 1 21 12z"/></svg>',
    arrow: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>',
    close: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>'
  };

  /* ---------- small helpers ---------- */

  function authHeaders(extra){
    var headers = extra || {};
    headers.authorization = 'Bearer ' + token;
    if (!headers['content-type']) headers['content-type'] = 'application/json';
    return headers;
  }

  async function api(path, options){
    options = options || {};
    var response = await fetch(path, { method: options.method || 'GET', headers: authHeaders(options.headers), body: options.body, cache: 'no-store' });
    if (response.status === 401) { logout('expired'); var gone = new Error('pairing required'); gone.status = 401; throw gone; }
    if (!response.ok) {
      var message = 'Request failed (' + response.status + ')';
      try {
        var body = await response.json();
        var detail = body && (body.error && body.error.message ? body.error.message : body.error);
        if (typeof detail === 'string' && detail) message = detail;
      } catch (e) {}
      var error = new Error(message);
      error.status = response.status;
      throw error;
    }
    if (response.status === 204) return null;
    return response.json();
  }

  /* crypto.randomUUID needs a secure context, which a plain LAN address is
     not; getRandomValues works there, so fall back to a v4 layout by hand. */
  function newId(){
    if (window.crypto && typeof crypto.randomUUID === 'function') {
      try { return crypto.randomUUID(); } catch (e) {}
    }
    var bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    var hex = '0123456789abcdef';
    var out = '';
    for (var i = 0; i < 16; i++) {
      if (i === 4 || i === 6 || i === 8 || i === 10) out += '-';
      out += hex[bytes[i] >> 4] + hex[bytes[i] & 15];
    }
    return out;
  }

  function truncate(text, max){
    text = String(text == null ? '' : text);
    return text.length > max ? text.slice(0, max - 1) + '…' : text;
  }

  var toastTimer = null;
  function toast(text){
    var el = $('toast');
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function(){ el.classList.remove('show'); }, 1600);
  }

  /* navigator.clipboard needs a secure context too; a LAN page falls back to
     a selected off-screen textarea and execCommand. */
  function copyText(text){
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).then(function(){ return true; }, function(){ return legacyCopy(text); });
    }
    return Promise.resolve(legacyCopy(text));
  }
  function legacyCopy(text){
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;top:-1000px;left:0;opacity:0;font-size:16px';
    document.body.appendChild(area);
    area.select();
    try { area.setSelectionRange(0, text.length); } catch (e) {}
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) {}
    document.body.removeChild(area);
    return ok;
  }

  function alertHtml(text, closable){
    return ICON.alert + '<div class="alert-text">' + esc(text) + '</div>' +
      (closable ? '<button type="button" class="alert-close" data-dismiss aria-label="Dismiss">' + ICON.close + '</button>' : '');
  }
  function showErr(text){
    var box = $('chatErr');
    box.innerHTML = alertHtml(text, true);
    box.classList.remove('hidden');
    keepBottom();
  }
  function clearErr(){ $('chatErr').classList.add('hidden'); $('chatErr').innerHTML = ''; }
  $('chatErr').addEventListener('click', function(event){
    if (event.target.closest('[data-dismiss]')) clearErr();
  });

  /* ---------- viewport: follow the visual viewport so the composer sits
     above the iOS keyboard, and the page itself never scrolls ---------- */

  var app = $('app');
  var scroller = $('scroller');
  function syncViewport(){
    var vv = window.visualViewport;
    if (!vv) return;
    app.style.height = vv.height + 'px';
    app.style.transform = vv.offsetTop ? 'translateY(' + vv.offsetTop + 'px)' : '';
    app.classList.toggle('kb', window.innerHeight - vv.height > 120);
    keepBottom();
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncViewport);
    window.visualViewport.addEventListener('scroll', syncViewport);
  }
  window.addEventListener('resize', syncViewport);
  syncViewport();
  // iOS may still scroll the window when an input focuses; pin it back.
  window.addEventListener('scroll', function(){ if (window.scrollY) window.scrollTo(0, 0); }, { passive: true });

  /* ---------- views and overlays ---------- */

  function show(view){
    $('pairView').classList.toggle('hidden', view !== 'pair');
    $('chatView').classList.toggle('hidden', view !== 'chat');
  }

  var ignorePop = false;
  function openOverlay(name){
    if (S.overlay && S.overlay !== name) hideOverlay(S.overlay);
    var replacing = !!S.overlay;
    S.overlay = name;
    try {
      if (replacing) history.replaceState({ rooOverlay: name }, '');
      else history.pushState({ rooOverlay: name }, '');
    } catch (e) {}
  }
  function closeOverlay(){
    if (!S.overlay) return;
    hideOverlay(S.overlay);
    S.overlay = null;
    if (history.state && history.state.rooOverlay) { ignorePop = true; history.back(); }
  }
  function hideOverlay(name){
    if (name === 'drawer') {
      $('drawer').classList.remove('open');
      $('drawer').setAttribute('aria-hidden', 'true');
      $('search').blur();
    }
    if (name === 'sheet') {
      $('sheet').classList.remove('open');
      $('sheet').setAttribute('aria-hidden', 'true');
    }
    if (name === 'screen') screenStop();
    $('scrim').classList.remove('open');
  }
  window.addEventListener('popstate', function(){
    if (ignorePop) { ignorePop = false; return; }
    if (S.overlay) { hideOverlay(S.overlay); S.overlay = null; }
  });
  $('scrim').onclick = closeOverlay;
  document.addEventListener('keydown', function(event){ if (event.key === 'Escape') closeOverlay(); });

  /* ---------- scrolling ---------- */

  function distanceFromBottom(){ return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight; }
  function updateJump(){
    var far = distanceFromBottom() > 160;
    $('jumpBtn').classList.toggle('off', !far);
    $('topbar').classList.toggle('scrolled', scroller.scrollTop > 4);
  }
  function toBottom(smooth){
    if (smooth && scroller.scrollTo) scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
    else scroller.scrollTop = scroller.scrollHeight;
  }
  /* Content changed: stay pinned to the newest line only if the reader was
     already there, so scrolling up to read is never yanked back. */
  function keepBottom(){
    if (S.stick) toBottom(false);
    updateJump();
  }
  var lastTop = 0;
  scroller.addEventListener('scroll', function(){
    var top = scroller.scrollTop;
    var near = distanceFromBottom() < 48;
    if (near) S.stick = true;
    else if (top < lastTop - 2) S.stick = false;
    lastTop = top;
    updateJump();
  }, { passive: true });
  scroller.addEventListener('touchmove', function(){ if (distanceFromBottom() > 48) S.stick = false; }, { passive: true });
  $('jumpBtn').onclick = function(){ S.stick = true; toBottom(true); };
  if (window.ResizeObserver) {
    new ResizeObserver(function(){ keepBottom(); }).observe(scroller);
  }

  /* ---------- screen view ---------- */

  var screenTimer = null;
  var screenObjectUrl = null;
  var screenOpen = false;
  var screenMode = 'tab';
  var screenSeq = 0;

  function screenStop(){
    screenOpen = false;
    screenSeq++;
    if (screenTimer) { clearTimeout(screenTimer); screenTimer = null; }
    if (screenObjectUrl) { URL.revokeObjectURL(screenObjectUrl); screenObjectUrl = null; }
    $('screenView').classList.add('hidden');
    $('screenImg').removeAttribute('src');
    $('screenImg').classList.add('hidden');
    $('screenWait').classList.remove('hidden');
    $('screenErr').classList.add('hidden');
  }

  /* Pulls one still per tick. The token travels in the header, never the URL. */
  function screenStart(){
    if (screenTimer) { clearTimeout(screenTimer); screenTimer = null; }
    screenSeq++;
    var seq = screenSeq;
    var tick = async function(){
      if (!screenOpen || seq !== screenSeq) return;
      var mode = screenMode;
      try {
        var response = await fetch('/remote/screen/' + (mode === 'desktop' ? 'desktop' : 'tab'), {
          headers: { authorization: 'Bearer ' + token },
          cache: 'no-store'
        });
        if (response.status === 401) { screenStop(); logout('expired'); return; }
        if (!response.ok) {
          var body = {};
          try { body = await response.json(); } catch (e) {}
          throw new Error(body.error || ('Screen unavailable (' + response.status + ')'));
        }
        var blob = await response.blob();
        if (!screenOpen || seq !== screenSeq || mode !== screenMode) return;
        var next = URL.createObjectURL(blob);
        $('screenImg').src = next;
        $('screenImg').classList.remove('hidden');
        $('screenWait').classList.add('hidden');
        if (screenObjectUrl) URL.revokeObjectURL(screenObjectUrl);
        screenObjectUrl = next;
        $('screenErr').classList.add('hidden');
      } catch (error) {
        if (!screenOpen || seq !== screenSeq || mode !== screenMode) return;
        $('screenErr').textContent = error.message;
        $('screenErr').classList.remove('hidden');
        $('screenWait').classList.add('hidden');
      }
      if (screenOpen && seq === screenSeq && mode === screenMode) screenTimer = setTimeout(tick, mode === 'desktop' ? 400 : 650);
    };
    tick();
  }

  function openScreen(){
    openOverlay('screen');
    screenOpen = true;
    $('screenView').classList.remove('hidden');
    $('screenErr').classList.add('hidden');
    screenStart();
  }
  $('screenBtn').onclick = openScreen;
  $('drawerScreen').onclick = openScreen;
  $('screenClose').onclick = closeOverlay;
  Array.prototype.forEach.call(document.querySelectorAll('.seg button'), function(button){
    button.onclick = function(){
      screenMode = button.getAttribute('data-mode');
      Array.prototype.forEach.call(document.querySelectorAll('.seg button'), function(b){ b.classList.toggle('on', b === button); });
      $('screenNote').textContent = screenMode === 'desktop' ? 'Whole screen, refreshed a few times a second' : 'Live view, refreshed a few times a second';
      if (screenOpen) screenStart();
    };
  });

  /* ---------- pairing ---------- */

  function defaultDeviceName(){
    var ua = navigator.userAgent || '';
    if (/iPhone/.test(ua)) return 'iPhone';
    if (/iPad/.test(ua)) return 'iPad';
    if (/Android/.test(ua)) return 'Android phone';
    return 'Phone';
  }

  function pairError(text){
    $('pairErr').innerHTML = alertHtml(text, false);
    $('pairErr').classList.toggle('hidden', !text);
  }

  async function checkRemoteStatus(){
    try {
      var response = await fetch('/remote/status', { cache: 'no-store' });
      var body = await response.json();
      var off = body && body.enabled === false;
      $('pairNotice').innerHTML = off ? ICON.info + '<div class="alert-text">Phone control is turned off on the computer. Turn it on in Roo under Settings &rarr; Phone control.</div>' : '';
      $('pairNotice').classList.toggle('hidden', !off);
    } catch (e) {
      $('pairNotice').innerHTML = ICON.info + '<div class="alert-text">Can&#8217;t reach the computer. Check that this phone is on the same network.</div>';
      $('pairNotice').classList.remove('hidden');
    }
  }

  function showPair(reason){
    show('pair');
    $('pairName').placeholder = defaultDeviceName();
    pairError(reason === 'expired' ? 'This phone is no longer paired. Get a new code from the computer to continue.' : '');
    checkRemoteStatus();
  }

  async function pair(){
    var code = $('pairCode').value.replace(/\s+/g, '');
    if (!code) { pairError('Enter the code shown on your computer.'); $('pairCode').focus(); return; }
    pairError('');
    $('pairBtn').disabled = true;
    $('pairBtn').innerHTML = '<span class="spin" style="border-color:rgba(255,255,255,.35);border-top-color:#fff"></span>Pairing';
    try {
      var response;
      try {
        response = await fetch('/remote/pair', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code: code, name: $('pairName').value.trim() || defaultDeviceName() })
        });
      } catch (e) {
        throw new Error('Can’t reach the computer. Check that this phone is on the same network, then try again.');
      }
      var body = await response.json().catch(function(){ return {}; });
      if (!response.ok) {
        if (body.enabled === false) throw new Error('Phone control is turned off on the computer. Turn it on in Roo under Settings → Phone control.');
        if (response.status === 401) throw new Error('That code didn’t work. It may have expired, so show a new code on the computer and try again.');
        if (response.status === 400) throw new Error('That doesn’t look like a pairing code. Check the code on the computer.');
        throw new Error(typeof body.error === 'string' ? body.error : 'Pairing failed (' + response.status + ')');
      }
      token = body.token;
      storeSet(TOKEN_KEY, token);
      $('pairCode').value = '';
      try { history.replaceState(null, '', location.pathname); } catch (e) {}
      enterApp();
    } catch (error) {
      pairError(error.message);
    } finally {
      $('pairBtn').disabled = false;
      $('pairBtn').textContent = 'Pair';
    }
  }
  $('pairForm').addEventListener('submit', function(event){ event.preventDefault(); pair(); });
  $('pairCode').addEventListener('keydown', function(event){
    if (event.key === 'Enter') { event.preventDefault(); $('pairName').focus(); }
  });

  function logout(reason){
    detach();
    storeDel(TOKEN_KEY);
    token = null;
    asksKey = '';
    asksDraft = {};
    $('asks').innerHTML = '';
    $('asks').classList.add('hidden');
    if (S.overlay) closeOverlay();
    screenStop();
    S.current = null;
    S.messages = [];
    S.conversations = [];
    showPair(reason);
  }
  $('unpair').onclick = function(){
    if (!confirm('Unpair this phone? You will need a new code from the computer to pair it again.')) return;
    var old = token;
    if (old) {
      fetch('/remote/unpair', { method: 'POST', headers: { authorization: 'Bearer ' + old }, keepalive: true }).catch(function(){});
    }
    inputDrafts = {};
    logout();
  };

  /* ---------- targets (who runs a chat) ---------- */

  function typeLabel(type){
    if (type === 'claude') return 'Claude Code';
    if (type === 'codex') return 'Codex';
    if (type === 'custom') return 'Custom agent';
    if (type === 'browseros') return 'Roo';
    return String(type || 'Agent');
  }
  function targetKey(target){
    if (!target) return '';
    return target.agentId ? 'a:' + target.agentId : 'p:' + (target.providerId || '');
  }
  function targetName(target){
    if (!target) return '';
    if (target.agentId) return S.names.agents[target.agentId] || typeLabel(target.type);
    if (target.providerId) return S.names.providers[target.providerId] || 'Roo';
    return typeLabel(target.type);
  }

  var targetsSeq = 0;

  async function loadTargets(){
    var seq = ++targetsSeq;
    var before = S.targets.map(function(t){ return targetKey(t.target) + '|' + t.name + '|' + t.detail; }).join('\n') + '#' + targetKey(S.target);
    var previous = S.targets || [];
    var agentTargets = [];
    var providerTargets = [];
    var agentsOk = false;
    var providersOk = false;
    try {
      var agents = await api('/remote/api/agents');
      if (seq !== targetsSeq) return;
      var list = (agents && agents.agents) || [];
      agentsOk = true;
      for (var i = 0; i < list.length; i++) {
        var agent = list[i];
        S.names.agents[agent.id] = agent.name;
        if (agent.modelId) S.agentDefaults[agent.id] = agent.modelId;
        agentTargets.push({
          target: { type: agent.type, agentId: agent.id },
          name: agent.name,
          detail: typeLabel(agent.type) === agent.name ? 'Coding agent' : typeLabel(agent.type)
        });
      }
    } catch (error) { if (error.status === 401) return; }
    try {
      var providers = await api('/remote/api/providers');
      if (seq !== targetsSeq) return;
      var rows = (providers && providers.providers) || [];
      providersOk = true;
      for (var j = 0; j < rows.length; j++) {
        var provider = rows[j];
        if (provider.kind !== 'llm') continue;
        S.names.providers[provider.id] = provider.name;
        if (provider.modelId) S.providerModels[provider.id] = provider.modelId;
        providerTargets.push({
          target: { type: 'browseros', providerId: provider.id },
          name: provider.name,
          detail: provider.modelId || 'Roo agent'
        });
      }
    } catch (error) { if (error.status === 401) return; }
    if (seq !== targetsSeq) return;
    if (!agentsOk && !providersOk) return;
    if (!agentsOk) agentTargets = previous.filter(function(t){ return t.target.agentId; });
    if (!providersOk) providerTargets = previous.filter(function(t){ return !t.target.agentId; });
    S.targets = agentTargets.concat(providerTargets);
    if (agentsOk) replaceDeletedAgent();
    if (S.isNew && !S.target) {
      S.target = defaultTarget();
      S.modelId = S.target && S.target.agentId ? modelPreference(S.target.agentId) : undefined;
    }
    // The header names the model, so read the agent's list the way the side panel does.
    if (S.target && S.target.agentId) loadAgentModels(S.target.agentId);
    var after = S.targets.map(function(t){ return targetKey(t.target) + '|' + t.name + '|' + t.detail; }).join('\n') + '#' + targetKey(S.target);
    if (after !== before) renderTargets();
    updateHeader();
    renderDrawerList();
  }

  function isListed(target){
    return S.targets.some(function(t){ return targetKey(t.target) === targetKey(target); });
  }

  /* A chat whose agent was deleted goes on with another one of its kind, as in
     the side panel: the one last picked here, else the first. "custom" is any
     other program and not a kind, so there the user picks. */
  function replaceDeletedAgent(){
    var gone = S.target;
    if (!gone || !gone.agentId || isListed(gone)) return;
    var sameKind = gone.type === 'custom' ? [] : S.targets.map(function(t){ return t.target; }).filter(function(t){ return t.agentId && t.type === gone.type; });
    var picked = storeGet(TARGET_KEY);
    S.target = sameKind.filter(function(t){ return targetKey(t) === picked; })[0] || sameKind[0] || null;
    S.modelId = S.target ? modelPreference(S.target.agentId) : undefined;
  }

  function defaultTarget(){
    if (!S.targets.length) return null;
    var saved = storeGet(TARGET_KEY);
    for (var i = 0; i < S.targets.length; i++) {
      if (targetKey(S.targets[i].target) === saved) return S.targets[i].target;
    }
    return S.targets[0].target;
  }

  /* ---------- picker: model, agent and access ---------- */

  var ACCESS = [
    { value: 'full', label: 'Full access', detail: 'Acts on pages and files without asking' },
    { value: 'auto', label: 'Auto', detail: 'Asks before it sends, buys or deletes; read-only, no shell' },
    { value: 'manual', label: 'Manual', detail: 'Acts only when you explicitly order it' }
  ];
  function accessLabel(value){
    for (var i = 0; i < ACCESS.length; i++) if (ACCESS[i].value === value) return ACCESS[i].label;
    return ACCESS[0].label;
  }
  function validAccess(value){
    for (var i = 0; i < ACCESS.length; i++) if (ACCESS[i].value === value) return value;
    return null;
  }

  /* ACCESS is listed from the widest mode to the narrowest. */
  function narrowerAccess(a, b){
    if (!a || !b) return a || b;
    for (var i = ACCESS.length - 1; i >= 0; i--) if (ACCESS[i].value === a || ACCESS[i].value === b) return ACCESS[i].value;
    return a;
  }

  function readJson(key){
    try {
      var value = JSON.parse(storeGet(key) || 'null');
      return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch (e) { return {}; }
  }
  function writeJson(key, value){ storeSet(key, JSON.stringify(value)); }

  /* The model last picked for each coding agent, so a new chat keeps it the way
     the side panel does. Picking "Agent default" removes the entry. */
  function modelPreference(agentId){
    var prefs = readJson(MODEL_PREFS_KEY);
    var value = agentId ? prefs[agentId] : null;
    return typeof value === 'string' && value ? value : undefined;
  }
  function setModelPreference(agentId, modelId){
    var prefs = readJson(MODEL_PREFS_KEY);
    if (modelId) prefs[agentId] = modelId; else delete prefs[agentId];
    writeJson(MODEL_PREFS_KEY, prefs);
  }

  /* What this phone chose for each conversation. The server keeps the model
     pin and the access mode; the copy here is shown until it answers. */
  function savedChoice(id){
    var all = readJson(CHOICES_KEY);
    var entry = id && all[id];
    return entry && typeof entry === 'object' ? entry : {};
  }
  function rememberChoice(){
    if (!S.current) return;
    var all = readJson(CHOICES_KEY);
    var agentId = S.target && S.target.agentId ? S.target.agentId : null;
    all[S.current] = { access: S.access, agentId: agentId, modelId: agentId ? (S.modelId || null) : null, at: Date.now() };
    var ids = Object.keys(all);
    if (ids.length > 200) {
      ids.sort(function(a, b){ return (all[a].at || 0) - (all[b].at || 0); });
      for (var i = 0; i < ids.length - 200; i++) delete all[ids[i]];
    }
    writeJson(CHOICES_KEY, all);
  }

  function showAccess(mode){
    if (mode === S.access) return;
    S.access = mode;
    renderTargets();
    updateHeader();
  }

  /* The computer may have changed this chat's mode: show the one in use. */
  async function refreshAccess(){
    var id = S.current;
    var seq = S.accessSeq;
    if (!token || !id || S.isNew) return;
    try {
      var data = await api('/remote/api/chat/' + id + '/access-mode');
      var mode = validAccess(data && data.accessMode);
      if (mode && S.current === id && S.accessSeq === seq) showAccess(mode);
    } catch (error) { /* a chat the server has not saved keeps what is shown */ }
  }

  /* A pick goes to the server at once, so a running task follows it too. */
  async function pickAccess(mode){
    var id = S.current;
    var before = S.access;
    var seq = ++S.accessSeq;
    showAccess(mode);
    storeSet(ACCESS_KEY, mode);
    rememberChoice();
    if (!id || S.isNew) return;
    try {
      await api('/remote/api/chat/' + id + '/access-mode', { method: 'PUT', body: JSON.stringify({ accessMode: mode }) });
    } catch (error) {
      // Unknown there: its next message brings the mode.
      if (error.status === 401 || error.status === 404 || S.current !== id || S.accessSeq !== seq) return;
      showAccess(before);
      rememberChoice();
      showErr('The access mode was not changed. ' + error.message);
    }
    // An answer asked for before the server had the pick is outdated.
    if (S.accessSeq === seq) S.accessSeq++;
  }

  function defaultAccess(){ return validAccess(storeGet(ACCESS_KEY)) || 'full'; }

  function agentModelState(agentId){ return S.agentModels[agentId] || null; }

  async function loadAgentModels(agentId, force){
    var known = S.agentModels[agentId];
    if (!agentId || (known && known.status === 'loading') || (known && known.status === 'ok' && !force)) return;
    S.agentModels[agentId] = { status: 'loading', models: (known && known.models) || [] };
    if (S.overlay === 'sheet') renderTargets();
    try {
      var data = await api('/remote/api/agents/' + encodeURIComponent(agentId) + '/models');
      var models = ((data && data.models) || []).filter(function(m){ return m && typeof m.id === 'string' && m.id; });
      S.agentModels[agentId] = { status: models.length || !(data && data.error) ? 'ok' : 'error', models: models };
    } catch (error) {
      if (error.status === 401) return;
      S.agentModels[agentId] = { status: 'error', models: [] };
    }
    if (S.overlay === 'sheet') renderTargets();
    updateHeader();
  }

  function modelName(agentId, modelId){
    var state = agentModelState(agentId);
    var models = (state && state.models) || [];
    for (var i = 0; i < models.length; i++) if (models[i].id === modelId) return models[i].name || models[i].id;
    return modelId;
  }

  /* What runs the next message: agent or provider, and its model. */
  function currentModelLabel(){
    var target = S.target;
    if (!target) return '';
    if (target.agentId) {
      var chosen = S.modelId || S.agentDefaults[target.agentId];
      return chosen ? modelName(target.agentId, chosen) : '';
    }
    return S.providerModels[target.providerId] || '';
  }

  function optHtml(attr, value, selected, name, detail, icon){
    return '<button type="button" class="opt' + (selected ? ' sel' : '') + '" ' + attr + '="' + esc(value) + '"' + (selected ? ' aria-current="true"' : '') + '>' +
      '<span class="opt-icon">' + icon + '</span>' +
      '<div class="opt-text"><b>' + esc(name) + '</b>' + (detail ? '<span>' + esc(detail) + '</span>' : '') + '</div>' +
      '<span class="check">' + ICON.check + '</span></button>';
  }

  function modelOptions(agentId){
    var state = agentModelState(agentId);
    var configured = S.agentDefaults[agentId];
    var html = '<div class="sub-opts" role="group" aria-label="Model">';
    html += subOpt('', !S.modelId, 'Agent default', configured ? modelName(agentId, configured) : 'Whatever the agent is saved with');
    var models = (state && state.models) || [];
    var listed = false;
    for (var i = 0; i < models.length; i++) {
      if (models[i].id === S.modelId) listed = true;
      html += subOpt(models[i].id, models[i].id === S.modelId, models[i].name || models[i].id, models[i].description || '');
    }
    if (S.modelId && !listed && state && state.status !== 'loading') html += subOpt(S.modelId, true, S.modelId, 'Not in the latest list');
    if (!state || state.status === 'loading') html += '<div class="sub-note"><span class="spin"></span>Loading models…</div>';
    else if (state.status === 'error') html += '<div class="sub-note">Couldn’t load models<button type="button" data-retry-models="' + esc(agentId) + '">Retry</button></div>';
    return html + '</div>';
  }
  function subOpt(value, selected, name, detail){
    return '<button type="button" class="sub-opt' + (selected ? ' sel' : '') + '" data-model="' + esc(value) + '"' + (selected ? ' aria-current="true"' : '') + '>' +
      '<span class="check">' + ICON.check + '</span>' +
      '<div class="opt-text"><b>' + esc(name) + '</b>' + (detail ? '<span>' + esc(detail) + '</span>' : '') + '</div></button>';
  }

  function renderTargets(){
    var selected = targetKey(S.target);
    var providers = '';
    var agents = '';
    for (var i = 0; i < S.targets.length; i++) {
      var t = S.targets[i];
      var key = targetKey(t.target);
      var row = optHtml('data-target', key, key === selected, t.name, t.detail, t.target.agentId ? ICON.term : ICON.spark);
      if (t.target.agentId) {
        agents += row;
        if (key === selected) agents += modelOptions(t.target.agentId);
      } else providers += row;
    }
    var html = '';
    if (providers) html += '<div class="sec">Roo models</div>' + providers;
    if (agents) html += '<div class="sec">Coding agents</div>' + agents;
    if (!html) html = '<div class="drawer-empty">No agents or models are connected on the computer yet. Add one in Roo, then come back.</div>';
    html += '<div class="sec" id="accessSec">Access</div>';
    for (var j = 0; j < ACCESS.length; j++) {
      html += optHtml('data-access', ACCESS[j].value, ACCESS[j].value === S.access, ACCESS[j].label, ACCESS[j].detail, j === 0 ? ICON.shieldFull : j === 1 ? ICON.shieldHalf : ICON.shield);
    }
    $('targetList').innerHTML = html;
  }

  function chooseTarget(key){
    for (var i = 0; i < S.targets.length; i++) {
      if (targetKey(S.targets[i].target) !== key) continue;
      var changed = targetKey(S.target) !== key;
      S.target = S.targets[i].target;
      storeSet(TARGET_KEY, key);
      if (changed) S.modelId = S.target.agentId ? modelPreference(S.target.agentId) : undefined;
      if (S.target.agentId) loadAgentModels(S.target.agentId);
      return true;
    }
    return false;
  }

  $('targetList').addEventListener('click', function(event){
    var retry = event.target.closest('[data-retry-models]');
    if (retry) { loadAgentModels(retry.getAttribute('data-retry-models'), true); return; }
    var model = event.target.closest('[data-model]');
    if (model && S.target && S.target.agentId) {
      S.modelId = model.getAttribute('data-model') || undefined;
      setModelPreference(S.target.agentId, S.modelId);
      rememberChoice();
      renderTargets();
      updateHeader();
      return;
    }
    var access = event.target.closest('[data-access]');
    if (access) {
      var picked = validAccess(access.getAttribute('data-access'));
      if (picked) pickAccess(picked);
      return;
    }
    var button = event.target.closest('[data-target]');
    if (!button) return;
    var key = button.getAttribute('data-target');
    var agent = key.indexOf('a:') === 0;
    chooseTarget(key);
    rememberChoice();
    renderTargets();
    updateHeader();
    // A provider has one model, so the choice is complete; an agent shows its models.
    if (!agent) closeOverlay();
  });
  $('sheetDone').onclick = function(){ closeOverlay(); };

  function openTargetSheet(section){
    loadTargets();
    if (S.target && S.target.agentId) loadAgentModels(S.target.agentId);
    renderTargets();
    openOverlay('sheet');
    $('sheet').classList.add('open');
    $('sheet').setAttribute('aria-hidden', 'false');
    $('scrim').classList.add('open');
    var list = $('targetList');
    if (section === 'access') {
      var sec = $('accessSec');
      list.scrollTop = sec ? sec.offsetTop - list.offsetTop : 0;
    } else {
      // Scroll only when the current choice would start out of sight, and
      // then to its section heading rather than into the middle of a row.
      list.scrollTop = 0;
      var sel = list.querySelector('.opt.sel[data-target]');
      if (sel && sel.offsetTop - list.offsetTop + sel.offsetHeight > list.clientHeight) {
        var head = sel;
        while (head && !head.classList.contains('sec')) head = head.previousElementSibling;
        list.scrollTop = (head || sel).offsetTop - list.offsetTop;
      }
    }
  }
  $('titleBtn').onclick = function(){ openTargetSheet(); };
  $('targetPill').onclick = function(){ openTargetSheet(); };
  $('accessPill').onclick = function(){ openTargetSheet('access'); };

  function updateHeader(){
    var fresh = S.isNew && !S.messages.length;
    $('chatTitle').textContent = fresh ? 'New chat' : (S.title || 'Conversation');
    var who = targetName(S.target);
    var model = currentModelLabel();
    var sub = who ? (model && model !== who ? who + ' · ' + model : who) : (S.targets.length ? 'Choose an agent' : 'No agents connected');
    $('chatSub').textContent = sub;
    $('titleBtn').classList.toggle('pick', true);
    $('titleBtn').setAttribute('aria-label', (fresh ? 'New chat' : (S.title || 'Conversation')) + '. Runs with ' + sub + ', ' + accessLabel(S.access) + '. Change');
    $('titleDot').classList.toggle('hidden', !S.running);
    $('targetPillText').textContent = model || who || 'Choose agent';
    $('targetPill').setAttribute('aria-label', 'Model: ' + (model || who || 'none') + '. Change');
    $('accessPillText').textContent = accessLabel(S.access);
    $('accessPill').setAttribute('aria-label', 'Access: ' + accessLabel(S.access) + '. Change');
    $('accessPill').classList.toggle('full', S.access === 'full');
  }

  /* ---------- conversation list (drawer) ---------- */

  function convTitle(conv){ return (conv.lastUserMessage || '').replace(/\s+/g, ' ').trim() || 'New conversation'; }
  function convTime(conv){ return conv.lastMessagedAt || conv.updatedAt || conv.createdAt || 0; }

  async function loadSessions(){
    if (!token) return;
    try {
      var data = await api('/remote/api/conversations');
      var running = {};
      try {
        var runs = await api('/remote/api/chat/runs');
        var ids = (runs && runs.conversationIds) || [];
        for (var r = 0; r < ids.length; r++) running[ids[r]] = true;
      } catch (error) {}
      var list = ((data && data.conversations) || []).slice();
      list.sort(function(a, b){ return convTime(b) - convTime(a); });
      S.conversations = list;
      S.runningIds = running;
      renderDrawerList();
      renderRunningBanner();
    } catch (error) {
      if (error.status === 401) return;
      if (S.overlay === 'drawer') $('drawerList').innerHTML = '<div class="alert" style="margin:12px 4px">' + alertHtml(error.message, false) + '</div>';
    }
  }

  function dayGroup(time){
    var now = new Date();
    var today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    var day = 86400000;
    if (time >= today) return 'Today';
    if (time >= today - day) return 'Yesterday';
    if (time >= today - 7 * day) return 'Previous 7 days';
    if (time >= today - 30 * day) return 'Previous 30 days';
    return 'Older';
  }

  function convRow(conv){
    var running = S.runningIds[conv.id];
    return '<button class="conv' + (conv.id === S.current ? ' active' : '') + '" data-conv="' + esc(conv.id) + '">' +
      '<span class="conv-title">' + esc(convTitle(conv)) + '</span>' +
      (running ? '<span class="conv-run"><i class="live-dot"></i>Running</span>' : '') +
      '</button>';
  }

  /* Titles match at once. The computer looks through every message the
     user wrote, and its matches join the list when typing pauses. */
  var searchTimer = null;
  function searchQuery(){ return $('search').value.trim().toLowerCase(); }
  function searchConversations(){
    var query = searchQuery();
    clearTimeout(searchTimer);
    S.searchMatched = null;
    S.searching = !!query;
    S.searchFailed = false;
    renderDrawerList();
    if (!query) return;
    searchTimer = setTimeout(async function(){
      var matched = {};
      var failed = false;
      try {
        var data = await api('/remote/api/conversations?q=' + encodeURIComponent(query));
        ((data && data.conversations) || []).forEach(function(conv){ matched[conv.id] = true; });
      } catch (error) { failed = true; }
      if (query !== searchQuery()) return;
      S.searchMatched = matched;
      S.searching = false;
      S.searchFailed = failed;
      renderDrawerList();
    }, 250);
  }

  function renderDrawerList(){
    var query = searchQuery();
    var matched = S.searchMatched || {};
    var words = query.split(/\s+/);
    var list = S.conversations.filter(function(conv){
      var title = convTitle(conv).toLowerCase();
      return matched[conv.id] || words.every(function(word){ return title.indexOf(word) >= 0; });
    });
    var html = '';
    var runningRows = list.filter(function(conv){ return S.runningIds[conv.id]; });
    if (runningRows.length && !query) {
      html += '<div class="group-label">Running now</div>';
      for (var r = 0; r < runningRows.length; r++) html += convRow(runningRows[r]);
    }
    var lastGroup = '';
    for (var i = 0; i < list.length; i++) {
      var conv = list[i];
      if (S.runningIds[conv.id] && !query) continue;
      var group = dayGroup(convTime(conv));
      if (group !== lastGroup) { html += '<div class="group-label">' + esc(group) + '</div>'; lastGroup = group; }
      html += convRow(conv);
    }
    if (query && S.searchFailed) html = '<div class="drawer-empty">Couldn’t search your messages. Only titles were searched.</div>' + html;
    if (!html) html = '<div class="drawer-empty">' + (query ? (S.searching ? 'Searching…' : 'No conversations match.') : 'No conversations yet.') + '</div>';
    $('drawerList').innerHTML = html;
  }
  $('drawerList').addEventListener('click', function(event){
    var button = event.target.closest('[data-conv]');
    if (button) openConversation(button.getAttribute('data-conv'));
  });
  $('search').addEventListener('input', searchConversations);

  function openDrawer(){
    openOverlay('drawer');
    $('drawer').classList.add('open');
    $('drawer').setAttribute('aria-hidden', 'false');
    $('scrim').classList.add('open');
    renderDrawerList();
    loadSessions();
  }
  $('menuBtn').onclick = openDrawer;

  function renderRunningBanner(){
    var ids = Object.keys(S.runningIds).filter(function(id){ return id !== S.current; });
    var banner = $('runningBanner');
    banner.classList.toggle('hidden', !ids.length);
    $('runningText').textContent = ids.length === 1 ? '1 task running · Open' : ids.length + ' tasks running · Open';
  }
  $('runningBanner').onclick = function(){
    var ids = Object.keys(S.runningIds).filter(function(id){ return id !== S.current; });
    if (ids.length === 1) openConversation(ids[0]);
    else openDrawer();
  };

  /* ---------- rendering messages ---------- */

  var isToolPart = RooStream.isToolPart;
  function isImageFile(part){
    return part && part.type === 'file' && /^image\//.test(String(part.mediaType || '')) && md.safeUrl(part.url, 'image');
  }

  function rawToolName(part){
    return String(part.toolName || String(part.type || 'tool').replace(/^tool-/, '')).trim();
  }
  /* A coding agent names a step in words ("Read src/app.ts", "bun test");
     only identifiers like mcp__roo__browser_navigate are turned into words. */
  function toolTitle(part){
    var name = rawToolName(part);
    if (/[\s\/]/.test(name)) return name;
    name = name.split('__').pop().replace(/^(browser|roo)_/, '');
    name = name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase();
    return name ? name.charAt(0).toUpperCase() + name.slice(1) : 'Tool';
  }

  var DETAIL_KEYS = ['url', 'query', 'q', 'question', 'text', 'selector', 'element', 'command', 'path', 'file', 'filePath', 'title', 'name', 'prompt', 'message', 'key'];
  /* The acpx text of a coding agent's step, split up; null for other tools. */
  function acpStep(part){
    var input = part.input;
    var text = input && typeof input === 'object' && typeof input.input === 'string' && Object.keys(input).length === 1 ? input.input
      : typeof part.output === 'string' ? part.output
      : typeof part.errorText === 'string' ? part.errorText
      : part.inputText;
    return RooStream.acpText(text, rawToolName(part));
  }

  function toolDetail(part){
    var acp = acpStep(part);
    if (acp) return acp.input && acp.input !== rawToolName(part) ? truncate(acp.input.replace(/\s+/g, ' '), 140) : '';
    var input = part.input;
    if (input == null) return '';
    if (typeof input === 'string') return truncate(input.replace(/\s+/g, ' '), 140);
    if (typeof input !== 'object') return String(input);
    for (var i = 0; i < DETAIL_KEYS.length; i++) {
      var value = input[DETAIL_KEYS[i]];
      if (typeof value === 'string' && value.trim()) return truncate(value.replace(/\s+/g, ' '), 140);
      if (typeof value === 'number') return String(value);
    }
    var keys = Object.keys(input);
    for (var k = 0; k < keys.length; k++) {
      if (typeof input[keys[k]] === 'string' && input[keys[k]].trim()) return truncate(input[keys[k]].replace(/\s+/g, ' '), 140);
    }
    return '';
  }

  function stringify(value, max){
    var text;
    if (value == null) return '';
    if (typeof value === 'string') text = value;
    else if (value && Array.isArray(value.content)) {
      text = value.content.map(function(item){
        if (item && item.type === 'text') return item.text;
        if (item && item.type === 'image') return '[image]';
        return JSON.stringify(item);
      }).join('\n');
    } else {
      try { text = JSON.stringify(value, null, 2); } catch (e) { text = String(value); }
    }
    return text.length > max ? text.slice(0, max) + '\n… (' + (text.length - max) + ' more characters)' : text;
  }

  function stepHtml(part, key, running){
    var open = !!S.openSteps[key];
    var body = '';
    var icon;
    var name;
    var detail;
    if (part.type === 'reasoning') {
      icon = '<span class="step-icon">' + ICON.dot + '</span>';
      var thought = String(part.text || '');
      // acpx reports an agent's plan as a reasoning part.
      var plan = /^\[Plan\]\s*(?:plan:\s*)?/.exec(thought);
      name = plan ? 'Plan' : 'Thinking';
      detail = truncate(thought.slice(plan ? plan[0].length : 0).replace(/\s+/g, ' '), 140);
      if (open) body = '<div class="step-body"><pre>' + esc(stringify(part.text, 6000)) + '</pre></div>';
    } else {
      var state = part.state || '';
      var stopped = RooStream.isStopped(part, running);
      var failed = RooStream.isFailed(part);
      if (stopped) icon = '<span class="step-icon">' + ICON.stop + '</span>';
      else if (failed) icon = '<span class="step-icon bad">' + ICON.x + '</span>';
      else if (state === 'output-available') icon = '<span class="step-icon ok">' + ICON.check + '</span>';
      else if (state === 'output-denied') icon = '<span class="step-icon bad">' + ICON.x + '</span>';
      else icon = '<span class="step-icon"><span class="spin"></span></span>';
      name = toolTitle(part);
      var acp = acpStep(part);
      var errorText = failed && part.errorText ? String(RooStream.errorMessage(part.errorText)) : '';
      if (errorText && acp && acp.output) errorText = acp.output;
      if (stopped) errorText = '';
      detail = stopped ? 'Stopped' : errorText ? truncate(errorText.replace(/\s+/g, ' '), 140) : toolDetail(part);
      if (open) {
        body = '<div class="step-body">';
        var given = acp ? acp.input : part.input;
        if (given != null && given !== '') body += '<div class="k">Input</div><pre>' + esc(stringify(given, 4000)) + '</pre>';
        var result = acp ? acp.output : part.output;
        if (errorText) body += '<div class="k">Error</div><pre>' + esc(stringify(errorText, 4000)) + '</pre>';
        else if (state === 'output-available') body += '<div class="k">Result</div><pre>' + esc(result == null || result === '' ? 'Done' : stringify(result, 4000)) + '</pre>';
        else if (state === 'output-denied') body += '<div class="k">Result</div><pre>Not allowed</pre>';
        else if (stopped) body += '<div class="k">Result</div><pre>Stopped before it finished</pre>';
        else body += '<div class="k">Result</div><pre>Still running…</pre>';
        body += '</div>';
      }
    }
    return '<div class="step"><button type="button" class="step-head" data-step="' + esc(key) + '" aria-expanded="' + open + '">' +
      icon + '<span class="step-name">' + esc(name) + '</span><span class="step-detail">' + esc(detail) + '</span></button>' + body + '</div>';
  }

  function groupHtml(group){
    var tools = group.items.filter(isToolPart);
    var label = RooStream.summarize(group.items, group.running).label;
    var last = tools[tools.length - 1];
    var current = group.running && last ? toolTitle(last) + (toolDetail(last) ? ': ' + toolDetail(last) : '') : '';
    var open = !!S.openGroups[group.key];
    var html = '<div class="steps' + (open ? ' open' : '') + (group.running ? ' running' : '') + '" data-group-box="' + esc(group.key) + '">' +
      '<button type="button" class="steps-head" data-group="' + esc(group.key) + '" aria-expanded="' + open + '">' +
      (group.running ? '<span class="spin"></span>' : '<span class="step-icon">' + ICON.tools + '</span>') +
      '<span class="steps-label">' + esc(label) + '</span><span class="steps-current">' + esc(current) + '</span>' + ICON.chev + '</button>';
    if (open) {
      html += '<div class="steps-list">';
      for (var i = 0; i < group.items.length; i++) html += stepHtml(group.items[i], group.key + ':' + i, group.running);
      html += '</div>';
    }
    return html + '</div>';
  }

  /* An assistant message as a list of single-element HTML blocks: markdown
     blocks for text, one collapsed activity row per run of tool steps. */
  function assistantBlocks(message, live){
    var out = [];
    var group = null;
    var parts = RooStream.mergeToolParts(message.parts || []);
    var flush = function(isLast){
      if (!group) return;
      group.running = !!(live && isLast);
      S.groups[group.key] = group;
      out.push(groupHtml(group));
      group = null;
    };
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (!part) continue;
      if (part.type === 'text') {
        if (!part.text || !/\S/.test(part.text)) continue;
        flush(false);
        var blocks = md.blocks(part.text);
        for (var b = 0; b < blocks.length; b++) out.push(blocks[b]);
      } else if (isToolPart(part) || (part.type === 'reasoning' && part.text && /\S/.test(part.text))) {
        if (!group) group = { key: (message.id || 'live') + ':' + i, items: [] };
        group.items.push(part);
      } else if (isImageFile(part)) {
        flush(false);
        out.push('<p><img src="' + esc(md.safeUrl(part.url, 'image')) + '" alt="" loading="lazy" decoding="async"></p>');
      }
    }
    flush(true);
    if (live && !out.length) out.push('<div class="typing" aria-label="Roo is thinking"><i></i><i></i><i></i></div>');
    if (message.error) out.push('<div class="alert msg-error">' + alertHtml(message.error, false) + '</div>');
    return out;
  }

  function messageText(message){
    return (message.parts || []).filter(function(p){ return p && p.type === 'text' && p.text; })
      .map(function(p){ return p.text; }).join('\n\n').trim();
  }

  /* Replaces only the blocks whose HTML changed, so a streaming reply does
     not re-create (and re-load) images or reset scroll boxes above it. */
  function patch(container, blocks){
    var kids = container.children;
    for (var i = 0; i < blocks.length; i++) {
      var existing = kids[i];
      if (existing && existing.__html === blocks[i]) continue;
      var holder = document.createElement('div');
      holder.innerHTML = blocks[i];
      var node = holder.firstElementChild || document.createElement('div');
      node.__html = blocks[i];
      if (existing) container.replaceChild(node, existing);
      else container.appendChild(node);
    }
    while (container.children.length > blocks.length) container.removeChild(container.lastElementChild);
  }

  function messageEl(message, live){
    if (message.role === 'user') {
      // The server's own note that a run went on in another access mode or goal.
      if (message.metadata && (message.metadata.accessModeChanged || message.metadata.goalContinued)) return null;
      // Notes that continue or resume a run are Roo's, not the user's. A
      // resumed run shows the request it carries when the user's own message
      // was lost before it was saved.
      var note = message.metadata && (message.metadata.turnContinued || message.metadata.runResumed);
      var text = '';
      if (note) {
        if (message.metadata.runResumed && typeof message.metadata.request === 'string') text = message.metadata.request.trim();
        if (!text) return null;
      } else {
        text = messageText(message);
      }
      var images = note ? [] : (message.parts || []).filter(isImageFile);
      if (!text && !images.length) return null;
      var userEl = document.createElement('div');
      userEl.className = 'msg user';
      var html = '';
      if (images.length) {
        html += '<div class="bubble-imgs">';
        for (var i = 0; i < images.length; i++) html += '<img src="' + esc(md.safeUrl(images[i].url, 'image')) + '" alt="">';
        html += '</div>';
      }
      if (text) html += '<div class="bubble">' + esc(text) + '</div>';
      userEl.innerHTML = html;
      return userEl;
    }
    if (message.role !== 'assistant') return null;
    var blocks = assistantBlocks(message, live);
    if (!blocks.length) return null;
    var el = document.createElement('div');
    el.className = 'msg bot';
    el.__message = message;
    var parts = document.createElement('div');
    parts.className = 'parts';
    el.appendChild(parts);
    patch(parts, blocks);
    if (!live && messageText(message)) {
      var actions = document.createElement('div');
      actions.className = 'msg-actions';
      actions.innerHTML = '<button type="button" class="act" data-copy-msg aria-label="Copy reply">' + ICON.copy + '<span>Copy</span></button>';
      el.appendChild(actions);
    }
    return el;
  }

  function updateEmpty(){
    var empty = !S.messages.length && !S.live && !S.loading && !S.openFailed;
    $('empty').classList.toggle('hidden', !empty);
    if (empty) renderRunningBanner();
  }

  function renderThread(){
    var box = $('messages');
    box.innerHTML = '';
    S.groups = {};
    for (var i = 0; i < S.messages.length; i++) {
      var el = messageEl(S.messages[i], false);
      if (el) box.appendChild(el);
    }
    if (S.live && S.liveEl) box.appendChild(S.liveEl);
    updateEmpty();
    keepBottom();
  }

  function setLoading(on){
    S.loading = on;
    $('loading').classList.toggle('hidden', !on);
    updateEmpty();
  }

  $('messages').addEventListener('click', function(event){
    var target = event.target;
    var copyCode = target.closest('[data-copy-code]');
    if (copyCode) {
      var code = copyCode.closest('.md-code').querySelector('code');
      copyText(code ? code.textContent : '').then(function(ok){
        copyCode.textContent = ok ? 'Copied' : 'Copy failed';
        setTimeout(function(){ copyCode.textContent = 'Copy'; }, 1500);
      });
      return;
    }
    var copyMsg = target.closest('[data-copy-msg]');
    if (copyMsg) {
      var host = copyMsg.closest('.msg');
      copyText(host && host.__message ? messageText(host.__message) : '').then(function(ok){ toast(ok ? 'Copied' : 'Could not copy'); });
      return;
    }
    var groupButton = target.closest('[data-group]');
    if (groupButton) {
      var key = groupButton.getAttribute('data-group');
      S.openGroups[key] = !S.openGroups[key];
      rerenderGroup(groupButton.closest('[data-group-box]'), key);
      return;
    }
    var stepButton = target.closest('[data-step]');
    if (stepButton) {
      var stepKey = stepButton.getAttribute('data-step');
      S.openSteps[stepKey] = !S.openSteps[stepKey];
      var box = stepButton.closest('[data-group-box]');
      rerenderGroup(box, box.getAttribute('data-group-box'));
    }
  });

  function rerenderGroup(el, key){
    var group = S.groups[key];
    if (!el || !group) return;
    var html = groupHtml(group);
    var holder = document.createElement('div');
    holder.innerHTML = html;
    var node = holder.firstElementChild;
    node.__html = html;
    el.parentNode.replaceChild(node, el);
    updateJump();
  }

  /* ---------- live replies ---------- */

  function startLive(){
    S.live = RooStream.createLive();
    var el = document.createElement('div');
    el.className = 'msg bot live';
    var parts = document.createElement('div');
    parts.className = 'parts';
    el.appendChild(parts);
    S.liveEl = el;
    $('messages').appendChild(el);
    renderLive();
    updateEmpty();
    return S.live;
  }

  /* Ends the live view. A finished reply stays in the thread as an ordinary
     message until the stored copy replaces it, so nothing blinks away. */
  function endLive(live, keep){
    if (live && S.live !== live) return;
    var current = S.live;
    var el = S.liveEl;
    S.live = null;
    S.liveEl = null;
    if (!keep || !current || !el || !el.parentNode) return;
    var message = { id: current.id || 'live-' + Date.now(), role: 'assistant', parts: current.parts, error: current.error };
    S.messages.push(message);
    var final = messageEl(message, false);
    if (final) el.parentNode.replaceChild(final, el);
    else el.parentNode.removeChild(el);
  }

  var renderQueued = false;
  function scheduleLive(){
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(function(){ renderQueued = false; renderLive(); });
  }
  function renderLive(){
    if (!S.live || !S.liveEl) return;
    patch(S.liveEl.firstChild, assistantBlocks(S.live, true));
    keepBottom();
  }

  /* Folds one AI SDK UI-message stream chunk into the live message. */
  function applyChunk(live, event){
    if (event && event.type === 'start' && event.messageId) {
      // A replayed run re-sends a message the snapshot already holds; it can
      // sit before a later user message, not only at the end of the thread.
      for (var m = S.messages.length - 1; m >= 0; m--) {
        var stored = S.messages[m];
        if (stored.role !== 'assistant' || stored.id !== event.messageId) continue;
        S.messages.splice(m, 1);
        var nodes = $('messages').children;
        for (var n = nodes.length - 1; n >= 0; n--) {
          if (nodes[n].__message === stored) { nodes[n].parentNode.removeChild(nodes[n]); break; }
        }
        break;
      }
    }
    return RooStream.applyChunk(live, event);
  }

  /* Reads an SSE body of UI-message chunks into the live message. */
  async function consume(response, live){
    var reader = response.body.getReader();
    var decoder = new TextDecoder();
    var buffer = '';
    for (;;) {
      var read = await reader.read();
      if (read.done) break;
      if (S.live !== live) { try { reader.cancel(); } catch (e) {} return; }
      buffer += decoder.decode(read.value, { stream: true });
      var at;
      var changed = false;
      while ((at = buffer.indexOf('\n\n')) >= 0) {
        var chunk = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        var lines = chunk.split('\n');
        for (var i = 0; i < lines.length; i++) {
          if (lines[i].indexOf('data:') !== 0) continue;
          var data = lines[i].slice(5).trim();
          if (!data || data === '[DONE]') continue;
          var event;
          try { event = JSON.parse(data); } catch (e) { continue; }
          if (event && applyChunk(live, event)) changed = true;
        }
      }
      if (changed) scheduleLive();
    }
  }

  function setRunning(on){
    S.running = on;
    if (!on) { S.steers = S.steers.filter(function(s){ return s.state === 'sending'; }); renderQueue(); }
    updateComposer();
    updateHeader();
  }

  /* Leaves the current view's stream without stopping the run: the server
     ignores a dropped request, only Stop ends a run. */
  function detach(){
    var controller = S.abort;
    S.abort = null;
    if (controller) controller.abort();
    endLive();
    S.running = false;
    S.steers = [];
    renderQueue();
    updateComposer();
  }

  /* ---------- chat ---------- */

  function targetFromConversation(conv){
    if (conv.targetType === 'browseros') {
      return conv.providerId ? { type: 'browseros', providerId: conv.providerId } : null;
    }
    if (!conv.agentId) return null;
    return { type: conv.targetType, agentId: conv.agentId };
  }

  /* A conversation reopens with what this phone last chose for it, then the
     model it is pinned to, then the agent's sticky model. */
  function applyChoices(conv){
    var choice = savedChoice(S.current);
    // The chat may have been given another mode on the computer since; the
    // narrower of the two is used, so reopening it here never widens it.
    S.access = narrowerAccess(validAccess(choice.access), validAccess(conv && conv.accessMode)) || defaultAccess();
    var agentId = S.target && S.target.agentId;
    if (!agentId) { S.modelId = undefined; return; }
    if (choice.agentId === agentId) {
      if (typeof choice.modelId === 'string' && choice.modelId) S.modelId = choice.modelId;
      else if (choice.modelId === null) S.modelId = undefined;
      else S.modelId = (conv && conv.agentId === agentId && conv.modelId) || modelPreference(agentId);
    } else {
      S.modelId = (conv && conv.agentId === agentId && conv.modelId) || modelPreference(agentId);
    }
    loadAgentModels(agentId);
  }

  function newChat(){
    saveInputDraft();
    detach();
    S.loadSeq++;
    S.openFailed = false;
    S.current = newId();
    S.isNew = true;
    S.title = '';
    S.messages = [];
    S.target = defaultTarget();
    S.modelId = S.target && S.target.agentId ? modelPreference(S.target.agentId) : undefined;
    S.access = defaultAccess();
    if (S.target && S.target.agentId) loadAgentModels(S.target.agentId);
    S.stick = true;
    clearErr();
    setLoading(false);
    renderThread();
    setRunning(false);
    restoreInputDraft();
    if (S.overlay) closeOverlay();
  }
  $('newBtn').onclick = function(){ newChat(); };
  $('drawerNew').onclick = function(){ newChat(); };

  /* The computer does not store why a run failed, so a refresh keeps the
     error this page saw at the end of its turn, until the chat goes on. */
  function keepError(messages){
    var failed = S.messages[S.messages.length - 1];
    if (!failed || !failed.error) return messages;
    var turn;
    for (var i = 0; i < messages.length; i++) if (messages[i].role === 'user') turn = messages[i].id;
    if (failed.turn && failed.turn !== turn) return messages;
    var last = messages[messages.length - 1];
    var stored = last.role === 'assistant' && (last.id === failed.id ||
      !S.messages.some(function(m){ return m.id === last.id; }));
    var kept = Object.assign({}, stored ? last : failed, { error: failed.error, turn: turn });
    return (stored ? messages.slice(0, -1) : messages).concat([kept]);
  }

  function showOpenFailure(){
    S.openFailed = true;
    setLoading(false);
    renderThread();
    showErr('Could not open this chat. Check your connection and try again.');
  }

  async function openConversation(id, opts){
    opts = opts || {};
    var seq = ++S.loadSeq;
    if (!opts.quiet) {
      saveInputDraft();
      detach();
      if (S.overlay) closeOverlay();
      S.current = id;
      S.isNew = false;
      S.openFailed = false;
      S.messages = [];
      S.stick = true;
      S.target = null;
      var listed = S.conversations.filter(function(c){ return c.id === id; })[0];
      S.title = listed ? convTitle(listed) : 'Conversation';
      if (listed) S.target = targetFromConversation(listed);
      applyChoices(listed);
      clearErr();
      renderThread();
      setLoading(true);
      setRunning(false);
      restoreInputDraft();
    }
    var conv = null;
    var snapshot = null;
    var convFailed = false;
    try {
      var saved = await api('/remote/api/conversations/' + id);
      conv = saved && saved.conversation;
    } catch (error) {
      if (error.status === 401) return;
      // A brand-new conversation has no stored row yet; anything else is a
      // failed read and must not look like an empty chat.
      if (error.status !== 404) convFailed = true;
    }
    if (seq !== S.loadSeq) return;
    if (convFailed) { showOpenFailure(); return; }
    if (conv) {
      if (!opts.quiet) {
        S.target = targetFromConversation(conv) || S.target;
        applyChoices(conv);
      }
      S.title = convTitle(conv);
    }
    // Deleted, or added on the computer since the list was read: only a new
    // list can tell.
    if (S.target && S.target.agentId && !isListed(S.target)) {
      await loadTargets();
      if (seq !== S.loadSeq) return;
    }
    refreshAccess();
    var stateFailed = false;
    try { snapshot = await api('/remote/api/chat/' + id + '/state'); } catch (error) {
      if (error.status === 401) return;
      if (error.status !== 404) stateFailed = true;
    }
    if (seq !== S.loadSeq) return;
    if (stateFailed) { showOpenFailure(); return; }
    if (S.openFailed) { S.openFailed = false; clearErr(); }
    var messages = snapshot && snapshot.messages && snapshot.messages.length ? snapshot.messages : (conv && conv.messages) || [];
    // A quiet refresh never trades what is on screen for an empty answer.
    if (opts.quiet && !messages.length && S.messages.length) messages = S.messages;
    else if (opts.quiet && messages.length) messages = keepError(messages);
    S.messages = messages.slice();
    setLoading(false);
    renderThread();
    updateHeader();
    if (!opts.quiet) { S.stick = true; toBottom(false); updateJump(); }
    if (snapshot && snapshot.status === 'running' && snapshot.runId) {
      followStream(id, snapshot.runId, snapshot.replayFrom);
    }
  }

  async function followStream(id, runId, from){
    var controller = new AbortController();
    S.abort = controller;
    var live = startLive();
    setRunning(true);
    pollSteers();
    var ended = false;
    try {
      var response = await fetch('/remote/api/chat/' + id + '/stream?runId=' + encodeURIComponent(runId) + (from ? '&from=' + from : ''), {
        headers: { authorization: 'Bearer ' + token },
        signal: controller.signal,
        cache: 'no-store'
      });
      if (response.status === 401) { logout('expired'); return; }
      if (response.ok && response.status !== 204) { clearErr(); await consume(response, live); }
      else if (response.status === 204) clearErr();
      else if (response.status !== 409) throw new Error('Could not follow the reply (' + response.status + ')');
      ended = true;
    } catch (error) {
      if (String(error.name) !== 'AbortError') showErr(error.message);
    } finally {
      if (S.abort === controller) {
        S.abort = null;
        endLive(live, true);
        setRunning(false);
        if (S.current === id) openConversation(id, { quiet: true });
        if (ended) loadSessions();
      }
    }
  }

  /* Puts a message that was not sent back in the box of its chat, before
     anything typed since. False when another chat is open now. */
  function putBack(text, key){
    if (S.current && key !== draftKey()) {
      inputDrafts[key] = joinDrafts(text, inputDrafts[key]);
      return false;
    }
    $('input').value = joinDrafts(text, $('input').value);
    autosize();
    return true;
  }

  var sendPreparing = false;

  async function send(){
    var text = $('input').value.trim();
    if (!text) return;
    if (S.running) return steer(text);
    if (!S.current) newChat();
    if (!S.target && !S.targets.length) {
      if (sendPreparing) return;
      var sendConv = S.current;
      var sendKey = draftKey();
      sendPreparing = true;
      $('input').readOnly = true;
      $('input').value = '';
      autosize();
      try {
        await loadTargets();
      } finally {
        sendPreparing = false;
        $('input').readOnly = false;
      }
      if (S.current !== sendConv || S.running) { putBack(text, sendKey); return; }
      if (!S.target) {
        putBack(text, sendKey);
        if (S.targets.length) { showErr('Choose who should run this chat first.'); openTargetSheet(); }
        else showErr('No agents or models are connected on the computer yet. Add one in Roo, then try again.');
        return;
      }
    }
    if (!S.target) {
      if (S.targets.length) { showErr('Choose who should run this chat first.'); openTargetSheet(); }
      else showErr('No agents or models are connected on the computer yet. Add one in Roo, then try again.');
      return;
    }
    var id = S.current;
    S.loadSeq++;
    $('input').value = '';
    autosize();
    clearErr();
    var wasNew = S.isNew;
    var known = S.messages.map(function(m){ return m.id; });
    var accepted = false;
    var refused = false;
    if (S.isNew) { S.title = text.replace(/\s+/g, ' '); S.isNew = false; }
    rememberChoice();
    var userMessage = { id: 'local-' + Date.now(), role: 'user', parts: [{ type: 'text', text: text }] };
    S.messages.push(userMessage);
    var userEl = messageEl(userMessage, false);
    $('messages').appendChild(userEl);
    S.stick = true;
    var controller = new AbortController();
    S.abort = controller;
    var live = startLive();
    setRunning(true);
    keepBottom();

    try {
      var response = await fetch('/remote/api/chat', {
        method: 'POST',
        headers: authHeaders(),
        signal: controller.signal,
        body: JSON.stringify({
          target: S.target,
          conversationId: id,
          message: text,
          accessMode: S.access,
          modelId: S.target.agentId ? S.modelId : undefined,
          memoryEnabled: true
        })
      });
      if (response.status === 401) { putBack(text, draftKey()); logout('expired'); return; }
      if (!response.ok) {
        refused = true;
        var body = await response.json().catch(function(){ return {}; });
        throw new Error((body.error && body.error.message) || (typeof body.error === 'string' ? body.error : '') || ('Roo could not start (' + response.status + ')'));
      }
      accepted = true;
      // The POST response is the live stream; feed it through the same parser.
      await consume(response, live);
    } catch (error) {
      if (String(error.name) !== 'AbortError') showErr(error.message);
    } finally {
      if (S.abort === controller) {
        S.abort = null;
        endLive(live, accepted);
        var typed = $('input').value;
        if (!accepted) {
          S.messages = S.messages.filter(function(m){ return m !== userMessage; });
          if (wasNew) { S.isNew = true; S.title = ''; }
          renderThread();
          putBack(text, draftKey());
        }
        var restored = $('input').value;
        setRunning(false);
        if (S.current === id) await openConversation(id, { quiet: true });
        // Only the answer was lost: the computer has the message after all.
        if (!accepted && !refused && S.current === id && S.messages.some(function(m){
          return m.role === 'user' && known.indexOf(m.id) < 0 && messageText(m) === text;
        })) {
          S.isNew = false;
          if ($('input').value === restored) { $('input').value = typed; autosize(); }
          clearErr();
        }
        loadSessions();
      }
    }
  }

  /* ---------- steering ---------- */

  async function steer(text){
    var id = S.current;
    var steerId = newId();
    $('input').value = '';
    autosize();
    S.steers.push({ id: steerId, text: text, state: 'sending' });
    renderQueue();
    try {
      await api('/remote/api/chat/' + id + '/steer', { method: 'POST', body: JSON.stringify({ message: text, id: steerId }) });
      S.steers.forEach(function(s){ if (s.id === steerId) s.state = 'queued'; });
      renderQueue();
      pollSteers();
    } catch (error) {
      S.steers = S.steers.filter(function(s){ return s.id !== steerId; });
      renderQueue();
      var isShown = putBack(text, id);
      if (error.status === 401) return;
      if (!isShown) {
        showErr('Your message for another chat wasn’t added. It’s in that chat’s box.');
        return;
      }
      if (error.status === 409) {
        showErr('Roo had just finished, so your message wasn’t added. It’s back in the box to send as a new message.');
      } else {
        showErr(error.message);
      }
    }
  }

  var steerTimer = null;
  function pollSteers(){
    clearTimeout(steerTimer);
    steerTimer = setTimeout(async function(){
      if (!S.running || !S.current || !token) return;
      try {
        var data = await api('/remote/api/chat/' + S.current + '/steers');
        var listed = (data && data.steers) || [];
        var sending = S.steers.filter(function(s){ return s.state === 'sending'; });
        S.steers = listed.map(function(s){ return { id: s.id, text: s.text, state: s.state }; }).concat(sending);
        renderQueue();
      } catch (error) {}
      if (S.running) pollSteers();
    }, 2500);
  }

  function renderQueue(){
    var box = $('queue');
    var html = '';
    for (var i = 0; i < S.steers.length; i++) {
      var s = S.steers[i];
      var canNow = s.state === 'queued' && /^[0-9a-f-]{36}$/.test(s.id);
      html += '<div class="queue-item"><span class="queue-tag">' + (s.state === 'queued' ? 'Queued' : 'Sending') + '</span>' +
        '<span class="queue-text">' + esc(s.text) + '</span>' +
        (canNow ? '<button type="button" class="queue-now" data-steer-now="' + esc(s.id) + '">Send now</button>' : '') + '</div>';
    }
    box.innerHTML = html;
    box.classList.toggle('hidden', !html);
    keepBottom();
  }
  $('queue').addEventListener('click', async function(event){
    var button = event.target.closest('[data-steer-now]');
    if (!button || !S.current) return;
    button.disabled = true;
    try {
      await api('/remote/api/chat/' + S.current + '/steers/' + button.getAttribute('data-steer-now') + '/now', { method: 'POST', body: '{}' });
      toast('Sent to Roo now');
    } catch (error) {
      if (error.status !== 401) showErr(error.status === 409 ? 'Roo already has that message.' : error.message);
    }
    pollSteers();
  });

  /* ---------- composer ---------- */

  var input = $('input');
  function autosize(){
    input.style.height = '44px';
    var next = Math.min(Math.max(input.scrollHeight, 44), MAX_INPUT_HEIGHT);
    input.style.height = next + 'px';
    input.style.overflowY = input.scrollHeight > MAX_INPUT_HEIGHT ? 'auto' : 'hidden';
    updateComposer();
  }
  function updateComposer(){
    var has = /\S/.test(input.value);
    var running = S.running;
    $('sendBtn').disabled = !has;
    $('sendBtn').classList.toggle('hidden', running && !has);
    $('sendBtn').setAttribute('aria-label', running ? 'Send to steer Roo' : 'Send');
    $('stopBtn').classList.toggle('hidden', !running);
    $('steerHint').classList.toggle('hidden', !running);
    input.placeholder = running ? 'Steer Roo while it works…' : 'Message Roo';
    keepBottom();
  }
  input.addEventListener('input', autosize);
  input.addEventListener('keydown', function(event){
    // A hardware keyboard sends with Enter; on a touch keyboard Enter is a newline.
    var touch = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !touch) { event.preventDefault(); send(); }
  });
  /* One draft per chat: leaving a chat puts what is in the box aside, and
     coming back takes it out again. A new chat gets another id each time it is
     opened, so all new chats share one draft. */
  var inputDrafts = {};
  function draftKey(){ return S.current && !S.isNew ? S.current : 'new'; }
  function joinDrafts(first, second){ return /\S/.test(second || '') ? first + '\n\n' + second : first; }
  function saveInputDraft(){
    if (/\S/.test(input.value)) inputDrafts[draftKey()] = joinDrafts(input.value, inputDrafts[draftKey()]);
  }
  function restoreInputDraft(){
    input.value = inputDrafts[draftKey()] || '';
    delete inputDrafts[draftKey()];
    autosize();
  }
  $('composer').addEventListener('submit', function(event){ event.preventDefault(); send(); });
  $('stopBtn').onclick = async function(){
    if (!S.current) return;
    $('stopBtn').disabled = true;
    try { await api('/remote/api/chat/' + S.current + '/stop', { method: 'POST', body: '{}' }); }
    catch (error) { if (error.status !== 401) showErr(error.message); }
    $('stopBtn').disabled = false;
  };
  Array.prototype.forEach.call(document.querySelectorAll('[data-suggest]'), function(chip){
    chip.onclick = function(){
      input.value = chip.getAttribute('data-suggest');
      autosize();
      input.focus();
      try { input.setSelectionRange(input.value.length, input.value.length); } catch (e) {}
    };
  });

  /* ---------- questions from the agent (ask_user) ----------
     The agent's run is paused until one of these is answered, here or in
     the side panel. Polled through the allowlisted proxy; the cards are
     rebuilt only when the set of open questions changes, so typing into
     one is never interrupted by a refresh. */

  var asksKey = '';
  var asksSeen = {};
  var asksDraft = {};

  async function loadAsks(){
    if (!token) return;
    try {
      var data = await api('/remote/api/ask-user/pending');
      renderAsks((data && data.requests) || []);
    } catch (error) { /* the next tick retries */ }
  }

  function askLabel(kind){
    if (kind === 'approval') return 'Roo needs your approval';
    if (kind === 'takeover') return 'Roo needs you to take over';
    return 'Roo has a question';
  }

  function renderAsks(requests){
    var box = $('asks');
    var drafts = typeof asksDraft === 'undefined' ? {} : asksDraft;
    if (box.querySelectorAll) {
      var cards = box.querySelectorAll('.ask');
      for (var d = 0; d < cards.length; d++) {
        var cardId = cards[d].getAttribute('data-id'), ta = cards[d].querySelector('textarea');
        if (cardId && ta) drafts[cardId] = ta.value;
      }
    }
    var live = {};
    for (var q = 0; q < requests.length; q++) live[requests[q].id] = true;
    for (var known in drafts) if (!live[known]) delete drafts[known];
    var key = requests.map(function(r){ return r.id; }).join(',') + '|' + S.current;
    if (key === asksKey) return;
    asksKey = key;
    var fresh = false;
    var html = '';
    for (var i = 0; i < requests.length; i++) {
      var r = requests[i];
      if (!asksSeen[r.id]) { asksSeen[r.id] = true; fresh = true; }
      var elsewhere = r.conversationId && r.conversationId !== S.current;
      html += '<div class="ask" data-id="' + esc(r.id) + '" data-kind="' + esc(r.kind) + '">';
      html += '<div class="ask-kind">' + ICON.ask + '<span>' + esc(askLabel(r.kind)) + '</span>' +
        (elsewhere ? '<button type="button" class="other" data-open-conv="' + esc(r.conversationId) + '">Open chat' + ICON.arrow + '</button>' : '') + '</div>';
      // Places to break: a phone needs seconds to wrap a very long text without spaces.
      html += '<div class="ask-q">' + String(r.question).split(/(\S{500})/u).filter(Boolean).map(esc).join('<wbr>') + '</div>';
      if (r.page && (r.page.title || r.page.url)) {
        html += '<div class="ask-page">' + esc(r.page.title || r.page.url) + '</div>';
      }
      if (r.closeTabs && r.closeTabs.length) {
        html += '<div class="ask-page">' + (r.closeTabs.length === 1 ? 'Tab to close:' : esc(String(r.closeTabs.length)) + ' tabs to close:') + '</div>';
        html += '<ul class="ask-close">';
        for (var ct = 0; ct < r.closeTabs.length; ct++) {
          var tab = r.closeTabs[ct];
          html += '<li>' + esc(tab.title || tab.url || ('Page ' + tab.pageId)) + '</li>';
        }
        html += '</ul>';
      }
      if (r.kind === 'question') {
        if (r.choices && r.choices.length) {
          html += '<div class="ask-choices">';
          for (var c = 0; c < r.choices.length; c++) {
            html += '<button type="button" class="ask-choice" data-act="choice" data-choice="' + esc(r.choices[c]) + '">' + esc(r.choices[c]) + '</button>';
          }
          html += '</div>';
        }
        html += '<textarea rows="1" placeholder="' + (r.choices && r.choices.length ? 'Or type an answer' : 'Type an answer') + '"></textarea>';
        html += '<div class="ask-actions"><button type="button" class="b-secondary" data-act="skip">Skip</button><button type="button" class="b-primary" data-act="send">Send answer</button></div>';
      } else if (r.kind === 'approval') {
        if (r.incomplete) html += '<div class="ask-help">Too long to show in full, so it cannot be approved.</div>';
        html += '<textarea rows="1" placeholder="Add a note (optional)"></textarea>';
        html += '<div class="ask-actions"><button type="button" class="b-danger" data-act="deny">Deny</button>' +
          (r.incomplete ? '' : '<button type="button" class="b-primary" data-act="approve">Approve</button>') + '</div>';
      } else {
        html += '<div class="ask-help">Finish it in the tab on the computer (Screen shows it here), then tap Done.</div>';
        html += '<textarea rows="1" placeholder="Add a note (optional)"></textarea>';
        html += '<div class="ask-actions"><button type="button" class="b-secondary" data-act="cant">I can&#8217;t</button><button type="button" class="b-primary" data-act="done">Done</button></div>';
      }
      html += '<div class="alert hidden" role="alert"></div></div>';
    }
    var heights = {};
    var activeArea = typeof document !== 'undefined' ? document.activeElement : null;
    var activeCard = activeArea && activeArea.closest ? activeArea.closest('.ask') : null;
    var activeId = activeCard ? activeCard.getAttribute('data-id') : null;
    var activeStart = null;
    var activeEnd = null;
    if (activeId && activeArea && typeof activeArea.selectionStart === 'number') {
      activeStart = activeArea.selectionStart;
      activeEnd = activeArea.selectionEnd;
    }
    var oldCards = box.querySelectorAll ? box.querySelectorAll('.ask') : [];
    for (var oldIndex = 0; oldIndex < oldCards.length; oldIndex++) {
      var oldCard = oldCards[oldIndex];
      var oldId = oldCard.getAttribute('data-id');
      var oldArea = oldCard.querySelector('textarea');
      if (oldArea && oldArea.style && oldArea.style.height) heights[oldId] = oldArea.style.height;
    }
    box.innerHTML = html;
    var cards = box.querySelectorAll ? box.querySelectorAll('.ask') : [];
    var focusArea = null;
    for (var cardIndex = 0; cardIndex < cards.length; cardIndex++) {
      var card = cards[cardIndex];
      var cardId = card.getAttribute('data-id');
      var area = card.querySelector('textarea');
      if (!area) continue;
      if (Object.prototype.hasOwnProperty.call(drafts, cardId)) area.value = drafts[cardId];
      if (heights[cardId]) area.style.height = heights[cardId];
      if (cardId === activeId) focusArea = area;
    }
    if (focusArea && typeof focusArea.focus === 'function') {
      try {
        focusArea.focus();
        if (activeStart != null) focusArea.setSelectionRange(activeStart, activeEnd);
      } catch (e) {}
    }
    box.classList.toggle('hidden', !requests.length);
    keepBottom();
    if (fresh && navigator.vibrate) { try { navigator.vibrate(200); } catch (e) {} }
  }

  async function answerAsk(card, body){
    var id = card.getAttribute('data-id');
    var err = card.querySelector('.alert');
    err.classList.add('hidden');
    var buttons = card.querySelectorAll('button');
    for (var b = 0; b < buttons.length; b++) buttons[b].disabled = true;
    try {
      await api('/remote/api/ask-user/' + id + '/answer', { method: 'POST', body: JSON.stringify(body) });
      card.parentNode.removeChild(card);
      if (!$('asks').children.length) $('asks').classList.add('hidden');
      delete asksDraft[id];
      asksKey = '';
      loadAsks();
      keepBottom();
    } catch (error) {
      for (var k = 0; k < buttons.length; k++) buttons[k].disabled = false;
      err.innerHTML = alertHtml(error.message, false);
      err.classList.remove('hidden');
      if (String(error.message).indexOf('no longer open') >= 0) { asksKey = ''; loadAsks(); }
    }
  }

  $('asks').addEventListener('click', function(event){
    var open = event.target.closest('[data-open-conv]');
    if (open) { openConversation(open.getAttribute('data-open-conv')); return; }
    var button = event.target.closest('button[data-act]');
    if (!button) return;
    var card = button.closest('.ask');
    var note = card.querySelector('textarea');
    var text = note ? note.value.trim() : '';
    var act = button.getAttribute('data-act');
    if (act === 'choice') return answerAsk(card, { choice: button.getAttribute('data-choice'), ...(text && { text }) });
    if (act === 'send') {
      if (!text) {
        var err = card.querySelector('.alert');
        err.innerHTML = alertHtml('Type an answer or pick a choice.', false);
        err.classList.remove('hidden');
        if (note) note.focus();
        return;
      }
      return answerAsk(card, { text: text });
    }
    if (act === 'skip') return answerAsk(card, { declined: true });
    if (act === 'approve') return answerAsk(card, { approved: true, text: text || undefined });
    if (act === 'deny') return answerAsk(card, { approved: false, text: text || undefined });
    if (act === 'done') return answerAsk(card, { done: true, text: text || undefined });
    if (act === 'cant') return answerAsk(card, { declined: true, text: text || undefined });
  });
  $('asks').addEventListener('input', function(event){
    var area = event.target;
    if (area.tagName !== 'TEXTAREA') return;
    var card = area.closest('.ask');
    if (card) asksDraft[card.getAttribute('data-id')] = area.value;
    area.style.height = 'auto';
    area.style.height = Math.min(area.scrollHeight + 2, 140) + 'px';
  });

  /* ---------- background refresh ---------- */

  /* A run started on the computer while this chat is open is picked up
     without a reload. One cheap call; skipped while streaming. */
  async function checkCurrentRun(){
    if (!token || S.running || !S.current || S.isNew || S.loading) return;
    if (S.openFailed) {
      openConversation(S.current, { quiet: true });
      return;
    }
    try {
      var runs = await api('/remote/api/chat/runs');
      var ids = (runs && runs.conversationIds) || [];
      if (ids.indexOf(S.current) >= 0 && !S.running) openConversation(S.current, { quiet: true });
    } catch (error) {}
  }

  function enterApp(){
    show('chat');
    newChat();
    loadTargets();
    loadSessions();
    loadAsks();
  }

  (function boot(){
    // Runs from the start (it no-ops while unpaired) so pairing later in
    // this page load still shows questions without a reload.
    setInterval(loadAsks, 3000);
    setInterval(function(){ if (token && !document.hidden) { loadSessions(); loadTargets(); } }, 15000);
    setInterval(function(){ if (!document.hidden) { checkCurrentRun(); refreshAccess(); } }, 5000);
    document.addEventListener('visibilitychange', function(){
      if (!document.hidden && token) { loadAsks(); loadSessions(); loadTargets(); checkCurrentRun(); refreshAccess(); }
    });
    var params = new URLSearchParams(location.search);
    var code = params.get('code');
    if (!token || code) {
      if (code) token = null;
      showPair();
      if (code) { $('pairCode').value = code; $('pairName').focus(); }
      return;
    }
    enterApp();
  })();
})();
</script>
</body>
</html>`

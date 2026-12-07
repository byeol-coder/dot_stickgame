/* ==========================================================================
   dot-tunes-link.js — 닷게임즈 공용: Dot Tunes(닷패드 Windows 앱) 연결
   명세: 작업-요청-닷튠즈-게임연결-2026-12-07.md (개정 1)

   Dot Tunes 가 켜져 있으면 닷패드를 Dot Tunes 를 통해 쓴다.
   없으면 open() 이 null 을 돌려주고, 게임은 지금처럼 SDK 로 직접 연결한다.

   쓰는 법 (일반 <script> 로 불러 window.DotTunesLink 를 쓴다)
     DotTunesLink.open({
       onKey:    function (keyCode, detail) { 기존 SDK 키 처리 함수(keyCode) },
       onStatus: function (st) { st.waiting / st.devices / st.name 으로 화면 갱신 }
     }).then(function (link) {
       if (!link) return;           // Dot Tunes 없음 → 기존 직접 연결 흐름 유지
       link.render(graphicHex, textHex);   // 화면 전체(널인 쪽은 마지막 값 유지)
     });

   지키는 규칙
   - KeyRaw… 로 시작하는 키는 버린다(게임 SDK 3.0.0 은 raw 키를 내지 않음 → 이중 입력 방지).
   - /send 는 화면 전체만 보낸다. 마지막 전체 화면(그래픽·점자 줄)을 들고 있다가 통째로 보낸다.
   - 요청은 한 번에 하나만 보내고, 그 사이 들어온 화면은 최신 것 하나만 남긴다(순서 뒤바뀜 방지).
   - 닷패드가 0대여도 연결을 끝내지 않는다(waiting). 직접 연결은 게임이 시도하지 않는다.
   ========================================================================== */
(function (global) {
  'use strict';

  var BASE = 'http://127.0.0.1:8291';
  var TIMEOUT_MS = 3000;

  function ask(path, init) {
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, TIMEOUT_MS) : null;
    var opts = { credentials: 'omit' };
    if (ctl) opts.signal = ctl.signal;
    if (init) { for (var k in init) opts[k] = init[k]; }
    return fetch(BASE + path, opts)
      .then(function (res) { return res.ok ? res.json() : null; })
      .catch(function () { return null; })            // Dot Tunes 없음·거절·시간 초과 → 조용히 null
      .then(function (v) { if (timer) clearTimeout(timer); return v; });
  }

  function parse(s) { try { return JSON.parse(s); } catch (e) { return null; } }
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function isDotTunes(r) { return !!(r && r.app === 'dot-tunes'); }

  /**
   * @param {{onKey?:Function, onStatus?:Function, cols?:number, lines?:number, cells?:number}} options
   * @returns {Promise<null|object>} null 이면 Dot Tunes 없음 → 직접 연결.
   */
  function open(options) {
    options = options || {};
    var onKey = options.onKey, onStatus = options.onStatus;
    var cols = options.cols || 30, lines = options.lines || 10, cells = options.cells || 20;
    var BLANK_G = new Array(cols * lines + 1).join('00');
    var BLANK_T = new Array(cells + 1).join('00');

    if (typeof fetch !== 'function') return Promise.resolve(null);

    return ask('/connect').then(function (first) {
      if (!isDotTunes(first)) return null;

      var devices = Array.isArray(first.devices) ? first.devices : [];
      var es = null, watch = null, closed = false;
      var frame = { g: null, t: null };          // 마지막 전체 화면
      var pending = null, inFlight = false;      // 보낼 화면(최신 하나) · 전송 중 여부

      function status() {
        var d = devices[0];
        return {
          via: 'dot-tunes',
          waiting: devices.length === 0,
          devices: devices.slice(),
          name: d ? (d.alias || d.name || '') : '',
          keyInput: devices.length === 0 ? true : devices.some(function (x) { return x.keyInput !== false; })
        };
      }
      function setDevices(list) {
        var wasEmpty = devices.length === 0;
        devices = Array.isArray(list) ? list : [];
        if (onStatus) { try { onStatus(status()); } catch (e) {} }
        // 0대 → 다시 붙음: 마지막 화면을 다시 낸다(Dot Tunes 도 다시 내지만, 같은 화면은 서버가 무시하므로 해가 없다)
        if (wasEmpty && devices.length > 0) resend();
      }

      function pump() {
        if (inFlight || !pending || closed) return;
        var body = pending; pending = null; inFlight = true;
        ask('/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        }).then(function () { inFlight = false; pump(); });
      }
      function enqueue(g, t) {
        var body = { SENDER: 'CANVAS', TYPE: 'PRINT_DOTPAD' };
        if (g != null) body.GRAPHIC_HEX = g;
        if (t != null) body.TEXT_HEX = t;
        pending = body;
        pump();
      }
      function sendNow(g, t) {      // 연출(펄스)용: 앞선 전송이 끝난 뒤 이 화면을 보내고 끝날 때까지 기다린다
        return new Promise(function (resolve) {
          var tick = function () {
            if (inFlight || pending) return setTimeout(tick, 10);
            enqueue(g, t);
            var done = function () { if (inFlight || pending) return setTimeout(done, 10); resolve(); };
            done();
          };
          tick();
        });
      }

      /** 화면 전체를 낸다. null 인 쪽은 마지막 값을 그대로 쓴다. */
      function render(graphicHex, textHex) {
        if (graphicHex != null) frame.g = graphicHex;
        if (textHex != null) frame.t = textHex;
        enqueue(frame.g, frame.t);
      }
      function resend() { if (frame.g != null || frame.t != null) enqueue(frame.g, frame.t); }
      /** SDK displayAllDown() 대신 — 모든 핀 내리기(마지막 화면 기억도 비운다). */
      function clear() { frame.g = BLANK_G; frame.t = BLANK_T; enqueue(BLANK_G, BLANK_T); }
      /** 승패 순간 깜빡임(SDK displayAllUp/Down 대체) — 끝나면 마지막 화면으로 돌아간다. */
      function pulse(times, upMs, downMs) {
        var FULL_G = new Array(cols * lines + 1).join('ff');
        var n = times || 3, p = Promise.resolve();
        for (var i = 0; i < n; i++) {
          p = p.then(function () { return sendNow(FULL_G, null); }).then(function () { return wait(upMs || 90); })
               .then(function () { return sendNow(BLANK_G, null); }).then(function () { return wait(downMs || 70); });
        }
        return p.then(function () { if (frame.g != null || frame.t != null) return sendNow(frame.g, frame.t); });
      }

      function openEvents() {
        if (closed || es || typeof EventSource === 'undefined') return;
        es = new EventSource(BASE + '/events');
        es.addEventListener('devices', function (e) {
          var d = parse(e.data); if (!d) return;
          setDevices(d.devices);
        });
        es.addEventListener('key', function (e) {
          var k = parse(e.data); if (!k || !k.keyCode) return;
          if (String(k.keyCode).indexOf('KeyRaw') === 0) return;   // ★raw 누름·뗌 키는 버린다
          if (onKey) { try { onKey(k.keyCode, k.detail != null ? k.detail : '', k); } catch (err) { console.error(err); } }
        });
        // Dot Tunes 가 꺼지면 EventSource 가 계속 재시도하며 콘솔에 오류를 남긴다 → 꺼졌는지 확인해 닫고, 다시 켜지면 다시 연다.
        es.onerror = function () {
          if (watch || closed) return;
          watch = setInterval(function () {
            ask('/connect').then(function (r) {
              if (closed) return;
              if (isDotTunes(r)) {
                clearInterval(watch); watch = null;
                if (!es) { setDevices(r.devices); openEvents(); }
                return;
              }
              if (es) { es.close(); es = null; }
              if (devices.length) setDevices([]);          // 꺼짐 — «기다리는 중»으로만 알린다
            });
          }, 5000);
        };
      }
      openEvents();

      return {
        via: 'dot-tunes',
        get devices() { return devices.slice(); },
        get waiting() { return devices.length === 0; },
        status: status,
        render: render,
        resend: resend,
        clear: clear,
        pulse: pulse,
        close: function () {
          closed = true;
          if (watch) clearInterval(watch);
          if (es) es.close();
          watch = null; es = null;
        }
      };
    });
  }

  global.DotTunesLink = { open: open, BASE: BASE };
})(typeof window !== 'undefined' ? window : this);

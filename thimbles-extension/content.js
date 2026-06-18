
(function () {
  'use strict';

  // ── Guard: prevent double-init in same window ───────────────────────────────
  if (window.__thimbleTrackerRunning) return;
  window.__thimbleTrackerRunning = true;

  // ── Step 1: Inject WS interceptor into the PAGE's own JS context ────────────
  // Content scripts run in an "isolated world" — patching window.WebSocket
  // from a content script has NO effect on the page's JS. We must inject a
  // <script> tag so our code runs in the same context as the game.
  const injected = document.createElement('script');
  injected.textContent = `(function () {
    if (window.__thimbleWsPatchDone) return;
    window.__thimbleWsPatchDone = true;
    var OrigWS = window.WebSocket;
    if (!OrigWS) return;

    function PatchedWS(url, protocols) {
      var ws = protocols != null ? new OrigWS(url, protocols) : new OrigWS(url);
      ws.addEventListener('message', function (ev) {
        try {
          window.postMessage({ __thimble: true, type: 'ws_msg', data: typeof ev.data === 'string' ? ev.data : null }, '*');
        } catch (e) {}
      });
      ws.addEventListener('open', function () {
        window.postMessage({ __thimble: true, type: 'ws_open', url: String(url) }, '*');
      });
      return ws;
    }

    // Copy all static properties so instanceof checks still work
    PatchedWS.prototype = OrigWS.prototype;
    PatchedWS.CONNECTING = OrigWS.CONNECTING;
    PatchedWS.OPEN      = OrigWS.OPEN;
    PatchedWS.CLOSING   = OrigWS.CLOSING;
    PatchedWS.CLOSED    = OrigWS.CLOSED;
    window.WebSocket = PatchedWS;
  })();`;
  (document.head || document.documentElement).appendChild(injected);
  injected.remove();

  // ── Constants ───────────────────────────────────────────────────────────────
  const COLORS = [
    { name: 'RED',   bg: 'rgba(210, 30, 30, 0.92)',  border: '#ff6b6b', glow: 'rgba(220,38,38,0.5)' },
    { name: 'BLUE',  bg: 'rgba(29, 78, 216, 0.92)',  border: '#60a5fa', glow: 'rgba(37,99,235,0.5)' },
    { name: 'GREEN', bg: 'rgba(21, 128, 61, 0.92)',  border: '#4ade80', glow: 'rgba(22,163,74,0.5)'  },
  ];

  // currentPositions[labelIndex] = slotIndex (0=left, 1=mid, 2=right)
  let currentPositions = [0, 1, 2];
  let labels = [];
  let overlay = null;
  let overlayVisible = false;
  let gameCanvas = null;
  let wsEverOpened = false;

  // ── Step 2: Only build the overlay in the frame that has the game canvas ────
  // querySelectorAll does NOT cross iframe boundaries, so this only finds canvases
  // that live directly in THIS document — avoiding double overlays from parent+iframe.

  function findGameCanvas() {
    const all = Array.from(document.querySelectorAll('canvas'));
    // Prefer largest canvas
    return all.sort((a, b) => (b.width * b.height) - (a.width * a.height))[0] || null;
  }

  function waitForGameCanvas() {
    const check = () => {
      const c = findGameCanvas();
      if (c && c.width > 150 && c.height > 150) {
        gameCanvas = c;
        waitForGameContent(c);
      } else {
        setTimeout(check, 400);
      }
    };
    check();
  }

  // Wait until canvas has non-black content (game finished loading its splash)
  function waitForGameContent(canvas) {
    let attempts = 0;
    const check = () => {
      attempts++;
      if (attempts > 60) { // give up after 24 s, just show labels
        showOverlay();
        return;
      }
      if (canvasHasContent(canvas)) {
        // Extra 300 ms buffer so we're past the loading screen
        setTimeout(showOverlay, 300);
      } else {
        setTimeout(check, 400);
      }
    };
    check();
  }

  function canvasHasContent(canvas) {
    try {
      // WebGL canvases: getContext('2d') returns null — treat as loaded
      const ctx = canvas.getContext('2d');
      if (!ctx) return wsEverOpened; // rely on WS open event for WebGL
      const data = ctx.getImageData(canvas.width >> 1, canvas.height >> 1, 20, 20).data;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i], g = data[i+1], b = data[i+2];
        if (r > 30 || g > 30 || b > 30) return true;
      }
      return false;
    } catch (e) {
      return wsEverOpened; // cross-origin — rely on WS
    }
  }

  // ── Overlay construction ────────────────────────────────────────────────────

  function showOverlay() {
    if (overlay) return;
    overlay = document.createElement('div');
    overlay.id = '__thimble_overlay__';
    overlay.style.cssText = [
      'position:fixed',
      'top:0',
      'left:0',
      'width:100%',
      'height:100%',
      'pointer-events:none',
      'z-index:2147483647',
      'overflow:hidden',
    ].join(';');
    document.documentElement.appendChild(overlay);

    for (let i = 0; i < 3; i++) {
      const c = COLORS[i];
      const wrap = document.createElement('div');
      wrap.style.cssText = [
        'position:fixed',
        'pointer-events:none',
        'transition:left 0.5s cubic-bezier(0.4,0,0.2,1),top 0.5s cubic-bezier(0.4,0,0.2,1)',
        'display:flex',
        'flex-direction:column',
        'align-items:center',
      ].join(';');

      const badge = document.createElement('div');
      badge.style.cssText = [
        `background:${c.bg}`,
        `border:2px solid ${c.border}`,
        'color:#fff',
        "font-family:'Arial Black',Arial,sans-serif",
        'font-size:14px',
        'font-weight:900',
        'letter-spacing:1px',
        'padding:5px 13px',
        'border-radius:22px',
        `box-shadow:0 0 10px ${c.glow},0 2px 8px rgba(0,0,0,0.6)`,
        'white-space:nowrap',
        'text-shadow:0 1px 4px rgba(0,0,0,0.7)',
        'user-select:none',
      ].join(';');
      badge.textContent = c.name;

      wrap.appendChild(badge);
      overlay.appendChild(wrap);
      labels.push(wrap);
    }

    overlayVisible = true;
    positionLabels();

    window.addEventListener('resize', positionLabels);
    window.addEventListener('scroll', positionLabels, true);
    setInterval(positionLabels, 800);
  }

  // ── Label positioning ───────────────────────────────────────────────────────
  // Thimble slot X positions as fraction of canvas width (from the screenshot):
  //   slot 0 (left)   ≈ 22%
  //   slot 1 (middle) ≈ 50%
  //   slot 2 (right)  ≈ 78%
  // Label Y placed just below the barrel body ≈ 57% of canvas height

  const SLOT_X = [0.22, 0.50, 0.78];
  const SLOT_Y = 0.57;

  function getCanvasRect() {
    if (gameCanvas) {
      const r = gameCanvas.getBoundingClientRect();
      if (r.width > 50) return r;
    }
    // Fallback: find best canvas
    const c = findGameCanvas();
    if (c) { gameCanvas = c; return c.getBoundingClientRect(); }
    return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  }

  function positionLabels() {
    if (!overlayVisible) return;
    const rect = getCanvasRect();

    for (let labelIdx = 0; labelIdx < 3; labelIdx++) {
      const slotIdx = currentPositions[labelIdx];
      const screenX = rect.left + SLOT_X[slotIdx] * rect.width;
      const screenY = rect.top  + SLOT_Y        * rect.height;

      const label = labels[labelIdx];
      label.style.left = (screenX - 40) + 'px';
      label.style.top  = screenY + 'px';
    }
  }

  // ── Swap tracking ───────────────────────────────────────────────────────────

  function applySwap(slotA, slotB) {
    // Find which labels are in slotA and slotB and swap them
    const lA = currentPositions.indexOf(slotA % 3);
    const lB = currentPositions.indexOf(slotB % 3);
    if (lA === -1 || lB === -1) return;
    currentPositions[lA] = slotB % 3;
    currentPositions[lB] = slotA % 3;
    positionLabels();
  }

  function applyFinalPositions(posArr) {
    // posArr[i] = slot that original thimble i is now in
    for (let i = 0; i < 3; i++) currentPositions[i] = posArr[i] % 3;
    positionLabels();
  }

  function scheduleSwaps(swaps, intervalMs) {
    swaps.forEach(function (pair, idx) {
      setTimeout(function () { applySwap(pair[0], pair[1]); }, idx * intervalMs);
    });
  }

  function resetRound() {
    currentPositions = [0, 1, 2];
    positionLabels();
  }

  // ── WebSocket message parsing ───────────────────────────────────────────────

  function handleWsMsg(raw) {
    if (!raw || typeof raw !== 'string') return;
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }

    const flat = JSON.stringify(msg).toLowerCase();

    // New round / bet placed → reset colours to starting positions
    if (
      flat.includes('"action":"bet"')  ||
      flat.includes('"event":"bet"')   ||
      flat.includes('"state":"idle"')  ||
      flat.includes('"phase":"idle"')  ||
      flat.includes('"round_start"')   ||
      flat.includes('"new_round"')
    ) {
      resetRound();
    }

    // Look for shuffle / swap data anywhere in the payload
    if (
      flat.includes('shuffle') ||
      flat.includes('swap')    ||
      flat.includes('thimble') ||
      flat.includes('positions') ||
      flat.includes('moves')
    ) {
      parseShufflePayload(msg);
    }
  }

  function parseShufflePayload(obj) {
    // Search recursively for known keys
    const swapKeys     = ['swaps', 'swap_sequence', 'moves', 'shuffle_moves', 'shuffle'];
    const positionKeys = ['positions', 'final_positions', 'order', 'result_positions'];

    const swapData = findDeep(obj, swapKeys);
    const posData  = findDeep(obj, positionKeys);

    for (const val of swapData) {
      if (!Array.isArray(val) || val.length === 0) continue;
      if (Array.isArray(val[0]) && val[0].length === 2) {
        // [[a,b],[c,d],...] swap sequence
        scheduleSwaps(val, 550);
        return;
      }
      if (typeof val[0] === 'number' && val.length >= 2) {
        // [a,b] single swap
        applySwap(val[0], val[1]);
        return;
      }
    }

    for (const val of posData) {
      if (Array.isArray(val) && val.length === 3 && typeof val[0] === 'number') {
        applyFinalPositions(val);
        return;
      }
    }
  }

  function findDeep(obj, keys, depth) {
    depth = depth || 0;
    if (depth > 10 || !obj || typeof obj !== 'object') return [];
    const out = [];
    for (const k of Object.keys(obj)) {
      if (keys.indexOf(k.toLowerCase()) !== -1) out.push(obj[k]);
      const sub = findDeep(obj[k], keys, depth + 1);
      for (const s of sub) out.push(s);
    }
    return out;
  }

  // ── Listen for messages from injected page-context script ───────────────────
  window.addEventListener('message', function (ev) {
    if (!ev.data || !ev.data.__thimble) return;
    if (ev.data.type === 'ws_open') {
      wsEverOpened = true;
    }
    if (ev.data.type === 'ws_msg') {
      handleWsMsg(ev.data.data);
    }
  });

  // ── Boot ────────────────────────────────────────────────────────────────────
  // Start looking for the game canvas immediately
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', waitForGameCanvas);
  } else {
    waitForGameCanvas();
  }

})();

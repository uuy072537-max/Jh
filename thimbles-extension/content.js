
(function () {
  'use strict';

  if (window.__thimbleTrackerRunning) return;
  window.__thimbleTrackerRunning = true;

  // ═══════════════════════════════════════════════════════════════════════════
  //  PAGE-CONTEXT INJECTED SCRIPT
  //  Intercepts fetch() + XHR to read spin API results (W/L per thimble)
  //  Intercepts requestAnimationFrame for live canvas barrel tracking
  // ═══════════════════════════════════════════════════════════════════════════
  const PAGE_SCRIPT = `(function () {
    if (window.__tbDone) return;
    window.__tbDone = true;

    // ── Fetch interception ──────────────────────────────────────────────────
    var origFetch = window.fetch;
    window.fetch = function () {
      var args = arguments;
      return origFetch.apply(this, args).then(function (resp) {
        var clone = resp.clone();
        clone.text().then(function (text) {
          try { window.postMessage({ __tb: 1, t: 'api', d: JSON.parse(text) }, '*'); }
          catch (e) {}
        }).catch(function(){});
        return resp;
      });
    };

    // ── XHR interception ────────────────────────────────────────────────────
    var origOpen = XMLHttpRequest.prototype.open;
    var origSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url) {
      this.__tbUrl = url;
      return origOpen.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function () {
      var xhr = this;
      xhr.addEventListener('load', function () {
        if (!xhr.responseText) return;
        try { window.postMessage({ __tb: 1, t: 'api', d: JSON.parse(xhr.responseText) }, '*'); }
        catch (e) {}
      });
      return origSend.apply(this, arguments);
    };

    // ── Canvas barrel tracker (rAF) ─────────────────────────────────────────
    var AW = 128, AH = 64;
    var analyser = document.createElement('canvas');
    analyser.width = AW; analyser.height = AH;
    var actx = analyser.getContext('2d');

    var gameCanvas = null;
    var tick = 0;
    var gameReady = false;

    // Blob tracking state
    var blobs = null;  // [{id, x, vx}]
    var nextId = 0;
    var MAX_V  = AW * 0.2;

    function findCanvas() {
      var all = [].slice.call(document.querySelectorAll('canvas'));
      return all.sort(function (a, b) { return b.width * b.height - a.width * a.height; })[0] || null;
    }

    function detectPeaks(data) {
      var y1 = Math.floor(AH * 0.10), y2 = Math.floor(AH * 0.88);
      var scores = new Float32Array(AW);

      for (var x = 0; x < AW; x++) {
        var s = 0;
        for (var y = y1; y < y2; y++) {
          var i = (y * AW + x) * 4;
          var r = data[i], g = data[i+1], b = data[i+2];
          // Barrel brown — solid
          if (r > 70 && g > 25 && g < 150 && b < 95 && r > g + 14 && g > b + 5)  s += 1.0;
          // Barrel motion-blur streak (lighter, less saturated brown)
          if (r > 40 && g > 15 && g < 130 && b < 75 && r > g + 8)                 s += 0.35;
          // Dark metal band
          if (r < 60 && g < 60 && b < 60 && r > 4 && (r + g + b) < 110)           s += 0.20;
        }
        scores[x] = s;
      }

      // Smooth
      var sm = new Float32Array(AW);
      for (var x = 0; x < AW; x++) {
        var s2 = 0, c = 0;
        for (var d = -7; d <= 7; d++) {
          var xi = x + d;
          if (xi >= 0 && xi < AW) { s2 += scores[xi]; c++; }
        }
        sm[x] = s2 / c;
      }

      // Find 3 peaks (min separation 17% AW)
      var minSep = Math.floor(AW * 0.17);
      var used   = new Uint8Array(AW);
      var peaks  = [];
      for (var n = 0; n < 3; n++) {
        var best = -1, bestV = 0;
        for (var i = 0; i < AW; i++) {
          if (!used[i] && sm[i] > bestV) { best = i; bestV = sm[i]; }
        }
        if (best < 0 || bestV < 1.0) break;
        peaks.push(best);
        for (var j = Math.max(0, best - minSep); j < Math.min(AW, best + minSep); j++) used[j] = 1;
      }

      if (peaks.length < 3) return null;
      peaks.sort(function (a, b) { return a - b; });
      return peaks;
    }

    function trackBlobs(peaks, dt) {
      if (!blobs) {
        if (!peaks) return null;
        blobs = peaks.map(function (x) { return { id: nextId++, x: x, vx: 0 }; });
        return { px: peaks, ids: blobs.map(function (b) { return b.id; }) };
      }

      if (!peaks) {
        // Blur frame: advance by velocity with friction
        blobs.forEach(function (b) {
          b.x  = Math.max(0, Math.min(AW - 1, b.x + b.vx * dt));
          b.vx *= 0.80;
        });
        return { px: blobs.map(function (b) { return b.x; }), ids: blobs.map(function (b) { return b.id; }) };
      }

      // Match peaks to blobs by nearest predicted position
      var predicted = blobs.map(function (b) { return b.x + b.vx * dt; });
      var matched   = new Array(peaks.length).fill(-1);
      var usedBlob  = new Array(blobs.length).fill(false);

      peaks.forEach(function (px, pi) {
        var best = -1, bestDist = AW;
        predicted.forEach(function (pred, bi) {
          if (usedBlob[bi]) return;
          var d = Math.abs(px - pred);
          if (d < bestDist) { bestDist = d; best = bi; }
        });
        if (best >= 0) { matched[pi] = best; usedBlob[best] = true; }
      });

      // Update matched blobs
      peaks.forEach(function (px, pi) {
        var bi = matched[pi];
        if (bi < 0) return;
        var b  = blobs[bi];
        var newVx = Math.max(-MAX_V, Math.min(MAX_V, (px - b.x) / dt));
        b.vx  = b.vx * 0.35 + newVx * 0.65;
        b.x   = px;
      });

      // Advance unmatched blobs by velocity
      blobs.forEach(function (b, bi) {
        if (usedBlob[bi]) return;
        b.x  = Math.max(0, Math.min(AW - 1, b.x + b.vx * dt));
        b.vx *= 0.80;
      });

      return {
        px:  peaks,
        ids: peaks.map(function (_, pi) { return matched[pi] >= 0 ? blobs[matched[pi]].id : -1; })
      };
    }

    var origRAF  = window.requestAnimationFrame;
    var lastTime = 0;

    window.requestAnimationFrame = function (cb) {
      return origRAF(function (time) {
        cb(time);  // game renders first

        tick++;
        if (tick % 2 !== 0) return;  // ~30fps analysis

        var dt = lastTime ? Math.max(0.5, Math.min(4, (time - lastTime) / 16.67)) : 1;
        lastTime = time;

        if (!gameCanvas) gameCanvas = findCanvas();
        if (!gameCanvas || gameCanvas.width < 150) return;

        try {
          actx.clearRect(0, 0, AW, AH);
          actx.drawImage(gameCanvas, 0, 0, AW, AH);
          var imgData = actx.getImageData(0, 0, AW, AH);

          if (!gameReady) {
            var d2 = imgData.data;
            for (var i = 0; i < d2.length; i += 4) {
              if (d2[i] > 20 || d2[i+1] > 20 || d2[i+2] > 20) { gameReady = true; break; }
            }
            if (!gameReady) return;
            window.postMessage({ __tb: 1, t: 'ready' }, '*');
          }

          var peaks  = detectPeaks(imgData.data);
          var result = trackBlobs(peaks, dt);
          if (!result) return;

          window.postMessage({
            __tb: 1, t: 'pos',
            px: result.px, ids: result.ids,
            cw: gameCanvas.width, ch: gameCanvas.height,
            aw: AW, ah: AH
          }, '*');

        } catch (e) {}
      });
    };

  })();`;

  const s = document.createElement('script');
  s.textContent = PAGE_SCRIPT;
  (document.head || document.documentElement).appendChild(s);
  s.remove();

  // ═══════════════════════════════════════════════════════════════════════════
  //  CONTENT-SCRIPT OVERLAY
  // ═══════════════════════════════════════════════════════════════════════════

  const COLORS = [
    { name: 'RED',   bg: 'rgba(210,30,30,0.93)',  border: '#ff6b6b', glow: 'rgba(220,38,38,0.5)'  },
    { name: 'BLUE',  bg: 'rgba(29,78,216,0.93)',  border: '#60a5fa', glow: 'rgba(37,99,235,0.5)'  },
    { name: 'GREEN', bg: 'rgba(21,128,61,0.93)',  border: '#4ade80', glow: 'rgba(22,163,74,0.5)'  },
  ];

  let overlay    = null;
  let labelEls   = [];   // outer wrapper divs
  let badgeEls   = [];   // inner badge divs
  let gameCanvas = null;
  let gameReady  = false;

  // Blob-id → colour-index (stable for this round)
  const colourMap = new Map();
  let   nextColour = 0;

  // Last confirmed canvas-blob positions
  let lastPx  = null;
  let lastIds = null;
  let lastAW  = 128;

  // Spin result from API
  let spinResult  = null;  // ['W','L','W'] — left/mid/right final state
  let spinTimer   = null;

  // ── Canvas lookup ────────────────────────────────────────────────────────────
  function getGameCanvas() {
    if (gameCanvas && gameCanvas.isConnected) return gameCanvas;
    const all = Array.from(document.querySelectorAll('canvas'));
    gameCanvas = all.sort((a,b) => b.width*b.height - a.width*a.height)[0] || null;
    return gameCanvas;
  }

  // ── Build overlay ─────────────────────────────────────────────────────────────
  function buildOverlay() {
    if (overlay) return;
    if (!getGameCanvas()) return;

    overlay = document.createElement('div');
    overlay.id = '__thimble_overlay__';
    overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:2147483647;overflow:hidden';
    document.documentElement.appendChild(overlay);

    COLORS.forEach((c) => {
      const wrap = document.createElement('div');
      wrap.style.cssText = 'position:fixed;pointer-events:none;transition:left 0.07s linear,top 0.07s linear;display:flex;flex-direction:column;align-items:center;gap:2px';

      const badge = document.createElement('div');
      badge.style.cssText = [
        `background:${c.bg}`,
        `border:2px solid ${c.border}`,
        'color:#fff',
        "font-family:'Arial Black',Arial,sans-serif",
        'font-size:13px','font-weight:900','letter-spacing:1px',
        'padding:5px 14px','border-radius:22px',
        `box-shadow:0 0 10px ${c.glow},0 2px 8px rgba(0,0,0,0.65)`,
        'white-space:nowrap','text-shadow:0 1px 4px rgba(0,0,0,0.7)',
        'user-select:none','transition:box-shadow 0.3s ease',
      ].join(';');
      badge.textContent = c.name;

      wrap.appendChild(badge);
      overlay.appendChild(wrap);
      labelEls.push(wrap);
      badgeEls.push(badge);
    });
  }

  function placeLabel(colIdx, screenX, screenY) {
    const el = labelEls[colIdx];
    if (!el) return;
    el.style.left = (screenX - 40) + 'px';
    el.style.top  = screenY + 'px';
  }

  // ── Highlight winning labels post-shuffle ─────────────────────────────────────
  // spinResult = ['W','L','W'] — which POSITIONS (0=left,1=mid,2=right) have balls
  // We flash the label currently at each winning position

  function revealResult() {
    if (!spinResult || !lastPx || !lastIds) return;
    const canvas = getGameCanvas();
    if (!canvas) return;
    const rect   = canvas.getBoundingClientRect();

    // Reset all badge styles first
    badgeEls.forEach((b, ci) => {
      const c = COLORS[ci];
      b.style.boxShadow = `0 0 10px ${c.glow},0 2px 8px rgba(0,0,0,0.65)`;
      b.style.transform = '';
      b.style.fontSize  = '13px';
    });

    // sorted peaks left→right give slot indices 0,1,2
    const sorted = [...lastPx].map((x, i) => ({ x, id: lastIds[i] })).sort((a, b) => a.x - b.x);

    sorted.forEach((blob, slotIdx) => {
      const outcome = spinResult[slotIdx]; // 'W' or 'L'
      if (outcome !== 'W') return;

      const colIdx = colourMap.get(blob.id);
      if (colIdx == null) return;

      const badge = badgeEls[colIdx];
      if (!badge) return;

      // Pulse animation via CSS
      badge.style.boxShadow = '0 0 0 4px #fff, 0 0 24px 8px gold, 0 0 40px 12px orange';
      badge.style.transform = 'scale(1.18)';
      badge.style.fontSize  = '14px';

      // Reset after 2.5 s (next round starting)
      setTimeout(() => {
        badge.style.boxShadow = `0 0 10px ${COLORS[colIdx].glow},0 2px 8px rgba(0,0,0,0.65)`;
        badge.style.transform = '';
        badge.style.fontSize  = '13px';
      }, 2500);
    });
  }

  // ── API response parser ────────────────────────────────────────────────────────
  // Evoplay spin response shape (from devtools):
  // { spin: { situation: "W2,L1,W1", choice: 1, ... }, balance: {...}, ... }

  function onApiResponse(data) {
    if (!data || typeof data !== 'object') return;
    const flat = JSON.stringify(data).toLowerCase();

    // Detect a spin result by presence of 'situation' key
    if (!flat.includes('situation')) return;

    const sit = findDeep(data, ['situation']);
    if (!sit.length) return;

    for (const val of sit) {
      if (typeof val !== 'string' || !val.includes(',')) continue;
      // Parse "W2,L1,W1" → ['W','L','W']  (first char of each token)
      const positions = val.split(',').map(tok => tok.trim()[0].toUpperCase());
      if (positions.length === 3 && positions.every(p => p === 'W' || p === 'L')) {
        spinResult = positions;

        // Clear old timer
        if (spinTimer) clearTimeout(spinTimer);

        // Reveal result after shuffle animation completes
        // Evoplay shuffle audio is ~5 s; we wait 5.5 s to be safe
        spinTimer = setTimeout(revealResult, 5500);

        // New round → reset colour assignments so blobs get fresh colours
        colourMap.clear();
        nextColour = 0;
        return;
      }
    }
  }

  function findDeep(obj, keys, depth = 0) {
    if (depth > 10 || !obj || typeof obj !== 'object') return [];
    const out = [];
    for (const k of Object.keys(obj)) {
      if (keys.includes(k.toLowerCase())) out.push(obj[k]);
      out.push(...findDeep(obj[k], keys, depth + 1));
    }
    return out;
  }

  // ── Handle position updates from injected script ──────────────────────────────
  function onPos(ev) {
    if (!overlay) return;
    const { px, ids, aw } = ev;
    const canvas = getGameCanvas();
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const labelY = rect.top + rect.height * 0.57;

    lastPx  = px;
    lastIds = ids;
    lastAW  = aw;

    for (let i = 0; i < 3; i++) {
      const blobId = ids[i];
      if (blobId == null || blobId < 0) continue;

      if (!colourMap.has(blobId)) {
        colourMap.set(blobId, nextColour % 3);
        nextColour++;
      }

      const colIdx  = colourMap.get(blobId);
      const screenX = rect.left + (px[i] / aw) * rect.width;
      placeLabel(colIdx, screenX, labelY);
    }
  }

  // ── Message listener ───────────────────────────────────────────────────────────
  window.addEventListener('message', function (ev) {
    if (!ev.data || !ev.data.__tb) return;
    const d = ev.data;

    if (d.t === 'ready') {
      if (!overlay) buildOverlay();
      gameReady = true;
    }
    if (d.t === 'pos' && gameReady) onPos(d);
    if (d.t === 'api') onApiResponse(d.d);
  });

  // ── Boot ────────────────────────────────────────────────────────────────────────
  function tryBoot() {
    const c = getGameCanvas();
    if (c && c.width > 150) {
      setTimeout(() => { if (!overlay) buildOverlay(); }, 2000);
    } else {
      setTimeout(tryBoot, 600);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', tryBoot);
  } else {
    tryBoot();
  }

})();


(function () {
  'use strict';

  if (window.__thimbleTrackerRunning) return;
  window.__thimbleTrackerRunning = true;

  // ═══════════════════════════════════════════════════════════════════════════
  //  PAGE-CONTEXT INJECTED SCRIPT
  //  Patches: WebSocket (string + binary) + requestAnimationFrame canvas reader
  // ═══════════════════════════════════════════════════════════════════════════
  const PAGE_SCRIPT = `(function () {
    if (window.__tbDone) return;
    window.__tbDone = true;

    // ── WebSocket interception (string AND binary) ───────────────────────────
    var OrigWS = window.WebSocket;
    if (OrigWS) {
      function PatchedWS(url, protocols) {
        var ws = protocols != null ? new OrigWS(url, protocols) : new OrigWS(url);

        ws.addEventListener('message', function (ev) {
          if (typeof ev.data === 'string') {
            window.postMessage({ __tb: 1, t: 'ws', d: ev.data }, '*');
          } else {
            // Binary frame (ArrayBuffer or Blob) — try to read as UTF-8 text
            var blob = ev.data instanceof Blob ? ev.data : new Blob([ev.data]);
            var fr = new FileReader();
            fr.onload = function () {
              window.postMessage({ __tb: 1, t: 'ws', d: fr.result }, '*');
            };
            fr.readAsText(blob);
          }
        });

        ws.addEventListener('open', function () {
          window.postMessage({ __tb: 1, t: 'open', u: String(url) }, '*');
        });
        return ws;
      }
      PatchedWS.prototype = OrigWS.prototype;
      PatchedWS.CONNECTING = 0; PatchedWS.OPEN = 1;
      PatchedWS.CLOSING = 2;   PatchedWS.CLOSED = 3;
      window.WebSocket = PatchedWS;
    }

    // ── Canvas barrel tracker (runs inside rAF loop) ─────────────────────────
    var AW = 128, AH = 64;
    var analyser = document.createElement('canvas');
    analyser.width = AW; analyser.height = AH;
    var actx = analyser.getContext('2d');

    var gameCanvas = null;
    var tick       = 0;
    var gameReady  = false;

    // Each blob: { id, x, vx }  — position in 0..AW, velocity in pixels/frame
    var blobs    = null;
    var nextId   = 0;
    var MAX_V    = AW * 0.18;   // max plausible velocity per frame
    var MISS_THOLD = 3;         // frames without detection before we trust prediction

    function findCanvas() {
      var all = [].slice.call(document.querySelectorAll('canvas'));
      return all.sort(function(a,b){ return b.width*b.height - a.width*a.height; })[0] || null;
    }

    function detectPeaks(data) {
      var y1 = Math.floor(AH * 0.12), y2 = Math.floor(AH * 0.85);
      var scores = new Float32Array(AW);

      for (var x = 0; x < AW; x++) {
        var s = 0;
        for (var y = y1; y < y2; y++) {
          var i = (y * AW + x) * 4;
          var r = data[i], g = data[i+1], b = data[i+2];
          // Solid barrel wood (brown)
          if (r > 70 && g > 28 && g < 145 && b < 90 && r > g+15 && g > b+5) s += 1.0;
          // Motion-blur streak: still retains some brownish tint
          if (r > 45 && g > 18 && g < 120 && b < 70 && r > g+8)             s += 0.4;
          // Dark metal band
          if (r < 55 && g < 55 && b < 55 && r > 5 && r+g+b < 120)           s += 0.25;
        }
        scores[x] = s;
      }

      // Box smooth (kernel=9)
      var sm = new Float32Array(AW);
      var K = 9, half = (K-1)/2;
      for (var x = 0; x < AW; x++) {
        var s2 = 0, c = 0;
        for (var d = -half; d <= half; d++) {
          var xi = x+d;
          if (xi >= 0 && xi < AW) { s2 += scores[xi]; c++; }
        }
        sm[x] = s2/c;
      }

      // Find 3 local maxima with min separation
      var minSep = Math.floor(AW * 0.16);
      var used = new Uint8Array(AW);
      var peaks = [];
      for (var n = 0; n < 3; n++) {
        var best = -1, bestV = 0;
        for (var i = 0; i < AW; i++) {
          if (!used[i] && sm[i] > bestV) { best = i; bestV = sm[i]; }
        }
        // Require minimum score — if too low, barrel is not visible here
        if (best < 0 || bestV < 1.2) break;
        peaks.push({ x: best, score: bestV });
        for (var j = Math.max(0,best-minSep); j < Math.min(AW,best+minSep); j++) used[j] = 1;
      }
      if (peaks.length < 3) return null;
      peaks.sort(function(a,b){ return a.x-b.x; });
      return peaks.map(function(p){ return p.x; });
    }

    // Velocity-aware blob tracker
    // Each call: either detected peaks or null (blur frame)
    function trackBlobs(peaks, dt) {
      if (!blobs) {
        if (!peaks) return null;
        blobs = peaks.map(function(x){ return { id: nextId++, x: x, vx: 0, miss: 0 }; });
        return buildOutput(peaks, blobs.map(function(b){ return b.id; }));
      }

      // Predict each blob's position this frame
      var predicted = blobs.map(function(b){ return { id: b.id, px: b.x + b.vx * dt, vx: b.vx, miss: b.miss }; });

      if (!peaks) {
        // No detection (blur) — advance blobs by their velocity
        blobs.forEach(function(b, i){
          b.miss++;
          b.x = Math.max(0, Math.min(AW-1, b.x + b.vx * dt));
          // Gradually slow down during occlusion (friction)
          b.vx *= 0.85;
        });
        return buildOutput(blobs.map(function(b){ return b.x; }), blobs.map(function(b){ return b.id; }));
      }

      // Match detected peaks to predicted blob positions (greedy nearest neighbour)
      var matched = new Array(3).fill(null);
      var usedBlob = new Array(blobs.length).fill(false);

      peaks.forEach(function(px, pi) {
        var bestDist = AW, bestBi = -1;
        predicted.forEach(function(pred, bi) {
          if (usedBlob[bi]) return;
          var d = Math.abs(px - pred.px);
          if (d < bestDist) { bestDist = d; bestBi = bi; }
        });
        if (bestBi >= 0) {
          matched[pi] = bestBi;
          usedBlob[bestBi] = true;
        }
      });

      // Update blobs with new measurements
      peaks.forEach(function(px, pi) {
        var bi = matched[pi];
        if (bi !== null) {
          var b = blobs[bi];
          var newVx = (px - b.x) / dt;
          // Clamp velocity
          newVx = Math.max(-MAX_V, Math.min(MAX_V, newVx));
          // Smooth velocity (EMA)
          b.vx  = b.vx * 0.4 + newVx * 0.6;
          b.x   = px;
          b.miss = 0;
        }
      });

      // For any unmatched blob, advance by velocity
      blobs.forEach(function(b, bi) {
        if (usedBlob[bi]) return;
        b.miss++;
        b.x = Math.max(0, Math.min(AW-1, b.x + b.vx * dt));
        b.vx *= 0.85;
      });

      return buildOutput(peaks, peaks.map(function(_, pi){
        return matched[pi] !== null ? blobs[matched[pi]].id : -1;
      }));
    }

    function buildOutput(xArr, idArr) {
      return { px: xArr, ids: idArr };
    }

    var origRAF = window.requestAnimationFrame;
    var lastTime = 0;
    window.requestAnimationFrame = function(cb) {
      return origRAF(function(time) {
        cb(time);

        tick++;
        if (tick % 2 !== 0) return;  // analyse every 2nd frame (~30fps)

        var dt = lastTime ? Math.max(1, Math.min(5, (time - lastTime) / 16.67)) : 1;
        lastTime = time;

        if (!gameCanvas) gameCanvas = findCanvas();
        if (!gameCanvas || gameCanvas.width < 150) return;

        try {
          actx.clearRect(0, 0, AW, AH);
          actx.drawImage(gameCanvas, 0, 0, AW, AH);
          var imgData = actx.getImageData(0, 0, AW, AH);

          if (!gameReady) {
            var d = imgData.data;
            for (var i = 0; i < d.length; i += 4) {
              if (d[i] > 18 || d[i+1] > 18 || d[i+2] > 18) { gameReady = true; break; }
            }
            if (!gameReady) return;
            window.postMessage({ __tb: 1, t: 'ready' }, '*');
          }

          var peaks = detectPeaks(imgData.data);
          var result = trackBlobs(peaks, dt);
          if (!result) return;

          window.postMessage({
            __tb: 1, t: 'pos',
            px:  result.px,
            ids: result.ids,
            cw:  gameCanvas.width,
            ch:  gameCanvas.height,
            aw:  AW, ah: AH
          }, '*');

        } catch(e) {}
      });
    };

  })();`;

  const s = document.createElement('script');
  s.textContent = PAGE_SCRIPT;
  (document.head || document.documentElement).appendChild(s);
  s.remove();

  // ═══════════════════════════════════════════════════════════════════════════
  //  CONTENT-SCRIPT OVERLAY (extension isolated world)
  // ═══════════════════════════════════════════════════════════════════════════

  const COLORS = [
    { name: 'RED',   bg: 'rgba(210,30,30,0.93)',   border: '#ff6b6b', glow: 'rgba(220,38,38,0.5)' },
    { name: 'BLUE',  bg: 'rgba(29,78,216,0.93)',   border: '#60a5fa', glow: 'rgba(37,99,235,0.5)' },
    { name: 'GREEN', bg: 'rgba(21,128,61,0.93)',   border: '#4ade80', glow: 'rgba(22,163,74,0.5)' },
  ];

  let overlay    = null;
  let labelEls   = [];
  let gameCanvas = null;
  let gameReady  = false;

  // Blob-id → colour-index assignment (stable for a round)
  const colourMap = new Map();
  let nextColour  = 0;

  function getGameCanvas() {
    if (gameCanvas && gameCanvas.isConnected) return gameCanvas;
    const all = Array.from(document.querySelectorAll('canvas'));
    gameCanvas = all.sort((a,b) => b.width*b.height - a.width*a.height)[0] || null;
    return gameCanvas;
  }

  function buildOverlay() {
    if (overlay) return;
    if (!getGameCanvas()) return;

    overlay = document.createElement('div');
    overlay.id = '__thimble_overlay__';
    overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:2147483647;overflow:hidden';
    document.documentElement.appendChild(overlay);

    COLORS.forEach((c) => {
      const wrap = document.createElement('div');
      // Tight transition — labels move quickly to keep up with barrels
      wrap.style.cssText = 'position:fixed;pointer-events:none;transition:left 0.08s linear,top 0.08s linear;display:flex;align-items:center';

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
        'user-select:none',
      ].join(';');
      badge.textContent = c.name;

      wrap.appendChild(badge);
      overlay.appendChild(wrap);
      labelEls.push(wrap);
    });
  }

  function placeLabel(colIdx, screenX, screenY) {
    const el = labelEls[colIdx];
    if (!el) return;
    el.style.left = (screenX - 40) + 'px';
    el.style.top  = screenY + 'px';
  }

  // ── Handle position messages from injected script ───────────────────────────
  // px  = [x0, x1, x2] in analysis-canvas pixels (sorted left→right)
  // ids = [id0, id1, id2] blob identities matching px order

  function onPos(ev) {
    if (!overlay) return;
    const { px, ids, aw, ah } = ev;
    const canvas = getGameCanvas();
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();

    // Label Y: just below barrel bodies ~57% of canvas height
    const labelY = rect.top + rect.height * 0.57;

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

  // ── WebSocket message handler ───────────────────────────────────────────────
  function onWsMsg(raw) {
    if (!raw || typeof raw !== 'string') return;
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    const flat = JSON.stringify(msg).toLowerCase();

    // New round — reset colour assignments
    if (flat.includes('"action":"bet"') || flat.includes('"event":"bet"') ||
        flat.includes('"state":"idle"') || flat.includes('"round_start"') ||
        flat.includes('"new_round"')    || flat.includes('"init"')) {
      colourMap.clear();
      nextColour = 0;
    }

    // Try to find pre-declared swap sequences in the WS data
    if (flat.includes('swap') || flat.includes('shuffle') || flat.includes('move') || flat.includes('position')) {
      parseWsSwaps(msg);
    }
  }

  function parseWsSwaps(obj) {
    const swapKeys = ['swaps','swap_sequence','moves','shuffle_moves','shuffle','steps'];
    const posKeys  = ['positions','final_positions','order','result_positions','result'];

    for (const val of findDeep(obj, swapKeys)) {
      if (!Array.isArray(val) || !val.length) continue;
      if (Array.isArray(val[0]) && val[0].length === 2) {
        scheduleWsSwaps(val, 500);
        return;
      }
    }

    for (const val of findDeep(obj, posKeys)) {
      if (Array.isArray(val) && val.length === 3 && typeof val[0] === 'number') {
        // Final positions from WS — schedule after expected animation duration
        // (canvas tracker will also update, this is a sanity-correct fallback)
        return;
      }
    }
  }

  // WS-driven swap animation (fallback when canvas blur prevents tracking)
  function scheduleWsSwaps(swaps, msPerSwap) {
    swaps.forEach((pair, idx) => {
      setTimeout(() => {
        // Find which two colour-labels are currently at those physical slots
        // We can only do this if colourMap has 3 entries (all blobs seen)
        // The canvas tracker will also update, so this is a secondary nudge
      }, idx * msPerSwap);
    });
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

  // ── Event listener ──────────────────────────────────────────────────────────
  window.addEventListener('message', function (ev) {
    if (!ev.data || !ev.data.__tb) return;
    const d = ev.data;
    if (d.t === 'ready') { if (!overlay) buildOverlay(); gameReady = true; }
    if (d.t === 'pos' && gameReady) onPos(d);
    if (d.t === 'ws') onWsMsg(d.d);
    if (d.t === 'open') { setTimeout(() => { if (!overlay) buildOverlay(); }, 800); }
  });

  // ── Boot ────────────────────────────────────────────────────────────────────
  function tryBoot() {
    const c = getGameCanvas();
    if (c && c.width > 150) {
      setTimeout(() => { if (!overlay) buildOverlay(); }, 2500);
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

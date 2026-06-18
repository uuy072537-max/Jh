
(function () {
  'use strict';

  // ── Guard: one init per window ──────────────────────────────────────────────
  if (window.__thimbleTrackerRunning) return;
  window.__thimbleTrackerRunning = true;

  // ═══════════════════════════════════════════════════════════════════════════
  //  INJECTED PAGE-CONTEXT SCRIPT
  //  Runs inside the page's own JS context (bypasses content-script isolation)
  //  Patches: WebSocket  +  requestAnimationFrame  +  canvas toDataURL capture
  // ═══════════════════════════════════════════════════════════════════════════
  const PAGE_SCRIPT = `(function () {
    if (window.__thimblePageScriptDone) return;
    window.__thimblePageScriptDone = true;

    // ── 1. WebSocket interception ─────────────────────────────────────────────
    var OrigWS = window.WebSocket;
    if (OrigWS) {
      function PatchedWS(url, protocols) {
        var ws = protocols != null ? new OrigWS(url, protocols) : new OrigWS(url);
        ws.addEventListener('message', function (ev) {
          if (typeof ev.data === 'string') {
            window.postMessage({ __tb: 1, t: 'ws', d: ev.data }, '*');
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

    // ── 2. rAF canvas capture ─────────────────────────────────────────────────
    // WebGL canvases clear between frames so we must read pixels INSIDE the rAF
    // callback, immediately after the game renders each frame.
    var AW = 128, AH = 64;
    var analyser  = document.createElement('canvas');
    analyser.width = AW; analyser.height = AH;
    var actx = analyser.getContext('2d');

    var gameCanvas  = null;
    var blobs       = null;   // tracked blob positions [{x,id}]
    var nextId      = 0;
    var frameTick   = 0;
    var wsEverOpen  = false;
    var gameReady   = false;

    function findGameCanvas() {
      var all = Array.prototype.slice.call(document.querySelectorAll('canvas'));
      return all.sort(function (a, b) { return b.width * b.height - a.width * a.height; })[0] || null;
    }

    function detectBarrelPeaks(data) {
      // Sample the barrel zone: roughly y 20%–80% of AH
      var y1 = Math.floor(AH * 0.15), y2 = Math.floor(AH * 0.82);
      var scores = new Float32Array(AW);
      for (var x = 0; x < AW; x++) {
        var s = 0;
        for (var y = y1; y < y2; y++) {
          var i = (y * AW + x) * 4;
          var r = data[i], g = data[i+1], b = data[i+2];
          // Brown barrel wood: R high, G medium, B low, R > G > B
          if (r > 75 && g > 30 && g < 140 && b < 85 && r > g + 18 && g > b + 8) s += 1;
          // Darker barrel hoop/band (black-ish)
          if (r < 60 && g < 60 && b < 60 && r > 5) s += 0.3;
        }
        scores[x] = s;
      }

      // Gaussian smooth
      var smooth = new Float32Array(AW);
      for (var x = 0; x < AW; x++) {
        var s2 = 0, w2 = 0;
        for (var d = -6; d <= 6; d++) {
          if (x+d >= 0 && x+d < AW) { var g2 = Math.exp(-d*d/8); s2 += scores[x+d]*g2; w2 += g2; }
        }
        smooth[x] = s2 / (w2 || 1);
      }

      // Find 3 peaks with minimum separation = 20% of AW
      var minSep = Math.floor(AW * 0.18);
      var peaks  = [];
      var used   = new Uint8Array(AW);
      for (var n = 0; n < 3; n++) {
        var best = -1, bestV = 0;
        for (var i = 0; i < AW; i++) {
          if (!used[i] && smooth[i] > bestV) { best = i; bestV = smooth[i]; }
        }
        if (best < 0 || bestV < 1.5) break;
        peaks.push(best);
        for (var j = Math.max(0, best - minSep); j < Math.min(AW, best + minSep); j++) used[j] = 1;
      }

      if (peaks.length !== 3) return null;
      peaks.sort(function (a, b) { return a - b; });
      return peaks; // [leftX, midX, rightX] in analysis-canvas pixels
    }

    // Nearest-neighbour blob identity tracking across frames
    function trackBlobs(newPeaks) {
      if (!blobs || blobs.length !== 3) {
        // First detection — assign fresh ids
        blobs = newPeaks.map(function (x) { return { x: x, id: nextId++ }; });
        return blobs.map(function (b) { return b.id; });
      }

      // Match new peaks to old blobs by proximity
      var matched  = [null, null, null];
      var usedBlob = [false, false, false];

      for (var ni = 0; ni < newPeaks.length; ni++) {
        var bestDist = 999, bestBi = -1;
        for (var bi = 0; bi < blobs.length; bi++) {
          if (usedBlob[bi]) continue;
          var dist = Math.abs(newPeaks[ni] - blobs[bi].x);
          if (dist < bestDist) { bestDist = dist; bestBi = bi; }
        }
        if (bestBi >= 0) { matched[ni] = blobs[bestBi]; usedBlob[bestBi] = true; }
      }

      // Update positions
      for (var i = 0; i < 3; i++) {
        if (matched[i]) matched[i].x = newPeaks[i];
      }
      blobs = matched;
      return matched.map(function (b) { return b ? b.id : -1; });
    }

    var origRAF = window.requestAnimationFrame;
    window.requestAnimationFrame = function (cb) {
      return origRAF(function (time) {
        cb(time);  // let game render first

        frameTick++;
        if (frameTick % 3 !== 0) return; // analyse every 3rd frame (~20fps)

        if (!gameCanvas) gameCanvas = findGameCanvas();
        if (!gameCanvas || gameCanvas.width < 150) return;

        try {
          // Draw the WebGL frame into our 2D analysis canvas
          actx.clearRect(0, 0, AW, AH);
          actx.drawImage(gameCanvas, 0, 0, AW, AH);
          var imgData = actx.getImageData(0, 0, AW, AH);

          // Check if canvas has any non-black pixels (game loaded)
          if (!gameReady) {
            var d = imgData.data;
            for (var i = 0; i < d.length; i += 4) {
              if (d[i] > 20 || d[i+1] > 20 || d[i+2] > 20) { gameReady = true; break; }
            }
            if (!gameReady) return;
            window.postMessage({ __tb: 1, t: 'ready' }, '*');
          }

          var peaks = detectBarrelPeaks(imgData.data);
          if (!peaks) return;

          var ids = trackBlobs(peaks);
          window.postMessage({
            __tb: 1,
            t:   'pos',
            px:  peaks,          // [leftX, midX, rightX] in 0..AW
            ids: ids,            // [id0, id1, id2] matching peak order
            cw:  gameCanvas.width,
            ch:  gameCanvas.height,
            aw:  AW, ah: AH
          }, '*');

        } catch (e) { /* cross-origin or security error — skip */ }
      });
    };

  })();`;

  const s = document.createElement('script');
  s.textContent = PAGE_SCRIPT;
  (document.head || document.documentElement).appendChild(s);
  s.remove();

  // ═══════════════════════════════════════════════════════════════════════════
  //  CONTENT-SCRIPT OVERLAY
  //  Runs in the extension's isolated world. Builds the UI, listens for
  //  postMessage events from the injected script above.
  // ═══════════════════════════════════════════════════════════════════════════

  const COLORS = [
    { name: 'RED',   bg: 'rgba(210,30,30,0.93)',   border: '#ff6b6b', glow: 'rgba(220,38,38,0.5)'  },
    { name: 'BLUE',  bg: 'rgba(29,78,216,0.93)',   border: '#60a5fa', glow: 'rgba(37,99,235,0.5)'  },
    { name: 'GREEN', bg: 'rgba(21,128,61,0.93)',   border: '#4ade80', glow: 'rgba(22,163,74,0.5)'  },
  ];

  let overlay      = null;
  let labelEls     = [];  // DOM elements, one per colour
  let gameReady    = false;
  let gameCanvas   = null;

  // id-to-colour mapping: colourMap[blobId] = colourIndex (0=RED,1=BLUE,2=GREEN)
  const colourMap  = new Map();
  let   nextColour = 0;

  // Last known screen positions: screenPos[colourIdx] = {x, y}
  const screenPos  = [{x:0,y:0},{x:0,y:0},{x:0,y:0}];

  // ── Find game canvas (only within THIS document, not inside iframes) ────────
  function getGameCanvas() {
    if (gameCanvas && gameCanvas.isConnected) return gameCanvas;
    const all = Array.from(document.querySelectorAll('canvas'));
    gameCanvas = all.sort((a,b) => b.width*b.height - a.width*a.height)[0] || null;
    return gameCanvas;
  }

  // ── Build overlay ───────────────────────────────────────────────────────────
  function buildOverlay() {
    if (overlay) return;
    // Only build if this document has a canvas (prevents running in parent casino page)
    if (!getGameCanvas()) return;

    overlay = document.createElement('div');
    overlay.id = '__thimble_overlay__';
    overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:2147483647;overflow:hidden';
    document.documentElement.appendChild(overlay);

    COLORS.forEach((c, i) => {
      const wrap = document.createElement('div');
      wrap.style.cssText = 'position:fixed;pointer-events:none;transition:left 0.18s linear,top 0.18s linear;display:flex;align-items:center';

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

  // ── Move a label to an absolute screen position ─────────────────────────────
  function placeLabel(colourIdx, screenX, screenY) {
    const el = labelEls[colourIdx];
    if (!el) return;
    el.style.left = (screenX - 40) + 'px';
    el.style.top  = screenY + 'px';
  }

  // ── Handle barrel position updates from injected script ────────────────────
  // peaks = [leftX, midX, rightX] in analysis-canvas pixels (0..AW)
  // ids   = blob identity for each peak (stable across frames)

  function onBarrelPositions(ev) {
    if (!overlay) return;
    const { px, ids, cw, ch, aw, ah } = ev;
    const canvas = getGameCanvas();
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();

    // Y position: just below the barrel bodies (~57% of canvas height)
    const labelY = rect.top + rect.height * 0.57;

    for (let i = 0; i < 3; i++) {
      const blobId = ids[i];
      if (blobId < 0) continue;

      // Assign a colour to this blob id the first time we see it
      if (!colourMap.has(blobId)) {
        colourMap.set(blobId, nextColour % 3);
        nextColour++;
      }

      const colIdx  = colourMap.get(blobId);
      // Map analysis-canvas X → screen X
      const screenX = rect.left + (px[i] / aw) * rect.width;

      screenPos[colIdx].x = screenX;
      screenPos[colIdx].y = labelY;
      placeLabel(colIdx, screenX, labelY);
    }
  }

  // ── WebSocket message parsing (swap/position data) ──────────────────────────
  // Used as additional signal; the canvas tracker is the primary source.

  function onWsMsg(raw) {
    if (!raw) return;
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }

    const flat = JSON.stringify(msg).toLowerCase();

    // New round → reset colour assignments so thimbles get fresh colours
    if (flat.includes('"action":"bet"') || flat.includes('"event":"bet"') ||
        flat.includes('"state":"idle"') || flat.includes('"round_start"') ||
        flat.includes('"new_round"')) {
      colourMap.clear();
      nextColour = 0;
    }
  }

  // ── Listen for messages from injected page script ───────────────────────────
  window.addEventListener('message', function (ev) {
    if (!ev.data || !ev.data.__tb) return;
    const d = ev.data;

    if (d.t === 'ready') {
      if (!overlay) buildOverlay();
      gameReady = true;
    }
    if (d.t === 'pos' && gameReady) {
      onBarrelPositions(d);
    }
    if (d.t === 'ws') {
      onWsMsg(d.d);
    }
    if (d.t === 'open') {
      // WS connected — start waiting for game canvas
      if (!overlay) {
        const tryBuild = () => { if (!buildOverlay()) setTimeout(tryBuild, 500); };
        setTimeout(tryBuild, 800);
      }
    }
  });

  // ── Boot: start watching for the game canvas ────────────────────────────────
  function tryBoot() {
    const c = getGameCanvas();
    if (c && c.width > 150) {
      // Canvas exists — overlay will be built once we get 'ready' from injected script
      // Also set a safety fallback in case ready never fires (e.g. canvas already loaded)
      setTimeout(function () {
        if (!overlay) buildOverlay();
      }, 3000);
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

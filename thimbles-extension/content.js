
(function () {
  'use strict';

  const COLORS = [
    { name: 'RED',   bg: 'rgba(220, 38, 38, 0.88)',   border: '#ff6b6b', text: '#fff' },
    { name: 'BLUE',  bg: 'rgba(37, 99, 235, 0.88)',   border: '#60a5fa', text: '#fff' },
    { name: 'GREEN', bg: 'rgba(22, 163, 74, 0.88)',   border: '#4ade80', text: '#fff' },
  ];

  let overlay = null;
  let labels = [];
  let currentPositions = [0, 1, 2]; // maps label index → thimble slot (0=left,1=mid,2=right)
  let animating = false;
  let gameCanvas = null;
  let resizeObserver = null;
  let wsPatched = false;
  let shuffleQueue = [];

  // ── Inject overlay ──────────────────────────────────────────────────────────

  function buildOverlay() {
    if (overlay) return;

    // Find the best container: canvas or body
    const body = document.body;
    overlay = document.createElement('div');
    overlay.id = '__thimble_overlay__';
    overlay.style.cssText = `
      position: fixed;
      top: 0; left: 0;
      width: 100%; height: 100%;
      pointer-events: none;
      z-index: 2147483647;
    `;
    body.appendChild(overlay);

    // Create 3 labels, one per thimble
    for (let i = 0; i < 3; i++) {
      const c = COLORS[i];
      const label = document.createElement('div');
      label.style.cssText = `
        position: fixed;
        display: flex;
        flex-direction: column;
        align-items: center;
        pointer-events: none;
        transition: left 0.55s cubic-bezier(0.4,0,0.2,1), top 0.55s cubic-bezier(0.4,0,0.2,1);
      `;

      const badge = document.createElement('div');
      badge.style.cssText = `
        background: ${c.bg};
        border: 2.5px solid ${c.border};
        color: ${c.text};
        font-family: 'Arial Black', Arial, sans-serif;
        font-size: 13px;
        font-weight: 900;
        letter-spacing: 0.5px;
        padding: 4px 10px;
        border-radius: 20px;
        box-shadow: 0 2px 12px rgba(0,0,0,0.5);
        white-space: nowrap;
        text-shadow: 0 1px 3px rgba(0,0,0,0.6);
        user-select: none;
      `;
      badge.textContent = c.name;

      label.appendChild(badge);
      overlay.appendChild(label);
      labels.push(label);
    }

    positionLabels();
  }

  // ── Thimble position calculation ────────────────────────────────────────────

  function getGameRect() {
    // Try to find the game canvas or main game element
    const selectors = [
      'canvas',
      '#game-container',
      '.game-container',
      'iframe',
      '[class*="game"]',
      '[id*="game"]',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el) {
        const r = el.getBoundingClientRect();
        if (r.width > 100 && r.height > 100) return r;
      }
    }
    return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  }

  function positionLabels() {
    const rect = getGameRect();

    // Thimbles are typically in the upper-middle portion of the game canvas
    // Slots: left ~20%, mid ~50%, right ~80% of game width
    // Vertically: roughly 38–50% from top of game rect
    const slotX = [0.20, 0.50, 0.80];
    const slotY = 0.52; // just below the thimbles

    for (let labelIdx = 0; labelIdx < 3; labelIdx++) {
      const slotIdx = currentPositions[labelIdx];
      const x = rect.left + slotX[slotIdx] * rect.width;
      const y = rect.top + slotY * rect.height;

      const label = labels[labelIdx];
      // Centre the badge on x
      label.style.left = (x - 38) + 'px';
      label.style.top = y + 'px';
    }
  }

  // ── Shuffle animation tracking ──────────────────────────────────────────────
  // When the game shuffles, we track position swaps so colors follow thimbles.

  function swapPositions(a, b) {
    // a, b are slot indices (0,1,2). Find which label is currently in slot a and slot b.
    let labelA = currentPositions.indexOf(a);
    let labelB = currentPositions.indexOf(b);
    if (labelA === -1 || labelB === -1) return;
    currentPositions[labelA] = b;
    currentPositions[labelB] = a;
    positionLabels();
  }

  // ── WebSocket interception ──────────────────────────────────────────────────
  // Evoplay games communicate via WebSocket. We listen for shuffle events.

  function patchWebSocket() {
    if (wsPatched) return;
    wsPatched = true;

    const OrigWS = window.WebSocket;
    window.WebSocket = function (url, protocols) {
      const ws = protocols ? new OrigWS(url, protocols) : new OrigWS(url);

      ws.addEventListener('message', function (ev) {
        try {
          handleWsMessage(ev.data);
        } catch (e) {}
      });

      return ws;
    };
    window.WebSocket.prototype = OrigWS.prototype;
    Object.keys(OrigWS).forEach(k => { window.WebSocket[k] = OrigWS[k]; });
  }

  function handleWsMessage(data) {
    if (typeof data !== 'string') return;

    let msg;
    try { msg = JSON.parse(data); } catch (e) { return; }

    // Evoplay typically sends a "result" with shuffle/spin data.
    // We look for any key indicating a shuffle sequence.
    const str = JSON.stringify(msg).toLowerCase();

    if (str.includes('shuffle') || str.includes('swap') || str.includes('spin') || str.includes('thimble')) {
      // Try to parse swap sequences from common Evoplay data shapes
      parseSwapSequence(msg);
    }

    // On new round: reset positions
    if (str.includes('"state":"idle"') || str.includes('"phase":"start"') || str.includes('"action":"bet"')) {
      currentPositions = [0, 1, 2];
      positionLabels();
    }
  }

  function parseSwapSequence(msg) {
    // Evoplay often has: { data: { swaps: [[0,1],[1,2],...] } }
    // or: { result: { positions: [2,0,1] } }
    const candidates = findDeep(msg, ['swaps', 'swap', 'shuffle', 'positions', 'order']);
    for (const val of candidates) {
      if (Array.isArray(val)) {
        if (val.length === 3 && typeof val[0] === 'number') {
          // Final positions array: val[i] = slot that thimble i ended up in
          // Re-map labels accordingly
          for (let i = 0; i < 3; i++) {
            currentPositions[i] = val[i] % 3;
          }
          positionLabels();
          return;
        }
        if (val.length > 0 && Array.isArray(val[0]) && val[0].length === 2) {
          // Sequence of swap pairs
          scheduleSwaps(val);
          return;
        }
      }
    }
  }

  function scheduleSwaps(swaps) {
    let delay = 0;
    swaps.forEach(pair => {
      const [a, b] = pair;
      setTimeout(() => {
        swapPositions(a % 3, b % 3);
      }, delay);
      delay += 550; // match CSS transition duration
    });
  }

  function findDeep(obj, keys, depth = 0) {
    if (depth > 8 || !obj || typeof obj !== 'object') return [];
    const results = [];
    for (const k of Object.keys(obj)) {
      if (keys.includes(k.toLowerCase())) results.push(obj[k]);
      results.push(...findDeep(obj[k], keys, depth + 1));
    }
    return results;
  }

  // ── Slot canvas heuristic (fallback when no WS data) ───────────────────────
  // Periodically scan the canvas pixels to detect thimble positions by
  // looking for the characteristic brown barrel hue clusters.

  function scanCanvasForThimbles() {
    const canvases = document.querySelectorAll('canvas');
    if (!canvases.length) return;

    for (const canvas of canvases) {
      if (canvas.width < 200) continue;
      try {
        const ctx = canvas.getContext('2d');
        if (!ctx) continue;
        // Sample a horizontal strip in the thimble zone (~38–50% height)
        const y1 = Math.floor(canvas.height * 0.35);
        const y2 = Math.floor(canvas.height * 0.50);
        const stripH = y2 - y1;
        if (stripH < 1) continue;

        const imageData = ctx.getImageData(0, y1, canvas.width, stripH);
        const cols = detectBarrelColumns(imageData, canvas.width, stripH);
        if (cols.length === 3) {
          // Update label positions based on detected columns
          updateLabelsByPixelCols(cols, canvas);
        }
      } catch (e) {
        // Cross-origin canvas — can't read pixels, skip
      }
    }
  }

  function detectBarrelColumns(imageData, w, h) {
    // Look for columns with a high concentration of brownish pixels (barrel color)
    // Brown: R > 100, G: 50–130, B < 80, R > G > B
    const columnScore = new Array(w).fill(0);
    const d = imageData.data;

    for (let x = 0; x < w; x++) {
      let score = 0;
      for (let y = 0; y < h; y++) {
        const idx = (y * w + x) * 4;
        const r = d[idx], g = d[idx + 1], b = d[idx + 2];
        if (r > 100 && g > 40 && g < 140 && b < 100 && r > g && g > b) {
          score++;
        }
      }
      columnScore[x] = score;
    }

    // Smooth and find 3 peaks
    const smoothed = columnScore.map((v, i) => {
      let s = 0, c = 0;
      for (let d = -8; d <= 8; d++) {
        if (i + d >= 0 && i + d < w) { s += columnScore[i + d]; c++; }
      }
      return s / c;
    });

    const peaks = findTopPeaks(smoothed, 3, w * 0.12);
    return peaks.sort((a, b) => a - b); // left → right
  }

  function findTopPeaks(arr, n, minDist) {
    const peaks = [];
    const used = new Array(arr.length).fill(false);
    for (let iter = 0; iter < n; iter++) {
      let best = -1, bestV = -1;
      for (let i = 0; i < arr.length; i++) {
        if (!used[i] && arr[i] > bestV) { best = i; bestV = arr[i]; }
      }
      if (best === -1) break;
      peaks.push(best);
      for (let i = Math.max(0, best - minDist); i < Math.min(arr.length, best + minDist); i++) {
        used[i] = true;
      }
    }
    return peaks;
  }

  function updateLabelsByPixelCols(cols, canvas) {
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width / canvas.width;
    const y = rect.top + rect.height * 0.52;

    for (let labelIdx = 0; labelIdx < 3; labelIdx++) {
      const slotIdx = currentPositions[labelIdx];
      const pixelX = cols[slotIdx];
      const screenX = rect.left + pixelX * scaleX;
      labels[labelIdx].style.left = (screenX - 38) + 'px';
      labels[labelIdx].style.top = y + 'px';
    }
  }

  // ── Initialisation ──────────────────────────────────────────────────────────

  function init() {
    // Only run on pages that look like the thimbles game
    const url = window.location.href.toLowerCase();
    const isGamePage = url.includes('thimble') || url.includes('evoplay') || url.includes('virtual') || url.includes('instant');
    const hasCanvas = !!document.querySelector('canvas');
    const isInIframe = window !== window.top;

    if (!isGamePage && !hasCanvas && !isInIframe) return;

    patchWebSocket();
    buildOverlay();

    // Reposition on resize / scroll
    window.addEventListener('resize', positionLabels);
    window.addEventListener('scroll', positionLabels, true);

    // Watch for canvas appearing dynamically
    const mo = new MutationObserver(() => {
      positionLabels();
    });
    mo.observe(document.body, { childList: true, subtree: true, attributes: true });

    // Periodic scan for thimble positions via canvas pixel analysis
    setInterval(() => {
      scanCanvasForThimbles();
    }, 800);

    // Fallback position refresh
    setInterval(positionLabels, 1000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // Also re-run if page content changes heavily (SPA navigation)
  let lastUrl = location.href;
  setInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      setTimeout(init, 1500);
    }
  }, 1000);

})();

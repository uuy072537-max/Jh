
(function () {
  'use strict';

  if (window.__thimbleTrackerRunning) return;
  window.__thimbleTrackerRunning = true;

  // ═══════════════════════════════════════════════════════════════════════════
  //  PAGE-CONTEXT INJECTED SCRIPT
  //  • Intercepts fetch() + XHR  →  captures Evoplay spin API results
  //  • Intercepts requestAnimationFrame  →  live barrel position + velocity
  // ═══════════════════════════════════════════════════════════════════════════
  const PAGE_SCRIPT = `(function(){
    if(window.__tbDone)return; window.__tbDone=true;

    /* ── fetch interception ───────────────────────────────────────────── */
    var oF=window.fetch;
    window.fetch=function(){
      var a=arguments;
      return oF.apply(this,a).then(function(r){
        r.clone().text().then(function(t){
          try{window.postMessage({__tb:1,t:'api',d:JSON.parse(t)},'*');}catch(e){}
        }).catch(function(){});
        return r;
      });
    };

    /* ── XHR interception ─────────────────────────────────────────────── */
    var oO=XMLHttpRequest.prototype.open, oS=XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open=function(m,u){this.__u=u;return oO.apply(this,arguments);};
    XMLHttpRequest.prototype.send=function(){
      this.addEventListener('load',function(){
        if(!this.responseText)return;
        try{window.postMessage({__tb:1,t:'api',d:JSON.parse(this.responseText)},'*');}catch(e){}
      });
      return oS.apply(this,arguments);
    };

    /* ── rAF barrel tracker ───────────────────────────────────────────── */
    var AW=128,AH=64;
    var az=document.createElement('canvas');az.width=AW;az.height=AH;
    var ac=az.getContext('2d');
    var gc=null,tick=0,rdy=false;

    // Per-blob state: {id,x,vx}
    var blobs=null,nid=0,MAXV=AW*0.25;

    // Rolling average speed (for shuffle-end detection)
    var speedHistory=[];
    var SPEED_WIN=20; // frames to average

    function findGC(){
      var a=[].slice.call(document.querySelectorAll('canvas'));
      return a.sort(function(x,y){return y.width*y.height-x.width*x.height;})[0]||null;
    }

    function detectPeaks(data){
      var y1=Math.floor(AH*0.08),y2=Math.floor(AH*0.92);
      var sc=new Float32Array(AW);
      for(var x=0;x<AW;x++){
        var s=0;
        for(var y=y1;y<y2;y++){
          var i=(y*AW+x)*4,r=data[i],g=data[i+1],b=data[i+2];
          if(r>70&&g>25&&g<150&&b<95&&r>g+14&&g>b+5) s+=1.0;
          if(r>36&&g>12&&g<130&&b<70&&r>g+7)         s+=0.28;
          if(r<58&&g<58&&b<58&&r>4&&r+g+b<105)       s+=0.18;
        }
        sc[x]=s;
      }
      var sm=new Float32Array(AW);
      for(var x=0;x<AW;x++){
        var s2=0,c=0;
        for(var d=-7;d<=7;d++){var xi=x+d;if(xi>=0&&xi<AW){s2+=sc[xi];c++;}}
        sm[x]=s2/c;
      }
      var sep=Math.floor(AW*0.17),used=new Uint8Array(AW),pk=[];
      for(var n=0;n<3;n++){
        var bx=-1,bv=0;
        for(var i=0;i<AW;i++){if(!used[i]&&sm[i]>bv){bx=i;bv=sm[i];}}
        if(bx<0||bv<0.85)break;
        pk.push(bx);
        for(var j=Math.max(0,bx-sep);j<Math.min(AW,bx+sep);j++)used[j]=1;
      }
      if(pk.length<3)return null;
      pk.sort(function(a,b){return a-b;});
      return pk;
    }

    function trackBlobs(pk,dt){
      if(!blobs){
        if(!pk)return null;
        blobs=pk.map(function(x){return{id:nid++,x:x,vx:0};});
        return{px:pk.slice(),ids:blobs.map(function(b){return b.id;}),avgSpeed:0};
      }
      if(!pk){
        blobs.forEach(function(b){b.x=Math.max(0,Math.min(AW-1,b.x+b.vx*dt));b.vx*=0.76;});
        return{px:blobs.map(function(b){return b.x;}),ids:blobs.map(function(b){return b.id;}),avgSpeed:avgBlobSpeed()};
      }
      var pred=blobs.map(function(b){return b.x+b.vx*dt;});
      var mat=new Array(pk.length).fill(-1),ub=new Array(blobs.length).fill(false);
      pk.forEach(function(px,pi){
        var bd=-1,bdi=AW;
        pred.forEach(function(p,bi){if(!ub[bi]){var d=Math.abs(px-p);if(d<bdi){bdi=d;bd=bi;}}});
        if(bd>=0){mat[pi]=bd;ub[bd]=true;}
      });
      pk.forEach(function(px,pi){
        var bi=mat[pi];if(bi<0)return;
        var b=blobs[bi],nv=Math.max(-MAXV,Math.min(MAXV,(px-b.x)/dt));
        b.vx=b.vx*0.30+nv*0.70;b.x=px;
      });
      blobs.forEach(function(b,bi){
        if(ub[bi])return;
        b.x=Math.max(0,Math.min(AW-1,b.x+b.vx*dt));b.vx*=0.76;
      });
      return{px:pk,ids:pk.map(function(_,pi){return mat[pi]>=0?blobs[mat[pi]].id:-1;}),avgSpeed:avgBlobSpeed()};
    }

    function avgBlobSpeed(){
      if(!blobs)return 0;
      var s=0;blobs.forEach(function(b){s+=Math.abs(b.vx);});
      return s/blobs.length;
    }

    var oRAF=window.requestAnimationFrame,lt=0;
    window.requestAnimationFrame=function(cb){
      return oRAF(function(t){
        cb(t);
        tick++;if(tick%2!==0)return;
        var dt=lt?Math.max(0.5,Math.min(4,(t-lt)/16.67)):1;lt=t;
        if(!gc)gc=findGC();
        if(!gc||gc.width<150)return;
        try{
          ac.clearRect(0,0,AW,AH);ac.drawImage(gc,0,0,AW,AH);
          var id=ac.getImageData(0,0,AW,AH);
          if(!rdy){
            var d=id.data;
            for(var i=0;i<d.length;i+=4){if(d[i]>20||d[i+1]>20||d[i+2]>20){rdy=true;break;}}
            if(!rdy)return;
            window.postMessage({__tb:1,t:'ready'},'*');
          }
          var pk=detectPeaks(id.data),res=trackBlobs(pk,dt);
          if(!res)return;

          // Compute rolling average speed
          speedHistory.push(res.avgSpeed);
          if(speedHistory.length>SPEED_WIN)speedHistory.shift();
          var rollingSpeed=speedHistory.reduce(function(a,b){return a+b;},0)/speedHistory.length;

          window.postMessage({
            __tb:1,t:'pos',
            px:res.px,ids:res.ids,
            avgSpeed:rollingSpeed,
            cw:gc.width,ch:gc.height,aw:AW,ah:AH
          },'*');
        }catch(e){}
      });
    };
  })();`;

  const s = document.createElement('script');
  s.textContent = PAGE_SCRIPT;
  (document.head || document.documentElement).appendChild(s);
  s.remove();

  // ═══════════════════════════════════════════════════════════════════════════
  //  CONTENT-SCRIPT UI
  // ═══════════════════════════════════════════════════════════════════════════

  const COLORS = [
    { name:'RED',   bg:'rgba(210,30,30,0.92)',  border:'#ff6b6b', glow:'rgba(220,38,38,0.5)' },
    { name:'BLUE',  bg:'rgba(29,78,216,0.92)',  border:'#60a5fa', glow:'rgba(37,99,235,0.5)' },
    { name:'GREEN', bg:'rgba(21,128,61,0.92)',  border:'#4ade80', glow:'rgba(22,163,74,0.5)' },
  ];

  let overlay    = null;
  let labelEls   = [];   // coloured name badges
  let badgeEls   = [];
  let arrowEls   = [];   // "TAP" arrow indicators (separate from colour labels)
  let gameCanvas = null;
  let gameReady  = false;

  // Blob-id → colour-index
  const colourMap = new Map();
  let nextColour  = 0;

  // Latest tracked state
  let lastPx      = null;  // [leftX, midX, rightX] in analysis-canvas coords
  let lastIds     = null;
  let lastAW      = 128;
  let lastCW      = 0;
  let lastCH      = 0;

  // Spin result
  let situation   = null;  // ['W','L','W']
  let ballCount   = 0;     // 1 or 2

  // Shuffle-end state machine
  const STILL_SPEED   = 0.6;   // px/frame — below this = "not moving"
  const STILL_NEEDED  = 18;    // consecutive still-frames before reveal
  let   stillFrames   = 0;
  let   shuffleActive = false;  // true after API response, until reveal shown
  let   revealShown   = false;
  let   revealTimer   = null;

  // ── Canvas ─────────────────────────────────────────────────────────────────
  function getGC() {
    if (gameCanvas && gameCanvas.isConnected) return gameCanvas;
    const all = Array.from(document.querySelectorAll('canvas'));
    gameCanvas = all.sort((a,b)=>b.width*b.height-a.width*a.height)[0]||null;
    return gameCanvas;
  }

  // ── Build overlay ──────────────────────────────────────────────────────────
  function buildOverlay() {
    if (overlay) return;
    if (!getGC()) return;

    overlay = document.createElement('div');
    overlay.id = '__thimble_overlay__';
    overlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:2147483647;overflow:hidden';
    document.documentElement.appendChild(overlay);

    // ── Colour labels (track thimble identity during shuffle) ──────────────
    COLORS.forEach((c) => {
      const wrap = document.createElement('div');
      wrap.style.cssText = 'position:fixed;pointer-events:none;transition:left 0.06s linear,top 0.06s linear;display:flex;align-items:center';

      const badge = document.createElement('div');
      badge.style.cssText = [
        `background:${c.bg}`,`border:2px solid ${c.border}`,'color:#fff',
        "font-family:'Arial Black',Arial,sans-serif",'font-size:12px',
        'font-weight:900','letter-spacing:1px','padding:4px 12px',
        'border-radius:20px',`box-shadow:0 0 8px ${c.glow},0 2px 6px rgba(0,0,0,0.6)`,
        'white-space:nowrap','text-shadow:0 1px 3px rgba(0,0,0,0.7)','user-select:none',
      ].join(';');
      badge.textContent = c.name;

      wrap.appendChild(badge);
      overlay.appendChild(wrap);
      labelEls.push(wrap);
      badgeEls.push(badge);
    });

    // ── TAP arrows (one per slot, shown only when result known) ───────────
    for (let i = 0; i < 3; i++) {
      const arrow = document.createElement('div');
      arrow.style.cssText = [
        'position:fixed','pointer-events:none','display:none',
        'flex-direction:column','align-items:center','gap:2px',
        'transition:left 0.1s ease,top 0.1s ease',
      ].join(';');

      // Pulsing circle
      const circle = document.createElement('div');
      circle.style.cssText = [
        'width:48px','height:48px','border-radius:50%',
        'background:rgba(255,210,0,0.95)','border:3px solid #fff',
        'box-shadow:0 0 0 4px rgba(255,210,0,0.5),0 0 24px 8px rgba(255,165,0,0.7)',
        'display:flex','align-items:center','justify-content:center',
        'animation:__tbPulse 0.7s ease-in-out infinite alternate',
        'font-size:22px','user-select:none',
      ].join(';');
      circle.textContent = '👆';

      // Label below
      const lbl = document.createElement('div');
      lbl.style.cssText = [
        'background:rgba(255,210,0,0.95)','color:#000','border:2px solid #fff',
        "font-family:'Arial Black',Arial,sans-serif",'font-size:12px',
        'font-weight:900','padding:3px 10px','border-radius:14px',
        'box-shadow:0 2px 8px rgba(0,0,0,0.5)','white-space:nowrap','user-select:none',
      ].join(';');
      lbl.textContent = 'TAP!';

      arrow.appendChild(circle);
      arrow.appendChild(lbl);
      overlay.appendChild(arrow);
      arrowEls.push(arrow);
    }

    // Inject keyframe animation
    const style = document.createElement('style');
    style.textContent = '@keyframes __tbPulse{from{transform:scale(1) translateY(0)}to{transform:scale(1.15) translateY(-4px)}}';
    document.documentElement.appendChild(style);
  }

  // ── Place colour label ─────────────────────────────────────────────────────
  function placeLabel(ci, sx, sy) {
    const el = labelEls[ci];
    if (el) { el.style.left=(sx-38)+'px'; el.style.top=sy+'px'; }
  }

  // ── Place / hide TAP arrow ─────────────────────────────────────────────────
  function showArrow(slotIdx, screenX, screenY) {
    const el = arrowEls[slotIdx];
    if (!el) return;
    el.style.display    = 'flex';
    el.style.left       = (screenX - 24) + 'px';
    el.style.top        = (screenY - 68) + 'px'; // above the colour label
  }

  function hideArrows() {
    arrowEls.forEach(el => { el.style.display = 'none'; });
  }

  // ── Reveal: show TAP indicators on winning slots ───────────────────────────
  //
  //  situation[0] = left barrel  → W or L
  //  situation[1] = mid  barrel  → W or L
  //  situation[2] = right barrel → W or L
  //
  //  lastPx (sorted left→right) gives screen X of each slot.

  function doReveal() {
    if (!situation || !lastPx || lastPx.length < 3) return;
    const canvas = getGC();
    if (!canvas) return;
    const rect   = canvas.getBoundingClientRect();
    const labelY = rect.top + rect.height * 0.57;

    hideArrows();

    // Sort detected peaks left→right to get slot 0,1,2
    const slots = lastPx
      .map((x,i)=>({x,id:lastIds?lastIds[i]:-1}))
      .sort((a,b)=>a.x-b.x);

    slots.forEach((blob, slotIdx) => {
      if (situation[slotIdx] !== 'W') return;
      const screenX = rect.left + (blob.x / lastAW) * rect.width;
      showArrow(slotIdx, screenX, labelY);
    });

    revealShown = true;

    // Auto-hide after 8 s (next round)
    if (revealTimer) clearTimeout(revealTimer);
    revealTimer = setTimeout(resetRound, 8000);
  }

  // ── Reset for new round ────────────────────────────────────────────────────
  function resetRound() {
    hideArrows();
    situation     = null;
    ballCount     = 0;
    shuffleActive = false;
    revealShown   = false;
    stillFrames   = 0;
    lastPx        = null;
    lastIds       = null;
    colourMap.clear();
    nextColour    = 0;
  }

  // ── Parse Evoplay API response ─────────────────────────────────────────────
  //  { spin: { situation:"W2,L1,W1", choice:1, ... }, balance:{...} }
  //
  //  situation "W2,L1,W1":
  //    split by comma → ["W2","L1","W1"]
  //    first char of each token → ['W','L','W']
  //    index 0 = left slot, 1 = middle, 2 = right
  //
  //  # of W's = 1 → one-ball mode
  //  # of W's = 2 → two-ball mode

  function onApiResponse(data) {
    if (!data || typeof data !== 'object') return;
    const sitVals = findDeep(data, ['situation']);
    for (const val of sitVals) {
      if (typeof val !== 'string' || !val.includes(',')) continue;
      const parts = val.split(',').map(tok => tok.trim()[0].toUpperCase());
      if (parts.length === 3 && parts.every(p => p==='W'||p==='L')) {
        // New round starting — reset previous state
        hideArrows();
        revealShown   = false;
        revealTimer && clearTimeout(revealTimer);

        situation     = parts;
        ballCount     = parts.filter(p=>p==='W').length;
        shuffleActive = true;   // waiting for shuffle to end
        stillFrames   = 0;

        // Reset colour assignments for the new round
        colourMap.clear();
        nextColour = 0;
        return;
      }
    }
  }

  function findDeep(obj, keys, depth=0) {
    if (depth>10||!obj||typeof obj!=='object') return [];
    const out=[];
    for (const k of Object.keys(obj)) {
      if (keys.includes(k.toLowerCase())) out.push(obj[k]);
      out.push(...findDeep(obj[k],keys,depth+1));
    }
    return out;
  }

  // ── Handle position frames ─────────────────────────────────────────────────
  let blankFrames = 0;

  function onPos(ev) {
    if (!overlay) return;
    const { px, ids, avgSpeed, aw, cw, ch } = ev;

    if (!px || px.length < 3) {
      blankFrames++;
      if (blankFrames > 25) resetRound();
      return;
    }
    blankFrames = 0;

    lastPx  = px;
    lastIds = ids;
    lastAW  = aw;
    lastCW  = cw;
    lastCH  = ch;

    const canvas = getGC();
    if (!canvas) return;
    const rect   = canvas.getBoundingClientRect();
    const labelY = rect.top + rect.height * 0.57;

    // Move colour labels
    for (let i = 0; i < 3; i++) {
      const bid = ids[i];
      if (bid == null || bid < 0) continue;
      if (!colourMap.has(bid)) { colourMap.set(bid, nextColour%3); nextColour++; }
      const ci = colourMap.get(bid);
      const sx = rect.left + (px[i]/aw) * rect.width;
      placeLabel(ci, sx, labelY);
    }

    // ── Shuffle-end detection ─────────────────────────────────────────────
    // Once we have a situation AND the shuffle was active AND movement has stopped:
    if (shuffleActive && situation && !revealShown) {
      if (avgSpeed < STILL_SPEED) {
        stillFrames++;
        if (stillFrames >= STILL_NEEDED) {
          // Shuffle has stopped — show TAP indicators
          doReveal();
          shuffleActive = false;
        }
      } else {
        stillFrames = 0; // still moving — reset counter
      }
    }

    // Keep TAP arrows aligned to detected positions even after reveal
    if (revealShown && situation) {
      const slots = px.map((x,i)=>({x,id:ids[i]})).sort((a,b)=>a.x-b.x);
      slots.forEach((blob,slotIdx)=>{
        if (situation[slotIdx] !== 'W') return;
        const sx = rect.left+(blob.x/aw)*rect.width;
        showArrow(slotIdx, sx, labelY);
      });
    }
  }

  // ── Message router ─────────────────────────────────────────────────────────
  window.addEventListener('message', function(ev) {
    if (!ev.data || !ev.data.__tb) return;
    const d = ev.data;
    if (d.t === 'ready') { if (!overlay) buildOverlay(); gameReady = true; }
    if (d.t === 'pos' && gameReady) onPos(d);
    if (d.t === 'api') onApiResponse(d.d);
  });

  // ── Boot ───────────────────────────────────────────────────────────────────
  function tryBoot() {
    const c = getGC();
    if (c && c.width > 150) { setTimeout(()=>{ if(!overlay)buildOverlay(); }, 1500); }
    else setTimeout(tryBoot, 600);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', tryBoot);
  else tryBoot();

})();

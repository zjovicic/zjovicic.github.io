/*
 * Through the Earth — UI, rendering and interaction.
 * Physics lives in physics.js (window.EarthPhysics).
 */
(function () {
  'use strict';

  const P = window.EarthPhysics;
  const KM = 1000;
  const R = P.R;
  const TAU = Math.PI * 2;
  const DEG = Math.PI / 180;
  const CM_PX = 96 / 2.54;               // CSS pixels per CSS centimetre
  const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  const $ = (id) => document.getElementById(id);

  // Simulated seconds per real second
  const RATES = [1, 2, 5, 10, 20, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200, 10800,
    21600, 43200, 86400, 172800, 345600, 604800, 1209600, 2592000];

  const VIEW_MIN = 250 * KM;              // smallest view radius (zoomed in)
  const VIEW_MAX = 2e7 * KM;              // largest view radius (zoomed out)
  const VIEW_FRACTION = 0.42;             // view radius maps to this share of min(width, height)

  const REF_RINGS = [
    { r: 42164 * KM, name: 'Geostationary orbit' },
    { r: 384400 * KM, name: "Moon's distance" },
  ];

  // Layer fill colours (translucent: Earth is "see-through")
  for (const L of P.layers) {
    const [r, g, b] = L.rgb;
    L.fill = `rgba(${r},${g},${b},0.58)`;
    L.solid = `rgb(${r},${g},${b})`;
    L.band = `rgba(${r},${g},${b},0.2)`;
  }

  // Peak gravity (for the bar and the chart note)
  const G_PEAK = (() => {
    let best = { g: 0, r: 0 };
    for (let r = 1000; r <= R; r += 1000) {
      const g = P.gravityAt(r);
      if (g > best.g) best = { g, r };
    }
    return best;
  })();

  // ------------------------------------------------------------------
  // DOM
  // ------------------------------------------------------------------
  const app = $('app');
  const stage = $('stage');
  const canvas = $('sim');
  const ctx = canvas.getContext('2d');
  const hud = $('hud');
  const el = {
    clock: $('clock'), dist: $('roDist'), where: $('roWhere'), speed: $('roSpeed'),
    grav: $('roGrav'), gravBar: $('roGravBar'), mass: $('roMass'),
    rateBox: $('rateBox'), rateLabel: $('rateLabel'), rateSub: $('rateSub'),
    scaleBar: $('scaleBar'), scaleLen: $('scaleLen'), scaleCm: $('scaleCm'),
    play: $('btnPlay'), place: $('btnPlace'), placeHint: $('placeHint'),
    toast: $('toast'), toastText: $('toastText'),
    panelToggle: $('panelToggle'),
    fDist: $('fDist'), fAngle: $('fAngle'), fSpeed: $('fSpeed'), fHeading: $('fHeading'),
    fDistHint: $('fDistHint'), fSpeedHint: $('fSpeedHint'),
    chart: $('chart'), chartNote: $('chartNote'),
  };

  // ------------------------------------------------------------------
  // Persistent per-viewer options (best effort)
  // ------------------------------------------------------------------
  function loadJSON(key) {
    try { return JSON.parse(localStorage.getItem(key)) || null; } catch (e) { return null; }
  }
  function saveJSON(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* ignore */ }
  }
  const DEFAULT_OPTS = {
    trail: true, vel: true, grav: true, labels: true, refs: true,
    predict: true, autoZoom: true, autoRate: true,
  };
  const opts = Object.assign({}, DEFAULT_OPTS, loadJSON('tte.opts') || {});

  // ------------------------------------------------------------------
  // Simulation state
  // ------------------------------------------------------------------
  let body = null;
  let launchState = null;
  let simTime = 0;
  let running = true;
  let rateIdx = RATES.indexOf(60);
  let maxRSinceLaunch = 0;
  let speedRatio = 1;        // achieved / requested time rate (smoothed)
  let activePreset = null;
  let formPreview = null;    // { state, path } while the form has unsaved edits

  const view = { w: 0, h: 0, dpr: 1, mpp: 1, target: 1 };
  let lastUserZoom = -1e9;
  let wasVisible = true;

  // Trail: ring buffer of world positions
  const TRAIL_MAX = 60000;
  const trailX = new Float64Array(TRAIL_MAX);
  const trailY = new Float64Array(TRAIL_MAX);
  let trailStart = 0;
  let trailLen = 0;
  let lastTX = 0;
  let lastTY = 0;

  function pushTrail(x, y) {
    const i = (trailStart + trailLen) % TRAIL_MAX;
    trailX[i] = x;
    trailY[i] = y;
    if (trailLen < TRAIL_MAX) trailLen++;
    else trailStart = (trailStart + 1) % TRAIL_MAX;
    lastTX = x;
    lastTY = y;
  }
  function clearTrail() {
    trailStart = 0;
    trailLen = 0;
    if (body) {
      pushTrail(body.x, body.y);
      maxRSinceLaunch = Math.hypot(body.x, body.y);
    }
  }
  function recordTrail(b) {
    const dx = b.x - lastTX;
    const dy = b.y - lastTY;
    const r = Math.sqrt(b.x * b.x + b.y * b.y);
    const seg = Math.max(0.006 * r, 3 * KM);
    if (dx * dx + dy * dy > seg * seg) pushTrail(b.x, b.y);
  }

  /** Integrate forward by simDt seconds, but stop at the wall-clock deadline. */
  function advance(simDt, deadline) {
    let remaining = simDt;
    let n = 0;
    while (remaining > 0) {
      let dt = P.stepSize(body);
      if (dt > remaining) dt = remaining;
      P.step(body, dt);
      remaining -= dt;
      simTime += dt;
      recordTrail(body);
      if ((++n & 127) === 0 && performance.now() > deadline) break;
    }
    const r = Math.hypot(body.x, body.y);
    if (r > maxRSinceLaunch) maxRSinceLaunch = r;
    return simDt - Math.max(0, remaining);
  }

  /** Short forward integration used to preview a path while aiming. */
  function predictPath(s) {
    const b = P.createBody(s.x, s.y, s.vx, s.vy);
    const pts = [s.x, s.y];
    let lx = s.x;
    let ly = s.y;
    const rLimit = Math.max(Math.hypot(s.x, s.y), R) * 60;
    let lastAng = Math.atan2(s.y, s.x);
    let swept = 0;
    for (let i = 0; i < 5000; i++) {
      P.step(b, P.stepSize(b, 0.012));
      const r = Math.hypot(b.x, b.y);
      const seg = Math.max(0.01 * r, 5 * KM);
      const dx = b.x - lx;
      const dy = b.y - ly;
      if (dx * dx + dy * dy > seg * seg) {
        pts.push(b.x, b.y);
        lx = b.x;
        ly = b.y;
      }
      const ang = Math.atan2(b.y, b.x);
      let d = ang - lastAng;
      if (d > Math.PI) d -= TAU;
      else if (d < -Math.PI) d += TAU;
      swept += Math.abs(d);
      lastAng = ang;
      if (swept > TAU * 1.02 || r > rLimit) break;
    }
    pts.push(b.x, b.y);
    return pts;
  }

  // ------------------------------------------------------------------
  // State helpers
  // ------------------------------------------------------------------
  function normDeg(d) {
    const x = ((d % 360) + 360) % 360;
    return x > 359.9995 ? 0 : x;
  }
  function polarToState(r, angDeg, speed, headingDeg) {
    const a = angDeg * DEG;
    const d = a + headingDeg * DEG;
    return { x: r * Math.cos(a), y: r * Math.sin(a), vx: speed * Math.cos(d), vy: speed * Math.sin(d) };
  }
  function stateToPolar(s) {
    const r = Math.hypot(s.x, s.y);
    const ang = r > 0 ? Math.atan2(s.y, s.x) / DEG : 0;
    const speed = Math.hypot(s.vx, s.vy);
    const heading = speed > 0 ? Math.atan2(s.vy, s.vx) / DEG - ang : 0;
    return { r, ang: normDeg(ang), speed, heading: normDeg(heading) };
  }
  const round = (x, n) => +(+x).toFixed(n);

  // ------------------------------------------------------------------
  // Formatting
  // ------------------------------------------------------------------
  const nf0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
  const pad2 = (n) => String(n).padStart(2, '0');

  function formatDuration(t) {
    const s = Math.floor(t);
    const m = Math.floor((s % 3600) / 60);
    const h = Math.floor((s % 86400) / 3600);
    const sec = s % 60;
    if (s < 60) return `${s} s`;
    if (s < 3600) return `${m} min ${pad2(sec)} s`;
    if (s < 86400) return `${h} h ${pad2(m)} min ${pad2(sec)} s`;
    const YEAR = 31557600;
    if (s < YEAR) return `${Math.floor(s / 86400)} d ${pad2(h)} h ${pad2(m)} min`;
    const y = Math.floor(s / YEAR);
    const d = Math.floor((s - y * YEAR) / 86400);
    return `${y} y ${d} d ${pad2(h)} h`;
  }
  function formatKm(m) {
    const km = m / KM;
    if (km >= 1e6) return `${(km / 1e6).toFixed(km >= 1e7 ? 1 : 2)} million km`;
    if (km >= 100) return `${nf0.format(km)} km`;
    if (km >= 10) return `${km.toFixed(1)} km`;
    return `${km.toFixed(2)} km`;
  }
  function formatSpeed(v) {
    if (v < 100) return `${v.toFixed(1)} m/s`;
    if (v < 100000) return `${(v / KM).toFixed(2)} km/s`;
    return `${nf0.format(v / KM)} km/s`;
  }
  function formatAccel(g) {
    if (g >= 0.095) return `${g.toFixed(2)} m/s²`;
    if (g <= 0) return '0 m/s²';
    if (g < 1e-6) return '≈ 0 m/s²';
    return `${g.toPrecision(2)} m/s²`;
  }
  function formatSig(x) {
    if (x >= 1e6) return `${(x / 1e6).toPrecision(3)} million`;
    if (x >= 100) return nf0.format(Number(x.toPrecision(3)));
    return String(Number(x.toPrecision(3)));
  }
  function formatRate(s) {
    const unit = (n, one, many) => `${nf0.format(n)} ${n === 1 ? one : many}`;
    if (s < 60) return `1 s = ${unit(s, 's', 's')}`;
    if (s < 3600) return `1 s = ${unit(s / 60, 'min', 'min')}`;
    if (s < 86400) return `1 s = ${unit(s / 3600, 'h', 'h')}`;
    if (s < 604800) return `1 s = ${unit(s / 86400, 'day', 'days')}`;
    if (s < 2592000) return `1 s = ${unit(s / 604800, 'week', 'weeks')}`;
    return `1 s = ${unit(s / 86400, 'day', 'days')}`;
  }
  function regionText(r) {
    const i = P.layerIndex(r);
    if (Math.abs(r - R) < 0.5 * KM) return 'At the surface';
    if (i < 0) return `Space · ${formatKm(r - R)} up`;
    return `${P.layers[i].name} · ${formatKm(R - r)} deep`;
  }
  function headingWord(h) {
    const near = (a) => Math.abs(((h - a + 540) % 360) - 180) < 0.5;
    if (near(0)) return 'straight out';
    if (near(90)) return 'sideways ↺';
    if (near(180)) return 'straight in';
    if (near(270)) return 'sideways ↻';
    return '';
  }

  // ------------------------------------------------------------------
  // View / zoom
  // ------------------------------------------------------------------
  const minDim = () => Math.max(1, Math.min(view.w, view.h));
  const vrToMpp = (vr) => vr / (VIEW_FRACTION * minDim());
  const mppToVr = (m) => m * VIEW_FRACTION * minDim();
  function clampMpp(m) {
    return Math.min(vrToMpp(VIEW_MAX), Math.max(vrToMpp(VIEW_MIN), m));
  }
  function setViewRadius(vr, instant) {
    view.target = clampMpp(vrToMpp(vr));
    if (instant) view.mpp = view.target;
  }
  function zoomBy(f) {
    view.target = clampMpp(view.target * f);
    lastUserZoom = performance.now();
  }
  function updateZoom(dt) {
    if (view.mpp === view.target) return;
    const lm = Math.log(view.mpp);
    const lt = Math.log(view.target);
    const nl = lm + (lt - lm) * (1 - Math.exp(-dt * 10));
    view.mpp = Math.abs(nl - lt) < 1e-3 ? view.target : Math.exp(nl);
  }
  function visibleAt(x, y, mpp, margin) {
    return Math.abs(x / mpp) < view.w / 2 - margin && Math.abs(y / mpp) < view.h / 2 - margin;
  }
  function autoZoomCheck(now) {
    if (!body || view.w < 80 || view.h < 80) return;
    const vis = visibleAt(body.x, body.y, view.target, 24);
    const userBusy = now - lastUserZoom < 1500 || pinch || placing;
    if (opts.autoZoom && running && wasVisible && !vis && !userBusy) {
      const r = Math.hypot(body.x, body.y);
      setViewRadius(Math.max(mppToVr(view.target) * 1.6, r * 1.35));
    }
    wasVisible = visibleAt(body.x, body.y, view.target, 24);
  }
  function fitView() {
    const r = body ? Math.max(maxRSinceLaunch, Math.hypot(body.x, body.y)) : 0;
    const fitAll = clampMpp(vrToMpp(Math.max(R * 1.15, r * 1.12)));
    const fitEarth = clampMpp(vrToMpp(R * 1.15));
    // pressing Fit again toggles between "whole path" and "just Earth"
    const same = Math.abs(Math.log(view.target / fitAll)) < 0.05;
    view.target = same ? fitEarth : fitAll;
    lastUserZoom = performance.now();
  }
  const pxPerKmS = () => Math.min(22, Math.max(7, minDim() / 45));   // velocity arrows
  const pxPerG = () => Math.min(64, Math.max(30, minDim() / 13)) / 10; // gravity arrows, per m/s²

  // ------------------------------------------------------------------
  // Launch / run control
  // ------------------------------------------------------------------
  function restart() {
    if (!launchState) return;
    const s = launchState;
    body = P.createBody(s.x, s.y, s.vx, s.vy);
    simTime = 0;
    speedRatio = 1;
    clearTrail();
    wasVisible = true;
  }
  function launch(s, o) {
    o = o || {};
    launchState = { x: s.x, y: s.y, vx: s.vx, vy: s.vy };
    restart();
    if (o.rateIdx != null && o.rateIdx >= 0) rateIdx = o.rateIdx;
    else if (o.autoRate) rateIdx = suggestRateIdx(s);
    if (o.viewRadius) setViewRadius(o.viewRadius);
    else if (!visibleAt(s.x, s.y, view.target, 30)) setViewRadius(Math.hypot(s.x, s.y) * 1.3);
    formPreview = null;
    setRunning(true);
    updateRateLabel();
    updateHud();
  }
  /** Pick a playback rate so one orbit / oscillation takes roughly a minute or less. */
  function suggestRateIdx(s) {
    const r = Math.hypot(s.x, s.y);
    const v = Math.hypot(s.vx, s.vy);
    const E = 0.5 * v * v + P.potentialAt(r);
    let T;
    if (E < 0) {
      const a = -P.GM / (2 * E);
      T = Math.max(3000, TAU * Math.sqrt((a * a * a) / P.GM));
    } else {
      T = (5 * Math.max(r, R)) / Math.max(v, 100);
    }
    const want = T / 50;
    let best = 0;
    for (let i = 0; i < RATES.length; i++) {
      if (Math.abs(Math.log(RATES[i] / want)) < Math.abs(Math.log(RATES[best] / want))) best = i;
    }
    return best;
  }
  function setRunning(on) {
    running = on;
    el.play.classList.toggle('paused', !on);
    el.play.setAttribute('aria-label', on ? 'Pause' : 'Play');
    updateRateLabel();
  }
  function togglePlay() {
    if (placing) return;
    setRunning(!running);
  }
  function faster() {
    rateIdx = Math.min(RATES.length - 1, rateIdx + 1);
    speedRatio = 1;
    updateRateLabel();
  }
  function slower() {
    rateIdx = Math.max(0, rateIdx - 1);
    speedRatio = 1;
    updateRateLabel();
  }
  function updateRateLabel() {
    const s = RATES[rateIdx];
    el.rateLabel.textContent = formatRate(s);
    const limited = running && speedRatio < 0.85;
    el.rateBox.classList.toggle('limited', limited);
    if (!running) el.rateSub.textContent = 'paused';
    else if (limited) el.rateSub.textContent = `CPU limit ≈ ${nf0.format(s * speedRatio)}×`;
    else el.rateSub.textContent = s === 1 ? 'real time' : `${nf0.format(s)}× faster`;
  }

  // ------------------------------------------------------------------
  // Placement mode (tap + drag to launch)
  // ------------------------------------------------------------------
  let placing = null;
  function enterPlaceMode() {
    if (placing) return;
    placing = { phase: 'await', hover: null };
    formPreview = null;
    stage.classList.add('placing');
    el.place.classList.add('active');
    el.placeHint.hidden = false;
    hideToast();
    if (isCompact()) closePanel();
  }
  function exitPlaceMode() {
    placing = null;
    stage.classList.remove('placing');
    el.place.classList.remove('active');
    el.placeHint.hidden = true;
  }
  function updateAim(p, noSnap) {
    const pl = placing;
    const ox = view.w / 2 + pl.x / view.mpp;
    const oy = view.h / 2 - pl.y / view.mpp;
    const dx = p.x - ox;
    const dy = oy - p.y; // y up
    const len = Math.hypot(dx, dy);
    const r = Math.hypot(pl.x, pl.y);
    const ppk = pxPerKmS();
    const vc = P.circularSpeed(r) / KM;
    const ve = P.escapeSpeed(r) / KM;
    let speed = len / ppk;
    let snap = '';
    if (len < 6) {
      speed = 0;
      snap = 'rest';
    } else if (!noSnap) {
      if (Math.abs(len - vc * ppk) < 7 && vc > 0.05) { speed = vc; snap = 'circular'; }
      else if (Math.abs(len - ve * ppk) < 7) { speed = ve; snap = 'escape'; }
    }
    const posAng = r > 0 ? Math.atan2(pl.y, pl.x) : 0;
    let heading = 0;
    if (speed > 0) {
      heading = normDeg((Math.atan2(dy, dx) - posAng) / DEG);
      if (!noSnap && r > 0) {
        const nearest = Math.round(heading / 90) * 90;
        if (Math.abs(heading - nearest) < 4) heading = normDeg(nearest);
      }
    }
    const a = posAng + heading * DEG;
    pl.vx = speed * KM * Math.cos(a);
    pl.vy = speed * KM * Math.sin(a);
    pl.speed = speed;
    pl.heading = heading;
    pl.snap = snap;
    pl.path = opts.predict ? predictPath(pl) : null;
  }
  function finishPlacement() {
    const s = { x: placing.x, y: placing.y, vx: placing.vx, vy: placing.vy };
    exitPlaceMode();
    activePreset = null;
    updatePresetButtons();
    setForm(s);
    launch(s, { autoRate: opts.autoRate });
  }

  // ------------------------------------------------------------------
  // Pointer input: placement, pinch zoom, wheel zoom
  // ------------------------------------------------------------------
  const pointers = new Map();
  let pinch = null;

  function localPoint(e) {
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }
  function pinchDistance() {
    const [a, b] = [...pointers.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  canvas.addEventListener('pointerdown', (e) => {
    const p = localPoint(e);
    pointers.set(e.pointerId, p);
    try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    if (pointers.size === 2) {
      pinch = { d0: Math.max(10, pinchDistance()), mpp0: view.target };
      if (placing && placing.phase === 'drag') {
        placing.phase = 'await';
        placing.pointerId = null;
        placing.path = null;
      }
      return;
    }
    if (pointers.size > 2) return;
    if (placing && (e.pointerType !== 'mouse' || e.button === 0)) {
      placing.phase = 'drag';
      placing.pointerId = e.pointerId;
      placing.hover = null;
      placing.x = (p.x - view.w / 2) * view.mpp;
      placing.y = (view.h / 2 - p.y) * view.mpp;
      updateAim(p, e.shiftKey);
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    const p = localPoint(e);
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, p);
    if (pinch && pointers.size >= 2) {
      const d = pinchDistance();
      if (d > 10) {
        view.target = clampMpp((pinch.mpp0 * pinch.d0) / d);
        view.mpp = view.target;
        lastUserZoom = performance.now();
      }
      return;
    }
    if (!placing) return;
    if (placing.phase === 'drag' && e.pointerId === placing.pointerId) updateAim(p, e.shiftKey);
    else if (placing.phase === 'await' && e.pointerType === 'mouse') placing.hover = p;
  });
  function pointerEnd(e) {
    pointers.delete(e.pointerId);
    if (pinch) {
      if (pointers.size < 2) pinch = null;
      return;
    }
    if (placing && placing.phase === 'drag' && e.pointerId === placing.pointerId) {
      if (e.type === 'pointercancel') {
        placing.phase = 'await';
        placing.path = null;
        return;
      }
      finishPlacement();
    }
  }
  canvas.addEventListener('pointerup', pointerEnd);
  canvas.addEventListener('pointercancel', pointerEnd);
  canvas.addEventListener('pointerleave', (e) => {
    if (placing && placing.phase === 'await' && e.pointerType === 'mouse') placing.hover = null;
  });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    let dy = e.deltaY;
    if (e.deltaMode === 1) dy *= 16;
    else if (e.deltaMode === 2) dy *= 400;
    dy = Math.max(-250, Math.min(250, dy));
    zoomBy(Math.exp(dy * 0.0016));
  }, { passive: false });
  // stop Safari's page-level pinch gestures from fighting ours
  ['gesturestart', 'gesturechange'].forEach((t) => stage.addEventListener(t, (e) => e.preventDefault()));

  // ------------------------------------------------------------------
  // Rendering
  // ------------------------------------------------------------------
  let starCanvas = null;
  function makeStars() {
    const { w, h, dpr } = view;
    starCanvas = document.createElement('canvas');
    starCanvas.width = Math.max(1, Math.round(w * dpr));
    starCanvas.height = Math.max(1, Math.round(h * dpr));
    const c = starCanvas.getContext('2d');
    let seed = 1234567;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const n = Math.round((w * h) / 2400);
    for (let i = 0; i < n; i++) {
      const x = rnd() * starCanvas.width;
      const y = rnd() * starCanvas.height;
      const big = rnd() > 0.93;
      const a = 0.18 + rnd() * (big ? 0.7 : 0.45);
      const tint = rnd();
      c.fillStyle = tint < 0.15 ? `rgba(255,220,190,${a})` : tint < 0.3 ? `rgba(190,210,255,${a})` : `rgba(235,240,255,${a})`;
      const s = (big ? 1.6 : 0.9) * dpr;
      c.fillRect(x, y, s, s);
    }
  }

  function roundRectPath(x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
  function drawTag(x, y, lines) {
    ctx.font = `600 12px ${FONT}`;
    const padX = 8;
    const lh = 16;
    let wMax = 0;
    for (const l of lines) wMax = Math.max(wMax, ctx.measureText(l.text).width);
    const bw = wMax + padX * 2;
    const bh = lines.length * lh + 8;
    const bx = Math.min(Math.max(6, x), view.w - bw - 6);
    const by = Math.min(Math.max(6, y), view.h - bh - 6);
    ctx.fillStyle = 'rgba(7, 11, 21, 0.88)';
    ctx.strokeStyle = 'rgba(150, 175, 240, 0.25)';
    ctx.lineWidth = 1;
    roundRectPath(bx, by, bw, bh, 7);
    ctx.fill();
    ctx.stroke();
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    lines.forEach((l, i) => {
      ctx.font = `${l.weight || 600} 12px ${FONT}`;
      ctx.fillStyle = l.color || '#e7ecfb';
      ctx.fillText(l.text, bx + padX, by + 4 + lh * i + lh / 2);
    });
  }
  function arrow(x0, y0, x1, y1, color, width) {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    if (len < 2) return;
    const ux = dx / len;
    const uy = dy / len;
    const head = Math.min(10, len * 0.45);
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = width;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1 - ux * head * 0.7, y1 - uy * head * 0.7);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x1 - ux * head - uy * head * 0.5, y1 - uy * head + ux * head * 0.5);
    ctx.lineTo(x1 - ux * head + uy * head * 0.5, y1 - uy * head - ux * head * 0.5);
    ctx.closePath();
    ctx.fill();
  }
  function dashedCircle(cx, cy, r, color, dash) {
    ctx.save();
    ctx.setLineDash(dash || [5, 5]);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, TAU);
    ctx.stroke();
    ctx.restore();
  }

  function drawRefRings(cx, cy, mpp) {
    const diag = Math.hypot(view.w, view.h) / 2;
    ctx.font = `500 11px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    for (const ring of REF_RINGS) {
      const px = ring.r / mpp;
      if (px < 36 || px > diag * 3) continue;
      dashedCircle(cx, cy, px, 'rgba(190, 205, 255, 0.2)', [4, 6]);
      const ly = cy - px - 5;
      if (ly > 14) {
        ctx.fillStyle = 'rgba(190, 205, 255, 0.55)';
        ctx.fillText(ring.name, cx, ly);
      }
    }
  }

  function drawEarth(cx, cy, mpp) {
    const Ls = P.layers;
    const Rpx = R / mpp;
    if (Rpx > 3) {
      const glowR = Rpx * 1.06 + 8;
      const g = ctx.createRadialGradient(cx, cy, Rpx, cx, cy, glowR);
      g.addColorStop(0, 'rgba(120, 170, 255, 0.28)');
      g.addColorStop(1, 'rgba(120, 170, 255, 0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(cx, cy, glowR, 0, TAU);
      ctx.fill();
    }
    // each layer is its own ring, so the translucent colours don't stack up toward the center
    const diag = Math.hypot(view.w, view.h) / 2 + 2;
    for (let i = Ls.length - 1; i >= 0; i--) {
      let rOut = Ls[i].rOut / mpp;
      const rIn = Ls[i].rIn / mpp;
      if (i === Ls.length - 1) rOut = Math.max(rOut, 1.6);
      else if (rOut < 0.5) continue;
      if (rIn > diag) continue; // ring lies entirely outside the screen
      ctx.fillStyle = Ls[i].fill;
      ctx.beginPath();
      ctx.arc(cx, cy, rOut, 0, TAU);
      if (rIn > 0.5) ctx.arc(cx, cy, rIn, 0, TAU, true);
      ctx.fill('evenodd');
    }
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(255, 240, 225, 0.3)';
    for (let i = 0; i < Ls.length - 1; i++) {
      const r = Ls[i].rOut / mpp;
      if (r < 4) continue;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, TAU);
      ctx.stroke();
    }
    if (Rpx >= 2) {
      ctx.strokeStyle = 'rgba(150, 195, 255, 0.9)';
      ctx.lineWidth = Rpx > 60 ? 1.5 : 1;
      ctx.beginPath();
      ctx.arc(cx, cy, Rpx + ctx.lineWidth / 2, 0, TAU);
      ctx.stroke();
    }
    if (Rpx < 4) {
      // Earth is a dot: circle it so it stays easy to find
      dashedCircle(cx, cy, 9, 'rgba(150, 195, 255, 0.6)', [2, 3]);
      ctx.font = `600 11px ${FONT}`;
      ctx.fillStyle = 'rgba(190, 215, 255, 0.8)';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText('Earth', cx, cy + 12);
    }
  }

  function drawLayerLabels(cx, cy, mpp) {
    const Rpx = R / mpp;
    if (Rpx < 70) return;
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
    ctx.shadowBlur = 4;
    const bottomLimit = view.h - 8;
    for (const L of P.layers) {
      const rin = L.rIn / mpp;
      const rout = L.rOut / mpp;
      const thick = rout - rin;
      if (thick < 15) continue;
      const mid = L.rIn === 0 ? rout * 0.55 : (rin + rout) / 2;
      const y = cy + mid;
      if (y > bottomLimit) continue;
      if (thick >= 34) {
        ctx.font = `650 12px ${FONT}`;
        ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
        ctx.fillText(L.name, cx, y - 7);
        ctx.font = `500 11px ${FONT}`;
        ctx.fillStyle = 'rgba(255, 245, 230, 0.75)';
        ctx.fillText(`${L.density.toFixed(1)} g/cm³`, cx, y + 8);
      } else {
        ctx.font = `650 11px ${FONT}`;
        ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
        // the inner core is a disc: only use a label that fits inside it
        const room = L.rIn === 0 ? rout * 1.7 : Infinity;
        const full = `${L.name} · ${L.density.toFixed(1)} g/cm³`;
        if (ctx.measureText(full).width <= room) ctx.fillText(full, cx, y);
        else if (ctx.measureText(L.name).width <= room) ctx.fillText(L.name, cx, y);
      }
    }
    const crust = P.layers[P.layers.length - 1];
    if ((crust.rOut - crust.rIn) / mpp < 15) {
      const y = cy + Rpx + 13;
      if (y < bottomLimit) {
        ctx.font = `600 11px ${FONT}`;
        ctx.fillStyle = 'rgba(200, 220, 180, 0.85)';
        ctx.fillText('Crust · 25 km · 2.5 g/cm³', cx, y);
      }
    }
    ctx.restore();
  }

  function drawTrail(cx, cy, mpp, dim) {
    if (!body || trailLen < 1) return;
    const N = trailLen;
    const chunks = Math.min(24, Math.max(1, Math.ceil(N / 40)));
    const per = Math.ceil(N / chunks);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (let c = 0; c < chunks; c++) {
      const s = c * per;
      const e = Math.min(N - 1, (c + 1) * per);
      if (s > e) break;
      const a = (0.12 + 0.88 * ((c + 1) / chunks)) * (dim ? 0.4 : 1);
      ctx.beginPath();
      let k = (trailStart + s) % TRAIL_MAX;
      let px = cx + trailX[k] / mpp;
      let py = cy - trailY[k] / mpp;
      ctx.moveTo(px, py);
      for (let j = s + 1; j <= e; j++) {
        k = (trailStart + j) % TRAIL_MAX;
        const x = cx + trailX[k] / mpp;
        const y = cy - trailY[k] / mpp;
        const dx = x - px;
        const dy = y - py;
        if (dx * dx + dy * dy < 0.6 && j < e) continue;
        ctx.lineTo(x, y);
        px = x;
        py = y;
      }
      if (c === chunks - 1 || e === N - 1) ctx.lineTo(cx + body.x / mpp, cy - body.y / mpp);
      // dark halo keeps the path visible over the bright core colours
      ctx.lineWidth = 3.6;
      ctx.strokeStyle = `rgba(4, 6, 12, ${(a * 0.45).toFixed(3)})`;
      ctx.stroke();
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = `rgba(127, 227, 255, ${a.toFixed(3)})`;
      ctx.stroke();
    }
  }

  function drawPath(pts, cx, cy, mpp, color) {
    if (!pts || pts.length < 4) return;
    ctx.save();
    ctx.setLineDash([3, 5]);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(cx + pts[0] / mpp, cy - pts[1] / mpp);
    for (let i = 2; i < pts.length; i += 2) ctx.lineTo(cx + pts[i] / mpp, cy - pts[i + 1] / mpp);
    ctx.stroke();
    ctx.restore();
  }

  function drawAsteroid(x, y, alpha) {
    const g = ctx.createRadialGradient(x, y, 0, x, y, 13);
    g.addColorStop(0, `rgba(160, 235, 255, ${0.55 * alpha})`);
    g.addColorStop(1, 'rgba(160, 235, 255, 0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, 13, 0, TAU);
    ctx.fill();
    ctx.fillStyle = `rgba(255, 255, 255, ${alpha})`;
    ctx.strokeStyle = `rgba(127, 227, 255, ${alpha})`;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(x, y, 4.2, 0, TAU);
    ctx.fill();
    ctx.stroke();
  }

  function drawBody(cx, cy, mpp, dim) {
    const x = cx + body.x / mpp;
    const y = cy - body.y / mpp;
    const r = Math.hypot(body.x, body.y);
    if (!dim) {
      if (opts.grav && r > 0) {
        const len = P.gravityAt(r) * pxPerG();
        if (len >= 2) arrow(x, y, x - (body.x / r) * len, y + (body.y / r) * len, '#ffb24d', 2.2);
      }
      if (opts.vel) {
        const v = Math.hypot(body.vx, body.vy);
        const maxLen = minDim() * 0.45;
        const len = Math.min(maxLen, (v / KM) * pxPerKmS());
        if (len >= 2) arrow(x, y, x + (body.vx / v) * len, y - (body.vy / v) * len, '#6cf0a0', 2.2);
      }
    }
    drawAsteroid(x, y, dim ? 0.45 : 1);
  }

  function drawSpeedRings(ox, oy, r) {
    const ppk = pxPerKmS();
    const vc = P.circularSpeed(r) / KM;
    const ve = P.escapeSpeed(r) / KM;
    ctx.font = `600 11px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    if (vc * ppk > 8) {
      dashedCircle(ox, oy, vc * ppk, 'rgba(108, 240, 160, 0.7)', [4, 4]);
      ctx.fillStyle = 'rgba(108, 240, 160, 0.95)';
      ctx.fillText(`circular ${vc.toFixed(2)} km/s`, ox, oy - vc * ppk - 3);
    }
    dashedCircle(ox, oy, ve * ppk, 'rgba(255, 125, 125, 0.7)', [4, 4]);
    ctx.fillStyle = 'rgba(255, 140, 140, 0.95)';
    ctx.fillText(`escape ${ve.toFixed(2)} km/s`, ox, oy - ve * ppk - 3);
  }

  function drawPlacing(cx, cy, mpp) {
    const pl = placing;
    if (pl.phase === 'await') {
      if (!pl.hover) return;
      const wx = (pl.hover.x - cx) * mpp;
      const wy = (cy - pl.hover.y) * mpp;
      const r = Math.hypot(wx, wy);
      drawSpeedRings(pl.hover.x, pl.hover.y, r);
      drawAsteroid(pl.hover.x, pl.hover.y, 0.6);
      drawTag(pl.hover.x + 16, pl.hover.y + 14, [
        { text: `${formatKm(r)} from center` },
        { text: regionText(r), color: '#98a3c0', weight: 500 },
      ]);
      return;
    }
    const ox = cx + pl.x / mpp;
    const oy = cy - pl.y / mpp;
    const r = Math.hypot(pl.x, pl.y);
    drawSpeedRings(ox, oy, r);
    if (pl.path) drawPath(pl.path, cx, cy, mpp, 'rgba(127, 227, 255, 0.75)');
    const ppk = pxPerKmS();
    const tipX = ox + (pl.vx / KM) * ppk;
    const tipY = oy - (pl.vy / KM) * ppk;
    if (pl.speed > 0) arrow(ox, oy, tipX, tipY, '#6cf0a0', 2.5);
    drawAsteroid(ox, oy, 1);
    const snapTxt = pl.snap === 'circular' ? ' · circular orbit'
      : pl.snap === 'escape' ? ' · escape speed'
        : pl.snap === 'rest' ? ' · at rest' : '';
    const hw = pl.speed > 0 ? headingWord(pl.heading) : '';
    const lines = [{ text: `${pl.speed.toFixed(2)} km/s${snapTxt}`, color: pl.snap && pl.snap !== 'rest' ? '#6cf0a0' : '#e7ecfb' }];
    if (pl.speed > 0) lines.push({ text: `direction ${Math.round(pl.heading)}°${hw ? ' · ' + hw : ''}` });
    lines.push({ text: `${formatKm(r)} from center`, color: '#98a3c0', weight: 500 });
    lines.push({ text: regionText(r), color: '#98a3c0', weight: 500 });
    const tx = pl.speed > 0 ? tipX : ox;
    const ty = pl.speed > 0 ? tipY : oy;
    drawTag(tx + 16, ty + 14, lines);
  }

  function drawOffscreen(cx, cy, mpp) {
    const sx = body.x / mpp;
    const sy = -body.y / mpp;
    if (Math.abs(sx) < view.w / 2 - 4 && Math.abs(sy) < view.h / 2 - 4) return;
    const ang = Math.atan2(sy, sx);
    const m = 30;
    const hx = view.w / 2 - m;
    const hy = view.h / 2 - m;
    const c = Math.cos(ang);
    const s = Math.sin(ang);
    const t = Math.min(hx / Math.max(1e-9, Math.abs(c)), hy / Math.max(1e-9, Math.abs(s)));
    const px = cx + c * t;
    const py = cy + s * t;
    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(ang);
    ctx.fillStyle = 'rgba(127, 227, 255, 0.95)';
    ctx.beginPath();
    ctx.moveTo(12, 0);
    ctx.lineTo(-4, -8);
    ctx.lineTo(-4, 8);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    ctx.font = `600 11px ${FONT}`;
    ctx.fillStyle = 'rgba(200, 240, 255, 0.95)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.shadowColor = 'rgba(0,0,0,0.9)';
    ctx.shadowBlur = 4;
    ctx.fillText(formatKm(Math.hypot(body.x, body.y)), px - c * 34, py - s * 22);
    ctx.shadowBlur = 0;
  }

  function draw() {
    const { w, h, dpr, mpp } = view;
    if (!w || !h) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#04060c';
    ctx.fillRect(0, 0, w, h);
    if (starCanvas) ctx.drawImage(starCanvas, 0, 0, w, h);
    const cx = w / 2;
    const cy = h / 2;
    if (opts.refs) drawRefRings(cx, cy, mpp);
    drawEarth(cx, cy, mpp);
    if (opts.labels) drawLayerLabels(cx, cy, mpp);
    const dim = !!placing;
    if (opts.trail) drawTrail(cx, cy, mpp, dim);
    if (formPreview && !placing && panelOpen()) {
      drawPath(formPreview.path, cx, cy, mpp, 'rgba(255, 210, 120, 0.8)');
      drawAsteroid(cx + formPreview.state.x / mpp, cy - formPreview.state.y / mpp, 0.7);
    }
    if (body) drawBody(cx, cy, mpp, dim);
    if (placing) drawPlacing(cx, cy, mpp);
    else if (body) drawOffscreen(cx, cy, mpp);
  }

  // ------------------------------------------------------------------
  // HUD, scale bar
  // ------------------------------------------------------------------
  function updateHud() {
    el.clock.textContent = formatDuration(simTime);
    if (!body) return;
    const r = Math.hypot(body.x, body.y);
    const v = Math.hypot(body.vx, body.vy);
    const g = P.gravityAt(r);
    el.dist.textContent = `${formatKm(r)} from center`;
    el.where.textContent = regionText(r);
    el.speed.textContent = formatSpeed(v);
    el.grav.textContent = formatAccel(g);
    el.gravBar.style.width = `${Math.min(100, (g / G_PEAK.g) * 100).toFixed(1)}%`;
    const share = P.massWithin(r) / P.M;
    el.mass.textContent = share >= 0.9995 ? "all of Earth's mass"
      : share < 0.0001 ? 'almost none (< 0.01 %)'
        : `${(share * 100).toFixed(share < 0.1 ? 2 : 1)} % of Earth's mass`;
    updateRateLabel();
  }

  let lastScaleMpp = 0;
  function updateScale() {
    const mpp = view.mpp;
    if (mpp === lastScaleMpp) return;
    lastScaleMpp = mpp;
    const kmTarget = (110 * mpp) / KM;
    const pow = Math.pow(10, Math.floor(Math.log10(kmTarget)));
    let nice = pow;
    for (const m of [1, 2, 5, 10]) if (m * pow <= kmTarget * 1.3) nice = m * pow;
    el.scaleBar.style.width = `${((nice * KM) / mpp).toFixed(1)}px`;
    el.scaleLen.textContent = nice >= 1e6 ? `${formatSig(nice)} km` : `${nf0.format(nice)} km`;
    el.scaleCm.textContent = `1 cm ≈ ${formatSig((CM_PX * mpp) / KM)} km`;
  }

  // ------------------------------------------------------------------
  // Gravity chart
  // ------------------------------------------------------------------
  const CHART_XMAX = 16000 * KM;
  const CHART_YMAX = 12;
  function drawChart() {
    const c = el.chart;
    const rect = c.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const W0 = Math.round(rect.width * dpr);
    const H0 = Math.round(rect.height * dpr);
    if (c.width !== W0 || c.height !== H0) { c.width = W0; c.height = H0; }
    const g = c.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, rect.width, rect.height);
    const pad = { l: 30, r: 8, t: 14, b: 22 };
    const W = rect.width - pad.l - pad.r;
    const H = rect.height - pad.t - pad.b;
    const X = (r) => pad.l + (Math.min(r, CHART_XMAX) / CHART_XMAX) * W;
    const Y = (a) => pad.t + H - (a / CHART_YMAX) * H;

    // layer bands
    for (const L of P.layers) {
      g.fillStyle = L.band;
      g.fillRect(X(L.rIn), pad.t, X(L.rOut) - X(L.rIn), H);
    }
    // grid
    g.font = `10.5px ${FONT}`;
    g.fillStyle = '#6c7795';
    g.strokeStyle = 'rgba(150, 175, 240, 0.12)';
    g.lineWidth = 1;
    g.textAlign = 'right';
    g.textBaseline = 'middle';
    for (let a = 0; a <= CHART_YMAX; a += 2) {
      const y = Math.round(Y(a)) + 0.5;
      g.beginPath(); g.moveTo(pad.l, y); g.lineTo(pad.l + W, y); g.stroke();
      g.fillText(String(a), pad.l - 5, y);
    }
    g.textAlign = 'left';
    g.textBaseline = 'alphabetic';
    g.fillText('m/s²', 2, 10);
    g.textAlign = 'center';
    g.textBaseline = 'top';
    for (let km = 0; km < 16000; km += 4000) {
      g.fillText(nf0.format(km), X(km * KM), pad.t + H + 5);
    }
    g.textAlign = 'right';
    g.fillText('16,000 km', pad.l + W, pad.t + H + 5);
    // surface line
    g.save();
    g.setLineDash([3, 3]);
    g.strokeStyle = 'rgba(150, 195, 255, 0.55)';
    g.beginPath(); g.moveTo(X(R) + 0.5, pad.t); g.lineTo(X(R) + 0.5, pad.t + H); g.stroke();
    g.restore();
    g.fillStyle = 'rgba(150, 195, 255, 0.8)';
    g.textAlign = 'left';
    g.textBaseline = 'top';
    g.fillText('surface', X(R) + 4, pad.t + 1);

    // uniform-density comparison
    g.save();
    g.setLineDash([4, 4]);
    g.strokeStyle = 'rgba(220, 228, 255, 0.5)';
    g.lineWidth = 1.5;
    g.beginPath();
    for (let i = 0; i <= 300; i++) {
      const r = (i / 300) * CHART_XMAX;
      const y = Y(P.uniformGravityAt(Math.max(r, 1)));
      if (i === 0) g.moveTo(X(r), y); else g.lineTo(X(r), y);
    }
    g.stroke();
    g.restore();
    // layered model
    g.strokeStyle = '#ffb24d';
    g.lineWidth = 2.2;
    g.lineJoin = 'round';
    g.beginPath();
    for (let i = 0; i <= 600; i++) {
      const r = (i / 600) * CHART_XMAX;
      const y = Y(P.gravityAt(r));
      if (i === 0) g.moveTo(X(r), y); else g.lineTo(X(r), y);
    }
    g.stroke();

    // asteroid marker
    if (body) {
      const r = Math.hypot(body.x, body.y);
      const x = X(r);
      g.strokeStyle = 'rgba(127, 227, 255, 0.6)';
      g.lineWidth = 1;
      g.beginPath(); g.moveTo(x + 0.5, pad.t); g.lineTo(x + 0.5, pad.t + H); g.stroke();
      if (r <= CHART_XMAX) {
        g.fillStyle = '#7fe3ff';
        g.beginPath(); g.arc(x, Y(P.gravityAt(r)), 4.5, 0, TAU); g.fill();
        g.strokeStyle = '#04060c'; g.lineWidth = 1.5; g.stroke();
      } else {
        g.fillStyle = '#7fe3ff';
        g.textAlign = 'right';
        g.textBaseline = 'top';
        g.fillText(`asteroid at ${formatKm(r)} →`, pad.l + W - 2, pad.t + 16);
      }
    }
  }

  // ------------------------------------------------------------------
  // Panel, presets, form
  // ------------------------------------------------------------------
  const isCompact = () => window.innerWidth <= 760;
  const panelOpen = () => !app.classList.contains('panel-closed');
  function openPanel() {
    if (isCompact()) hideToast();
    app.classList.remove('panel-closed');
    el.panelToggle.setAttribute('aria-expanded', 'true');
    requestAnimationFrame(drawChart);
  }
  function closePanel() {
    app.classList.add('panel-closed');
    el.panelToggle.setAttribute('aria-expanded', 'false');
  }

  const PRESETS = [
    {
      id: 'fall', title: 'Drop through Earth', sub: 'Released at rest at the surface',
      state: () => polarToState(R, 90, 0, 0), rate: 60, view: 1.2 * R,
      text: 'Dropped at rest from the surface. Gravity weakens as it falls, because less and less mass lies below it. '
        + 'After 19 minutes it crosses the center at 9.8 km/s, its top speed, where gravity is exactly zero. '
        + 'It coasts to a stop at the opposite surface after 38 minutes and falls back, forever.',
    },
    {
      id: 'core', title: 'Orbit in the inner core', sub: 'A small loop near the center',
      state: () => polarToState(1000 * KM, 0, 0.9 * KM, 90), rate: 120, view: 1500 * KM,
      text: 'Inside the uniform inner core, gravity grows in step with distance from the center, like a spring. '
        + "Every orbit there is an ellipse centered on Earth's center, not on a focus, "
        + 'and every one takes 55 minutes, whatever its size or shape.',
    },
    {
      id: 'inside', title: 'Orbit inside Earth', sub: 'Too slow to clear the surface',
      state: () => polarToState(R, 0, 5 * KM, 90), rate: 120, view: 1.2 * R,
      text: 'Launched sideways at 5 km/s from the surface, well below the 8 km/s a circular orbit needs. '
        + 'It never comes out again: it loops through the mantle and outer core, and the path traces a rosette instead of a closed ellipse.',
    },
    {
      id: 'dip', title: 'Dipping orbit', sub: 'Low point deep inside Earth',
      state: () => polarToState(3 * R, 0, 1.6 * KM, 90), rate: 600, view: 3.3 * R,
      text: 'An elongated orbit whose low point lies 2,400 km from the center, in the outer core. '
        + "Outside Earth gravity follows 1/r², but inside it doesn't. So the low point shifts by about 120° on every pass, "
        + 'and the path draws a three-petal rosette.',
    },
    {
      id: 'leo', title: 'Low Earth orbit', sub: 'Circular, 400 km up',
      state: () => polarToState(R + 400 * KM, 0, P.circularSpeed(R + 400 * KM), 90), rate: 120, view: 1.25 * R,
      text: 'A circular orbit 400 km up, about where the International Space Station flies: 7.75 km/s and one lap every 91 minutes.',
    },
    {
      id: 'moon', title: 'Moon-distance orbit', sub: 'Circular, 384,400 km out',
      state: () => polarToState(384400 * KM, 0, P.circularSpeed(384400 * KM), 90), rate: 86400, view: 440000 * KM,
      text: "A circular orbit at the Moon's distance: 1.03 km/s and one lap every 27.2 days. "
        + 'At this scale Earth is just a dot. Zoom in to see it.',
    },
    {
      id: 'flyby', title: 'Flyby through Earth', sub: 'An asteroid from deep space',
      state: () => ({ x: -60000 * KM, y: 3000 * KM, vx: 12 * KM, vy: 0 }), rate: 300, view: 64000 * KM,
      text: "Arriving at 12 km/s, aimed 3,000 km from the center. Earth's pull bends it inward: it passes only 1,950 km "
        + 'from the center, through the outer core, and leaves about 19° off its original course. '
        + 'Zoom in and slow time down as it arrives.',
    },
    {
      id: 'escape', title: 'Escape', sub: 'Faster than escape speed',
      state: () => polarToState(R, 45, 11.6 * KM, 30), rate: 600, view: 1.3 * R,
      text: 'Launched from the surface at 11.6 km/s, just above the 11.3 km/s escape speed of this model. '
        + 'It slows down forever but never comes back. The view zooms out to follow it.',
    },
  ];

  function renderPresets() {
    const box = $('presets');
    for (const p of PRESETS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'preset';
      b.dataset.id = p.id;
      b.innerHTML = `<b></b><span></span>`;
      b.querySelector('b').textContent = p.title;
      b.querySelector('span').textContent = p.sub;
      b.addEventListener('click', () => runPreset(p));
      box.appendChild(b);
    }
  }
  function updatePresetButtons() {
    document.querySelectorAll('.preset').forEach((b) => b.classList.toggle('active', b.dataset.id === activePreset));
  }
  function runPreset(p) {
    if (placing) exitPlaceMode();
    activePreset = p.id;
    updatePresetButtons();
    const s = p.state();
    setForm(s);
    launch(s, { rateIdx: RATES.indexOf(p.rate), viewRadius: p.view });
    showToast(p.text);
    if (isCompact()) closePanel();
  }

  function readNumber(input) {
    const v = parseFloat(String(input.value).replace(',', '.'));
    return Number.isFinite(v) ? v : NaN;
  }
  function stateFromForm() {
    const rKm = readNumber(el.fDist);
    const ang = readNumber(el.fAngle);
    const sp = readNumber(el.fSpeed);
    const hd = readNumber(el.fHeading);
    if ([rKm, ang, sp, hd].some(Number.isNaN)) return null;
    const r = Math.min(VIEW_MAX * 0.9, Math.max(0, rKm * KM));
    const v = Math.min(1000 * KM, Math.max(0, sp * KM));
    return polarToState(r, ang, v, hd);
  }
  function setForm(s) {
    const p = stateToPolar(s);
    const km = p.r / KM;
    el.fDist.value = km >= 1000 ? round(km, 0) : round(km, 1);
    el.fAngle.value = round(p.ang, 1);
    el.fSpeed.value = round(p.speed / KM, 3);
    el.fHeading.value = round(p.heading, 1);
    updateFormHints();
  }
  function updateFormHints() {
    const rKm = readNumber(el.fDist);
    if (Number.isNaN(rKm) || rKm < 0) {
      el.fDistHint.textContent = 'Enter a distance in km (Earth radius: 6,371 km)';
      el.fSpeedHint.textContent = '';
      return;
    }
    const r = rKm * KM;
    el.fDistHint.textContent = regionText(r);
    const vc = P.circularSpeed(r) / KM;
    const ve = P.escapeSpeed(r) / KM;
    el.fSpeedHint.textContent = `Here a circular orbit needs ${vc.toFixed(2)} km/s; escape needs ${ve.toFixed(2)} km/s`;
  }
  let previewQueued = false;
  function queueFormPreview() {
    if (previewQueued) return;
    previewQueued = true;
    requestAnimationFrame(() => {
      previewQueued = false;
      const s = stateFromForm();
      formPreview = s ? { state: s, path: predictPath(s) } : null;
    });
  }
  function onFormInput() {
    updateFormHints();
    activePreset = null;
    updatePresetButtons();
    queueFormPreview();
  }
  [el.fDist, el.fAngle, el.fSpeed, el.fHeading].forEach((i) => i.addEventListener('input', onFormInput));
  document.querySelectorAll('.chip[data-speed]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const r = Math.max(0, readNumber(el.fDist) || 0) * KM;
      const kind = chip.dataset.speed;
      if (kind === 'rest') {
        el.fSpeed.value = 0;
      } else if (kind === 'circ') {
        el.fSpeed.value = round(P.circularSpeed(r) / KM, 3);
        const h = normDeg(readNumber(el.fHeading) || 0);
        if (h !== 90 && h !== 270) el.fHeading.value = 90;
      } else if (kind === 'esc') {
        el.fSpeed.value = round(P.escapeSpeed(r) / KM, 3);
      }
      onFormInput();
    });
  });
  $('launchForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const s = stateFromForm();
    if (!s) {
      showToast('Please fill in all four values with numbers.');
      return;
    }
    document.activeElement && document.activeElement.blur && document.activeElement.blur();
    activePreset = null;
    updatePresetButtons();
    launch(s, { autoRate: opts.autoRate });
    if (isCompact()) closePanel();
  });
  $('btnPick').addEventListener('click', enterPlaceMode);

  function renderLayerTable() {
    const tbody = $('layerTable').querySelector('tbody');
    const rows = [...P.layers].reverse();
    for (const L of rows) {
      const tr = document.createElement('tr');
      const thick = L.rIn === 0 ? `radius ${nf0.format(L.thicknessKm)} km` : `${nf0.format(L.thicknessKm)} km`;
      tr.innerHTML = `<td><i class="sw"></i></td><td></td><td></td><td></td>`;
      tr.children[0].querySelector('.sw').style.background = L.solid;
      tr.children[0].append(L.name);
      tr.children[1].textContent = thick;
      tr.children[2].textContent = `${L.density.toFixed(1)} g/cm³`;
      tr.children[3].textContent = `${((L.mass / P.M) * 100).toFixed(1)} %`;
      tbody.appendChild(tr);
    }
    const mant = P.M / 1e24;
    $('massNote').textContent = `Total mass: ${mant.toFixed(2)} × 10²⁴ kg, about ${Math.round((P.M / 5.972e24 - 1) * 100)} % more than the real Earth `
      + `(5.97 × 10²⁴ kg), because the layer values are rounded averages. Surface gravity: ${P.gravityAt(R).toFixed(2)} m/s². `
      + `Escape speed: ${(P.escapeSpeed(R) / KM).toFixed(1)} km/s from the surface, ${(P.escapeSpeed(0) / KM).toFixed(1)} km/s from the center.`;
    el.chartNote.textContent = `Gravity is strongest not at the surface but at the core–mantle boundary, ${nf0.format(G_PEAK.r / KM)} km from the center `
      + `(${G_PEAK.g.toFixed(2)} m/s² vs ${P.gravityAt(R).toFixed(2)} m/s² at the surface), because the dense core holds so much of the mass. `
      + 'Then it drops to zero at the center.';
  }

  function initToggles() {
    document.querySelectorAll('#toggles input[data-opt]').forEach((input) => {
      const key = input.dataset.opt;
      input.checked = !!opts[key];
      input.addEventListener('change', () => {
        opts[key] = input.checked;
        saveJSON('tte.opts', opts);
      });
    });
    $('btnClearTrail').addEventListener('click', clearTrail);
  }

  // ------------------------------------------------------------------
  // Toast
  // ------------------------------------------------------------------
  let toastTimer = 0;
  function showToast(text, ms) {
    el.toastText.textContent = text;
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, ms || Math.max(9000, text.length * 75));
  }
  function hideToast() {
    el.toast.hidden = true;
    clearTimeout(toastTimer);
  }
  $('toastClose').addEventListener('click', hideToast);

  // ------------------------------------------------------------------
  // Buttons + keyboard
  // ------------------------------------------------------------------
  el.play.addEventListener('click', togglePlay);
  $('btnFaster').addEventListener('click', faster);
  $('btnSlower').addEventListener('click', slower);
  $('btnRestart').addEventListener('click', () => {
    if (placing) exitPlaceMode();
    restart();
    setRunning(true);
  });
  el.place.addEventListener('click', () => (placing ? exitPlaceMode() : enterPlaceMode()));
  $('placeCancel').addEventListener('click', exitPlaceMode);
  $('zoomIn').addEventListener('click', () => zoomBy(1 / 1.5));
  $('zoomOut').addEventListener('click', () => zoomBy(1.5));
  $('zoomFit').addEventListener('click', fitView);
  el.panelToggle.addEventListener('click', openPanel);
  $('panelClose').addEventListener('click', closePanel);
  $('hudToggle').addEventListener('click', () => hud.classList.toggle('collapsed'));

  window.addEventListener('keydown', (e) => {
    const t = e.target;
    if (t && t.closest && t.closest('input, textarea, select')) {
      if (e.key === 'Escape') t.blur();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    switch (e.key) {
      case ' ': e.preventDefault(); togglePlay(); break;
      case '[': case ',': slower(); break;
      case ']': case '.': faster(); break;
      case '+': case '=': zoomBy(1 / 1.5); break;
      case '-': case '_': zoomBy(1.5); break;
      case 'f': case 'F': fitView(); break;
      case 'n': case 'N': enterPlaceMode(); break;
      case 'r': case 'R': $('btnRestart').click(); break;
      case 'Escape':
        if (placing) exitPlaceMode();
        else if (!el.toast.hidden) hideToast();
        else if (panelOpen() && isCompact()) closePanel();
        break;
      default: return;
    }
  });

  // ------------------------------------------------------------------
  // Resize + main loop
  // ------------------------------------------------------------------
  function resize() {
    const rect = stage.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    if (w === view.w && h === view.h && dpr === view.dpr) return;
    // keep the same stretch of space in view (e.g. when the phone sheet opens or the device rotates)
    const vrNow = mppToVr(view.mpp);
    const vrTarget = mppToVr(view.target);
    view.w = w;
    view.h = h;
    view.dpr = dpr;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    makeStars();
    view.mpp = clampMpp(vrToMpp(vrNow));
    view.target = clampMpp(vrToMpp(vrTarget));
    wasVisible = body ? visibleAt(body.x, body.y, view.target, 24) : true;
    lastScaleMpp = 0;
    updateScale();
    draw();
    if (panelOpen()) drawChart();
  }

  let lastFrame = performance.now();
  let lastHud = 0;
  let lastChart = 0;
  function frame(now) {
    const realDt = Math.min(0.25, Math.max(0, (now - lastFrame) / 1000));
    lastFrame = now;
    if (running && body && !placing && realDt > 0) {
      const want = RATES[rateIdx] * realDt;
      const got = advance(want, performance.now() + 10);
      speedRatio = speedRatio * 0.9 + (got / want) * 0.1;
    }
    updateZoom(realDt);
    autoZoomCheck(now);
    updateScale();
    draw();
    if (now - lastHud > 80) {
      lastHud = now;
      updateHud();
    }
    if (panelOpen() && now - lastChart > 120) {
      lastChart = now;
      drawChart();
    }
    requestAnimationFrame(frame);
  }

  // ------------------------------------------------------------------
  // Start
  // ------------------------------------------------------------------
  renderPresets();
  renderLayerTable();
  initToggles();
  if (isCompact()) closePanel();
  else openPanel();
  new ResizeObserver(resize).observe(stage);
  resize();

  const first = PRESETS[0];
  activePreset = first.id;
  updatePresetButtons();
  setForm(first.state());
  launch(first.state(), { rateIdx: RATES.indexOf(first.rate), viewRadius: first.view });
  view.mpp = view.target;
  const seen = loadJSON('tte.seen');
  if (!seen) {
    showToast('This Earth is see-through: the asteroid passes right through it, but feels the pull of its real, layered mass. '
      + 'Here it was dropped from the surface. Watch Gravity fall to zero at the center. '
      + 'Open Scenarios for more, or press New to launch your own.', 16000);
    saveJSON('tte.seen', true);
  } else {
    showToast(first.text);
  }
  requestAnimationFrame(frame);
})();

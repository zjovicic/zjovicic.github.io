(() => {
  "use strict";

  const E = drumEngineModule();
  const $ = (id) => document.getElementById(id);
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));

  const LESSON_HITS = 8;
  const MAX_TAKE_SECONDS = 600;
  const HINTS = ["with a flat palm or fist", "with your knuckles", "with a fingertip or nail", "in a way you haven't used yet"];
  const RESPONSES = { fast: "Fastest", balanced: "Balanced", sure: "Most accurate" };
  const READY = "Ready. Drum on the table.";

  /* ---------- Saved state ---------- */

  function load(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
  }
  function store(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode or full: carry on */ }
  }

  const saved = {
    slots: ["kick", "snare", "hat"], lessons: [], kit: "studio",
    window: "balanced", volume: 0.9, sensitivity: 0.6,
    ...load("tabletop-drums", {}),
  };
  let takes = load("tabletop-drums-takes", []);
  const save = () => store("tabletop-drums", saved);
  const saveTakes = () => store("tabletop-drums-takes", takes);

  let ctx = null, node = null, stream = null, source = null;
  let mode = "off"; // off | busy | ready | teaching
  let echo = null;
  let teaching = null; // {queue, slot, got}
  let recording = null; // {startFrame, events, timer}
  let player = null;
  let feedbackStrikes = 0;
  let probeDone = null;
  let micTimes = [];

  const post = (m) => node && node.port.postMessage(m);
  const set = (values) => post({ type: "set", values });
  const soundName = (i) => Drums.SOUNDS[saved.slots[i]].name;

  function say(text, action, onAction) {
    const el = $("status");
    el.textContent = text;
    if (action) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = action;
      b.onclick = onAction;
      el.append(" ", b);
    }
  }

  /* ---------- Audio ---------- */

  let starting = null;
  function ensureAudio(sampleRate) {
    if (!starting || sampleRate) starting = startAudio(sampleRate).catch((err) => { starting = null; throw err; });
    return starting.then(() => { if (ctx.state !== "running") return ctx.resume(); });
  }

  async function startAudio(sampleRate) {
    if (ctx) ctx.close();
    ctx = new AudioContext({ latencyHint: "interactive", ...(sampleRate ? { sampleRate } : {}) });
    // Built from the functions' own text, so the page also works when opened from disk.
    const code = `(${registerDrumWorklet})((${drumEngineModule})());`;
    const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    node = new AudioWorkletNode(ctx, "table-drums", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
    node.port.onmessage = ({ data }) => onEngine(data);
    node.connect(ctx.destination);
    set({ volume: saved.volume, sensitivity: saved.sensitivity, window: saved.window });
    sendModels();
    await sendSlots();
  }

  async function sendSlots(only) {
    for (let i = 0; i < saved.slots.length; i++) {
      if (only !== undefined && i !== only) continue;
      const sound = saved.slots[i];
      post({ type: "slot", index: i, slot: { layers: Drums.get(sound, saved.kit, ctx.sampleRate), choke: Drums.SOUNDS[sound].choke } });
      await wait(0); // keep the page responsive between sounds
    }
  }

  function modelsFrom(lessons) {
    const models = {};
    for (const w of Object.keys(E.WINDOWS_MS)) {
      models[w] = E.buildModel(lessons.map((l) => ({ slot: l.slot, peak: l.peak, features: l.features[w] })));
    }
    return models[saved.window] ? models : null;
  }
  const sendModels = () => set({ models: modelsFrom(saved.lessons) });

  async function micOn() {
    if (!window.isSecureContext || !navigator.mediaDevices) {
      say("The browser only allows the microphone on secure pages. Open this page over https.");
      return;
    }
    setMode("busy");
    say("Allow the microphone when your browser asks.");
    try {
      if (navigator.audioSession) navigator.audioSession.type = "play-and-record";
      await ensureAudio();
      const wanted = $("micList").value;
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          // Call-quality processing would erase or delay the taps.
          echoCancellation: false, noiseSuppression: false, autoGainControl: false,
          channelCount: 1, latency: 0,
          ...(wanted ? { deviceId: { exact: wanted } } : {}),
        },
      });
      const track = stream.getAudioTracks()[0];
      try {
        source = ctx.createMediaStreamSource(stream);
      } catch {
        // Firefox insists that the page and the microphone run at the same rate.
        await ensureAudio(track.getSettings().sampleRate || 48000);
        source = ctx.createMediaStreamSource(stream);
      }
      source.connect(node);
      track.onended = () => micOff("The microphone was disconnected.");
      await listMics(track);
      feedbackStrikes = 0;
      await checkSetup();
    } catch (err) {
      const why = {
        NotAllowedError: "The microphone is blocked. Allow it for this page in your browser's site settings, then try again.",
        NotFoundError: "No microphone was found. Connect one and try again.",
        NotReadableError: "The microphone is in use by another app. Close that app and try again.",
        OverconstrainedError: "That microphone is no longer available. Choose another one.",
      }[err.name];
      console.error(err);
      micOff(why || `The microphone could not be started (${err.message}).`);
    }
  }

  function micOff(message) {
    if (teaching) endTeaching();
    if (source) source.disconnect();
    if (stream) stream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    source = stream = null;
    set({ listening: false, echo: null });
    echo = null;
    setMode("off");
    say(message || "Microphone off.");
  }

  async function listMics(track) {
    const devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput" && d.deviceId);
    const current = track.getSettings().deviceId;
    $("micList").replaceChildren(...devices.map((d, i) => new Option(d.label || `Microphone ${i + 1}`, d.deviceId, false, d.deviceId === current)));
    if (!devices.length) $("micList").append(new Option("Default", ""));
  }

  /** Listens to the quiet room, then plays three drums to hear whether the mic picks them up. */
  async function checkSetup() {
    const session = stream;
    setMode("busy");
    set({ listening: false, echo: null });
    say("Stay quiet for a moment. You'll hear three drums while the page checks your sound.");
    const from = meter.length ? meter[meter.length - 1].frame : 0;
    await wait(900);
    const peaks = meter.filter((m) => m.frame > from + 0.2 * ctx.sampleRate).map((m) => m.peak);
    const noise = Math.max(1e-5, E.median(peaks));
    set({ noise });
    const results = [];
    for (const slot of [1, 0, 2]) {
      const reply = new Promise((done) => { probeDone = done; });
      post({ type: "probe", slot });
      const p = await Promise.race([reply, wait(2500)]);
      if (stream !== session || !stream) return; // turned off or switched meanwhile
      if (p) results.push(E.analyseProbe(p.mic, p.outPeak, noise, ctx.sampleRate));
      await wait(150);
      if (stream !== session || !stream) return;
    }
    post({ type: "hush" });
    echo = E.combineProbes(results);
    micTimes = [];
    set({ echo, listening: true });
    setMode("ready");
    showDelay();
    if (!peaks.some((p) => p > 0)) say("The microphone is on but completely silent. Check that it isn't muted, or choose another one below.");
    else if (echo && echo.gain > 0.15) say("Your speakers are loud in the microphone, so some taps will be missed. Turn the volume down or use wired headphones.");
    else sayReady();
  }

  function sayReady() {
    const taught = new Set(saved.lessons.map((l) => l.slot)).size;
    if (taught >= 2) say(READY);
    else say(`${READY} For now the page guesses each drum from how low or high the tap sounds. Teach it your hits for better results.`);
  }

  function showDelay() {
    if (mode === "off" || !ctx) { $("delay").textContent = ""; return; }
    const listen = E.WINDOWS_MS[saved.window];
    if (echo) $("delay").textContent = `Delay from tap to drum: about ${Math.round(echo.delay * 1000 + listen)} ms`;
    else {
      const out = ((ctx.outputLatency || 0) + (ctx.baseLatency || 0)) * 1000;
      $("delay").textContent = `Delay from tap to drum: at least ${Math.round(out + listen)} ms${out > 100 ? " (Bluetooth?)" : ""}`;
    }
  }

  /* ---------- Messages from the audio thread ---------- */

  const meter = [];
  const marks = [];

  function onEngine(m) {
    if (m.type === "meter") {
      meter.push(m);
      if (meter.length > 400) meter.shift();
    } else if (m.type === "hit") onHit(m);
    else if (m.type === "lesson") onLesson(m);
    else if (m.type === "probe" && probeDone) { probeDone(m); probeDone = null; }
  }

  function onHit(m) {
    flash(m.slot, m.velocity);
    marks.push(m);
    if (marks.length > 200) marks.shift();
    if (recording && saved.slots[m.slot]) {
      recording.events.push({
        t: Math.max(0, (m.frame - recording.startFrame) / ctx.sampleRate),
        slot: m.slot, sound: saved.slots[m.slot], kit: saved.kit,
        layer: m.layer, rr: m.rr, gain: Math.round(m.gain * 1000) / 1000,
      });
    }
    if (m.source === "mic") {
      micTimes.push(m.frame / ctx.sampleRate);
      if (micTimes.length > 9) micTimes.shift();
      if (E.looksLikeFeedback(micTimes)) onFeedback();
    }
  }

  function onFeedback() {
    micTimes = [];
    if (recording) stopRecording();
    if (++feedbackStrikes === 1) checkSetup();
    else micOff("The drums keep setting themselves off through your speakers. Turn the volume down or use wired headphones, then turn the microphone on again.");
  }

  /* ---------- Teaching ---------- */

  function startTeaching(queue) {
    if (mode !== "ready") return;
    if (recording) stopRecording();
    teaching = { queue: [...queue], slot: -1, got: [] };
    setMode("teaching");
    nextLesson();
  }

  async function nextLesson() {
    const t = teaching;
    set({ listening: false, teachSlot: -1 });
    t.slot = t.queue.shift();
    t.got = [];
    renderPads();
    say(`${soundName(t.slot)}: hit the table ${LESSON_HITS} times ${HINTS[t.slot]}. Vary how hard you hit.`);
    await wait(700); // let the previous drum's last hit die away
    if (teaching === t) set({ listening: true, teachSlot: t.slot });
  }

  function onLesson(m) {
    const t = teaching;
    if (!t || m.slot !== t.slot || t.got.length >= LESSON_HITS) return;
    t.got.push({ slot: m.slot, features: m.features, peak: m.peak });
    flash(m.slot, 0.7);
    renderPads();
    if (t.got.length < LESSON_HITS) return;
    const round = (x) => Math.round(x * 1e4) / 1e4;
    for (const l of t.got) for (const w in l.features) l.features[w] = l.features[w].map(round);
    saved.lessons = saved.lessons.filter((l) => l.slot !== t.slot).concat(t.got);
    save();
    if (t.queue.length) nextLesson();
    else finishTeaching();
  }

  function endTeaching() {
    teaching = null;
    set({ teachSlot: -1 });
    sendModels();
  }

  function finishTeaching() {
    endTeaching();
    micTimes = [];
    set({ listening: true });
    setMode("ready");
    const taught = new Set(saved.lessons.map((l) => l.slot));
    if (taught.size < 2) {
      say("Saved. Teach at least one more drum so the page can tell them apart.");
      return;
    }
    const report = E.checkLessons(saved.lessons.map((l) => ({ slot: l.slot, peak: l.peak, features: l.features[saved.window] })));
    const missing = saved.slots.map((_, i) => i).filter((i) => !taught.has(i));
    if (report.worst && report.accuracy < 0.92) {
      const [a, b] = report.worst.slots;
      say(`${soundName(a)} and ${soundName(b)} sound alike on your table. Teach one of them again with a more different hit.`);
    } else if (missing.length) {
      say(`Saved. ${missing.map(soundName).join(" and ")} will stay silent until you teach ${missing.length > 1 ? "them" : "it"} too.`);
    } else say("Learned. Drum on the table.");
  }

  function cancelTeaching() {
    endTeaching();
    set({ listening: true });
    setMode("ready");
    say("Teaching stopped. Drums you finished are saved.");
  }

  /* ---------- Recording ---------- */

  async function startRecording() {
    stopPlayer();
    await ensureAudio();
    recording = { startFrame: Math.round(ctx.currentTime * ctx.sampleRate), events: [] };
    recording.timer = setInterval(tick, 200);
    document.body.classList.add("recording");
    tick();
  }

  const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

  function tick() {
    const s = ctx.currentTime - recording.startFrame / ctx.sampleRate;
    $("recordLabel").textContent = `Stop ${clock(s)}`;
    if (s > MAX_TAKE_SECONDS) stopRecording();
  }

  function stopRecording() {
    const { events, timer } = recording;
    clearInterval(timer);
    recording = null;
    document.body.classList.remove("recording");
    $("recordLabel").textContent = "Record";
    if (!events.length) { say("No hits were heard, so nothing was saved."); return; }
    events.sort((a, b) => a.t - b.t);
    const t0 = events[0].t; // start on the first hit
    for (const e of events) e.t = Math.round((e.t - t0) * 1e5) / 1e5;
    const number = takes.reduce((n, t) => Math.max(n, t.number), 0) + 1;
    takes.unshift({ id: `${Date.now()}`, number, events });
    saveTakes();
    renderTakes();
    say(`Take ${number} saved below.`);
  }

  async function takeUrl(take) {
    await ensureAudio();
    if (!take.url) {
      await wait(20); // let the button label paint first
      const { l, r } = Drums.renderTake(take.events, ctx.sampleRate);
      Object.defineProperty(take, "url", { // not enumerable, so it is never saved
        value: URL.createObjectURL(new Blob([Drums.toWav(l, r, ctx.sampleRate)], { type: "audio/wav" })),
      });
    }
    return take.url;
  }

  function stopPlayer() {
    if (!player) return;
    const p = player;
    player = null;
    if (p.audio) p.audio.pause();
    p.button.textContent = "Play";
    if (mode === "ready") { micTimes = []; set({ listening: true }); }
  }

  async function playTake(take, button) {
    if (player && player.take === take) return stopPlayer();
    stopPlayer();
    if (recording) stopRecording();
    const mine = (player = { take, button, audio: null });
    button.textContent = "Stop";
    set({ listening: false }); // don't drum along to our own recording
    try {
      const url = await takeUrl(take);
      if (player !== mine) return;
      mine.audio = new Audio(url);
      mine.audio.onended = () => { if (player === mine) stopPlayer(); };
      await mine.audio.play();
    } catch (err) {
      if (player !== mine) return;
      console.error(err);
      stopPlayer();
      say(`The recording could not be played (${err.message}).`);
    }
  }

  async function downloadTake(take, button) {
    button.disabled = true;
    try {
      const a = document.createElement("a");
      a.href = await takeUrl(take);
      a.download = `tabletop-drums-take-${take.number}.wav`;
      a.click();
    } finally { button.disabled = false; }
  }

  function deleteTake(take) {
    if (player && player.take === take) stopPlayer();
    const at = takes.indexOf(take);
    takes.splice(at, 1);
    saveTakes();
    renderTakes();
    say(`Take ${take.number} deleted.`, "Undo", () => {
      takes.splice(at, 0, take);
      saveTakes();
      renderTakes();
      say(`Take ${take.number} is back.`);
    });
  }

  /* ---------- Drawing ---------- */

  function setMode(next) {
    mode = next;
    const on = stream !== null;
    $("mic").textContent = on ? "Turn off microphone" : "Turn on microphone";
    $("mic").disabled = mode === "busy";
    $("mic").classList.toggle("primary", !on);
    $("record").disabled = mode === "busy" || mode === "teaching";
    $("teachAll").disabled = mode !== "ready" && mode !== "teaching";
    $("teachAll").textContent = mode === "teaching" ? "Stop teaching" : "Teach my drums";
    $("check").disabled = mode !== "ready";
    $("micList").disabled = mode === "busy" || mode === "teaching";
    $("addDrum").disabled = mode === "busy" || mode === "teaching";
    renderPads();
    showDelay();
  }

  let padEls = [];
  function buildPads() {
    $("pads").style.setProperty("--count", saved.slots.length);
    padEls = saved.slots.map((sound, i) => {
      const pad = document.createElement("div");
      pad.className = "pad";
      pad.style.setProperty("--color", `var(--drum-${i})`);
      pad.innerHTML = `
        <button type="button" class="drum"><span class="skin">
          <span class="flash"></span><span class="name"></span><span class="note"></span>
        </span></button>
        <div class="pad-tools"><select></select><button type="button" class="btn small"></button></div>`;
      const [drum, teach] = pad.querySelectorAll("button");
      drum.addEventListener("pointerdown", () => strike(i));
      drum.addEventListener("click", (e) => { if (e.detail === 0) strike(i); }); // keyboard
      teach.addEventListener("click", () => startTeaching([i]));
      const select = pad.querySelector("select");
      select.setAttribute("aria-label", `Sound for drum ${i + 1}`);
      select.append(...Object.entries(Drums.SOUNDS).map(([id, s]) => new Option(s.name, id, false, id === sound)));
      select.addEventListener("change", () => {
        saved.slots[i] = select.value;
        save();
        renderPads();
        if (ctx) sendSlots(i).then(() => strike(i)); else strike(i);
      });
      $("pads").append(pad);
      return { pad, teach, name: pad.querySelector(".name"), note: pad.querySelector(".note"), flash: pad.querySelector(".flash"), drum };
    });
    $("addDrum").textContent = saved.slots.length < 4 ? "Add a fourth drum" : "Remove the fourth drum";
  }

  function renderPads() {
    padEls.forEach((p, i) => {
      const taught = saved.lessons.some((l) => l.slot === i);
      const active = teaching && teaching.slot === i;
      p.name.textContent = soundName(i);
      p.note.textContent = active ? `${teaching.got.length} of ${LESSON_HITS}` : taught ? "Taught" : i > 2 ? "Not taught" : stream ? "Guessing" : "Tap to hear";
      p.teach.textContent = taught ? "Teach again" : "Teach";
      p.teach.disabled = mode !== "ready";
      p.pad.classList.toggle("taught", taught && !active);
      p.pad.classList.toggle("waiting", Boolean(teaching) && !active);
      if (active) p.drum.style.setProperty("--progress", teaching.got.length / LESSON_HITS);
      else p.drum.style.removeProperty("--progress");
    });
  }

  function flash(i, velocity) {
    const el = padEls[i] && padEls[i].flash;
    if (el) el.animate([{ opacity: 0.25 + 0.65 * velocity }, { opacity: 0 }], { duration: 260, easing: "ease-out" });
  }

  async function strike(i) {
    if (mode === "teaching" || mode === "busy" || !saved.slots[i]) return;
    await ensureAudio();
    post({ type: "strike", slot: i, velocity: 0.8 });
  }

  function fit(canvas) {
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    const g = canvas.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    return { g, w: canvas.clientWidth, h: canvas.clientHeight };
  }
  let colors = {};
  function readColors() {
    const css = getComputedStyle(document.documentElement);
    colors = { wave: css.getPropertyValue("--wave"), soft: css.getPropertyValue("--soft"), drums: [0, 1, 2, 3].map((i) => css.getPropertyValue(`--drum-${i}`)) };
  }

  const STRIP_SECONDS = 5;
  function drawStrip() {
    requestAnimationFrame(drawStrip);
    if (!ctx) return;
    const { g, w, h } = fit($("strip"));
    const now = ctx.currentTime * ctx.sampleRate;
    const x = (frame) => w - 12 - ((now - frame) / ctx.sampleRate / STRIP_SECONDS) * w;
    const y = (level) => h - 4 - Math.max(0, Math.min(1, (20 * Math.log10(level + 1e-6) + 66) / 66)) * (h - 16);
    if (stream) {
      const bar = Math.max(1, (0.021 / STRIP_SECONDS) * w - 1);
      g.fillStyle = colors.wave;
      for (const m of meter) { const top = y(m.peak); g.fillRect(x(m.frame), top, bar, h - 4 - top); }
      g.strokeStyle = colors.soft;
      g.setLineDash([4, 4]);
      g.beginPath();
      for (const m of meter) g.lineTo(x(m.frame), y(m.threshold));
      g.stroke();
      g.setLineDash([]);
    }
    for (const m of marks) {
      const at = x(m.frame);
      if (at < -10) continue;
      const top = 14 + (1 - m.velocity) * (h - 40);
      g.fillStyle = colors.drums[m.slot];
      g.fillRect(at - 1, top, 2, h - 4 - top);
      g.beginPath();
      g.arc(at, top, 4 + 5 * m.velocity, 0, 7);
      g.fill();
    }
  }

  function renderTakes() {
    $("noTakes").hidden = takes.length > 0;
    $("takes").replaceChildren(...takes.map((take) => {
      const seconds = take.events[take.events.length - 1].t;
      const li = document.createElement("li");
      li.className = "take";
      li.innerHTML = `
        <div class="take-info"><strong>Take ${Number(take.number)}</strong><span>${clock(seconds)}, ${take.events.length} ${take.events.length === 1 ? "hit" : "hits"}</span></div>
        <canvas aria-hidden="true"></canvas>
        <div class="take-tools"><button type="button" class="btn small">Play</button><button type="button" class="btn small">Download</button><button type="button" class="btn small">Delete</button></div>`;
      const [play, download, remove] = li.querySelectorAll("button");
      for (const [b, label] of [[play, "Play"], [download, "Download"], [remove, "Delete"]]) b.title = `${label} take ${take.number}`;
      play.onclick = () => playTake(take, play);
      download.onclick = () => downloadTake(take, download);
      remove.onclick = () => deleteTake(take);
      return li;
    }));
    drawTakes();
  }

  function drawTakes() {
    document.querySelectorAll(".take canvas").forEach((canvas, k) => {
      const { g, w, h } = fit(canvas);
      const { events } = takes[k];
      const rows = Math.max(3, ...events.map((e) => e.slot + 1));
      const span = Math.max(1, events[events.length - 1].t);
      for (const e of events) {
        g.fillStyle = colors.drums[e.slot];
        g.beginPath();
        g.arc(6 + (e.t / span) * (w - 12), h - (e.slot + 0.5) * (h / rows), 2 + 3 * e.gain, 0, 7);
        g.fill();
      }
    });
  }

  /* ---------- Wiring ---------- */

  function segments(id, name, options, current, onPick) {
    $(id).replaceChildren(...Object.entries(options).map(([value, label]) => {
      const el = document.createElement("label");
      const input = Object.assign(document.createElement("input"), { type: "radio", name, value, checked: value === current });
      input.onchange = () => onPick(value);
      const span = document.createElement("span");
      span.textContent = label;
      el.append(input, span);
      return el;
    }));
  }

  if (!Drums.KITS[saved.kit]) saved.kit = "studio";
  saved.slots = saved.slots.map((s) => (Drums.SOUNDS[s] ? s : "kick"));

  segments("kits", "kit", Object.fromEntries(Object.entries(Drums.KITS).map(([id, k]) => [id, k.name])), saved.kit, (kit) => {
    saved.kit = kit;
    save();
    if (ctx) sendSlots();
  });
  segments("windows", "response", RESPONSES, saved.window, (w) => {
    saved.window = w;
    save();
    set({ window: w });
    sendModels();
    showDelay();
  });
  for (const id of ["volume", "sensitivity"]) {
    $(id).value = saved[id];
    $(id).addEventListener("input", () => { saved[id] = Number($(id).value); set({ [id]: saved[id] }); });
    $(id).addEventListener("change", save);
  }

  $("mic").onclick = () => (stream ? micOff() : micOn());
  $("record").onclick = () => (recording ? stopRecording() : startRecording());
  $("teachAll").onclick = () => (teaching ? cancelTeaching() : startTeaching(saved.slots.map((_, i) => i)));
  $("check").onclick = () => { stopPlayer(); checkSetup(); };
  $("micList").onchange = () => { if (stream) { micOff(); micOn(); } };
  $("addDrum").onclick = () => {
    if (saved.slots.length < 4) {
      saved.slots.push("crash");
      say("Crash added. Teach it a hit of its own to play it from the table.");
    } else {
      saved.slots.pop();
      saved.lessons = saved.lessons.filter((l) => l.slot < 3);
      say("Fourth drum removed.");
    }
    save();
    sendModels();
    $("pads").replaceChildren();
    buildPads();
    setMode(mode);
    if (ctx) sendSlots(3);
  };

  document.addEventListener("keydown", (e) => {
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || /^(SELECT|INPUT)$/.test(e.target.tagName)) return;
    const i = "1234".indexOf(e.key);
    if (i >= 0) strike(i);
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && ctx && stream && ctx.state !== "running") ctx.resume();
  });
  window.addEventListener("resize", drawTakes);
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { readColors(); drawTakes(); });

  readColors();
  buildPads();
  setMode("off");
  renderTakes();
  say("Drum on the table and hear a drum kit. Put on wired headphones, then turn on the microphone.");
  drawStrip();
})();

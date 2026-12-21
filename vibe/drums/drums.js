/*
 * The drum sounds. Every sound is computed here, so there are no sample files
 * to download and nothing to license.
 */
const Drums = (() => {
  "use strict";

  const SOUNDS = {
    kick:    { name: "Kick",       level: 0.95, pan: 0,     room: 0.35 },
    snare:   { name: "Snare",      level: 0.80, pan: 0.05,  room: 1 },
    hat:     { name: "Hi-hat",     level: 0.42, pan: 0.3,   room: 0.6, choke: "hat" },
    openhat: { name: "Open hat",   level: 0.42, pan: 0.3,   room: 0.6, choke: "hat" },
    tom:     { name: "Tom",        level: 0.80, pan: -0.2,  room: 0.9 },
    floor:   { name: "Floor tom",  level: 0.88, pan: -0.35, room: 0.8 },
    crash:   { name: "Crash",      level: 0.52, pan: -0.3,  room: 0.7 },
    rim:     { name: "Rim click",  level: 0.55, pan: 0.1,   room: 1 },
    clap:    { name: "Clap",       level: 0.65, pan: 0,     room: 1 },
    cowbell: { name: "Cowbell",    level: 0.45, pan: 0.2,   room: 0.7 },
  };

  const KITS = {
    studio:  { name: "Studio",   tune: 1,    ring: 1,    roomMix: 0.10, roomTime: 0.35, damp: 0.45 },
    hall:    { name: "Big room", tune: 0.88, ring: 1.35, roomMix: 0.26, roomTime: 1.3,  damp: 0.3 },
    machine: { name: "Machine",  tune: 1,    ring: 1,    roomMix: 0.03, roomTime: 0.3,  damp: 0.2, electric: true },
  };

  const HARDNESS = [0.15, 0.55, 1]; // one layer per loudness range in engine.js
  const TAKES = 2;                  // alternate versions, so repeats don't sound cloned
  const TAU = Math.PI * 2;

  /* ---------- Building blocks ---------- */

  function random(seed) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function filter(buf, sr, type, hz, q = 0.707) {
    const w = (TAU * Math.min(hz, sr * 0.45)) / sr;
    const cos = Math.cos(w), alpha = Math.sin(w) / (2 * q);
    let b0, b1, b2;
    if (type === "hp") { b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = b0; }
    else if (type === "lp") { b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = b0; }
    else { b0 = alpha; b1 = 0; b2 = -alpha; }
    const a0 = 1 + alpha, a1 = -2 * cos, a2 = 1 - alpha;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < buf.length; i++) {
      const x = buf[i];
      const y = (b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
      buf[i] = y;
    }
    return buf;
  }

  function noise(len, rnd) {
    const b = new Float32Array(len);
    for (let i = 0; i < len; i++) b[i] = rnd() * 2 - 1;
    return b;
  }

  function shape(buf, sr, envelope) {
    for (let i = 0; i < buf.length; i++) buf[i] *= envelope(i / sr);
    return buf;
  }

  /** A struck, ringing tone whose pitch settles from hz*(1+bend) down to hz. */
  function tone(out, sr, { hz, bend = 0, bendTime = 0.03, decay, gain, phase = 0 }) {
    const base = (TAU * hz) / sr;
    const fade = Math.exp(-1 / (sr * decay));
    const n = Math.min(out.length, Math.round(sr * decay * 12)); // -104 dB: inaudible
    let amp = gain;
    if (!bend) {
      // A steady pitch needs no sine per sample, only a rotation.
      const c = Math.cos(base), s = Math.sin(base);
      let x = Math.cos(phase + base), y = Math.sin(phase + base);
      for (let i = 0; i < n; i++) {
        out[i] += y * amp;
        amp *= fade;
        const nx = x * c - y * s;
        y = x * s + y * c;
        x = nx;
      }
      return;
    }
    const settle = Math.exp(-1 / (sr * bendTime));
    let p = phase, extra = bend;
    for (let i = 0; i < n; i++) {
      p += base * (1 + extra);
      out[i] += Math.sin(p) * amp;
      extra *= settle;
      amp *= fade;
    }
  }

  function add(out, buf, gain) {
    for (let i = 0; i < out.length; i++) out[i] += buf[i] * gain;
  }

  /** The clashing square waves inside a cymbal. */
  function metal(len, sr, freqs, rnd) {
    const out = new Float32Array(len);
    for (const f of freqs) {
      let p = rnd();
      const step = f / sr;
      for (let i = 0; i < len; i++) {
        p += step;
        if (p >= 1) p -= 1;
        out[i] += p < 0.5 ? 1 : -1;
      }
    }
    for (let i = 0; i < len; i++) out[i] /= freqs.length;
    return out;
  }

  /* ---------- The instruments: (length helper, sr, rnd, hardness, kit) ---------- */

  const make = {
    kick(sr, rnd, h, kit) {
      const e = kit.electric;
      const out = new Float32Array(Math.round(sr * (e ? 0.85 : 0.5 * kit.ring)));
      tone(out, sr, { hz: (e ? 47 : 54) * kit.tune, bend: e ? 2.2 : 1.5 + h, bendTime: e ? 0.02 : 0.016, decay: e ? 0.26 : 0.11 * kit.ring, gain: 1 });
      if (!e) {
        tone(out, sr, { hz: 92 * kit.tune, bend: 0.5, decay: 0.05, gain: 0.3 });
        tone(out, sr, { hz: 188 * kit.tune, bend: 0.2, decay: 0.022, gain: 0.16 });
      }
      const beater = shape(noise(out.length, rnd), sr, (t) => Math.exp(-t / (e ? 0.002 : 0.005)));
      filter(beater, sr, "bp", 3000 + 1200 * h, 0.7);
      add(out, beater, (e ? 0.25 : 0.55) * (0.25 + h));
      const drive = 1.2 + h * 0.9;
      for (let i = 0; i < out.length; i++) out[i] = Math.tanh(out[i] * drive);
      return out;
    },

    snare(sr, rnd, h, kit) {
      const e = kit.electric;
      const out = new Float32Array(Math.round(sr * 0.42 * kit.ring));
      const tune = kit.tune * (0.99 + rnd() * 0.02);
      tone(out, sr, { hz: 186 * tune, bend: 0.35, bendTime: 0.012, decay: (e ? 0.05 : 0.065) * kit.ring, gain: 0.6 });
      tone(out, sr, { hz: 331 * tune, bend: 0.15, bendTime: 0.01, decay: 0.04 * kit.ring, gain: 0.34 });
      if (!e) {
        tone(out, sr, { hz: 517 * tune, decay: 0.03, gain: 0.12 * h, phase: 1 });
        tone(out, sr, { hz: 748 * tune, decay: 0.022, gain: 0.1 * h, phase: 2 });
      }
      // The wires answer the head a moment after the stick lands.
      const wires = noise(out.length, rnd);
      filter(wires, sr, "hp", e ? 1200 : 1600);
      filter(wires, sr, "lp", 7000 + 5000 * h);
      shape(wires, sr, (t) => (1 - Math.exp(-t / 0.0015)) * (0.7 * Math.exp(-t / 0.032) + 0.45 * Math.exp(-t / (0.085 * kit.ring))));
      add(out, wires, 0.75 + 0.35 * h);
      const stick = shape(noise(out.length, rnd), sr, (t) => Math.exp(-t / 0.0022));
      filter(stick, sr, "bp", 2600, 0.6);
      add(out, stick, 0.4 + 0.9 * h);
      for (let i = 0; i < out.length; i++) out[i] = Math.tanh(out[i] * (1 + 0.5 * h));
      return out;
    },

    hat: (sr, rnd, h, kit) => hihat(sr, rnd, h, kit, 0.12, 0.028),
    openhat: (sr, rnd, h, kit) => hihat(sr, rnd, h, kit, 0.75, 0.2),

    tom: (sr, rnd, h, kit) => tomtom(sr, rnd, h, kit, 138, 0.17),
    floor: (sr, rnd, h, kit) => tomtom(sr, rnd, h, kit, 82, 0.24),

    crash(sr, rnd, h, kit) {
      const len = Math.round(sr * 2.4);
      const out = new Float32Array(len);
      for (let k = 0; k < 34; k++) {
        const hz = 380 * Math.pow(28, (k + rnd()) / 34);
        tone(out, sr, { hz, decay: 0.95 * Math.pow(380 / hz, 0.35), gain: 0.05 + 0.05 * rnd(), phase: rnd() * TAU });
      }
      const wash = filter(noise(len, rnd), sr, "hp", 3200);
      shape(wash, sr, (t) => 0.75 * Math.exp(-t / 0.09) + 0.4 * Math.exp(-t / 0.55));
      add(out, wash, 0.75 + 0.5 * h);
      const clash = metal(len, sr, [421, 587, 733, 1019, 1307, 1693], rnd);
      filter(clash, sr, "hp", 4500);
      shape(clash, sr, (t) => Math.exp(-t / 0.35));
      add(out, clash, 0.6);
      return shape(out, sr, (t) => (1 - Math.exp(-t / 0.001)) * Math.min(1, (2.4 - t) / 0.5));
    },

    rim(sr, rnd, h) {
      const out = new Float32Array(Math.round(sr * 0.12));
      tone(out, sr, { hz: 1720, decay: 0.008, gain: 0.7 });
      tone(out, sr, { hz: 820, decay: 0.012, gain: 0.5 });
      tone(out, sr, { hz: 430, decay: 0.018, gain: 0.35 });
      const tick = shape(noise(out.length, rnd), sr, (t) => Math.exp(-t / 0.0012));
      add(out, tick, 0.3 + 0.4 * h);
      return out;
    },

    clap(sr, rnd, h) {
      const out = noise(Math.round(sr * 0.35), rnd);
      filter(out, sr, "bp", 1250, 0.8);
      filter(out, sr, "hp", 600);
      const starts = [0, 0.009 + rnd() * 0.002, 0.019 + rnd() * 0.002, 0.029];
      return shape(out, sr, (t) => {
        let g = 0;
        starts.forEach((s, i) => { if (t >= s) g = Math.max(g, Math.exp(-(t - s) / (i === 3 ? 0.06 : 0.005))); });
        return g * (0.8 + 0.2 * h);
      });
    },

    cowbell(sr, rnd, h, kit) {
      const len = Math.round(sr * 0.4);
      const out = metal(len, sr, [562 * kit.tune, 845 * kit.tune], rnd);
      filter(out, sr, "bp", 1100, 0.9);
      return shape(out, sr, (t) => 0.7 * Math.exp(-t / 0.018) + 0.5 * Math.exp(-t / (0.08 + 0.03 * h)));
    },
  };

  function hihat(sr, rnd, h, kit, seconds, decay) {
    const len = Math.round(sr * seconds);
    const base = kit.electric ? 1 : 1.37;
    const out = metal(len, sr, [205.3, 304.4, 369.6, 522.7, 540, 800].map((f) => f * base * 1.9), rnd);
    add(out, noise(len, rnd), kit.electric ? 0.25 : 0.7);
    filter(out, sr, "hp", 6200);
    filter(out, sr, "hp", 5200 + 1200 * (1 - h));
    if (h < 0.4) filter(out, sr, "lp", 11000);
    const d = decay * (0.75 + 0.35 * h);
    return shape(out, sr, (t) => (0.6 * Math.exp(-t / 0.006) + 0.6 * Math.exp(-t / d)) * Math.min(1, (seconds - t) / 0.02));
  }

  function tomtom(sr, rnd, h, kit, hz, decay) {
    const ring = decay * kit.ring * (kit.electric ? 0.85 : 1);
    const out = new Float32Array(Math.round(sr * ring * 5));
    const f = hz * kit.tune;
    const bend = kit.electric ? 0.6 : 0.18 + 0.16 * h;
    tone(out, sr, { hz: f, bend, bendTime: 0.045, decay: ring, gain: 0.8 });
    if (!kit.electric) {
      tone(out, sr, { hz: f * 1.59, bend, decay: ring * 0.5, gain: 0.32 });
      tone(out, sr, { hz: f * 2.14, bend, decay: ring * 0.32, gain: 0.17 });
      tone(out, sr, { hz: f * 2.65, bend, decay: ring * 0.2, gain: 0.1 * h });
    }
    const stick = shape(noise(out.length, rnd), sr, (t) => Math.exp(-t / 0.005));
    filter(stick, sr, "bp", 1500 + 900 * h, 0.7);
    add(out, stick, 0.25 + 0.55 * h);
    return out;
  }

  /* ---------- Room ---------- */

  function room(dry, sr, kit, side) {
    const tail = Math.round(sr * kit.roomTime);
    const len = dry.length + tail;
    const wet = new Float32Array(len);
    const combs = side ? [0.0231, 0.0277, 0.0319, 0.0373] : [0.0223, 0.0269, 0.0331, 0.0361];
    for (const sec of combs) {
      const d = Math.round(sec * sr);
      const back = Math.pow(10, (-3 * sec) / kit.roomTime);
      const line = new Float32Array(d);
      let low = 0;
      for (let i = 0, p = 0; i < len; i++) {
        const y = line[p];
        low = y + (low - y) * kit.damp;
        line[p] = (i < dry.length ? dry[i] : 0) + low * back;
        if (++p === d) p = 0;
        wet[i] += y * 0.25;
      }
    }
    for (const sec of side ? [0.0053, 0.0017] : [0.0049, 0.0019]) {
      const d = Math.round(sec * sr);
      const line = new Float32Array(d);
      for (let i = 0, p = 0; i < len; i++) {
        const y = line[p] - 0.6 * wet[i];
        line[p] = wet[i] + 0.6 * y;
        if (++p === d) p = 0;
        wet[i] = y;
      }
    }
    // Reach true silence at the end instead of cutting off.
    const fade = Math.min(len, Math.round(sr * 0.05));
    for (let i = 0; i < fade; i++) wet[len - 1 - i] *= i / fade;
    return filter(wet, sr, "hp", 160);
  }

  /** -> [soft, medium, hard], each a list of {l, r} alternates. */
  function render(sound, kitId, sr) {
    const info = SOUNDS[sound], kit = KITS[kitId];
    const seedBase = Object.keys(SOUNDS).indexOf(sound) * 1000 + Object.keys(KITS).indexOf(kitId) * 100;
    const mix = kit.roomMix * info.room;
    const angle = ((info.pan + 1) * Math.PI) / 4;
    const gl = Math.cos(angle) * Math.SQRT2, gr = Math.sin(angle) * Math.SQRT2;
    return HARDNESS.map((h, layer) => Array.from({ length: TAKES }, (_, take) => {
      const dry = make[sound](sr, random(seedBase + layer * 10 + take + 1), h, kit);
      const out = [gl, gr].map((g, side) => {
        const wet = room(dry, sr, kit, side);
        for (let i = 0; i < wet.length; i++) wet[i] = wet[i] * mix * 3 + (i < dry.length ? dry[i] * g : 0);
        return wet;
      });
      let peak = 1e-9;
      for (const b of out) for (let i = 0; i < b.length; i++) peak = Math.max(peak, Math.abs(b[i]));
      for (const b of out) for (let i = 0; i < b.length; i++) b[i] *= info.level / peak;
      return { l: out[0], r: out[1] };
    }));
  }

  const cache = new Map();
  function get(sound, kitId, sr) {
    const key = `${sound}/${kitId}/${sr}`;
    if (!cache.has(key)) cache.set(key, render(sound, kitId, sr));
    return cache.get(key);
  }

  /* ---------- Turning a take into audio ---------- */

  /** events: [{t, sound, kit, layer, rr, gain}] sorted by t (seconds). */
  function renderTake(events, sr) {
    if (!events.length) return { l: new Float32Array(1), r: new Float32Array(1), duration: 0 };
    const lead = 0.05;
    const placed = events.map((e) => {
      const buf = get(e.sound, e.kit, sr)[e.layer][e.rr];
      return { ...e, buf, start: Math.round((e.t + lead) * sr), choke: SOUNDS[e.sound].choke };
    });
    const len = Math.max(...placed.map((p) => p.start + p.buf.l.length));
    const l = new Float32Array(len), r = new Float32Array(len);
    const fade = Math.round(0.012 * sr);
    placed.forEach((p, k) => {
      let cut = Infinity;
      if (p.choke) {
        const next = placed.find((q, j) => j > k && q.choke === p.choke);
        if (next) cut = next.start - p.start;
      }
      const n = Math.min(p.buf.l.length, cut + fade);
      for (let i = 0; i < n; i++) {
        const g = p.gain * (i > cut ? 1 - (i - cut) / fade : 1);
        l[p.start + i] += p.buf.l[i] * g;
        r[p.start + i] += p.buf.r[i] * g;
      }
    });
    let peak = 1e-9;
    for (let i = 0; i < len; i++) peak = Math.max(peak, Math.abs(l[i]), Math.abs(r[i]));
    const g = 0.9 / peak;
    for (let i = 0; i < len; i++) { l[i] *= g; r[i] *= g; }
    return { l, r, duration: len / sr, lead };
  }

  function toWav(l, r, sr) {
    const bytes = new ArrayBuffer(44 + l.length * 4);
    const v = new DataView(bytes);
    const text = (at, s) => { for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i)); };
    text(0, "RIFF"); v.setUint32(4, 36 + l.length * 4, true); text(8, "WAVEfmt ");
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
    v.setUint32(24, sr, true); v.setUint32(28, sr * 4, true);
    v.setUint16(32, 4, true); v.setUint16(34, 16, true);
    text(36, "data"); v.setUint32(40, l.length * 4, true);
    for (let i = 0, at = 44; i < l.length; i++, at += 4) {
      v.setInt16(at, Math.max(-1, Math.min(1, l[i])) * 32767, true);
      v.setInt16(at + 2, Math.max(-1, Math.min(1, r[i])) * 32767, true);
    }
    return bytes;
  }

  return { SOUNDS, KITS, get, renderTake, toWav };
})();

if (typeof module !== "undefined") module.exports = Drums;

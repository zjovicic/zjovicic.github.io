/*
 * Hit detection, hit classification and drum playback.
 *
 * Everything lives inside one function because the same source runs in three
 * places: the audio thread (its text is turned into an AudioWorklet), the page,
 * and the Node tests. It must not refer to anything outside itself.
 */
function drumEngineModule() {
  "use strict";

  // How long to listen to a hit before deciding which drum it is.
  const WINDOWS_MS = { fast: 5, balanced: 9, sure: 16 };
  const PRE_ROLL_MS = 1;
  const REFRACTORY_MS = 45;
  const BAND_EDGES = [0, 150, 300, 600, 1200, 2400, 4800, 9600, 20000];
  const VELOCITY_LAYERS = [0.42, 0.75]; // soft | medium | hard

  /* ---------- Describing a hit ---------- */

  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        const a = re[i]; re[i] = re[j]; re[j] = a;
        const b = im[i]; im[i] = im[j]; im[j] = b;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = (-2 * Math.PI) / len;
      const half = len >> 1;
      for (let k = 0; k < half; k++) {
        const wr = Math.cos(ang * k), wi = Math.sin(ang * k);
        for (let i = k; i < n; i += len) {
          const j = i + half;
          const xr = re[j] * wr - im[j] * wi;
          const xi = re[j] * wi + im[j] * wr;
          re[j] = re[i] - xr; im[j] = im[i] - xi;
          re[i] += xr; im[i] += xi;
        }
      }
    }
  }

  /** Turns the first milliseconds of a hit into numbers that ignore loudness. */
  function describeHit(samples, sampleRate) {
    const n = samples.length;
    let size = 512;
    while (size < n) size *= 2;
    const re = new Float64Array(size), im = new Float64Array(size);
    const fadeFrom = Math.floor(n * 0.6);
    let firstHalf = 0, secondHalf = 0, crossings = 0;
    for (let i = 0; i < n; i++) {
      const x = samples[i];
      if (i < n / 2) firstHalf += x * x; else secondHalf += x * x;
      if (i && (x >= 0) !== (samples[i - 1] >= 0)) crossings++;
      const w = i < fadeFrom ? 1 : 0.5 + 0.5 * Math.cos((Math.PI * (i - fadeFrom)) / (n - fadeFrom));
      re[i] = x * w;
    }
    fft(re, im);

    const bands = new Float64Array(BAND_EDGES.length - 1);
    let total = 1e-20, centroid = 0, band = 0;
    for (let k = 1; k < size / 2; k++) {
      const hz = (k * sampleRate) / size;
      while (band < bands.length && hz >= BAND_EDGES[band + 1]) band++;
      if (band >= bands.length) break;
      const p = re[k] * re[k] + im[k] * im[k];
      bands[band] += p;
      total += p;
      centroid += p * Math.log2(Math.max(60, hz));
    }
    const features = Array.from(bands, (b) => Math.log10(b / total + 1e-3));
    features.push(centroid / total / 2);
    features.push(0.5 * Math.log10((secondHalf + 1e-12) / (firstHalf + 1e-12)));
    features.push(Math.log10(1 + (crossings * sampleRate) / n) * 0.7);
    return { features, centroidHz: Math.pow(2, centroid / total) };
  }

  /* ---------- Learning the player's table ---------- */

  function median(list) {
    const s = [...list].sort((a, b) => a - b);
    return s.length ? s[Math.floor(s.length / 2)] : 0;
  }

  /** lessons: [{slot, features, peak}] -> a small nearest-centre model, or null. */
  function buildModel(lessons) {
    const slots = [...new Set(lessons.map((l) => l.slot))].sort();
    if (slots.length < 2) return null;
    const d = lessons[0].features.length;
    const classes = slots.map((slot) => {
      const mine = lessons.filter((l) => l.slot === slot);
      const mean = new Array(d).fill(0);
      for (const l of mine) for (let i = 0; i < d; i++) mean[i] += l.features[i] / mine.length;
      return { slot, mean, refPeak: median(mine.map((l) => l.peak)) };
    });
    const variance = new Array(d).fill(0);
    for (const l of lessons) {
      const c = classes.find((k) => k.slot === l.slot);
      for (let i = 0; i < d; i++) variance[i] += (l.features[i] - c.mean[i]) ** 2;
    }
    const freedom = Math.max(1, lessons.length - slots.length);
    // The floor stops a feature that barely moved during teaching from dominating.
    const weight = variance.map((v) => 1 / (v / freedom + 0.12 * 0.12));
    return { classes, weight };
  }

  function classify(model, features) {
    let best = null, bestDist = Infinity;
    for (const c of model.classes) {
      let dist = 0;
      for (let i = 0; i < features.length; i++) dist += model.weight[i] * (features[i] - c.mean[i]) ** 2;
      if (dist < bestDist) { bestDist = dist; best = c; }
    }
    return best;
  }

  /** Leave-one-out check. Returns {accuracy, worst:{from,to,count}|null}. */
  function checkLessons(lessons) {
    let right = 0;
    const mixups = {};
    lessons.forEach((l, i) => {
      const model = buildModel(lessons.filter((_, j) => j !== i));
      const got = model && classify(model, l.features);
      if (!got) return;
      if (got.slot === l.slot) right++;
      else {
        const key = [l.slot, got.slot].sort().join(",");
        mixups[key] = (mixups[key] || 0) + 1;
      }
    });
    const top = Object.entries(mixups).sort((a, b) => b[1] - a[1])[0];
    return {
      accuracy: lessons.length ? right / lessons.length : 0,
      worst: top ? { slots: top[0].split(",").map(Number), count: top[1] } : null,
    };
  }

  /** Used until at least two drums are taught: low, middle and high knocks. */
  function guessSlot(centroidHz) {
    return centroidHz < 350 ? 0 : centroidHz < 1500 ? 1 : 2;
  }

  /* ---------- Speaker bleed ---------- */

  /** Did the microphone hear the test drum? mic starts when the drum was sent out. */
  function analyseProbe(mic, outPeak, noise, sampleRate) {
    let peak = 0;
    for (let i = 0; i < mic.length; i++) peak = Math.max(peak, Math.abs(mic[i]));
    if (peak < Math.max(noise * 3, 0.003)) return null;
    const level = Math.max(noise * 2, peak * 0.25);
    let i = 0;
    while (Math.abs(mic[i]) < level) i++;
    return { delay: i / sampleRate, gain: peak / Math.max(outPeak, 1e-4) };
  }

  /** Real bleed arrives with the same delay each time; a stray noise does not. */
  function combineProbes(results) {
    const heard = results.filter(Boolean);
    if (heard.length < 2) return null;
    const delay = median(heard.map((r) => r.delay));
    const agree = heard.filter((r) => Math.abs(r.delay - delay) < 0.025);
    if (agree.length < 2) return null;
    return { delay, gain: Math.max(...agree.map((r) => r.gain)) };
  }

  /** Drums re-triggering themselves repeat with a precision no hand has. */
  function looksLikeFeedback(times) {
    if (times.length < 9) return false;
    const t = times.slice(-9);
    const gaps = t.slice(1).map((x, i) => x - t[i]);
    const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    const sd = Math.sqrt(gaps.reduce((a, g) => a + (g - mean) ** 2, 0) / gaps.length);
    return mean < 0.45 && sd < 0.0025;
  }

  /* ---------- The engine ---------- */

  class DrumEngine {
    constructor(sampleRate, emit) {
      this.sr = sampleRate;
      this.emit = emit;
      this.slots = [];
      this.models = null;
      this.window = "balanced";
      this.sensitivity = 0.6;
      this.listening = false;
      this.teachSlot = -1;
      this.volume = 0.9;
      this.volNow = 0.9;
      this.voices = [];
      this.echo = null;
      this.probe = null;

      this.pre = Math.round((PRE_ROLL_MS / 1000) * sampleRate);
      this.maxCollect = this.pre + Math.round((WINDOWS_MS.sure / 1000) * sampleRate);
      this.ring = new Float32Array(this.maxCollect + 8);
      this.ringPos = 0;
      this.hpX = 0; this.hpY = 0;
      this.hpK = Math.exp((-2 * Math.PI * 40) / sampleRate);
      this.bg = 0;
      this.bgK = 1 - Math.exp(-1 / (0.03 * sampleRate));
      this.noise = 0.002;
      this.sinceHit = 1e9;
      this.lastPeak = 0;
      this.collecting = 0; // samples gathered since the onset, 0 = idle
      this.collectGoal = 0;
      this.hitPeak = 0;
      this.onsetFrame = 0;
      this.loudRef = 0.04;

      this.outPeaks = new Float32Array(1024); // one entry per block
      this.block = 0;
      this.meterPeak = 0; this.meterThr = 0; this.meterCount = 0;
    }

    setSlot(i, slot) { this.slots[i] = { rr: 0, ...slot }; }

    baseThreshold() {
      const s = this.sensitivity;
      const floor = 0.05 * Math.pow(0.03, s);
      return Math.max(floor, this.noise * (8 - 5.5 * s));
    }

    bleedThreshold(blockSize) {
      if (!this.echo) return 0;
      const len = this.outPeaks.length;
      const centre = Math.round((this.echo.delay * this.sr) / blockSize);
      const spread = Math.ceil((0.02 * this.sr) / blockSize);
      let peak = 0;
      for (let k = Math.max(0, centre - spread); k <= centre + spread; k++) {
        const at = this.block - k;
        if (k < len && at >= 0) peak = Math.max(peak, this.outPeaks[at % len]);
      }
      return peak * this.echo.gain * 1.8;
    }

    play(slotIndex, velocity, delay) {
      const slot = this.slots[slotIndex];
      if (!slot || !slot.layers) return null;
      const layer = velocity < VELOCITY_LAYERS[0] ? 0 : velocity < VELOCITY_LAYERS[1] ? 1 : 2;
      const takes = slot.layers[layer];
      const rr = slot.rr++ % takes.length;
      const gain = Math.pow(velocity, 1.3);
      if (slot.choke) for (const v of this.voices) if (v.choke === slot.choke) v.fade = v.fade || 1;
      if (this.voices.length >= 24) this.voices.shift();
      this.voices.push({ l: takes[rr].l, r: takes[rr].r, pos: 0, gain, delay, fade: 0, choke: slot.choke });
      return { layer, rr, gain };
    }

    /** Pad clicks and keyboard. */
    strike(slotIndex, velocity, frame) {
      const how = this.play(slotIndex, velocity, 0);
      if (how) this.emit({ type: "hit", slot: slotIndex, velocity, frame, source: "pad", ...how });
    }

    startProbe(slotIndex) {
      const n = Math.round(0.55 * this.sr);
      this.voices.length = 0;
      this.play(slotIndex, 0.8, 0);
      this.probe = { mic: new Float32Array(n), pos: 0, outPeak: 0 };
    }

    finishHit(sampleIndex) {
      const collected = this.collecting;
      const grab = (count) => {
        const out = new Float32Array(count);
        const len = this.ring.length;
        const start = this.ringPos - (collected + this.pre);
        for (let i = 0; i < count; i++) out[i] = this.ring[(((start + i) % len) + len) % len];
        return out;
      };
      const peak = this.hitPeak;
      this.lastPeak = peak;
      this.collecting = 0;

      if (this.teachSlot >= 0) {
        const features = {};
        for (const name of Object.keys(WINDOWS_MS)) {
          const count = this.pre + Math.round((WINDOWS_MS[name] / 1000) * this.sr);
          features[name] = describeHit(grab(count), this.sr).features;
        }
        this.play(this.teachSlot, 0.7, sampleIndex + 1);
        this.emit({ type: "lesson", slot: this.teachSlot, features, peak });
        return;
      }

      const hit = describeHit(grab(collected + this.pre), this.sr);
      const model = this.models && this.models[this.window];
      let slot, velocity;
      if (model) {
        const c = classify(model, hit.features);
        slot = c.slot;
        velocity = 0.72 * Math.pow(peak / c.refPeak, 0.8);
      } else {
        slot = guessSlot(hit.centroidHz);
        this.loudRef = Math.max(peak, this.loudRef * 0.97);
        velocity = 0.9 * Math.pow(peak / this.loudRef, 0.7);
      }
      velocity = Math.min(1, Math.max(0.08, velocity));
      const how = this.play(slot, velocity, sampleIndex + 1);
      if (how) this.emit({ type: "hit", slot, velocity, frame: this.onsetFrame, source: "mic", ...how });
    }

    /** input may be null when there is no microphone. frame = time of sample 0. */
    process(input, outL, outR, frame) {
      const n = outL.length;
      const base = this.baseThreshold();
      const threshold = Math.max(base, this.bleedThreshold(n));
      const refractory = (REFRACTORY_MS / 1000) * this.sr;
      const forget = 0.04 * this.sr;
      let blockPeak = 0;

      if (input) {
        for (let i = 0; i < n; i++) {
          const raw = input[i];
          const x = this.hpK * (this.hpY + raw - this.hpX);
          this.hpX = raw; this.hpY = x;
          this.ring[this.ringPos] = x;
          this.ringPos = (this.ringPos + 1) % this.ring.length;
          const a = Math.abs(x);
          if (a > blockPeak) blockPeak = a;
          this.sinceHit++;

          if (this.probe) {
            if (this.probe.pos < this.probe.mic.length) this.probe.mic[this.probe.pos++] = x;
          } else if (this.collecting) {
            this.collecting++;
            if (a > this.hitPeak) this.hitPeak = a;
            if (this.collecting >= this.collectGoal) this.finishHit(i);
          } else if (this.listening && this.sinceHit > refractory && a > threshold && a > 4 * this.bg &&
                     a > 0.5 * this.lastPeak * Math.exp(-this.sinceHit / forget)) {
            this.sinceHit = 0;
            this.collecting = 1;
            const ms = this.teachSlot >= 0 ? WINDOWS_MS.sure : WINDOWS_MS[this.window];
            this.collectGoal = Math.round((ms / 1000) * this.sr);
            this.hitPeak = a;
            this.onsetFrame = frame + i;
          }
          this.bg += (a - this.bg) * this.bgK;
        }
        // Follow the room's background noise, but not the hits or our own drums.
        if (this.sinceHit > 0.3 * this.sr && !this.probe && threshold <= base) {
          const rate = blockPeak > this.noise ? 0.01 : 0.05;
          this.noise += (Math.min(blockPeak, this.noise * 4 + 0.001) - this.noise) * rate;
        }
      }

      this.mix(outL, outR, n);

      this.meterPeak = Math.max(this.meterPeak, blockPeak);
      this.meterThr = Math.max(this.meterThr, threshold);
      if (++this.meterCount * n >= 0.02 * this.sr) {
        this.emit({ type: "meter", peak: this.meterPeak, threshold: this.meterThr, frame: frame + n });
        this.meterPeak = this.meterThr = this.meterCount = 0;
      }
      if (this.probe && this.probe.pos >= this.probe.mic.length) {
        const p = this.probe;
        this.probe = null;
        this.sinceHit = 0;
        this.emit({ type: "probe", mic: p.mic, outPeak: p.outPeak });
      }
    }

    mix(outL, outR, n) {
      outL.fill(0); outR.fill(0);
      const fadeStep = 1 / (0.012 * this.sr);
      for (const v of this.voices) {
        for (let i = v.delay; i < n && v.pos < v.l.length; i++, v.pos++) {
          let g = v.gain;
          if (v.fade) {
            v.fade -= fadeStep;
            if (v.fade <= 0) { v.pos = v.l.length; break; }
            g *= v.fade;
          }
          outL[i] += v.l[v.pos] * g;
          outR[i] += v.r[v.pos] * g;
        }
        v.delay = 0;
      }
      this.voices = this.voices.filter((v) => v.pos < v.l.length);
      const step = (this.volume - this.volNow) / n;
      let peak = 0;
      for (let i = 0; i < n; i++) {
        this.volNow += step;
        outL[i] = softLimit(outL[i] * this.volNow);
        outR[i] = softLimit(outR[i] * this.volNow);
        peak = Math.max(peak, Math.abs(outL[i]), Math.abs(outR[i]));
      }
      this.outPeaks[this.block % this.outPeaks.length] = peak;
      this.block++;
      if (this.probe) this.probe.outPeak = Math.max(this.probe.outPeak, peak);
    }
  }

  function softLimit(x) {
    const a = Math.abs(x);
    return a < 0.7 ? x : Math.sign(x) * (0.7 + 0.29 * Math.tanh((a - 0.7) / 0.29));
  }

  return {
    WINDOWS_MS, DrumEngine, describeHit, buildModel, classify, checkLessons,
    analyseProbe, combineProbes, looksLikeFeedback, softLimit, median,
  };
}

/** Runs on the audio thread. `E` is what drumEngineModule() returns. */
function registerDrumWorklet(E) {
  registerProcessor("table-drums", class extends AudioWorkletProcessor {
    constructor() {
      super();
      this.engine = new E.DrumEngine(sampleRate, (m) => this.port.postMessage(m));
      this.silentR = new Float32Array(128);
      this.port.onmessage = ({ data }) => {
        const e = this.engine;
        if (data.type === "set") Object.assign(e, data.values);
        else if (data.type === "slot") e.setSlot(data.index, data.slot);
        else if (data.type === "strike") e.strike(data.slot, data.velocity, currentFrame);
        else if (data.type === "probe") e.startProbe(data.slot);
        else if (data.type === "hush") e.voices.length = 0;
      };
    }
    process(inputs, outputs) {
      const out = outputs[0];
      const right = out[1] || this.silentR;
      this.engine.process((inputs[0] && inputs[0][0]) || null, out[0], right, currentFrame);
      return true;
    }
  });
}

if (typeof module !== "undefined") module.exports = drumEngineModule();

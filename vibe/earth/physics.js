/*
 * Layered-Earth gravity model and orbit integrator.
 *
 * Earth is a fixed sphere made of concentric shells of uniform density.
 * Matter passes through it freely ("dark matter" Earth), but its gravity is
 * that of the real mass distribution. By the shell theorem, an object at
 * distance r from the center is pulled only by the mass inside radius r.
 *
 * All quantities are SI (metres, seconds, kilograms).
 * Works in the browser (window.EarthPhysics) and in Node (module.exports).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.EarthPhysics = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const G = 6.674e-11;            // gravitational constant, m^3 kg^-1 s^-2
  const KM = 1000;
  const FOUR_THIRDS_PI = (4 / 3) * Math.PI;

  // From the center outward. density in g/cm^3, thickness in km.
  const LAYER_DEFS = [
    { key: 'inner', name: 'Inner core',   density: 12.9, thicknessKm: 1221, rgb: [246, 211, 107] },
    { key: 'outer', name: 'Outer core',   density: 11.0, thicknessKm: 2249, rgb: [222, 140, 46] },
    { key: 'lower', name: 'Lower mantle', density: 5.0,  thicknessKm: 2161, rgb: [168, 70, 42] },
    { key: 'upper', name: 'Upper mantle', density: 3.9,  thicknessKm: 715,  rgb: [196, 96, 58] },
    { key: 'crust', name: 'Crust',        density: 2.5,  thicknessKm: 25,   rgb: [128, 150, 96] },
  ];

  const layers = [];
  let rAcc = 0;
  let mAcc = 0;
  for (const d of LAYER_DEFS) {
    const rIn = rAcc;
    const rOut = rAcc + d.thicknessKm * KM;
    const rho = d.density * 1000; // kg/m^3
    const mass = FOUR_THIRDS_PI * rho * (rOut ** 3 - rIn ** 3);
    layers.push(Object.assign({}, d, {
      rIn,
      rOut,
      rho,
      mass,
      massBelow: mAcc,
      // Inside this layer: g(r) = G*C/r^2 + (4/3)*pi*G*rho*r
      C: mAcc - FOUR_THIRDS_PI * rho * rIn ** 3,
    }));
    mAcc += mass;
    rAcc = rOut;
  }

  const R = rAcc;      // Earth radius (6371 km)
  const M = mAcc;      // total mass of the model
  const GM = G * M;
  const K_CENTER = FOUR_THIRDS_PI * G * layers[0].rho; // G*M(r)/r^3 as r -> 0

  // integral of g(r) dr from a to b, both inside layer L
  function integralG(L, a, b) {
    const t1 = L.C !== 0 ? G * L.C * (1 / a - 1 / b) : 0;
    const t2 = (2 / 3) * Math.PI * G * L.rho * (b * b - a * a);
    return t1 + t2;
  }

  // Gravitational potential at each layer boundary (zero at infinity).
  {
    let phi = -GM / R;
    for (let i = layers.length - 1; i >= 0; i--) {
      const L = layers[i];
      L.phiOut = phi;
      phi -= integralG(L, L.rIn, L.rOut);
      L.phiIn = phi;
    }
  }

  /** Index of the layer containing radius r, or -1 if outside Earth. */
  function layerIndex(r) {
    for (let i = 0; i < layers.length; i++) if (r < layers[i].rOut) return i;
    return -1;
  }

  /** Mass enclosed within radius r (kg). */
  function massWithin(r) {
    if (r >= R) return M;
    const L = layers[layerIndex(r)];
    return L.massBelow + FOUR_THIRDS_PI * L.rho * (r * r * r - L.rIn ** 3);
  }

  /** Magnitude of gravitational acceleration at radius r (m/s^2). */
  function gravityAt(r) {
    if (r <= 0) return 0;
    return (G * massWithin(r)) / (r * r);
  }

  /** G*M(r)/r^3 — acceleration vector is -k * position. Finite at r = 0. */
  function kAt(r) {
    if (r >= R) return GM / (r * r * r);
    if (r < 1) return K_CENTER;
    for (let i = 0; i < layers.length; i++) {
      const L = layers[i];
      if (r < L.rOut) {
        const r3 = r * r * r;
        return (G * (L.massBelow + FOUR_THIRDS_PI * L.rho * (r3 - L.rIn * L.rIn * L.rIn))) / r3;
      }
    }
    return GM / (r * r * r);
  }

  /** Gravitational potential at radius r (J/kg), zero at infinity. */
  function potentialAt(r) {
    if (r >= R) return -GM / r;
    const L = layers[layerIndex(r)];
    return L.phiOut - integralG(L, r, L.rOut);
  }

  /** Speed needed for a circular orbit at radius r (m/s). */
  function circularSpeed(r) {
    return Math.sqrt(gravityAt(r) * r);
  }

  /** Speed needed to escape to infinity from radius r (m/s). */
  function escapeSpeed(r) {
    return Math.sqrt(-2 * potentialAt(r));
  }

  /** Same total mass spread uniformly — used only for comparison plots. */
  function uniformGravityAt(r) {
    return r < R ? (GM * r) / (R * R * R) : GM / (r * r);
  }

  // ---------------------------------------------------------------------
  // Integrator: velocity Verlet (kick-drift-kick) with an adaptive step.
  // ---------------------------------------------------------------------
  const ETA = 0.004;

  function createBody(x, y, vx, vy) {
    const k = kAt(Math.sqrt(x * x + y * y));
    return { x, y, vx, vy, ax: -k * x, ay: -k * y };
  }

  /** Suggested time step for the body's current state (s). */
  function stepSize(b, eta) {
    const e = eta || ETA;
    const r = Math.sqrt(b.x * b.x + b.y * b.y);
    const v = Math.sqrt(b.vx * b.vx + b.vy * b.vy);
    // a fraction of the local dynamical time 1/sqrt(G*M(r)/r^3)...
    const dtDyn = e / Math.sqrt(kAt(r));
    // ...and never move more than ~2 % of the distance to the center per step
    const dtMove = (5 * e * Math.max(r, 200 * KM)) / (v + 1e-9);
    return dtDyn < dtMove ? dtDyn : dtMove;
  }

  function step(b, dt) {
    const h = 0.5 * dt;
    b.vx += b.ax * h;
    b.vy += b.ay * h;
    b.x += b.vx * dt;
    b.y += b.vy * dt;
    const k = kAt(Math.sqrt(b.x * b.x + b.y * b.y));
    b.ax = -k * b.x;
    b.ay = -k * b.y;
    b.vx += b.ax * h;
    b.vy += b.ay * h;
  }

  /** Specific orbital energy (J/kg). */
  function energy(b) {
    return 0.5 * (b.vx * b.vx + b.vy * b.vy) + potentialAt(Math.sqrt(b.x * b.x + b.y * b.y));
  }

  return {
    G, KM, R, M, GM, K_CENTER, layers,
    layerIndex, massWithin, gravityAt, kAt, potentialAt,
    circularSpeed, escapeSpeed, uniformGravityAt,
    createBody, stepSize, step, energy,
  };
});

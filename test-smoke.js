'use strict';

/* Headless smoke test: runs the simulation in node without a browser.
   Checks terrain safety guarantees and basic playability. */

const { makeTerrain, Sim, P } = require('./game.js');

let failures = 0;

function check(name, cond, detail) {
    if (cond) {
        console.log(`  ok    ${name}`);
    } else {
        failures++;
        console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`);
    }
}

/* ---- terrain: continuous, bounded slope, deterministic, infinite ---- */
console.log('terrain');
for (const seed of [1, 42, 987654321, -7]) {
    const t = makeTerrain(seed);
    let maxSlope = 0;
    let maxJump = 0;
    for (let x = 0; x < 5000; x += 0.05) {
        const s = Math.abs(t.slopeAt(x));
        if (s > maxSlope) { maxSlope = s; }
        const j = Math.abs(t.heightAt(x + 0.01) - t.heightAt(x));
        if (j > maxJump) { maxJump = j; }
        if (!isFinite(t.heightAt(x))) { maxJump = Infinity; break; }
    }
    // passability is guaranteed by drive+lowGear (26 m/s^2) > gravity (19):
    // any slope is climbable from a standstill. The bound below just keeps
    // the terrain visually sane (no near-vertical walls).
    check(`seed ${seed}: max slope ${maxSlope.toFixed(2)} < 1.75 (no walls)`, maxSlope < 1.75);
    check(`seed ${seed}: continuous (max 1cm-step jump ${maxJump.toFixed(4)}m)`, maxJump < 0.03);
    check(`seed ${seed}: deterministic`, t.heightAt(1234.567) === makeTerrain(seed).heightAt(1234.567));
    check(`seed ${seed}: finite far out (x=1e6)`, isFinite(t.heightAt(1e6)));
}

/* ---- riding: full throttle makes steady forward progress, no NaN ---- */
console.log('riding');
{
    const sim = new Sim(42);
    const input = { throttle: true, brake: false, lean: 0, boost: false };
    const dt = 1 / 120;
    for (let i = 0; i < 60 * 120; i++) {
        sim.step(dt, input);
    }
    const c = sim.center();
    check(`travels forward (x=${c.x.toFixed(0)}m after 60s)`, c.x > 400);
    check('no NaN in state', isFinite(c.x) && isFinite(c.y) && isFinite(sim.angle()));
}

/* ---- tricks: backflip lean while airborne accumulates negative spin ---- */
console.log('tricks');
{
    const sim = new Sim(7);
    const dt = 1 / 120;
    // build speed, then aim for exactly one backflip per jump like a player would
    let maxBackSpin = 0;
    let scored = false;
    for (let i = 0; i < 120 * 120; i++) {
        let lean = 0;
        if (sim.airborne) {
            const remaining = -2 * Math.PI - sim.spinAccum;
            lean = remaining < -0.5 ? -1 : remaining > 0.5 ? 1 : 0;
        }
        const input = {
            throttle: !sim.airborne,
            brake: false,
            lean,
            boost: i % 600 < 240, // pulse boost to launch off hills
        };
        sim.step(dt, input);
        if (sim.airborne && -sim.spinAccum > maxBackSpin) { maxBackSpin = -sim.spinAccum; }
        for (const e of sim.events) {
            if (e.type === 'score') { scored = true; }
        }
        sim.events.length = 0;
    }
    check(`lean-back spins the bike backwards (max ${(maxBackSpin / (2 * Math.PI)).toFixed(2)} rotations)`, maxBackSpin > Math.PI);
    check(`landed at least one scoring jump (score=${sim.score})`, scored && sim.score > 0);
    check('no NaN after 2 min of chaos', isFinite(sim.center().x) && isFinite(sim.angle()));
}

/* ---- abuse: random mashed inputs never break the sim ---- */
console.log('abuse');
{
    const sim = new Sim(-12345);
    const dt = 1 / 120;
    let r = 1;
    const rand = () => (r = (r * 48271) % 2147483647) / 2147483647;
    for (let i = 0; i < 90 * 120; i++) {
        sim.step(dt, {
            throttle: rand() < 0.6,
            brake: rand() < 0.15,
            lean: rand() < 0.3 ? (rand() < 0.5 ? -1 : 1) : 0,
            boost: rand() < 0.3,
        });
    }
    const c = sim.center();
    check('survives 90s of random input mashing', isFinite(c.x) && isFinite(c.y));
    check(`boost meter stays in [0,1] (${sim.boost.toFixed(2)})`, sim.boost >= 0 && sim.boost <= 1);
    check('wheelbase stays rigid', Math.abs(Math.hypot(sim.front.x - sim.rear.x, sim.front.y - sim.rear.y) - P.wheelBase) < 0.05);
}

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) FAILED`);
process.exit(failures === 0 ? 0 : 1);

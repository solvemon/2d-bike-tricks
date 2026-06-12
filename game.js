'use strict';

/* =====================================================================
   Trickster Bike — casual 2D physics bike with trick scoring.

   Simulation runs in plain world units (meters, seconds, y points DOWN
   like screen space). Terrain is a pure function of x built from slope-
   bounded value noise: infinite, deterministic, and nothing is stored,
   so off-screen track costs no memory at all.
   ===================================================================== */

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const TAU = Math.PI * 2;

/* ===================== terrain ===================== */

function makeTerrain(seed) {

    function hash(n, salt) {
        let h = Math.imul(n ^ salt, 374761393) + Math.imul(seed, 668265263);
        h = Math.imul(h ^ (h >>> 13), 1274126177);
        h ^= h >>> 16;
        return (h >>> 0) / 4294967296;
    }

    function smooth(t) {
        return t * t * (3 - 2 * t);
    }

    function noise(x, wavelength, salt) {
        const fx = x / wavelength;
        const xi = Math.floor(fx);
        const t = smooth(fx - xi);
        return lerp(hash(xi, salt), hash(xi + 1, salt), t) * 2 - 1;
    }

    // Octave amplitudes vs wavelengths keep the worst-case slope around
    // 45 degrees, so the track never produces walls or overhangs.
    function heightAt(x) {
        const ramp = clamp((x - 10) / 55, 0, 1);
        let e = 0;
        e += noise(x, 85, 101) * 10;
        e += noise(x, 32, 202) * 8.5;
        e += noise(x, 13, 303) * 3.4;
        e += noise(x, 6.5, 404) * 0.9;
        return -e * ramp; // y-down: higher ground = smaller y
    }

    function slopeAt(x) {
        return (heightAt(x + 0.4) - heightAt(x - 0.4)) / 0.8;
    }

    return { heightAt, slopeAt, noise, seed };
}

/* ===================== bike physics ===================== */

const P = {
    wheelRadius: 0.38,
    wheelBase: 1.55,
    gravity: 19,        // soft, floaty arcade gravity = longer airs
    drive: 17,          // ground acceleration (m/s^2)
    lowGear: 9,         // extra drive that fades out by 8 m/s; drive+lowGear > gravity
                        // guarantees every slope is climbable from a standstill
    maxDriveSpeed: 26,  // drive stops helping past this; gravity/boost still can
    brake: 8,           // tangential velocity damping rate while braking (1/s)
    rollFriction: 0.3,  // rolling resistance rate (1/s)
    airDrag: 0.15,      // velocity damping rate (1/s)
    leanAccel: 42,      // wheel acceleration applied as a spin couple
    maxSpin: 9.5,       // rad/s cap so flips stay controllable
    boostAccel: 21,
    boostDrain: 0.55,   // per second
    boostRegen: 0.20,   // per second, grounded only
    minAirTime: 0.45,   // shorter hops don't score
};

class Sim {

    constructor(seed) {
        this.terrain = makeTerrain(seed);
        this.time = 0;
        this.score = 0;
        this.boost = 1;
        this.comboCount = 0;
        this.comboTimer = 0;
        this.crashTimer = 0;
        this.events = []; // renderer drains these for popups
        this.spawn(4);
    }

    spawn(x, v = 0) {
        // seat the bike along the ground tangent: placing each wheel at its
        // own ground height on a slope violates the rigid wheelbase and the
        // constraint solver catapults the bike when it snaps back
        const t = this.terrain;
        const s = t.slopeAt(x);
        const l = Math.hypot(1, s);
        const nx = s / l, ny = -1 / l;
        const tx = 1 / l, ty = s / l;
        const r = P.wheelRadius;
        this.rear = this.makeWheel(x + nx * r, t.heightAt(x) + ny * r);
        this.front = this.makeWheel(this.rear.x + tx * P.wheelBase, this.rear.y + ty * P.wheelBase);
        for (const w of [this.rear, this.front]) {
            w.px = w.x - tx * v * this.lastH;
            w.py = w.y - ty * v * this.lastH;
        }
        this.airborne = false;
        this.airTime = 0;
        this.spinAccum = 0;
        this.prevAngle = this.angle();
        this.distance = 0; // wheel-spin odometer for rendering spokes
    }

    makeWheel(x, y) {
        return { x, y, px: x, py: y, sinceContact: 99 };
    }

    angle() {
        return Math.atan2(this.front.y - this.rear.y, this.front.x - this.rear.x);
    }

    center() {
        return { x: (this.rear.x + this.front.x) / 2, y: (this.rear.y + this.front.y) / 2 };
    }

    speed() {
        const vx = (this.rear.x - this.rear.px + this.front.x - this.front.px) / 2;
        const vy = (this.rear.y - this.rear.py + this.front.y - this.front.py) / 2;
        return Math.hypot(vx, vy) / this.lastH;
    }

    /* input: {throttle, brake, lean (-1 back .. +1 forward), boost} */
    step(dt, input) {
        const SUB = 5;
        const h = dt / SUB;
        this.lastH = h;
        for (let i = 0; i < SUB; i++) {
            this.substep(h, input);
        }
        this.time += dt;
        this.afterStep(dt, input);
    }

    substep(h, input) {
        const t = this.terrain;
        const rear = this.rear, front = this.front;

        // bike axis and its perpendicular (screen-up when upright)
        let ax = front.x - rear.x, ay = front.y - rear.y;
        const al = Math.hypot(ax, ay) || 1;
        ax /= al; ay /= al;
        const upx = ay, upy = -ax;

        const grounded = rear.sinceContact < 0.06 || front.sinceContact < 0.06;

        // accelerations
        let rax = 0, ray = P.gravity;
        let fax = 0, fay = P.gravity;

        if (grounded && input.throttle) {
            const cx = (rear.x + front.x) / 2;
            const s = t.slopeAt(cx);
            const l = Math.hypot(1, s);
            const tx = 1 / l, ty = s / l;
            const vx = (rear.x - rear.px + front.x - front.px) / (2 * h);
            const fwd = vx * tx + ((rear.y - rear.py + front.y - front.py) / (2 * h)) * ty;
            if (fwd < P.maxDriveSpeed) {
                const a = P.drive + P.lowGear * (1 - clamp(fwd / 8, 0, 1));
                rax += tx * a; ray += ty * a;
                fax += tx * a; fay += ty * a;
            }
        }

        // lean: equal/opposite forces on the wheels form a pure spin couple,
        // pushing the front wheel "down" relative to the frame when leaning forward
        if (input.lean !== 0 && this.crashTimer <= 0) {
            const spin = this.angularVelocity(h);
            if (Math.abs(spin) < P.maxSpin || Math.sign(spin) !== Math.sign(input.lean)) {
                const k = P.leanAccel * input.lean;
                fax -= upx * k; fay -= upy * k;
                rax += upx * k; ray += upy * k;
            }
        }

        if (input.boost && this.boost > 0 && this.crashTimer <= 0) {
            rax += ax * P.boostAccel; ray += ay * P.boostAccel;
            fax += ax * P.boostAccel; fay += ay * P.boostAccel;
        }

        this.integrate(rear, rax, ray, h, input);
        this.integrate(front, fax, fay, h, input);

        // distance constraint (rigid frame)
        for (let k = 0; k < 2; k++) {
            const dx = front.x - rear.x, dy = front.y - rear.y;
            const d = Math.hypot(dx, dy) || 1;
            const corr = (d - P.wheelBase) / d * 0.5;
            rear.x += dx * corr; rear.y += dy * corr;
            front.x -= dx * corr; front.y -= dy * corr;
        }

        this.collideWheel(rear, h, input);
        this.collideWheel(front, h, input);
        this.collideFrame(h);

        rear.sinceContact += h;
        front.sinceContact += h;
    }

    integrate(w, axx, ayy, h, input) {
        const damp = 1 - P.airDrag * h;
        const nx = w.x + (w.x - w.px) * damp + axx * h * h;
        const ny = w.y + (w.y - w.py) * damp + ayy * h * h;
        w.px = w.x; w.py = w.y;
        w.x = nx; w.y = ny;
    }

    angularVelocity(h) {
        const r = this.rear, f = this.front;
        let ax = f.x - r.x, ay = f.y - r.y;
        const al = Math.hypot(ax, ay) || 1;
        ax /= al; ay /= al;
        const rvx = (f.x - f.px - (r.x - r.px)) / h;
        const rvy = (f.y - f.py - (r.y - r.py)) / h;
        return (rvx * -ay + rvy * ax) / al;
    }

    collideWheel(w, h, input) {
        const t = this.terrain;
        const gy = t.heightAt(w.x);
        const s = t.slopeAt(w.x);
        const l = Math.hypot(1, s);
        const nx = s / l, ny = -1 / l;       // ground normal, pointing up-screen
        const dist = (gy - w.y) / l;          // signed distance, positive above ground
        if (dist >= P.wheelRadius) {
            return;
        }

        // velocity BEFORE projection — projecting first would turn the
        // position correction into a huge injected velocity (verlet reads
        // any position jump as motion), catapulting the bike on deep contacts
        let vx = w.x - w.px, vy = w.y - w.py;

        // push out along the normal
        const pen = P.wheelRadius - dist;
        w.x += nx * pen;
        w.y += ny * pen;

        // remove inward normal velocity, damp tangential (rolling friction / brake)
        const vn = vx * nx + vy * ny;
        if (vn < 0) {
            vx -= vn * nx;
            vy -= vn * ny;
        }
        const friction = (input.brake ? P.brake : P.rollFriction) * this.lastH;
        const tx = -ny, ty = nx;
        const vt = vx * tx + vy * ty;
        vx -= vt * friction * tx;
        vy -= vt * friction * ty;
        w.px = w.x - vx;
        w.py = w.y - vy;

        this.distance += Math.abs(vt);
        w.sinceContact = -this.lastH; // reset (incremented right after)
    }

    collideFrame(h) {
        // keep the frame midpoint from sinking into sharp valleys
        const c = this.center();
        const t = this.terrain;
        const gy = t.heightAt(c.x);
        const s = t.slopeAt(c.x);
        const l = Math.hypot(1, s);
        const dist = (gy - c.y) / l;
        const r = 0.30;
        if (dist < r) {
            const pen = (r - dist) * 0.5;
            const nx = s / l, ny = -1 / l;
            for (const w of [this.rear, this.front]) {
                w.x += nx * pen; w.y += ny * pen;
                w.px += nx * pen; w.py += ny * pen;
            }
        }
    }

    afterStep(dt, input) {
        const rear = this.rear, front = this.front;
        const wasAirborne = this.airborne;
        this.airborne = Math.min(rear.sinceContact, front.sinceContact) > 0.12;

        // accumulate rotation while in the air
        const a = this.angle();
        let da = a - this.prevAngle;
        if (da > Math.PI) { da -= TAU; }
        if (da < -Math.PI) { da += TAU; }
        this.prevAngle = a;

        if (this.airborne) {
            this.airTime += dt;
            this.spinAccum += da;
        }

        if (!wasAirborne && this.airborne) {
            this.airTime = 0;
            this.spinAccum = 0;
        }

        if (wasAirborne && !this.airborne) {
            this.land();
        }

        this.checkHeadCrash();

        if (this.crashTimer > 0) {
            this.crashTimer -= dt;
        }
        if (this.comboTimer > 0 && !this.airborne) {
            this.comboTimer -= dt;
            if (this.comboTimer <= 0) {
                this.comboCount = 0;
            }
        }

        // boost meter
        if (input.boost && this.boost > 0 && this.crashTimer <= 0) {
            this.boost = Math.max(0, this.boost - P.boostDrain * dt);
        } else if (!this.airborne) {
            this.boost = Math.min(1, this.boost + P.boostRegen * dt);
        }
    }

    land() {
        if (this.airTime < P.minAirTime) {
            return;
        }

        // upside-down landing = crash
        const a = this.angle();
        const c = this.center();
        const s = this.terrain.slopeAt(c.x);
        const groundAngle = Math.atan2(s, 1);
        let rel = a - groundAngle;
        while (rel > Math.PI) { rel -= TAU; }
        while (rel < -Math.PI) { rel += TAU; }
        if (Math.abs(rel) > Math.PI * 0.6) {
            this.crash();
            return;
        }

        const flips = Math.floor((Math.abs(this.spinAccum) + 0.6) / TAU);
        const airPts = Math.round(this.airTime * this.airTime * 45);
        let flipPts = 0;
        for (let i = 1; i <= flips; i++) {
            flipPts += 100 + i * 50;
        }

        let pts = airPts + flipPts;
        let label = '';
        if (flips > 0) {
            const names = ['', '', 'Double ', 'Triple ', 'Quad ', 'Mega '];
            const dir = this.spinAccum > 0 ? 'Frontflip' : 'Backflip';
            label = (names[Math.min(flips, 5)] || 'Mega ') + dir;
            if (this.airTime > 1.6) {
                label += ' + Big Air';
                pts = Math.round(pts * 1.3);
            }
        } else if (this.airTime > 1.2) {
            label = 'Big Air';
        } else {
            label = 'Air';
        }

        if (pts <= 0) {
            return;
        }

        this.comboCount = this.comboTimer > 0 ? this.comboCount + 1 : 1;
        this.comboTimer = 3.5;
        const mult = Math.min(1 + (this.comboCount - 1) * 0.5, 4);
        pts = Math.round(pts * mult);
        this.score += pts;

        this.events.push({
            type: 'score', pts, label,
            combo: this.comboCount,
            x: c.x, y: c.y,
        });
    }

    checkHeadCrash() {
        if (this.crashTimer > 0) {
            return;
        }
        const c = this.center();
        let ax = this.front.x - this.rear.x, ay = this.front.y - this.rear.y;
        const al = Math.hypot(ax, ay) || 1;
        const hx = c.x + (ay / al) * 1.05;
        const hy = c.y + (-ax / al) * 1.05;
        const t = this.terrain;
        const l = Math.hypot(1, t.slopeAt(hx));
        if ((t.heightAt(hx) - hy) / l < 0.18) {
            this.crash();
        }
    }

    crash() {
        this.crashTimer = 0.6;
        this.comboCount = 0;
        this.comboTimer = 0;
        const c = this.center();
        this.events.push({ type: 'crash', x: c.x, y: c.y });

        // soft respawn: upright on the ground, keep decent momentum so a
        // crash on a steep climb never strands you sliding back downhill
        const v = Math.max(6, (this.rear.x - this.rear.px) / this.lastH * 0.3);
        this.spawn(c.x, v);
    }
}

Sim.prototype.lastH = 1 / 600;

/* ===================== renderer / game shell ===================== */

if (typeof window !== 'undefined') {

    const COLORS = {
        skyTop: '#355C7D',
        skyMid: '#6C5B7B',
        skyHorizon: '#F8B195',
        sun: '#FFE3C8',
        hillFar: 'rgba(108, 91, 123, 0.55)',
        hillNear: 'rgba(76, 58, 99, 0.75)',
        groundTop: '#3B5A55',
        groundDeep: '#1F2E37',
        groundLine: '#7FE7C4',
        groundDots: 'rgba(180, 230, 210, 0.25)',
        frame: '#FF6B6B',
        wheel: '#22303A',
        rim: '#F8B195',
        rider: '#FFE8D6',
        riderAccent: '#4ECDC4',
        flame1: '#FFD93D',
        flame2: '#FF6B6B',
        text: '#FFF8F0',
    };
    const FONT = '"Avenir Next", "Trebuchet MS", system-ui, sans-serif';

    const canvas = document.getElementById('game');
    const ctx = canvas.getContext('2d');
    let W = 0, H = 0, DPR = 1;

    function resize() {
        DPR = Math.min(window.devicePixelRatio || 1, 2);
        W = window.innerWidth;
        H = window.innerHeight;
        canvas.width = W * DPR;
        canvas.height = H * DPR;
        canvas.style.width = W + 'px';
        canvas.style.height = H + 'px';
    }
    window.addEventListener('resize', resize);
    resize();

    /* ---------- music ----------
       Browsers only allow audio after a user gesture, so the playlist
       starts on the first keypress: title track once, then level tracks
       cycling forever. (ending.ogg is converted and ready for a future
       game-over screen.) */
    const PLAYLIST = ['music/title.ogg', 'music/level1.ogg', 'music/level2.ogg', 'music/level3.ogg'];
    let trackIndex = 0;
    let currentTrack = null;
    let musicMuted = false;

    function playNextTrack() {
        currentTrack = new Audio(PLAYLIST[trackIndex]);
        currentTrack.volume = 0.4;
        currentTrack.muted = musicMuted;
        currentTrack.addEventListener('ended', playNextTrack);
        currentTrack.play().catch(() => {});
        // after the title track, cycle the three level tracks forever
        trackIndex = trackIndex >= PLAYLIST.length - 1 ? 1 : trackIndex + 1;
    }

    /* ---------- input ---------- */
    const keys = {};
    let hasInteracted = false;
    window.addEventListener('keydown', (e) => {
        keys[e.code] = true;
        if (!hasInteracted) {
            hasInteracted = true;
            playNextTrack();
        }
        if (e.code === 'Space') {
            e.preventDefault();
        }
        if (e.code === 'KeyR') {
            startGame();
        }
        if (e.code === 'KeyM') {
            musicMuted = !musicMuted;
            if (currentTrack) {
                currentTrack.muted = musicMuted;
            }
        }
    });
    window.addEventListener('keyup', (e) => { keys[e.code] = false; });

    function readInput() {
        return {
            throttle: !!(keys.KeyW || keys.ArrowUp),
            brake: !!(keys.KeyS || keys.ArrowDown),
            lean: (keys.KeyD || keys.ArrowRight ? 1 : 0) - (keys.KeyA || keys.ArrowLeft ? 1 : 0),
            boost: !!keys.Space,
        };
    }

    /* ---------- game state ---------- */
    let sim, popups, cam, startTime;

    function startGame() {
        // debug helpers: ?seed=N for a fixed track, ?x=N to spawn further out
        const params = new URLSearchParams(location.search);
        const seed = params.has('seed') ? +params.get('seed') : (Math.random() * 0xffffffff) | 0;
        sim = new Sim(seed);
        if (params.has('x')) {
            sim.spawn(+params.get('x'));
        }
        popups = [];
        cam = { x: sim.center().x, y: sim.center().y, pxm: 42 };
        startTime = performance.now() / 1000;
    }
    startGame();

    /* ---------- background helpers ---------- */
    const bgTerrainFar = makeTerrain(7777);
    const bgTerrainNear = makeTerrain(8888);

    function drawSky() {
        const g = ctx.createLinearGradient(0, 0, 0, H);
        g.addColorStop(0, COLORS.skyTop);
        g.addColorStop(0.55, COLORS.skyMid);
        g.addColorStop(1, COLORS.skyHorizon);
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, W, H);

        // sun with soft glow
        const sx = W * 0.72, sy = H * 0.38, sr = Math.min(W, H) * 0.07;
        const glow = ctx.createRadialGradient(sx, sy, sr * 0.3, sx, sy, sr * 4);
        glow.addColorStop(0, 'rgba(255, 227, 200, 0.55)');
        glow.addColorStop(1, 'rgba(255, 227, 200, 0)');
        ctx.fillStyle = glow;
        ctx.fillRect(sx - sr * 4, sy - sr * 4, sr * 8, sr * 8);
        ctx.fillStyle = COLORS.sun;
        ctx.beginPath();
        ctx.arc(sx, sy, sr, 0, TAU);
        ctx.fill();
    }

    function drawHillLayer(terrain, parallax, baseY, amp, color) {
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(0, H);
        const step = 10;
        for (let px = 0; px <= W + step; px += step) {
            const wx = (px / W) * 220 + cam.x * parallax;
            const e = terrain.noise(wx, 60, 11) * amp + terrain.noise(wx, 21, 22) * amp * 0.3;
            ctx.lineTo(px, baseY - e);
        }
        ctx.lineTo(W + step, H);
        ctx.closePath();
        ctx.fill();
    }

    /* ---------- world <-> screen ---------- */
    function toScreen(wx, wy) {
        return {
            x: (wx - cam.x) * cam.pxm + W * 0.42,
            y: (wy - cam.y) * cam.pxm + H * 0.58,
        };
    }

    function drawGround() {
        const t = sim.terrain;
        const leftX = cam.x - (W * 0.42) / cam.pxm - 2;
        const rightX = cam.x + (W * 0.58) / cam.pxm + 2;
        const step = Math.max(0.1, 5 / cam.pxm);

        // filled body
        const g = ctx.createLinearGradient(0, 0, 0, H);
        g.addColorStop(0.3, COLORS.groundTop);
        g.addColorStop(1, COLORS.groundDeep);
        ctx.fillStyle = g;
        ctx.beginPath();
        let first = true;
        for (let x = leftX; x <= rightX; x += step) {
            const p = toScreen(x, t.heightAt(x));
            if (first) { ctx.moveTo(p.x, p.y); first = false; }
            else { ctx.lineTo(p.x, p.y); }
        }
        ctx.lineTo(W + 20, H + 20);
        ctx.lineTo(-20, H + 20);
        ctx.closePath();
        ctx.fill();

        // glowing surface line
        ctx.strokeStyle = COLORS.groundLine;
        ctx.lineWidth = Math.max(2.5, cam.pxm * 0.07);
        ctx.lineCap = 'round';
        ctx.shadowColor = COLORS.groundLine;
        ctx.shadowBlur = 8;
        ctx.beginPath();
        first = true;
        for (let x = leftX; x <= rightX; x += step) {
            const p = toScreen(x, t.heightAt(x));
            if (first) { ctx.moveTo(p.x, p.y); first = false; }
            else { ctx.lineTo(p.x, p.y); }
        }
        ctx.stroke();
        ctx.shadowBlur = 0;

        // surface dots for a sense of speed
        ctx.fillStyle = COLORS.groundDots;
        const dotSpacing = 2.5;
        for (let x = Math.ceil(leftX / dotSpacing) * dotSpacing; x <= rightX; x += dotSpacing) {
            const p = toScreen(x, t.heightAt(x) + 0.45);
            ctx.beginPath();
            ctx.arc(p.x, p.y, cam.pxm * 0.05, 0, TAU);
            ctx.fill();
        }
    }

    function drawBike(input, now) {
        const r = sim.rear, f = sim.front;
        const rp = toScreen(r.x, r.y);
        const fp = toScreen(f.x, f.y);
        const wr = P.wheelRadius * cam.pxm;
        const a = sim.angle();
        const cx = (rp.x + fp.x) / 2, cy = (rp.y + fp.y) / 2;
        const upx = Math.sin(a), upy = -Math.cos(a); // screen-up relative to bike

        // boost flame
        if (input.boost && sim.boost > 0 && sim.crashTimer <= 0) {
            const flick = 0.7 + 0.3 * Math.sin(now * 40);
            const bx = cx - Math.cos(a) * wr * 2.0;
            const by = cy - Math.sin(a) * wr * 2.0;
            const fg = ctx.createLinearGradient(cx, cy, bx, by);
            fg.addColorStop(0, COLORS.flame1);
            fg.addColorStop(1, 'rgba(255,107,107,0)');
            ctx.strokeStyle = fg;
            ctx.lineWidth = wr * 0.8 * flick;
            ctx.lineCap = 'round';
            ctx.beginPath();
            ctx.moveTo(cx + upx * wr * 0.5, cy + upy * wr * 0.5);
            ctx.lineTo(bx, by);
            ctx.stroke();
        }

        // wheels with rotating spokes
        const spin = sim.distance / P.wheelRadius;
        for (const p of [rp, fp]) {
            ctx.fillStyle = COLORS.wheel;
            ctx.beginPath();
            ctx.arc(p.x, p.y, wr, 0, TAU);
            ctx.fill();
            ctx.strokeStyle = COLORS.rim;
            ctx.lineWidth = wr * 0.22;
            ctx.beginPath();
            ctx.arc(p.x, p.y, wr * 0.82, 0, TAU);
            ctx.stroke();
            ctx.strokeStyle = 'rgba(248, 177, 149, 0.6)';
            ctx.lineWidth = wr * 0.1;
            for (let i = 0; i < 3; i++) {
                const sa = spin + (i * TAU) / 3;
                ctx.beginPath();
                ctx.moveTo(p.x, p.y);
                ctx.lineTo(p.x + Math.cos(sa) * wr * 0.75, p.y + Math.sin(sa) * wr * 0.75);
                ctx.stroke();
            }
        }

        // frame: wheels -> crank -> seat / handlebar
        const crankX = cx + upx * wr * 0.1, crankY = cy + upy * wr * 0.1;
        const seatX = cx - Math.cos(a) * wr * 0.7 + upx * wr * 1.15;
        const seatY = cy - Math.sin(a) * wr * 0.7 + upy * wr * 1.15;
        const barX = cx + Math.cos(a) * wr * 1.1 + upx * wr * 1.3;
        const barY = cy + Math.sin(a) * wr * 1.1 + upy * wr * 1.3;

        ctx.strokeStyle = COLORS.frame;
        ctx.lineWidth = wr * 0.24;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(rp.x, rp.y);
        ctx.lineTo(crankX, crankY);
        ctx.lineTo(fp.x, fp.y);
        ctx.moveTo(rp.x, rp.y);
        ctx.lineTo(seatX, seatY);
        ctx.lineTo(crankX, crankY);
        ctx.moveTo(fp.x, fp.y);
        ctx.lineTo(barX, barY);
        ctx.stroke();

        // rider, shifted by lean input for feedback
        const leanShift = input.lean * wr * 0.35;
        const hipX = seatX + Math.cos(a) * (wr * 0.15 + leanShift);
        const hipY = seatY + Math.sin(a) * (wr * 0.15 + leanShift);
        const headX = hipX + upx * wr * 1.5 + Math.cos(a) * (wr * 0.45 + leanShift * 0.7);
        const headY = hipY + upy * wr * 1.5 + Math.sin(a) * (wr * 0.45 + leanShift * 0.7);

        ctx.strokeStyle = COLORS.riderAccent;
        ctx.lineWidth = wr * 0.26;
        ctx.beginPath(); // torso
        ctx.moveTo(hipX, hipY);
        ctx.lineTo(headX - upx * wr * 0.35, headY - upy * wr * 0.35);
        ctx.stroke();
        ctx.lineWidth = wr * 0.18;
        ctx.beginPath(); // arm + leg
        ctx.moveTo(headX - upx * wr * 0.5, headY - upy * wr * 0.5);
        ctx.lineTo(barX, barY);
        ctx.moveTo(hipX, hipY);
        ctx.lineTo(crankX, crankY);
        ctx.stroke();
        ctx.fillStyle = COLORS.rider;
        ctx.beginPath(); // head
        ctx.arc(headX, headY, wr * 0.34, 0, TAU);
        ctx.fill();
    }

    function drawPopups(dt) {
        for (const p of popups) {
            p.age += dt;
            const alpha = clamp(1.4 - p.age, 0, 1);
            const s = toScreen(p.wx, p.wy);
            const rise = p.age * 55;
            ctx.globalAlpha = alpha;
            ctx.textAlign = 'center';
            ctx.fillStyle = p.color;
            ctx.font = `bold ${p.size}px ${FONT}`;
            ctx.shadowColor = 'rgba(0,0,0,0.45)';
            ctx.shadowBlur = 6;
            ctx.fillText(p.text, s.x, s.y - 60 - rise);
            if (p.sub) {
                ctx.font = `bold ${p.size * 0.6}px ${FONT}`;
                ctx.fillText(p.sub, s.x, s.y - 60 - rise + p.size * 0.75);
            }
            ctx.shadowBlur = 0;
            ctx.globalAlpha = 1;
        }
        popups = popups.filter((p) => p.age < 1.6);
    }

    function drawHUD(now) {
        ctx.textAlign = 'left';
        ctx.fillStyle = COLORS.text;
        ctx.font = `bold 30px ${FONT}`;
        ctx.shadowColor = 'rgba(0,0,0,0.4)';
        ctx.shadowBlur = 5;
        ctx.fillText(`SCORE  ${sim.score.toLocaleString('en-US')}`, 24, 46);
        if (sim.comboCount > 1 && sim.comboTimer > 0) {
            ctx.fillStyle = COLORS.flame1;
            ctx.font = `bold 20px ${FONT}`;
            ctx.fillText(`COMBO x${(1 + (sim.comboCount - 1) * 0.5).toFixed(1)}`, 24, 76);
        }
        ctx.shadowBlur = 0;

        // boost meter
        const bw = 200, bh = 12, bx = 24, by = H - 36;
        ctx.fillStyle = 'rgba(255,255,255,0.18)';
        ctx.beginPath();
        ctx.roundRect(bx, by, bw, bh, 6);
        ctx.fill();
        if (sim.boost > 0.01) {
            const bg = ctx.createLinearGradient(bx, 0, bx + bw, 0);
            bg.addColorStop(0, COLORS.flame2);
            bg.addColorStop(1, COLORS.flame1);
            ctx.fillStyle = bg;
            ctx.beginPath();
            ctx.roundRect(bx, by, bw * sim.boost, bh, 6);
            ctx.fill();
        }
        ctx.fillStyle = 'rgba(255,248,240,0.8)';
        ctx.font = `bold 13px ${FONT}`;
        ctx.fillText('BOOST  [space]', bx, by - 8);

        // controls hint, fades out after a while
        const age = now - startTime;
        const hintAlpha = hasInteracted ? clamp(8 - age, 0, 1) : 1;
        if (hintAlpha > 0) {
            ctx.globalAlpha = hintAlpha;
            ctx.textAlign = 'center';
            ctx.font = `bold 17px ${FONT}`;
            ctx.fillStyle = COLORS.text;
            ctx.shadowColor = 'rgba(0,0,0,0.4)';
            ctx.shadowBlur = 5;
            ctx.fillText('W accelerate · S brake · A/D flip · SPACE boost · R restart · M music', W / 2, H - 28);
            ctx.shadowBlur = 0;
            ctx.globalAlpha = 1;
        }

        // crash flash
        if (sim.crashTimer > 0) {
            ctx.fillStyle = `rgba(255, 80, 80, ${sim.crashTimer * 0.22})`;
            ctx.fillRect(0, 0, W, H);
        }
    }

    function consumeEvents() {
        for (const e of sim.events) {
            if (e.type === 'score') {
                popups.push({
                    wx: e.x, wy: e.y, age: 0,
                    text: `${e.label}  +${e.pts.toLocaleString('en-US')}`,
                    sub: e.combo > 1 ? `combo x${(1 + (e.combo - 1) * 0.5).toFixed(1)}` : null,
                    size: e.label.includes('flip') || e.label.includes('Big') ? 34 : 24,
                    color: e.label.includes('flip') ? COLORS.flame1 : COLORS.text,
                });
            } else if (e.type === 'crash') {
                popups.push({
                    wx: e.x, wy: e.y, age: 0,
                    text: 'CRASH!', sub: 'combo lost',
                    size: 32, color: COLORS.flame2,
                });
            }
        }
        sim.events.length = 0;
    }

    /* ---------- main loop ---------- */
    let lastT = performance.now();

    function frame(nowMs) {
        const now = nowMs / 1000;
        let dt = Math.min((nowMs - lastT) / 1000, 0.1);
        lastT = nowMs;

        const input = readInput();
        // fixed-step simulation
        const STEP = 1 / 120;
        frame.acc = (frame.acc || 0) + dt;
        while (frame.acc >= STEP) {
            sim.step(STEP, input);
            frame.acc -= STEP;
        }
        consumeEvents();

        // camera: lead ahead of the bike, zoom out with speed and altitude
        const c = sim.center();
        const speed = sim.speed();
        const hag = Math.max(0, sim.terrain.heightAt(c.x) - c.y);
        const targetPxm = clamp(46 / (1 + speed * 0.014 + hag * 0.02), 24, 46);
        cam.pxm = lerp(cam.pxm, targetPxm, 1 - Math.pow(0.02, dt));
        cam.x = lerp(cam.x, c.x + speed * 0.35, 1 - Math.pow(0.001, dt));
        cam.y = lerp(cam.y, c.y, 1 - Math.pow(0.005, dt));

        drawSky();
        drawHillLayer(bgTerrainFar, 0.12, H * 0.62, 36, COLORS.hillFar);
        drawHillLayer(bgTerrainNear, 0.28, H * 0.74, 52, COLORS.hillNear);
        drawGround();
        drawBike(input, now);
        drawPopups(dt);
        drawHUD(now);

        requestAnimationFrame(frame);
    }
    frame(performance.now()); // paint immediately, then continue via rAF
}

/* ===================== node export for headless tests ===================== */
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { makeTerrain, Sim, P };
}

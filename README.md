# Trickster Bike

Casual arcade bike game in the browser. Ride an endless procedurally generated track,
get points for airtime, frontflips and backflips, chain landings for combo multipliers.

**Run it:** open `index.html` in a browser (no build, no server, no dependencies).

**Controls:** `W`/`S` accelerate/brake · `A`/`D` lean (flip in the air) · `Space` boost · `R` restart · `M` mute music.

## Concept

A low-stakes, pleasant trick bike game: Tiny Wings energy with Trials-style flips.
Crashing is soft — you lose your combo, not your run.

## How it works

- **Tech:** plain Canvas 2D + a tiny custom physics engine (~150 lines). No physics
  library — the bike is two verlet-integrated wheel particles joined by a rigid
  distance constraint. Leaning applies an equal/opposite force couple to the wheels,
  which is what makes flips feel direct and controllable.
- **Terrain:** a pure function `height(x)` built from three octaves of slope-bounded
  value noise. This gives the two headline guarantees for free:
  - *Always passable* — measured worst-case slope ≈ 1.6 (58°), and a low-gear
    drive boost below 8 m/s gives more acceleration (26 m/s²) than gravity (19),
    so every slope is climbable even from a standstill. No walls, no overhangs,
    always continuous. A scripted full-throttle rider is airborne ~46% of the
    time and never loses ground over 3-minute runs across 10 seeds.
  - *Infinite with zero memory growth* — nothing is ever stored, so nothing needs
    to be freed. Each frame samples only the visible x-range; off-screen track
    simply doesn't exist.
- **Scoring:** airtime² points, escalating flip points, ×1.3 for flip+big-air,
  combo multiplier (up to ×4) for scoring landings within 3.5s of each other.
  Landing more than ~108° off the ground angle = crash (combo lost, soft respawn).
- **Music:** `music/*.ogg` (Opus), converted from the Juhani Junkala Retro Game
  Music Pack WAVs. Title track plays on first input, then level tracks cycle.
  `ending.ogg` is converted but unused — reserved for a future game-over screen.

## What is real vs hacky

- Real: terrain guarantees, trick detection, scoring, memory model. All covered by
  `node test-smoke.js` (headless sim: slope bounds, determinism, forward progress,
  a scripted backflip landing, 90s of input mashing).
- Hacky: ground collision assumes a locally flat plane per wheel (fine at these
  slopes), the rider is decorative, crash respawn is a teleport, tuning constants
  in `P` are feel-based.

## Next steps

- Trick variety (wheelie landings, no-hander timing tricks)
- Game-over / session-end screen (use `ending.ogg`), local high score
- Touch controls for mobile
- Sound effects for landings and crashes (WebAudio, no assets needed)

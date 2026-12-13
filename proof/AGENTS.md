# Pull Request Visual Evidence Harness (`proof/`)

## Purpose
Use the containerized X11 recorder for PR evidence. Label **After** with the exact PR head SHA. **Before** is optional. If comparing, label both captures and match the scene, state, dimensions, terminal configuration and sampling time.

> **Note for Product Demos:** If you are recording the product landing-page demo (`assets/demo-hd.webp`), see [`demo/AGENTS.md`](../demo/AGENTS.md). `proof/` is exclusively for PR visual proof and regression scenes.

---

## Which Artifact Proves Which Change
The artifact class MUST match the change class (a mismatch is a failed proof):

| Change Class | Required Artifact | Capture Flag |
| :--- | :--- | :--- |
| **Static UI change** | One **After** PNG | `proof/record.sh --still <mark> <scene>` |
| **Animation / timing** | One animated **After** clip (WebP/GIF) | `proof/record.sh <scene>` |
| **Settings change** | Two PNG frames (**Off** and **On** differential) | `proof/record.sh --settings '<setting>: <val>' <scene>` |
| **Responsive degradation** | **After** for each affected state and width (960px, 1200px, 1440px) | `proof/record.sh --width <px> <scene>` |

---

## Canonical Commands

### 1. Recording After and optionally comparing with Before
```sh
# Record After arm (writes to proof/captures/x11/)
proof/record.sh proof/scenes/<name>.sh

# Optional: add Before (writes to proof/captures/x11/before/)
proof/record.sh --before proof/scenes/<name>.sh

# Or record both arms in one command:
proof/record.sh --pair proof/scenes/<name>.sh
```

### 2. Settings Differential (Off vs On)
```sh
# Off arm (default):
proof/record.sh proof/scenes/<name>.sh

# On arm (with setting enabled):
proof/record.sh --settings '<domain>.<key>: true' proof/scenes/<name>.sh
```

### 3. Responsive Layout / Degradation Sweeps
```sh
for px in 960 1200 1440; do
    proof/record.sh --width ${px} proof/scenes/<name>.sh
done
```

---

## Standardized Configuration Specification (`proof/docker/scene-config.sh`)
Every proof run uses the single, standardized configuration (sourced automatically from `proof/docker/scene-config.sh`):

| Property | Standardized Default | Rule |
| :--- | :--- | :--- |
| **Terminal** | `kitty` | Single terminal emulator across all proofs |
| **Font** | `JetBrains Mono 15` | Required font and size |
| **Geometry** | `1600x1000` | Standard default resolution (unless responsive width sweep like 960/1200/1440 is mandated) |
| **Framerate** | `30 FPS` | Standard capture rate |
| **Ground / Text** | `#1e2127` / `#d7dae0` | Standardized palette, 8px padding |
| **Chrome** | `plain` (PR proofs) / `night` (themed) | Standard window styling |

---

## What is NOT Evidence
None of the following is evidence and none satisfies PR visual requirements:
- **Off-screen ANSI PNG rasters** (`scripts/demos/render-proof.ts`)
- **tmux captures** (`capture-pane`)
- **Mock-ups, hand-built frames, or mislabeled captures**

The designated publisher embeds recorder images inline in the PR body. Follow the
[App preflight, readback and render checks](../AGENTS.md#publishing-recorder-images).
Keep captures local until the route and destination are authorized.

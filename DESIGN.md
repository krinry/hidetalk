# Design System: HideTalk

## 1. Visual Theme & Atmosphere
A quiet, clinical, zero-trust workspace designed for private peer-to-peer communication. The atmosphere borrows from Swiss security tooling and precision instruments: calm dark obsidian surfaces, hairline structural borders, zero decorative clutter, and clear cryptographic status hierarchy.
- **Density:** 6 / 10 (Daily App Balanced — compact enough for active chat and transfer telemetry, airy enough to scan safety numbers and URLs cleanly)
- **Variance:** 5 / 10 (Structured workspace shell with asymmetric split onboarding)
- **Motion:** 4 / 10 (Restrained, crisp CSS transitions on `transform` and `opacity` only; full `prefers-reduced-motion` support)

## 2. Color Palette & Roles

### Dark Mode (Default)
- **Obsidian Canvas** (`#0c0f14`) — Primary application background
- **Graphite Surface** (`#131720`) — Top bar, sidebar, chat header, composer, modals
- **Slate Elevated** (`#1b212e`) — Active session rows, peer message bubbles, secondary buttons
- **Hairline Border** (`#262e3d`) — 1px structural dividers and control outlines
- **Crisp Ink** (`#e8edf5`) — Primary headings, messages, active labels
- **Steel Muted** (`#9aa5b8`) — Metadata, timestamps, helper copy, inactive labels
- **Muted Teal Accent** (`#2a9d8f`) — Single accent for primary CTAs, focus rings, progress fills, and verified states (saturation below 60%)
- **Deep Teal Surface** (`#112e2c`) — Subtle tinted fill for self messages and verified status pills
- **Amber Signal** (`#d99b26`) / **Amber Tint** (`#261c0a`) — Relay warnings, unverified states, RAM threshold notices
- **Crimson Alert** (`#e06c75`) / **Crimson Tint** (`#2a1215`) — Destructive actions (burn/wipe), integrity failures, connection errors

### Light Mode
- **Paper Canvas** (`#f4f6f9`) — Primary application background
- **Clean Surface** (`#ffffff`) — Panels, header, modals, inputs
- **Fog Elevated** (`#e9edf3`) — Active session rows, peer bubbles, secondary buttons
- **Whisper Border** (`#cbd5e1`) — 1px structural dividers
- **Charcoal Ink** (`#141923`) — Primary text
- **Slate Secondary** (`#475569`) — Metadata and helper text
- **Deep Teal Accent** (`#0f766e`) — Single accent for primary CTAs, focus rings, and progress fills

## 3. Typography Rules
- **Display & UI Sans:** `Outfit` (fallback: `system-ui, -apple-system, sans-serif`) — Track-tight (`-0.02em` on brand/display headings), crisp weight-driven hierarchy (`500`/`600`/`700`), relaxed reading measure (`max-width: 65ch` on explanatory copy).
- **Monospace:** `JetBrains Mono` (fallback: `ui-monospace, SFMono-Regular, Menlo, monospace`) — Strictly used for Peer IDs, Room IDs, Safety Numbers, BLAKE3 hashes, ratchet indices, server URLs, transfer speeds, and chunk counters (`font-variant-numeric: tabular-nums`).
- **Banned:** `Inter`, generic serif fonts (`Times New Roman`, `Georgia`, `Garamond`), pure black (`#000000`), and neon gradient display type.

## 4. Component Stylings
- **Buttons:** Tactile flat controls (`border-radius: 8px`, minimum `44px` tap target, compact `36px` only inside dense toolbars). Active press uses `transform: translateY(1px)`. Primary uses muted teal accent fill with high-contrast label; secondary uses hairline outline; danger uses crimson tint with crimson border. Zero outer glow shadows.
- **Badges & Status Pills:** Compact horizontal pills (`border-radius: 999px`) with hairline borders communicating verified status, P2P/Relay route, and ratchet state. Live connecting/transferring badges use a calm dot indicator.
- **Cards & Containers:** Hairline `1px` borders with generous inner padding (`16px`–`24px`) and subtle depth (`box-shadow: 0 8px 28px rgba(4, 8, 16, 0.28)` only on floating modals). Prefer hairline dividers over nested boxes.
- **Inputs & Forms:** Explicit label above, crisp hairline border, optional monospace helper text below, inline validation error underneath. Focus ring uses `2px solid` accent with `2px` offset. No floating labels.
- **Progress Bars:** Smooth `8px` pill track with accent fill animated via `transform: scaleX(...)` from `transform-origin: left` for GPU-composited smoothness during fast chunk streaming.
- **File Transfer Cards:** Display filename, status badge, direction, size, real-time speed, ETA, chunk verification count, truncated BLAKE3 digest, GPU-composited progress bar, and explicit consent/cancel/save controls.
- **Empty States:** Calm, single-focus guidance displaying the active signaling URL inline with a one-click Change URL action.

## 5. Layout Principles
- **App Shell:** Full-viewport CSS Grid workspace (`min-height: 100dvh`, never `100vh` to avoid iOS viewport jump).
- **Desktop:** Persistent `288px` left session rail beside a flexible chat canvas; centered modal sheets constrained to `560px` max-width.
- **Mobile (`< 780px`):** Strict single-column collapse; session rail scrolls cleanly above the active thread; zero horizontal overflow; all primary actions maintain `44px` tap targets.
- **Onboarding:** Clean centered max-width (`540px`) card with clear hierarchy: purpose, server URL config, realistic security limits, and single primary CTA.

## 6. Motion & Interaction
- **Easing:** `cubic-bezier(0.22, 1, 0.36, 1)` for subtle transitions (`140ms`–`220ms`).
- **Hardware-Accelerated Only:** Animate strictly `transform` and `opacity`. Progress bars scale horizontally via `scaleX`.
- **Micro-Interactions:** Tactile `translateY(1px)` on button active press; subtle opacity pulse on active transferring/connecting status dots.
- **Accessibility:** Honor `prefers-reduced-motion: reduce` by disabling all transitions and animations; preserve `Escape` closing on dialogs and visible focus rings everywhere.

## 7. Anti-Patterns (Banned)
- No emojis anywhere in UI chrome
- No `Inter` font
- No pure black (`#000000`) or blinding neon gradients
- No purple/blue AI glow aesthetics or outer glow shadows
- No fabricated metrics, fake uptime percentages, or synthetic speed numbers — show only real measured transfer bytes, chunk counts, speed, and ETA
- No overlapping elements or hidden unlabeled actions
- No AI copywriting clichés ("Elevate", "Seamless", "Unleash", "Next-Gen")

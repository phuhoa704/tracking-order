# Design system

Design specs read from Figma, accumulated task by task. Written by the designer; the token tables are first filled by the surveyor at setup from the running project. No Figma URLs, no images.
Per-component specs live in `components/<name>.md`, layout patterns in `patterns/<name>.md`. Cap: 200 lines.
Tokens here are the target theme's (`profile.design.theme`). Another theme's tokens that differ go to `themes/<name>.md`, never into these tables.

Theme: default; parent: none

## Viewports
Each Figma frame of the same page is one viewport. Component specs use these names in their Viewport column.

| Viewport | Frame width | Code |
|---|---|---|

Token tables: `Code` is the name the code uses (`--color-primary`, `$primary`, `theme.colors.primary`). `Source`: `figma`, `compiled` (read from the running page), `source: <file>`, or `setting: <name>` (a runtime setting overrides it). A value followed by `(unverified)` was not read from the running page.

Single light theme defined in `apps/web/src/app/globals.css` (Tailwind 4 `@theme`, no runtime override). The browser was unavailable: `compiled` rows were read from the CSS the dev server serves; the others come from source.

## Colors
| Token | Value | Code | Source |
|---|---|---|---|
| primary | #2589f5 | --color-primary | compiled |
| primary-hover | #1d70d6 | --color-primary-hover | source: apps/web/src/app/globals.css |
| primary-active | #1e5bb5 | --color-primary-active | source: apps/web/src/app/globals.css |
| primary-light | #eff6ff | --color-primary-light | source: apps/web/src/app/globals.css |
| primary-foreground | #ffffff | --color-primary-foreground | source: apps/web/src/app/globals.css |
| primary-50 | #eff6ff | --color-primary-50 | source: apps/web/src/app/globals.css |
| primary-100 | #dbeafe | --color-primary-100 | source: apps/web/src/app/globals.css |
| primary-200 | #bfdbfe | --color-primary-200 | source: apps/web/src/app/globals.css |
| primary-300 | #93c5fd | --color-primary-300 | source: apps/web/src/app/globals.css |
| primary-400 | #60a5fa | --color-primary-400 | source: apps/web/src/app/globals.css |
| primary-500 | #2589f5 | --color-primary-500 | source: apps/web/src/app/globals.css |
| primary-600 | #1d70d6 | --color-primary-600 | source: apps/web/src/app/globals.css |
| primary-700 | #1e5bb5 | --color-primary-700 | source: apps/web/src/app/globals.css |
| primary-800 | #1a4991 | --color-primary-800 | source: apps/web/src/app/globals.css |
| primary-900 | #173c75 | --color-primary-900 | source: apps/web/src/app/globals.css |
| background | #f8fafc | --color-background | compiled |
| surface | #ffffff | --color-surface | source: apps/web/src/app/globals.css |
| border | #e2e8f0 | --color-border | source: apps/web/src/app/globals.css |
| foreground | #0f172a | --color-foreground | source: apps/web/src/app/globals.css |
| secondary | #475569 | --color-secondary | source: apps/web/src/app/globals.css |
| muted | #94a3b8 | --color-muted | source: apps/web/src/app/globals.css |
| success | #16a34a | --color-success | source: apps/web/src/app/globals.css |
| warning | #f59e0b | --color-warning | source: apps/web/src/app/globals.css |
| error | #dc2626 | --color-error | compiled |
| info | #2589f5 | --color-info | source: apps/web/src/app/globals.css |

## Typography
| Token | Font | Size / line | Weight | Letter-spacing | Code | Source |
|---|---|---|---|---|---|---|
| font-sans | Inter (latin, vietnamese), then system sans | - | 400, 500, 600, 700 | - | --font-sans | source: apps/web/src/app/layout.tsx |
| font-mono | JetBrains Mono (latin, vietnamese), then system mono | - | 400, 500, 600 | - | --font-mono | source: apps/web/src/app/layout.tsx |

## Spacing · Radius · Shadow
| Token | Value | Code | Source |
|---|---|---|---|
| radius-card | 16px | .card-surface border-radius | source: apps/web/src/app/globals.css |
| radius-control | 10px | .input-field, .btn-primary, .btn-secondary border-radius | source: apps/web/src/app/globals.css |
| shadow-card | 0 1px 2px rgba(15,23,42,.04), 0 4px 16px -4px rgba(15,23,42,.04) | .card-surface box-shadow | source: apps/web/src/app/globals.css |
| shadow-card-hover | 0 2px 6px rgba(15,23,42,.05), 0 12px 24px -8px rgba(15,23,42,.08) | .card-interactive:hover | source: apps/web/src/app/globals.css |
| focus-ring | 0 0 0 3px rgba(37,137,245,.14) | .input-field:focus box-shadow | source: apps/web/src/app/globals.css |

## Motion
The code defines no motion custom properties; these are literals in `globals.css`.

| Token | Value | Use | Source |
|---|---|---|---|
| duration-control | 150ms ease | input and button color transitions | source: apps/web/src/app/globals.css |
| duration-press | 120ms ease | button press scale(.98) | source: apps/web/src/app/globals.css |
| duration-card | 180ms ease | card shadow, border and lift (translateY -1px) | source: apps/web/src/app/globals.css |
| duration-toast | 180ms cubic-bezier(0.16,1,0.3,1) | toast-in animation | source: apps/web/src/app/globals.css |
| duration-truck | 0.7s ease-in-out infinite | truck-drive loading animation | source: apps/web/src/app/globals.css |

`prefers-reduced-motion` disables these transitions and animations.

## Interaction defaults
Project-wide answers that override design-intent rules (e.g. "no hover on cards"). One line each, with its source (`resolved S-NN Qn` of a sprint, or the user's feedback).

## Index
| Name | Kind | File | Code | Designed states | Design check |
|---|---|---|---|---|---|

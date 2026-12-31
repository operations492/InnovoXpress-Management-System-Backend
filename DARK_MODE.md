# Dark mode: design and build spec

Add a dark theme to the Innovo Xpress console that has the look of Wodely's: soft slate grey, flat panels, thin borders, no black and no glow.

- **Part A** is what Wodely does, measured in its live app on 31 December 2026.
- **Part B** is what to build. **Where A and B differ, follow B.**
- Screenshots are in `screenshots/`. They show the target mood, not our layout.

I have not seen the console's source code. Check how it sets colours today before starting (B12, step 1).

## Rules that must not be broken

1. **Light mode must look exactly as it does today.**
2. **Only colours change.** No change to layout, spacing, sizes, text, fonts or behaviour. Switching theme must not move anything by a pixel.
3. **Components use named tokens, never raw colours.** No `#fff` or `rgb()` inside a component.
4. **Keep our indigo and our status hues.** Do not use Wodely's green as an accent.
5. **No page may be half dark.** A white box left on a dark page is a bug.

---

# Part A. How Wodely's dark mode looks

## A1. The idea

- **Slate, not black.** Every surface is a cool blue-grey. Nothing in the app frame is pure black.
- **The panel is darker than the page behind it.** Most dark themes do the opposite. Here the content sits in a calm, darker "well" with a lighter frame around it. This gives the look its character.
- **One surface for everything.** Header, sidebar, panels, inputs, menus and windows are all the same `#343a40`. Thin grey lines separate them.
- **Flat.** Panels have no shadow. Only menus and windows do.
- **Colour is rare.** The accent marks the active item, status pills carry status, and the rest is grey and white.

## A2. Surfaces and lines

| Part | Light | Dark |
|---|---|---|
| Page behind panels | `#ffffff` | `#454d55` |
| Header and sidebar | `#f5f5f7` | `#343a40` |
| Panel, card | `#ffffff` | `#343a40` |
| Table header | `#f5f5f7` | `#343a40` |
| Row hover | not measured | `#3a4047` |
| Row selected | not measured | `#565656` |
| Search box | `#f5f5f7`, no visible border | `#343a40`, border `#6c757d` |
| Row line | `#dee2e6` | `#484848` |
| Line under table header | `#e0e3e7` | `#6c757d`, 2px |
| Button and input border | not measured | `#6c757d`, 1px |
| Dashboard card border | not measured | `#454d55`, 1px, same colour as the page |
| Card footer strip | not measured | black at 10% over the panel |

## A3. Text

| Use | Colour | Contrast on `#343a40` |
|---|---|---|
| Main text, titles, table data | `#ffffff` | 11.5 |
| Menu items | `#ced4da` | 7.7 |
| Table headings (bold, 13px) | `#cccecf` | 7.3 |
| Tabs not selected | `#d7d7d7` | 8.0 |
| Second-line text, field icons | `#c7c7c7` | 6.8 |

Text gets brighter, not bolder. Weights are the same as in light mode.

## A4. Accent and signal colours

| Use | Light | Dark |
|---|---|---|
| Active menu item, main button | `#28a745` | `#00bc8c` |
| Main button, hover | not measured | `#009670`, border `#008966` |
| Selected tab | green text and line | `#00bc8c` text and line |
| Focused input border | not measured | `#80bdff`, no glow |
| Dashboard icon tiles | | blue `#3498db`, green `#00bc8c`, amber `#f39c12`, red `#e74c3c` |

The accents move to a brighter, slightly softer set in dark mode.

## A5. Components

| Component | Dark look |
|---|---|
| **Active menu item** | Accent block, 10px corners, white text, small shadow |
| **Tabs** | Text only. Selected one has accent text and a line under it. Thin grey line across the full width |
| **Buttons** | `#3a4047` fill, 1px grey border, white text, 8px corners |
| **Table toolbar icons** | `#3a4047` tile with no visible border, icon `#c6ccd2` |
| **Table row** | 45px high, 5px status strip on the left edge |
| **Status pill** | Solid fill, white 12px text, 8px corners. `#6c757d` for Unassigned, the same in both themes |
| **Selected row** | Grey `#565656`. A red "1 tasks selected ×" tag appears at the top right |
| **Input** | Same colour as the panel, so only its border shows it |
| **Field icon box** | Same colour, grey icon, joined to the input |
| **Dropdown menu** | `#343a40`, 1px `#6c757d` border, 13px corners, light soft shadow `0 8px 16px rgba(159,154,154,.18)` |
| **Date picker** | Same surface, thin near-white border, chosen day is a solid green block, days outside the month are grey |
| **Window (modal)** | `#343a40`, 16px corners, shadow `0 8px 16px rgba(0,0,0,.5)`, page dimmed with black at 50% |
| **Detail window** | Panels inside are the same colour, shown by a thin border only. Label grey on the left, value white on the right, thin line between rows |
| **Dashboard card** | 13px corners, no shadow, white numbers at 25px bold |
| **Chart** | White labels, grid lines `#707073`, area filled at 75% |
| **Map** | The map itself is dark: near-black land, grey roads, light labels. Round buttons `#4f4f4f` with a light icon |
| **Map side panel** | Page colour `#454d55`, with task rows on `#343a40` |

## A6. The switch

- A small round button at the bottom of the sidebar. A sun while dark, a moon while light.
- Tooltip: "Switch to light mode" or "Switch to dark mode".
- It adds the class `dark-mode` to `<body>` and **reloads the whole page**.
- The choice is remembered after a reload.

## A7. What Wodely gets wrong

| Fault | Measured | Ours |
|---|---|---|
| White text on the green accent is hard to read | 2.45 : 1, needs 4.5 | Accent fill chosen to pass |
| Input borders are faint | 2.45 : 1, needs 3 | Lighter border |
| Row hover is almost invisible | 1.1 : 1 | A clearer step |
| Green tab on the map panel is weak | 2.74 : 1 | Lighter accent for text |
| Three different greens on one page | `#00bc8c`, `#28a745`, and a brighter link green | One accent |
| Checkboxes stay bright white | Browser still thinks the page is light | `color-scheme: dark` |
| Menus are the same colour as the panel below | Only a border separates them | One step lighter |
| Focus shows only as a border colour | | A clear ring |
| The switch reloads the page | | Instant |
| Left-over light parts on the map: a grey strip, white attribution boxes | | Checked page by page |
| Colours are fixed by thousands of override rules | about 3,000 dark rules | One set of tokens |

---

# Part B. What to build

## B1. Method

One set of CSS variables. Light values go on `:root`, dark values on `:root[data-theme="dark"]`. Components read only the variables.

Do **not** build dark mode with a second stylesheet of overrides, or with `filter: invert()`.

## B2. Dark tokens

```css
:root[data-theme="dark"] {
  color-scheme: dark;

  /* Surfaces */
  --bg-canvas:        #454d55;  /* page behind the panels */
  --bg-chrome:        #343a40;  /* header, sidebar */
  --bg-panel:         #343a40;  /* main panel, cards, table */
  --bg-sunken:        #2c3136;  /* table header, card footer, code */
  --bg-hover:         #3f464d;  /* row and menu item hover */
  --bg-overlay:       #3d444b;  /* menus, popovers, date picker, tooltips */
  --bg-modal:         #343a40;
  --bg-input:         #343a40;
  --bg-button:        #3f464d;
  --bg-button-hover:  #4a525a;
  --bg-selected:      #41426e;  /* selected row, indigo tint */
  --bg-attention:     #4a3b40;  /* rows that are light red today */
  --scrim:            rgba(0, 0, 0, .55);

  /* Text */
  --text-primary:     #ffffff;
  --text-secondary:   #c9ced3;
  --text-muted:       #b4bbc2;  /* not on --bg-canvas; use secondary there */
  --text-disabled:    #8f99a3;
  --text-on-accent:   #ffffff;

  /* Lines */
  --line-subtle:      #484f56;  /* between rows */
  --line-default:     #5c656d;  /* panels, menus, sections */
  --line-control:     #88929c;  /* inputs, checkboxes, outlined buttons */

  /* Accent: our indigo */
  --accent-fill:       #5a4ee0;
  --accent-fill-hover: #6358e6;
  --accent-text:       #c0b9ff;  /* links, selected tab, active icons */
  --focus-ring:        #c0b9ff;

  /* Signals */
  --danger-fill:      #d13438;
  --danger-text:      #ffa3a3;
  --warning-text:     #ffc94d;
  --success-text:     #5fd99a;
  --info-text:        #7fb8ff;

  /* Depth: only for things that float */
  --shadow-panel:     none;
  --shadow-overlay:   0 8px 24px rgba(0, 0, 0, .38);
  --shadow-modal:     0 16px 48px rgba(0, 0, 0, .5);
}
```

For `:root` (light), give every token the exact colour the console uses today. Do not "improve" light mode.

## B3. Checked contrast

Text needs 4.5 : 1. Borders of controls and icons need 3 : 1.

| Pair | Ratio |
|---|---|
| `--text-primary` on panel / page / hover | 11.5 / 8.6 / 9.6 |
| `--text-secondary` on panel / page / hover | 7.3 / 5.4 / 6.0 |
| `--text-muted` on panel / hover / overlay | 5.9 / 4.9 / 5.1 |
| `--text-muted` on page | 4.4, **do not use** |
| `--accent-text` on panel / page / overlay | 6.4 / 4.8 / 5.5 |
| White on `--accent-fill` / its hover | 5.8 / 5.2 |
| White on `--danger-fill` | 4.9 |
| `--danger-text` on panel | 6.0 |
| `--line-control` on panel / overlay | 3.6 / 3.1 |
| White on selected row / attention row | 9.4 / 10.6 |

Our light-mode indigo (about `#4b3fcf`) has only 1.6 : 1 on the dark panel. **Never use it for text or icons in dark mode.** Use `--accent-text`.

## B4. Layers

From back to front. Each layer has one job.

| Layer | Surface | Separated by |
|---|---|---|
| 0 Page | canvas | |
| 1 Header, sidebar, panels | chrome / panel | the step in colour |
| 2 Table header, card footer | sunken | the step in colour |
| 3 Menus, date picker, tooltips | overlay | `--line-default` + `--shadow-overlay` |
| 4 Windows | modal | scrim + `--shadow-modal` + `--line-default` |

- Never put a shadow on a panel. Never use a white or coloured glow.
- A panel inside a window has the same colour and a `--line-default` border.

## B5. Status pills

Keep today's shape (rounded tint, thin border, dot, text). Only the colours change.

**Recipe:** background = status colour at 22% over the surface. Border = the same colour at 45%. Dot = the full colour. Text = the light version.

| Hue | Full colour | Text | On panel | On hovered row | On selected row |
|---|---|---|---|---|---|
| Grey | `#8f99a3` | `#d5dadf` | 5.9 | 5.1 | 5.1 |
| Blue | `#3b82f6` | `#a9ccff` | 5.5 | 4.8 | 4.7 |
| Orange | `#f59e0b` | `#ffcf7a` | 5.4 | 4.7 | 4.7 |
| Violet | `#8b5cf6` | `#cfbcff` | 5.5 | 4.7 | 4.6 |
| Teal | `#14b8a6` | `#7fe5d8` | 5.5 | 4.8 | 4.7 |
| Green | `#22c55e` | `#8ee8ae` | 5.4 | 4.7 | 4.7 |
| Red | `#ef4444` | `#ffb0b0` | 5.5 | 4.8 | 4.8 |

```css
.status {
  background: color-mix(in srgb, var(--status) 22%, transparent);
  border: 1px solid color-mix(in srgb, var(--status) 45%, transparent);
  color: var(--status-text);
}
```

- Each of our ten statuses keeps **the hue it has today** in `STATUS_META`. Do not choose new ones.
- If two statuses share a hue today, they share it in dark mode too.
- `HIGH` priority: `--danger-fill` with white text.
- Status is always written as text. Colour is never the only sign.

## B6. Component rules

| Component | Dark mode |
|---|---|
| **Sidebar and top menu item** | Text `--text-secondary`. Hover `--bg-hover`. Active: `--accent-fill` with white text, or `--accent-text` where today it is only coloured text |
| **Tabs** | Not selected `--text-secondary`. Selected `--accent-text` and a line in the same colour |
| **Main button** (New consignment) | `--accent-fill`, white text |
| **Outlined button** | `--bg-button`, `--line-control`, white text |
| **Quiet button** (toolbar) | No fill. Hover `--bg-hover` |
| **Danger button** | `--danger-fill`, white text |
| **Disabled** | `--text-disabled`, `--line-subtle`. Do not fade the whole control with opacity |
| **Input, select, textarea** | `--bg-input`, `--line-control`. Typed text `--text-primary`, placeholder `--text-muted` |
| **Input with error** | Border and message `--danger-text` |
| **Checkbox, radio, switch** | Off: transparent with `--line-control`. On: `--accent-fill` with a white tick |
| **Table header** | `--bg-sunken`, `--text-secondary`. Must be solid, because rows scroll under it |
| **Table row** | `--line-subtle` between rows. Hover `--bg-hover`. Selected `--bg-selected`. Attention `--bg-attention` |
| **Row in two states** | Selected wins over attention, attention wins over hover. A hovered selected row gets slightly lighter |
| **Main and second line of a cell** | `--text-primary` and `--text-muted` |
| **"Assign" placeholder** | `--text-muted`, so it does not look like a driver's name |
| **Dropdown, popover, date picker** | `--bg-overlay`, `--line-default`, `--shadow-overlay`. Item hover `--bg-button-hover`. Chosen day `--accent-fill` |
| **Window** | `--bg-modal`, `--shadow-modal`, `--scrim` behind |
| **Tooltip, toast** | `--bg-overlay` with a border. Toast has a 4px strip in its signal colour |
| **Skeleton** | `--bg-hover`, moving to `--bg-button-hover` |
| **Empty state** | `--text-muted`. Any drawing needs a dark version |
| **Links in text** | `--accent-text`, underlined |
| **Badge with a count** | `--danger-fill`, white text |
| **Scrollbar** | Track transparent, handle `#6b747d` |
| **Text selection** | `--accent-fill` with white text |
| **Chat: mine / theirs** | `--accent-fill` with white text / `--bg-hover` with `--text-primary` |

**Focus:** every control shows this when reached by keyboard:

```css
:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
```

**Browser autofill** paints inputs pale. Override it:

```css
:root[data-theme="dark"] input:-webkit-autofill {
  -webkit-text-fill-color: var(--text-primary);
  box-shadow: 0 0 0 1000px var(--bg-input) inset;
}
```

## B7. Things that must stay light

These are pictures or paper. Turning them dark breaks them.

| Item | Rule |
|---|---|
| **Signature images** | Always on a white box with 8px padding. The ink is dark and vanishes on slate |
| **Signature drawing pad** | White, dark ink. The saved file must not depend on the theme |
| **Barcodes and QR codes** | White box with a white margin, or they will not scan |
| **PDFs**: label, docket, POD report, invoice | Never changed. The server makes them |
| **Release letter and other previews** | Paper stays white. Only the frame around it is dark |
| **Proof photos, driver photos** | Never filtered or dimmed |
| **Emails to customers** | Not changed |
| **Printing from the browser** | Always light: put the light tokens in `@media print` |

## B8. Map

- Use the map provider's **own dark style**. Swap it when the theme changes, without moving or zooming the map.
- If the provider has no dark style, keep the light map and make only the controls dark. Do not invert the map.
- **Driver colours stay the same**, because people know their driver by colour. Give every pin and route line a 2px white outline so it stands out on dark land.
- Popups, zoom buttons and side panel use `--bg-overlay` and `--bg-panel`.
- The provider's attribution must stay visible and readable.

## B9. Charts

- Labels `--text-secondary`, grid `--line-subtle`, tooltip like any popover.
- Created: `#a59cff`. Completed: `#5fd99a`. Areas at 20% fill under a solid line.
- Status bars use the full colours from B5, with a 2px gap in the panel colour between parts.
- If a chart draws on a canvas, it must read the tokens again when the theme changes.

## B10. The switch

- Three choices: **System**, **Light**, **Dark**. Default is **System**, so nobody is surprised after the release.
- Place: in the user menu, with sun, moon and screen icons. Also show it on the sign-in page.
- It changes **at once**, with no reload. An open form keeps its text, and the map keeps its place.
- On "System", follow the computer when it changes.
- Saved in `localStorage` as `innovo.theme`, inside `try/catch`. Other open tabs follow through the `storage` event.
- Buttons have `aria-pressed` or are a radio group, and can be used by keyboard.

**No white flash.** This goes in `<head>` of `index.html`, before any stylesheet or script:

```html
<meta name="color-scheme" content="light dark">
<script>
  (function () {
    var t = 'system';
    try { t = localStorage.getItem('innovo.theme') || 'system'; } catch (e) {}
    var dark = t === 'dark' ||
      (t !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  })();
</script>
```

If a Content Security Policy blocks inline scripts, allow this one by its hash. Do not move it to a file that loads later.

Also set `<meta name="theme-color">` to the header colour of the current theme.

**Changing colours:** no long fade across the page. It makes big tables slow. At most 120 ms on small controls, and none when `prefers-reduced-motion` is set.

## B11. Logo and icons

- Use a light version of the logo on dark. Do not put the normal logo in a white box.
- Icons use `currentColor`, so they follow the text.
- Search for SVG files and images with a fixed dark colour. They vanish on slate.

## B12. Order of work

1. **Look first.** List every place that sets a colour: CSS, inline styles, `STATUS_META`, SVGs, charts, map. Report the list and how styling works today before changing anything.
2. **Tokens, light only.** Replace raw colours with tokens that have today's values. Compare screenshots: light mode must be identical. **Stop here and get approval.**
3. **Dark tokens, head script and switch.**
4. **Shared parts:** header, sidebar, buttons, inputs, table, menus, windows, toasts, status pills.
5. **Pages, one by one:** Dashboard, Consignments, order window, Map, Alerts, Chat, Drivers, Finance, Users, sign-in.
6. **Special cases** from B7, B8 and B9.
7. **Checks** below.

Frontend only. No backend, database or driver app changes.

## B13. Done when

- [ ] Light mode screenshots are identical before and after.
- [ ] Reload in dark mode shows no white flash.
- [ ] Switching does not reload, move anything, or lose typed text.
- [ ] No raw colours are left in components. Add a lint rule to keep it so.
- [ ] Every page is checked in dark with data, empty, loading and error states.
- [ ] Every menu, window, date picker, tooltip and toast is checked open.
- [ ] An automatic contrast check (axe) finds no errors in either theme.
- [ ] All ten status pills are readable on normal, hovered, selected and attention rows.
- [ ] Keyboard focus is visible on every control.
- [ ] Signatures can be seen. A barcode on screen can be scanned with a phone.
- [ ] Every PDF is the same as before. Browser print is light.
- [ ] A 500-row table still scrolls smoothly.
- [ ] Two open tabs change together.

## B14. Mistakes to avoid

- Pure black `#000` as a surface.
- Making panels lighter than the page. Here the page is lighter, on purpose.
- Bright, saturated colours as large areas.
- Lowering opacity to make "grey" text.
- Fixing a page with a one-off dark colour. Add or reuse a token.
- Redesigning anything along the way.

---

## Screenshots

| File | Shows |
|---|---|
| `00-innovo-colour-preview.png` | **Our colours from B2 and B5** on normal, hovered, selected and attention rows. The status names and hues here are only examples |
| `01-task-list-dark.png` | Overall look: page, panel, sidebar, table |
| `02-task-list-light.png` | The same page in light mode |
| `03-row-selected-and-hover.png` | Selected row, hovered row, action buttons |
| `04-date-picker.png` | Menu with calendar |
| `05-filter-menu.png` | Large menu, checkboxes, status colours |
| `06-form-window.png` | Window with inputs, tabs and buttons |
| `07-input-focus-and-button-hover.png` | Focused input, main button on hover |
| `08-detail-window.png` | Panels inside a window, label and value rows |
| `09-dashboard.png` | Cards, icon tiles, charts |
| `10-map-and-side-panel.png` | Dark map, map buttons, task rows |
| `11-header-menu.png` | Small menu from the header |
| `12-empty-table-and-banner.png` | Empty state and notice bar |

## What was not seen

Wodely was checked with a merchant account, so admin pages, chat, toasts, error messages and a delete warning were not seen in dark mode. The rules for those in Part B are my design, in the same style.

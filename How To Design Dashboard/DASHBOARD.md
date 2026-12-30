# Dashboard: feature spec

A home screen of cards that each user can add, remove, move and resize. Clicking a number opens the orders behind it.

This is how Wodely's dashboard works, tested by using it on 30 December 2026.

Wodely's own screen texts call the cards "reports". In this file, "report" in a quoted text always means a dashboard card.

## 1. Screen layout

```
Last updated: 3 minutes ago        [Video Tutorials] [Mobile Apps] [Refresh] [Edit]
┌ Task Overview ─────┐ ┌ Active Tasks by Status ┐ ┌ Task History ───────┐
│ 4 rows with counts │ │ bar + one row each     │ │ chart, last 4 days  │
└────────────────────┘ └────────────────────────┘ └─────────────────────┘
┌ Active Team Members┐ ┌ Recent Failed Tasks ───┐ ┌ Customer Feedback ──┐
└────────────────────┘ └────────────────────────┘ └─────────────────────┘
```

This is the default: six cards, three per row, all the same size.

## 2. View mode and edit mode

| | View mode | Edit mode |
|---|---|---|
| Text on the left | "Last updated: 3 minutes ago" | "Add or remove reports, resize reports, or drag-and-drop to reorder them." |
| Buttons | Refresh, Edit | Add, Reset, Save, Cancel |
| Cards | Rows open lists | An × on every card. Can be dragged and resized |
| "View more" | Shown on every card except Task Overview | Still shown |

## 3. The buttons

| Button | What it does |
|---|---|
| Refresh | Reloads all cards. Tooltip: "The reports automatically refresh every 4 minutes." |
| Edit | Turns on edit mode |
| Add | Opens "Add Reports to Dashboard" (section 6) |
| Reset | Asks "Are you sure you want to restore the default dashboard layout?", then restores it and reloads the page |
| Save | Saves the layout, shows "Settings saved successfully!", returns to view mode |
| Cancel | Returns to view mode without saving |

## 4. The eight cards

| Card | Shows | Clicking a row | View more |
|---|---|---|---|
| **Task Overview** | Active Tasks, Completed Today, New Tasks, Due Today. Each has a round icon and a count | Opens Tasks, already filtered (below) | None |
| **Active Tasks by Status** | One bar split by status, then a row per status with dot, name and count. Statuses with no tasks are left out | Tasks with that status | Tasks, Active tab, no filter |
| **Task History** | Area chart: tasks created and completed, last 4 days | Not tested | Leave out |
| **Active Team Members** | Driver picture or initials, name, active tasks | Tasks of that driver | Users |
| **Recent Failed Tasks** | Address, recipient, "Failed" and time (seen in the sample only) | Not tested, there were none | Tasks, Failed tab |
| **Customer Feedback & Rating** | Name, stars and comment (sample only) | Not tested | Leave out |
| **Invoice Overview** | Bar and rows with money: Draft, Awaiting Payment, Uncollectible (sample only) | Not tested | Yes, not opened |
| **Active Tasks by Merchant** | Bar and rows per merchant (sample only) | Not tested | "No Access" on the tested account |

**Where the Task Overview rows go:**

| Row | Opens |
|---|---|
| Active Tasks | Active tab, all days, no filter |
| Completed Today | Completed tab, today |
| New Tasks | New tab |
| Due Today | Active tab, today |

The New tab explains itself in a banner: tasks that were created recently and have had no changes or assignments. In the test, 17 tasks were Unassigned but only 16 were New, so the two are not the same.

**Empty card:** "No data found", centred.

## 5. The grid

- 12 columns. A card has `x` and `y` (position) and `w` and `h` (size), counted in cells.
- Default size is 4 × 3, so three cards fit in a row.
- Cells are square. At a grid width of 1135px one cell is about 95px. Narrower screens make cells smaller, in width **and** height.
- Each card has 10px of space on every side, so 20px between two cards.

**Resize**
- Only from the bottom-right corner. The handle appears on hover.
- The size snaps to whole cells. In the test, a drag took a card from 4×3 to 6×4.
- There is no minimum. A card went down to 1×1 and could not be read.

**Move**
- Drag from anywhere on the card. It snaps to cells.

**How other cards adjust**
- A card that is in the way moves **down**, never sideways.
- Cards move **up** to fill empty space above them.
- Empty space beside a card stays empty.
- The page grows taller as needed. Changes are animated.

**Narrow screens:** the grid is set to use one column below 768px. This was not seen in the test, which narrowed only the grid and not the browser window.

## 6. The Add window

- Large window: "Use the toggle switch to turn reports on or off on the dashboard."
- All eight cards appear with **sample data**, so you see what each looks like before adding it.
- Each has an on/off switch that matches the current screen, including unsaved changes.
- Cards your account cannot use show **"No Access"** instead of a switch.
- Buttons: Close, Reset Dashboard, Save Changes.
- A new card gets the default 4×3 size. In the test it went into the first free space.

## 7. Design

| Part | Value |
|---|---|
| Font | Roboto, 14px |
| Page | One flat panel, 15px rounded top-left corner |
| Card | 1.5px thin border, 13px corners, no shadow |
| Card header | 37px high, title 14px medium, no line under it |
| Card body | About 10px padding. Scrolls inside the card when content is too long |
| Overview and driver rows | 51px high, 35px round icon, bold count on the right |
| Status rows | 37px high, 14px dot, bold count on the right |
| Status bar | 15px high. Hovering a part shows "Assigned: 1" |
| Row hover | Light tint and hand cursor |
| "View more" | Small quiet text, top right |
| Buttons | 32px high, 1.5px border, 8px corners, icon and label |

It looks crisp because all cards share one frame, row style and font size, there are no shadows, and colour is used only for status and icons.

## 8. What it is built with

| Part | Technology |
|---|---|
| Grid | GridStack.js 8.1.0 |
| Chart | Highcharts 6.2.0 |
| Page | jQuery 3.7.1 |

| When | Request | Sends |
|---|---|---|
| Load or refresh data | `POST /Home/DashboardReport` | `widgets`: one request for all cards |
| Save in the Add window | `POST /Home/AddDashboardReport`, then the two others | not seen |
| Save the layout | `POST /Home/UpdateUserSetting` | `Key`, `Value` |

The layout is one setting, `WebDashboardConfig`. The server puts it in the page when it loads:

```json
{"widgets":[{"id":"g-taskOverview","x":0,"y":0,"w":4,"h":3}]}
```

Reset saves an empty value, which means "use the default". Card data can be older than the page: right after opening the dashboard it could already say "1 minute ago".

Wodely's server code and database cannot be seen from the browser.

## 9. Problems found

1. **Cancel does not undo on screen.** A removed card stayed gone until the page was reloaded.
2. **Save Changes in the Add window saves everything**, including unsaved moves. Cancel cannot undo it.
3. **No minimum card size.**
4. **Reset left Customer Feedback blank**, with no title, even after a reload. Switching it off and on fixed it.
5. **A filter from a card stays on.** After clicking a driver, opening Tasks from the menu still showed only that driver.

# CHALKO brand kit

> Know what’s ready to ship.
>
> The completion gate for coding agents.

Write the brand name as **CHALKO** in headings and identity assets. Keep the existing `chalko` command spelling in code and documentation.

## Logo

| Asset                                               | Use                                                |
| --------------------------------------------------- | -------------------------------------------------- |
| [Primary lockup](wordmark.svg)                      | Chalk mark and Ink lettering on Porcelain or white |
| [Dark lockup](wordmark-dark.svg)                    | Chalk mark and Porcelain lettering on Ink          |
| [Ink monochrome](wordmark-mono-ink.svg)             | Single-color output on a light surface             |
| [Porcelain monochrome](wordmark-mono-porcelain.svg) | Single-color output on a dark surface              |
| [Mark](mark.svg)                                    | Favicon and compact placements down to 16 px       |
| [App icon](app-icon.svg)                            | Square application and profile placements          |

The rounded C frames a detached chalk stroke. Both lockup variants use outlined lettering, so their appearance is independent of installed fonts. Keep clear space around the artwork of at least one stroke width, about one fifth of the mark’s height. Use the horizontal lockup at 24 px high or larger. Preserve the aspect ratio, colors and stroke angle.

## Color

| Color     | Hex       | Use                                             |
| --------- | --------- | ----------------------------------------------- |
| Porcelain | `#F7F6F2` | Canvas and reverse lettering                    |
| Ink       | `#212320` | Text, navigation emphasis and dark surfaces     |
| Chalk     | `#D85B36` | Identity, selection accents and graphical marks |
| Verified  | `#20604C` | Verified evidence and successful checks         |
| Review    | `#825200` | Pending review, permission or evidence          |

Ink, Verified and Review meet 4.5:1 for normal text on Porcelain. Chalk reaches 3.55:1 against Porcelain and 4.13:1 against Ink. Use Ink for small text beside a bright Chalk accent. Use a darker accessible treatment for interactive text on Porcelain.

## Typography

| Role                                         | Typeface      | Usage                                                    |
| -------------------------------------------- | ------------- | -------------------------------------------------------- |
| Headings, navigation, body                   | Geist         | Semibold or bold for hierarchy, regular for descriptions |
| Commands, paths, IDs, commits and timestamps | IBM Plex Mono | Regular, with wrapping for long paths on narrow screens  |

Use a system sans-serif and a system monospace as fallback. Give status labels and decisions the same typographic prominence in English and Turkish.

## Product glyphs and states

The 24 px product glyphs share a rounded 1.8 px stroke. Use [Check](glyph-check.svg), [Evidence](glyph-evidence.svg), [Decision](glyph-decision.svg) and [Connection](glyph-connection.svg) with an adjacent label or accessible name. Place small state icons beside their existing text so each state is readable without color.

| State                | Visual treatment                  |
| -------------------- | --------------------------------- |
| Verified             | Green, check in a circle          |
| Needs review         | Amber, warning triangle           |
| Blocked              | Red, stop outline                 |
| Checking             | Blue, open ring                   |
| Paused               | Ink, pause bars in a circle       |
| Disconnected         | Ink, broken link                  |
| Evidence unavailable | Document outline with a red alert |
| No runs yet          | Neutral, open circle              |

Use motion only to indicate ongoing work. Give completed, flagged and blocked states static marks. For reduced-motion preferences, show the same state immediately with a stationary icon.

Keep the source visible wherever it qualifies a result. Label simulated, live and saved read-only evidence with the existing product labels.

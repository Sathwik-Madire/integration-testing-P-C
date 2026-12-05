---
name: Orkest AI Studio
description: A warm chart, where a build is a passage plotted waypoint by waypoint and one orange course leads to the next action.
colors:
  ground: "#f7f7f4"
  surface: "#ffffff"
  raised: "#eeede6"
  rule: "#e4e0dd"
  control: "#d4cdc7"
  ink: "#251f19"
  haze: "#68615a"
  course: "#9e5208"
  course-hover: "#834305"
  course-ink: "#ffffff"
  buoy: "#2e7a4b"
  lantern: "#8f6400"
  reef: "#c03a26"
  plate: "#ffffff"
  plate-ink: "#251f19"
  plate-haze: "#68615a"
  plate-rule: "#e4e0dd"
  plate-course: "#834305"
  scroll-thumb: "#d6cfc7"
  scroll-thumb-hover: "#948b81"
  code-bg: "#1e1e1e"
  code-side: "#252526"
  code-tab: "#2d2d2d"
  code-sel: "#37373d"
  code-border: "#3c3c3c"
  code-fg: "#d4d4d4"
  code-muted: "#a8a8a8"
  code-accent: "#3794ff"
  code-new: "#73c991"
  code-light-bg: "#ffffff"
  code-light-side: "#f3f3f3"
  code-light-sel: "#e4e6f1"
  code-light-border: "#d4d4d4"
  code-light-fg: "#1f1f1f"
  code-light-muted: "#636363"
  code-light-accent: "#005fb8"
typography:
  title:
    fontFamily: "IBM Plex Sans, Geist Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.5rem"
    fontWeight: 600
    lineHeight: "2rem"
    letterSpacing: "-0.02em"
  section:
    fontFamily: "IBM Plex Sans, Geist Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 600
    lineHeight: "1.6rem"
    letterSpacing: "-0.02em"
  body:
    fontFamily: "Geist Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: "1.35rem"
    fontFeature: "tabular-nums"
  label:
    fontFamily: "Geist Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 400
    lineHeight: "1.25rem"
  small:
    fontFamily: "Geist Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.78rem"
    fontWeight: 400
    lineHeight: "1.25rem"
  caption:
    fontFamily: "Geist Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.7rem"
    fontWeight: 400
    lineHeight: "1rem"
  mono:
    fontFamily: "JetBrains Mono Variable, ui-monospace, monospace"
    fontSize: "0.7rem"
    fontWeight: 400
rounded:
  sm: "4px"
  md: "6px"
  menu: "8px"
  field: "10px"
  card: "12px"
  full: "9999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
  xxl: "32px"
components:
  button-primary:
    backgroundColor: "{colors.course}"
    textColor: "{colors.course-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.full}"
    height: "34px"
    padding: "0 16px"
  button-primary-hover:
    backgroundColor: "{colors.course-hover}"
  button-primary-disabled:
    backgroundColor: "{colors.raised}"
    textColor: "{colors.haze}"
  button-secondary:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    typography: "{typography.label}"
    rounded: "{rounded.full}"
    height: "34px"
    padding: "0 16px"
  button-secondary-hover:
    backgroundColor: "{colors.surface}"
  field:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.field}"
    padding: "8px 12px"
  message-user:
    backgroundColor: "color-mix(in srgb, #9e5208 12%, #ffffff)"
    textColor: "{colors.ink}"
    rounded: "{rounded.card}"
    padding: "10px 16px"
  message-agent:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.card}"
    padding: "12px 16px"
  approval-card:
    backgroundColor: "color-mix(in srgb, #9e5208 8%, #ffffff)"
    textColor: "{colors.ink}"
    rounded: "{rounded.card}"
    padding: "12px"
  project-card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.card}"
    padding: "20px"
  top-nav:
    backgroundColor: "{colors.ground}"
    textColor: "{colors.haze}"
    height: "56px"
  outputs-plate:
    backgroundColor: "{colors.plate}"
    textColor: "{colors.plate-ink}"
    padding: "20px 24px"
---

# Design System: Orkest AI Studio

## Overview

**Creative North Star: "The Warm Chart"**

A build is a passage and the screen is the chart it is plotted on. The theme is warm editorial: a cream ground, white surfaces drawn with soft warm hairlines, espresso ink, and one orange accent for the course and the thing a person can act on. Documents and diagrams sit on a white plate. The theme is light only (`color-scheme: light`); the one dark surface is the generated-code viewer, which has its own editor palette.

The system is softly rounded, hairline-drawn and small-figured. Structure comes from the warm ground, white cards and 1px borders; shadows are few and soft, kept for the primary button and for things that float above the page. Standard controls (pill buttons, rounded fields, tabs with an underline) carry the interaction; the distinctive drawing is reserved for the stage tracker. Status is always a shape plus a word, never colour alone.

**Key Characteristics:**
- Warm cream ground for navigation and work, white cards and a white plate for content.
- One accent (course orange) with three state colours (buoy green, lantern amber, reef red).
- 1px warm hairlines and 10 to 12px corners for panels and cards; pill buttons.
- Soft shadows only on the primary button, floating menus, notices and lifted cards.
- Geist for text and IBM Plex Sans (500 to 700) for page and section headings; JetBrains Mono for identifiers.
- Tabular figures on by default for sounding-style small numbers.
- Panes fill the width they are given; the reader can resize or hide the chat.
- Short entrance and press motion, cut to nothing for people who ask for less.

## Colors

A cream ground with espresso ink, one orange accent, and three state marks (green, amber, red, never alone); the white plate is its own set of variables. Every value is a CSS variable in `web/src/index.css`, mapped to a Tailwind name in `tailwind.config.js`.

### Primary
- **Course Orange** (`course`): the primary button, the focus ring, text selection, caret, the active-nav icon, completed legs and markers of the passage, finished segments of a project's progress bar, the underline of the narrow-screen Chat / Outputs switch, the icons of the header chips and the permission card, the active Settings section, and, mixed with white at 8 to 12%, the tint behind your messages, the approval and permission cards and the open stage. The only accent.
- **Course Orange Deep** (`course-hover`): hover fill of the primary button.
- **Course Ink** (`course-ink`): text and check marks set on Course Orange (white).
- **Plate Course** (`plate-course`): the deeper orange used instead of Course Orange on the plate (links, active tab underline, plate focus ring, filled buttons on the plate).

### Secondary (chart marks for state)
- **Buoy Green** (`buoy`): complete or healthy ("Finished").
- **Lantern Amber** (`lantern`): waiting on the person, or stale; the doubled ring and dashed ring of the passage; "Needs you"; the count badge on "Studio requirements".
- **Reef Red** (`reef`): failed or needs attention; error text; the confirm button of a destructive dialog.

### Neutral
- **Cream Paper** (`ground`): page ground, the side chat panel and dialog interiors.
- **White Card** (`surface`): cards, panels, fields, the page header strip, the passage, the composer, agent replies.
- **Oat** (`raised`): the further step for hover fills, segmented-control tracks, the continue card, unfinished progress segments, disabled buttons.
- **Warm Hairline** (`rule`): dividers and card borders.
- **Control Edge** (`control`): borders of interactive controls, dashed pending legs, dashed empty states.
- **Espresso Ink** (`ink`): primary text; the hover border of secondary buttons and chips; the mark's tile.
- **Haze** (`haze`): secondary text, placeholders, pending markers.
- **Scroll Thumb** (`scroll-thumb`, `scroll-thumb-hover`): the slim rounded scrollbar thumb in a transparent track; pressed it takes Haze.
- **White Plate** (`plate`): the output plate surface.
- **Plate Ink** (`plate-ink`), **Plate Haze** (`plate-haze`), **Plate Rule** (`plate-rule`): text, secondary text, and hairlines on the plate; Plate Rule also fills command blocks and loading lines.

### Code viewer palette
The generated-code explorer (`.code-theme`) is an editor and uses editor colours, dark by default with a Dark / Light switch that is remembered in the browser (the `code-*` and `code-light-*` tokens; syntax, file-icon, hover and selection colours are in the same two blocks of `index.css`). Inside it the `plate-*` variables are redirected to the editor colours, so shared pieces follow.

### Graph colours
The requirements graph and the Pega graph colour their cards by kind from `web/src/lib/flowGraph.ts` (blue, ochre, green, red, grey and purple tones, outside the theme variables), always with the kind's word.

### Named Rules
**The One Course Rule.** Orange is the single accent: the course travelled, the primary action, focus, and where you are. State is told by buoy, lantern and reef, not by a second accent.

**The Sign And A Word Rule.** State is carried by a distinct shape and a text word together (ring, doubled ring, dashed ring, cross, check; "Waiting for you", "Needs attention"). Colour only reinforces.

**The Plate Pair Rule.** Anything on the white plate uses the plate-* tokens; field tokens are never placed on the plate or the reverse.

## Typography

**Display Font:** IBM Plex Sans (500, 600, 700), self-hosted via @fontsource, for page titles and section headings (every `h1` to `h3`, and `.font-display`), tightened to -0.02em.
**Body Font:** Geist Variable (with ui-sans-serif, system-ui, sans-serif), self-hosted via @fontsource-variable.
**Label/Mono Font:** JetBrains Mono Variable (with ui-monospace, monospace), self-hosted.

**Character:** A plain, legible grotesque at small sizes with tabular figures, like chart annotations, under slightly tightened headings. Mono appears where a value is an identifier or a reading: versions, code, file and variable names, elapsed times.

### Hierarchy
- **Title** (IBM Plex Sans 600, 1.5rem, 2rem): page title (project name, "Projects").
- **Section** (600, 1.125rem, 1.6rem): section headings (IBM Plex Sans) and empty-state statements (Geist when set as a paragraph).
- **Display figures** (IBM Plex Sans 600): project card names (1.125rem), the Projects totals (1.875rem) and the "Orkest AI Studio" wordmark (1.0625rem).
- **Body** (400, 0.875rem, 1.35rem): default text, fields, table content. Prose max line length 68ch (`max-w-prose`) applies to empty states, helper copy and approval text; panes themselves fill their width.
- **Label** (400/500/600, 0.8125rem, 1.25rem): buttons, tabs, navigation links, stage names, table headers, metadata.
- **Small** (400, 0.78rem, 1.25rem): stage names in the strip, the agent name above a reply, card notes, plate field captions.
- **Caption** (400, 0.7rem, 1rem): stage status words.
- **Mono** (400, 0.7rem to 0.85em): version numbers (`v3`), inline code, names and elapsed times.
- **Document body on the plate** (0.9375rem, 1.6): rendered Markdown filling the pane; h2 uses clamp(1.15rem, 0.9rem + 1.2vw, 1.5rem), h3 1.2rem, h4 1.05rem, all declared at weight 650; h2 and h3 take IBM Plex Sans (which ships 500 to 700 only), h4 stays Geist.

### Named Rules
**The Mono For Identifiers Rule.** JetBrains Mono is for identifiers and readings (versions, code, names, times); running text and labels stay in Geist and headings in IBM Plex Sans.

**The Sentence Case Rule.** Labels are sentence case at normal letter-spacing; only headings are tightened, and the build has no uppercase or tracked-out small text.

## Layout

Every page shares one top navigation bar (the mark and wordmark, the destinations as pills, the coding-agent and cost chips, and the Truviq logo on the right) and, under it, a white header strip with the page's title and details (a page puts its title there with `PageHeader`; the project page puts a Projects link, the project name, its engine and progress, the Hide chat button and the "Studio requirements" menu there). From `lg` the project page is three columns side by side: the stage tracker as a 14.5rem column, the outputs plate, and the chat on the right. The chat is 380px until the person drags or arrows the divider (320px to 70% of the area, leaving the outputs at least 360px; double-click restores it) and can be hidden, with a badge on "Show chat" for new replies or something waiting; width and hidden state are remembered per browser. Below `lg` the stage tracker is a strip across the top and a Chat / Outputs switch shows one screen at a time. In the conversation your messages are a light orange-tinted bubble on the right and the agent's replies a bordered white card on the left. Opening a stage, a version or a process step switches to Outputs; a dot on Outputs says a draft is waiting for review. Both screens stay mounted, so a half-typed message and an open file survive the switch, and the chosen screen is remembered per project and per stage: a stage opens on the screen it was left on, a stage not visited yet starts on the screen chosen last (the outputs when none was chosen), and it survives a reload.

The top navigation is a sticky 56px bar; the active destination shows its label from `sm`, the others from `xl`, and below that only their icons show. The app shell is `h-dvh`, so a phone's moving address bar never clips it. The stage tracker keeps a 640px minimum width and scrolls sideways on narrow screens, keeping the current stage in view. Below `lg` the screen shown fills the height under the tracker and the switch, each screen scrolling its own tables, diagrams and code.

**Page width.** The project workspace fills the window. The other pages use `pageShell` (`lib/ui.ts`): centred, at most 1320px wide, with 16px side gutters on a phone, 24px from `sm`, 40px from `lg`, 64px from `2xl`. Running text also carries a measure (`max-w-prose`, 68ch). Projects is a row of totals (Projects, Needs you, Working, Finished), a pill search field and a segmented filter over a card grid, one card per project, filling that width with `repeat(auto-fill, minmax(min(100%, 21rem), 1fr))`; the cards keep table roles, so a screen reader still hears a table. New project and Migration use `formWithHelp`: the form beside a bordered white help panel in a 3fr/2fr split from `lg`, stacked below it. Settings is one column of sections divided by hairlines, with a "Contents" menu: a sticky 15rem column on the right from `lg`, a row of pills above the form below it. Organization Artifacts is a grid of three cards (Backend skills, Frontend, Rules): one column on a phone, two from `md`, three from `xl`; each card holds its purpose, stored files, the choose buttons and per-file checks, and its buttons sit at the card's foot. Provider rows fill the row with `repeat(auto-fill, minmax(min(100%, 40rem), 1fr))`, and the fields inside a row answer to the row's own width with container queries (`@container`: two across from `@lg`, four from `@4xl`), so the same editor fits a half column, a full row and a dialog. The Save and Undo row is `sticky bottom-0` over the field colour, always reachable. The outputs plate is itself a container (`@container`), and its views use `@3xl` (48rem of plate) for their second column: test scenarios, the process and other checks, the Live run steps beside the address; the process diagram takes `max(22rem, 100dvh - 20rem)` of height. Rendered documents fill the whole plate: paragraphs, lists, tables, code and diagrams have no width cap. Breakpoints used are `sm` 640, `md` 768, `lg` 1024, `xl` 1280, `2xl` 1536. Dialogs size with `min(28rem, 100% - 2rem)`, and the large ones (build setup) `min(52rem, 100% - 2rem)`, and `dvh`; only the large file preview on a phone is `100vw`. The decision-table drawer is `min(60rem, 100%)`; the code drawer and the project side dialogs are `min(46rem, 100%)`. Buttons are 44px tall on a phone and 34px from `sm`; fields are at least 44px on a phone and take their natural height from `sm`; radio rows in dialogs get 44px targets on a phone. Spacing follows Tailwind's 4px scale; regions pad at 12 to 16px on the field and 20 to 24px on the plate. Structure is drawn with 1px hairlines (Warm Hairline on the field, Plate Rule on the plate) and white cards on the cream ground: a global rule gives every `section`, `aside` and `role="group"` with the surface fill a hairline border and a 12px radius.

**What are you building with? (New project).** Under Project name, in the same left column, a section of plain selects: Engine (starts on "Choose…"), then only the selects that engine declares in the registry, two across from `sm` (the engine's version or runtime beside Engine) and the agentic question on its own row below: "Should the workflow be agentic?" with "No, a normal workflow" (default) and "Yes, add an AI agent" (disabled with the reason underneath for Camunda 8.6 and 8.7). A Yes opens "AI providers" below a hairline: the same `ProviderEditor` rows as Settings (Main provider, up to three backups, key found or not found; a key that is set is never asked for again and only offered "Revoke key", while with no key set there is the key field, used to list the models; the Model field is a searchable list that fills by itself, with no List models button), prefilled from the Settings list. Create stays off until the files, a name and an engine are there, and, for a Yes, a model for the main provider; the reason is said in words under the providers or above the buttons. With a file preview open, What happens next moves under this section as it did under Project name. The draft lives in the store slice `new/build` (engine, version, runtime, answer, provider names and models; never a key, and the secret name is kept as `envVar` so the store's no-secret rule never has to be bypassed), and Create and Cancel forget it. The project's chat then shows "Building with <engine>" and no engine picker or popup.

## Elevation & Depth

Mostly flat, with a small set of soft, warm shadows. Resting depth is the White Card on Cream Paper with a hairline border; Oat is the hover step. Shadows mark the primary action and things that float above the page. The top navigation is Cream Paper at 85% over a backdrop blur, and a dialog sits over a 35% ink backdrop with a 2px blur. Focus is a 2px Course Orange outline offset 2px (plate: Plate Course; code viewer: its blue accent), and the shared field adds an orange border and a 3px ring at 20%.

### Shadow Vocabulary
- **Pop** (`--shadow-pop`: `0 1px 2px rgb(37 31 25 / 0.05), 0 12px 32px -8px rgb(37 31 25 / 0.16)`): option lists, the Settings save notice, a project card on hover.
- **Primary glow** (`0 1px 0 rgb(255 255 255 / 0.2) inset, 0 4px 12px -4px rgb(194 101 10 / 0.5)`): the shared primary button (the composer's Send drops it); filled plate buttons use the same shape in the Plate Course colour.
- **Card lift** (`0 6px 18px -12px rgb(37 31 25 / 0.35)`): the approval card.
- **Menu** (`0 8px 24px -12px rgb(37 31 25 / 0.4)`): the chat options menu; other popovers use Tailwind's large shadow.
- **Selected segment** (Tailwind's small shadow): the chosen option in a segmented control.
- **Inset hairline** (`inset 0 0 0 1px` Warm Hairline): the active navigation pill.

### Named Rules
**The Floating Only Rule.** A shadow means "primary action" or "this floats above the page". Panels and resting cards take a hairline border instead.

## Shapes

Soft and consistent: pill buttons, chips, search and segmented controls (full radius); 10px for fields, stage buttons, centred dialogs, option rows and panels; 12px for message bubbles (the corner nearest the speaker cut to 3px), the approval and permission cards, project cards, notices and surface-filled sections; 8px for menu rows; 6px for the focus outline, small icon buttons in the code viewer and loading lines; 4px for code blocks. The file drop zone, the code viewer frame and full-width strips stay square. Stage markers are circles drawn in SVG on a 28-unit grid and shown at 20px, one shape per state. The chat divider is a 2px Warm Hairline line that turns Course Orange on hover, focus and drag. A project card's progress bar is one 6px rounded segment per stage, sharing the width with 3px gaps.

Motion is short and eased with `cubic-bezier(0.16, 1, 0.3, 1)`: a page rises 8px in over 420ms and a screen panel 6px over 320ms; list rows fade in over 320ms (table rows staggered by 30ms, up to 120ms); option lists and dialogs pop in (180ms, 220ms); controls ease colour and shadow over 160ms and shrink slightly when pressed; a project card lifts 2px on hover; the mark turns half a turn; and, in the horizontal tracker, the course leg draws over 700ms when a stage completes. Under reduced motion every animation and transition is cut to 1ms.

## Components

### Buttons
- **Shape:** pill (full radius), 34px tall, 16px horizontal padding, label type; a pressed button shrinks slightly.
- **Primary:** Course Orange fill, white semibold text, the primary glow; hover Course Orange Deep; disabled Oat fill with Haze text.
- **Secondary:** transparent with a 1px Control Edge border and ink text; hover White Card fill with an ink border; disabled Haze text.
- **On the plate:** filled Plate Course pills (40px) for the main action of Security and the migration report; an ink-outlined 34px pill for "Run the tests"; diagram zoom buttons are 10px-cornered outlines in Plate Haze.
- **Chips:** quick answers are 32px pills, the recommended one orange.
- **Destructive:** the confirm button of a delete dialog is a Reef Red pill.
- **Icons in buttons:** lucide line icons (13 to 18px, aria-hidden) beside a text label; icon-only controls carry an accessible name.

### Inputs / Fields
- **Style:** White Card fill, 1px Control Edge border, 10px radius, 8px by 12px padding, Body type, Haze placeholder. The composer wraps its text box and Send in one such frame; the Projects search is a 36px pill.
- **Focus:** the border turns Course Orange with a 3px ring at 20%; the global 2px orange outline (offset 2px, 6px radius) also applies to keyboard-visible focus; caret is orange. Errors appear as Reef Red text below (role="alert").

### Navigation
- **Top navigation:** a sticky 56px bar with a blurred Cream Paper fill and a hairline below. At the left the mark (an ink rounded tile holding a white orbit around an orange point, which turns half a turn on hover) and the "Orkest AI Studio" wordmark; then the destinations as 36px pills with icon and label, in order: Projects, New project, Migration (only while that engine is switched on), Settings. Active: White Card fill, a hairline inset, ink text, orange icon, `aria-current="page"`. Inactive: Haze, hover Oat. At the right the coding-agent chip and the token and cost chip (36px bordered white pills with an orange icon; the agent chip turns red when no agent is chosen) and the Truviq logo.
- **Output tabs:** underline tabs on the plate, arrow-key operable; active has a 2px Plate Course underline and Plate Ink semibold text; inactive Plate Haze.
- **Segmented controls:** the Projects filter and the Settings effort choice are an Oat pill track with the chosen option a white pill with a small shadow; the migration pages' two tabs are pills like the navigation's.

### Passage (signature component)
The stage tracker: an ordered list with `aria-current="step"` on the fix, drawn as a plotted course on White Card. It is a column beside the outputs from `lg` (a "N of M stages finished" line, a 2px connector that is orange below a finished stage and hairline otherwise) and a strip with a 640px minimum width below it, where completed legs are solid 2px orange and pending legs dashed Control Edge; there are no tick rules. Each stage is a button (Oat hover, 10px radius) that opens what it produced; the stage whose outputs are on screen is pressed (`aria-pressed`), drawn on a light orange tint (in the strip with a 3px ink line under it, in the column with a faint orange inset ring) and a semibold label, so a reader always sees where they are. It opens what it produced: its newest document or diagram, otherwise the generated code (Code stage), the test results (Tests stage) or the live addresses (Live run). The order is Code, Security, Tests, Live run: Security waits for a passing Code row, and Tests and Live run wait for the security review (a waiting Tests row shows "Waiting for the security review" and live results do not override it). Tests follows the results: done when results exist and none failed, failed on any failure, not started otherwise. The button holds a 20px marker, the stage label and a status word. Done is a filled orange disc with a check, skipped a haze ring with a dash, waiting a doubled amber ring, stale a dashed amber ring, failed a red ring with a cross, the current fix an orange ring around an orange dot labelled "Now", other pending a haze ring (its words kept for screen readers), active an orange ring. A version shows in mono beside the status word; a stage with two or more saved versions has a version menu under its button instead.

### Approval card
A card pinned at the foot of the conversation: a light orange tint with an orange-tinted border, 12px radius and a soft lift. The headline names the document and its version ("... v2 is ready to review"), a Haze sentence says what approving does next, then, when there are several versions, a "Version to approve" menu and, when known, links to that version's files, and one primary button, "Approve version N" (36px on a phone, 28px from `sm`). The card has no other action. The permission card in the conversation shares the tint and border and offers "Accept" and "Decline".

### Messages and step groups
User messages are right-aligned bubbles on a light orange tint with an orange-tinted border (12px radius, 3px at the bottom right, max 80% wide). The agent's replies are left-aligned White Card boxes with a hairline border (12px radius, 3px at the bottom left, max 88% wide); the agent's name sits in small Haze above the first reply in a row. Studio's own status lines are Haze text with an info icon. Step groups are Haze lists of plain-language steps with a lucide spinner or check; earlier steps fold into a native details element. Test activity is one line per run ("Writing tests, 6 times"): it moves to the newest place and counts up. Under the conversation, work of the same kind is one line that updates in place, with every run behind a closed "Run 6 times" list; a helper asked several times keeps one card. That list is at most 10rem (or a quarter of the screen) high and scrolls by itself, what is still running comes first, and while it shows a test run the chat does not draw the same run a second time. Work that never reported an end is shown as stopped once its run is over.

### Outputs plate
White Plate with a Plate Rule hairline under its tabs. Tabs exist only when the chosen phase produced something: Plans and specs, Diagram, Decision tables, Requirements graph, What was built, Screens, Code, Security, Tests. The Tests stage has the Tests tab only, in plain language: one verdict sentence with an icon, the business scenarios first ("All 8 business scenarios pass. All 47 automatic checks pass."; when no scenario has run it says so plainly, "The business scenarios have not run yet. All 47 automatic checks pass.", and a grey unit-only run never stands in for them), when it was checked, a "Live" mark and the "Run the tests" pill, then "What the business scenarios prove". Every scenario is ONE compact row and nothing more is shown until a person asks: a status icon and word (Failed, Not run yet, Passes), the scenario's plain one-line description (the first sentence when it is long, clamped to two lines; the whole text moves inside), its kind in plain words in haze under it ("Rejected case") and, for a failure, the one-line reason when the results file gives one in red; at the end of the row a "Show details" / "Hide details" label with a chevron that turns. The row is a native `<details>`/`<summary>` (keyboard and screen-reader semantics come from the browser, and the open state is kept per project in the app-level store, memory only, forgotten when a new run changes the results). Inside, in plain blocks and only when the project supplies them: the full description, "Why this test exists" with the purpose and each business requirement as ONE short line ("Requirement R2 (Validate required fields)") whose full BRD rule sits behind a nested "Read the requirement" disclosure (an id that cannot be found says so), "What it proves" as a short list with small green ticks, which becomes "What it should prove" with neutral dashes while the scenario fails or has not run, a "Covers:" line of process step names and, when known, "Ran in 1.2 seconds". Scenarios are grouped under small haze headings with counts, failed first: "Needs attention (2)", "Not run yet (1)", "Passed (4)" (a group with nothing is left out; the declared order is kept inside a group), and only the failing scenarios start open. One small text button above the groups says "Show all details" and then "Hide all details". The rows sit in two columns from the wide container breakpoint (`@3xl`). "What ran through the real process" (only when a process test ran: suites named for the process or CPT, kept apart from unit checks) stays a plain list. "What else was checked" uses the same compact pattern: a summary row per unit group (humanized name, "4 checks pass" or "1 of 3 checks need attention", and the haze line "What this protects: the business rules give the right result." chosen from the group name by `web/src/lib/testWords.ts`), failing groups first and open, the counts in words inside the disclosure. Then one closed "Technical details" button holding the exact suite names, the test files (each opens in the same code viewer the Code tab uses, dark unless the person chose light) and where the results were read from; changes are announced politely ("Checks updated: All 47 automatic checks pass.") and the page reads again every 3 seconds only while it is visible. The Data design and Data build views follow the same order: a heading and one sentence first, cards per table ("Holds: ...", "Each ticket event belongs to one ticket."), a "Show diagram" button, "Database changes, in order" with one sentence each, gaps as sentences, and every table, column, file and SQL name behind a closed "Technical details"; with no database, "No database needed" and cards for the information the process handles. The Security stage has the Security tab only, in plain language and in this order: one verdict sentence with a shield icon ("Not ready to release: one problem must be fixed first."; a scan nobody has reviewed says it cannot pass), the counts in words ("Found two problems: one high and one medium."), when it was checked and the "Run the security review" pill (it asks the project's agent; Studio never runs the scan); then "What was found" with each problem as a severity word with icon, "must be fixed before release" or "worth fixing", and four labelled lines taken from the rule catalogue (What is wrong, Where, Why it matters, How to fix; blockers first, never a file name or rule id); "What was not checked, and why" (every tool that did not run and every partly covered engine); "Accepted risks" (the owner's no-login decision, with its condition); and one closed "Technical details" button holding rule ids, files, evidence, reviewer notes and tool output, rendered only when opened. The Code stage has the Code tab only; when its automatic checks fail, one plain sentence above the explorer says so and names the coding agent to ask. Build shows only What was built; Live run has one Live run tab, on the same plate and type as the rest: a section titled Backend address (the address as a Plate Course underlined link with an external-link mark, a status icon plus word Running or Not running, a pill Copy and a pill Check again), then To start the backend as an ordered list with the step number in Plate Course beside each step, the step name with its folder in plain words (In the project folder, In any folder), the command in a Plate Rule block with its own Copy, one closing sentence that the screens are on the Screens page, and no screens, logs or frames; with no phase chosen, everything the project has so far except the code. There is no document dropdown. A phase with nothing to open shows one sentence saying why (not started, skipped with its reason, or nothing yet). The Code tab holds an explorer: a file tree (folders with chevrons, the top folders open, a small green dot on files that appeared since the person last looked; a Java package folder named like the project without hyphens is labelled with the project name with its hyphens, as a label only: tooltip, tabs, breadcrumb, Copy path and the ZIP keep the real folder) beside open-file tabs, a breadcrumb, copy buttons and a monospace viewer with line numbers and syntax colouring in the code viewer palette, with a Dark / Light switch. Below `md` the tree folds behind a "Browse N files" button. Markdown renders in the plate prose style, filling the pane (links in Plate Course; tables with hairline cell borders, a tinted header and alternate rows; wide code and tables scroll inside their own box with an edge hint). In Build, the step's card is not beside the diagram: under the diagram and the lists of steps sits a "Step details" arrow that opens and closes it (picking a step opens it and names it, "Details: <step>"). A decision card in Build has a Show table button (Show decision for a single-expression decision) that opens a light drawer from the right, above the diagram, with the decision table drawn by dmn-js read-only: title, hit policy, When and Then columns with types, numbered rules and annotations, all from the project's .dmn file; Esc closes it and focus returns to the button; dmn-js loads only on that click. The Decision tables tab draws every decision of each project .dmn file the way DMN draws it (dmn-js, read-only; a single-expression decision shows its text). The Diagram, Decision tables and Requirements graph tabs each carry an "Open ... in a new page" link: the graph opens its own served page, and What was built opens `#/view/<slug>/build`, and a diagram or decision file opens `#/view/<slug>/<path>`, a page with no navigation bar and the logo on the right, so it can use the whole window. The What was built page and a process-diagram page show the tests that ran (the same results as the Tests tab) below the diagram. The Diagram tab draws Camunda connector icons from the model's own template icon at the task's marker position, in place of the gear (validated base64 SVG or PNG data URIs only, anything else is ignored), on the light plate.

The Code stage's Code tab is the file explorer with the **Automatic checks** panel below it, full width (the explorer keeps a fixed height of 24 to 46rem; the plate scrolls). The panel is a labelled region (`Automatic checks`) in plain language, read from `GET /api/projects/:slug/checks` (the build's own `graph_check` reports, never a command): one verdict sentence with an icon ("All 9 checks passed.", "1 of 10 checks found problems: 56 problems in total, 32 serious."), when it was checked and which phase ran (code, then code and tests); "What was checked", one row per check by its plain name (one table, `server/src/check-names.ts`; an unknown check reads "Check <id>") with Passed, Found N problems or Could not run, failures first, in two columns from the container's `3xl`; "Problems found", grouped by check and, for governance findings, by rule, serious first, each problem a card with Serious, Needs fixing or Worth a look (icon and word, never colour alone), a plain title, Where (the step's name from the diagram, never its id), What is wrong and How to fix (tool wording passed through `plainText`), and a closed Technical details holding the rule, file, element id and the original message; a group shows five cards then "Show all N" (kept per project in the app store). "Ask <agent> to fix these" writes a ready sentence into the project's message box (the Composer's own draft slice) and sends nothing; "Copy problem list" copies a plain-text list. What could not run (a missing tool) is listed apart under "Could not be checked". With no report yet the panel says so in one sentence.

### Projects table
A grid of White Card project cards (12px radius, hairline border, 20px padding) that keeps table roles with the columns Project, Engine, Stage, Progress, Status and Actions. A card shows the name in IBM Plex Sans, then engine and current stage in small Haze, a progress bar (one segment per stage, orange for each finished stage, Oat for the rest) beside "N of M stages", the status as a word in its state colour with a lucide icon where there is one ("Needs you", "Working", "Finished", "Stopped early"; "Stopped" and "Ready" are words alone), and a delete button. The whole card opens the project; on hover it lifts 2px with the pop shadow. Projects waiting on a person sort first. With no projects, a dashed Control Edge card explains the first step.

## Plain language

Everything a person reads in an output is written for someone who has never seen the code. These rules are tested: the view tests assert over the rendered text, with "Technical details" closed, that no dotted identifier, camelCase or snake_case token appears.

- **No machine names outside Technical details.** No class, variable, table, column or file names, no package paths, no SQL. They are turned into words by `web/src/lib/plainNames.ts` (`humanize`, `humanizeCheck`: "HttpAssignmentAdapterTest" reads "HTTP assignment adapter", "assignmentStatus" reads "Assignment status", acronyms keep their capitals) and the sentence builders in `web/src/lib/dataWords.ts`.
- **Verdict first.** A view opens with one sentence that answers "is it fine?" ("All 47 automatic checks pass."), then the detail.
- **Failures first.** Failed items sort above passing ones, and a failure names the thing in words ("Assignment service has 2 failing checks"). Simplifying a name never hides a failure.
- **One idea per sentence.** Say only what the files say; when a fact is not known, leave the line out rather than guess ("Set by ... ; used by ..." appears only for the steps that are known).
- **Technical details is one closed control** per view. It holds the exact names, counts per suite, files and sources. It is rendered only when opened, so the closed page carries no hidden jargon.

## Do's and Don'ts

### Do:
- **Do** read every colour through the CSS variables in `web/src/index.css` and the Tailwind names that map to them; add new colours only there.
- **Do** pair every status colour with a shape and a word.
- **Do** use `course` for the course, the primary action, focus and the current place, and `plate-course` on the plate.
- **Do** keep sizes to the named Tailwind scale (title, section, body, label, small), with the 0.7rem caption for stage status words, and tabular figures.
- **Do** build structure from white cards, warm hairlines and the 10 to 12px radii, and keep documents and diagrams on the plate.
- **Do** let workspace panes fill their width and keep the chat divider keyboard operable and remembered.
- **Do** show an output tab only when the chosen phase produced something, and say why in one sentence when it did not.
- **Do** keep motion short (entrances, presses, the course drawing) on the shared ease-out, and honour `prefers-reduced-motion`.
- **Do** reuse the shared `primary`, `secondary` and `field` control styles from `web/src/lib/ui.ts`.

### Don't:
- **Don't** turn the chat into a feed of log lines; it is a conversation in plain language beside the outputs, which a person can resize or hide.
- **Don't** add shadows beyond the vocabulary above, or decorative gradients; the only gradients are the scroll-edge hints on wide tables and code.
- **Don't** add a second accent, or let Course Orange stand for success, warning or failure.
- **Don't** put field tokens on the plate or plate tokens on the field.
- **Don't** show model reasoning, commands or raw tool output; copy describes outcomes in plain language. The exceptions are the Code tab, which shows the generated project's own file names and contents in an editor-style explorer, and the Tests tab, which lists the test files and opens them in that same viewer, both only under a closed "Technical details" control.
- **Don't** load fonts or scripts from a CDN; fonts stay self-hosted.

### Organization Artifacts (Settings)
A section of the Settings page, titled "Organization Artifacts" (never "optional"). Three groups, each a labelled `role="group"`: a small semibold heading, one plain sentence saying what the group is for, the stored items as a hairline-ruled list (icon, name, size and date in the quiet label tone, a pill Remove button), then Choose files and Choose a folder as secondary pills. Under the pills each card says, from the server's own list for that group (`organizationExtensions` per group in the limits, nothing kept in the web app), "Accepts MD, SQL, JAVA, …" and that programs, shell and batch scripts, macro files and archives are not accepted; the file picker's `accept` is that same list. A picked folder is cut down before anything is checked: the files of `node_modules`, `dist`, `build`, `.git` and similar are left out, said in one status line ("Left out 120 files from node_modules, dist: dependencies and build output are never added.") and again after Add. Files are checked the way their group takes them (Frontend as a UI template, Backend skills as reference code, Rules as documents). Chosen files wait in the shared `FileList` with their check result; Add stays disabled until nothing is checking, blocked or unacknowledged. Each action takes effect at once and is announced in one polite status line; it is not part of Save settings. Empty groups say "Nothing here yet." and nothing else.

### Migration page
A form page laid out like New project (`formWithHelp`), with no new visual language. Heading "Migrate to Camunda 8" and one sentence; beside the form from `lg` (above it below that, in two columns from `sm`) a bordered white panel, "What it does" and "What it does not do" (Label size, Haze), which says plainly that running cases and history are never moved and the Camunda 7 project is only read. Then, in order: the project (two native radios: a folder or file on this computer, or Upload files; a path field whose one status line under it is Buoy when the check found models, Reef with `role="alert"` when it cannot be used, Haze while checking; or the shared drop zone and file list), the Camunda version (native radios, the table's default chosen, one Haze line that moving the tests needs 8.9 or later), the solution name (offered from the project's own title until typed over; a taken name shows Reef), then two checkboxes each with a Haze sentence beside it: "Approve each stage myself" (on; the sentence changes when it is turned off) and "Also propose improvements" (off). A pill "Start migration" stays disabled until the project, version and name are all valid. Counts, flags and file types appear nowhere except the upload zone's list of accepted types.


### File preview (New project, adding requirements)
Each file in the shared `FileList` that is not blocked and not a zip has a small pill "Preview" (eye icon, `aria-pressed` while open). Opening it fills the right column of New project, where "What happens next" sits; while a preview is open that help panel moves to sit directly under the Project name field in the left column, and returns to the right when the preview closes. The form is one grid (the `form` is `display: contents`) so the parts can be placed per column: on a phone everything stacks in reading order (file list, preview, project name, What happens next, buttons). The preview is a `region` labelled "Preview of <name>" on a Surface panel: the file name (wrapping anywhere), "<type> · <size>" in Label size Haze, "Actual size" / "Fit to panel" for pictures, and a "Close preview" pill; Esc closes it too and focus returns to the Preview button that opened it. Only one is open at a time; another file's Preview switches it, and removing the file closes it. On `lg` the panel is sticky and scrolls inside itself, never past the screen. Content: a picture fitted to the panel in an `<img>` with the file name as alt text; a PDF in an `<iframe>` titled with the file name; Markdown and text as plain text in a read-only monospace block (first 200 KB, with a Haze line saying so), never rendered as Markdown or HTML; a Word file or TIFF gets one plain sentence ("Studio cannot show this kind of file here. It is still checked now and read when the plan starts."). Everything comes from an object URL made in the browser (revoked on close and unmount); a zip is not previewed, it only lists the names inside it (see below). The Studio page policy allows `blob:` in `frame-src` (already in `img-src`) for this and nothing wider; `object-src` stays at the default. The adding-requirements list in the chat shows the same panel under the list.

**Show larger.** Next to "Close preview" sits a pill "Show larger" (every previewable file, including the unsupported-type message). It opens the same preview in a native modal `<dialog>` named "Preview of <name>": about 92vw by 90dvh on a tablet or desktop, the whole screen on a phone (no radius, no border), over a dim, lightly blurred backdrop. The header repeats the file name and "<type> · <size>" and holds the controls; a picture gets "Zoom out", a polite percentage readout ("Fit" or "125%"), "Zoom in" (steps of 25%, 10% to 800%), "Fit to window" and "Actual size"; the picture is one element at every zoom, can be dragged to pan (and scrolled with the keyboard, the pane is focusable) and is never reloaded by a zoom. Images and PDFs also get "Open in a new window", which calls `window.open(blobUrl, '_blank', 'noopener')`: a blob URL opened as its own tab is not governed by the page CSP (verified in Chrome for a PNG and a PDF), and the new tab has no handle back to Studio; text and unsupported files never get it. "Close" and Esc close only the large window (the small preview stays) and focus returns to "Show larger"; focus is held inside while it is open, and the page behind (the body and `#main`) cannot scroll. While it is open the small panel does not draw the content a second time, so a PDF is loaded once. The object URL belongs to the small preview: it is revoked when the file changes or the preview goes, not when the large window closes. Text stays plain text.

### Zip of a BRD folder (New project, adding requirements)
No new visual language: the same drop zone, file list and result vocabulary. The zone's line reads "Drop requirements, images or a zip of the BRD folder here" and its hint adds the zip limits from `GET /api/limits` ("A zip of the BRD folder: one at a time, up to 100 MB, 500 files."). A chosen zip is one row in the file list with its own result, and under it a `region` labelled "Inside <name>" in Label size: first a semibold line saying what will happen ("12 files will be added", or "Nothing from this zip will be added: 3 files are blocked"), then a Haze line with counts by kind, the total size and how many were left out ("10 images, 1 text or Markdown file · 4.2 MB · 2 left out"), then, when there are images, one Haze sentence that they are read by the AI when the plan starts and Studio cannot check what they say. Below it a hairline-ruled list ("Files in <name>") in reading order, each file with its path (wrapping anywhere, never clipped), size, and an icon plus a word: Looks fine, "Image, read by the AI" (haze image icon), Check this with its own Use anyway pill, or Blocked, each reason in Haze under the file; the first 8 files show, plus every file that needs a look, until "Show all N files". "Left out: N files" is an `aria-expanded` button that lists each path with its reason (system file, not a type Studio uses). The zip row itself offers Use anyway only for a warning about the zip as a whole (the documents together do not look like requirements); a warning about one file is acknowledged on that file. One blocked file blocks the whole zip and Create project or Add files stays off ("Remove the blocked files to continue."). The project name is offered from the zip's content and, when Studio cannot tell, a polite status line asks for it. The summary stacks under the row on a phone with no sideways scroll, and a polite live region announces "<zip>: Looks fine. 12 files will be added."

### Keeping your place (every page)
Leaving a page and coming back finds it as it was, for as long as the Studio tab stays open. Two small modules under `web/src/state/` do all of it, with no library:

- `store.ts`: `useStored(key, initial, { persist? })` works like `useState` but the value lives in a module store, so it outlives the component (`[value, set, reset]`; `set` takes an updater). A slice marked `persist` is also mirrored to `sessionStorage` under a versioned key (`studio.v1.<key>`), inside try/catch, so text and plain choices survive a reload. `File` objects are never persisted (memory only). A slice that holds something key-shaped (an `sk-` key, a bearer token, a JWT) or a field named like a secret (`apiKey`, `token`, `password`) is never written to storage, and a stored copy over 20,000 characters is skipped. The store is bounded (64 slices, least recently used dropped first). `resetSlice`, `resetPrefix('new/')` and `resetStore()` drop a page's draft.
- `query.ts`: `useCachedQuery(key, fetcher, { maxAgeMs?, pollMs? })` is stale-while-revalidate for server answers: the last answer is shown at once on every visit and refreshed in the background (one request even if two components ask), a failed refresh keeps the last answer and sets `error`, an answer older than `maxAgeMs` is not shown as current, and a poll never counts as "updating". The page says so quietly ("Updating…" in Label size Haze, or "Could not refresh the list, so this is what Studio saw last."), never "Loading…" for something already seen. It holds `/api/config`, `/api/settings`, `/api/doctor` (2 minutes), `/api/settings/camunda` and the Projects list. Saving settings writes the new answer into the cache.

**To give a new page a place:** pick a prefix (`state/pages.ts` holds the keys), call `useStored('mypage/field', initial)` instead of `useState` for each field worth keeping (add `{ persist: true }` for text and plain choices), pass a `storeKey` to `useDocumentChecks` and `usePreview` if the page has uploads, and call `resetPrefix('mypage/')` when the work is done (created, started, Cancel, Clear). No registration step. A field that must never be kept (an API key input) stays in `useState` and is not passed to the store.

What is kept today: New project (files with their check results and "use anyway" choices, the zip listing, the project name and whether it was typed, which preview is open), Migration (source mode and path, uploaded files and checks, version, solution name, both checkboxes), the message box per project (unsent text, files waiting to be added with their checks and preview; dropped after the message is sent, "Clear session" or deleting the project), Settings (the unsaved edits to the agent, path, WSL, model and Camunda version as one draft; "Undo changes" and "Save settings" discard it), the Workspace's open stage, output tab and file per project, the scroll position of each page (memory only), and the Projects list, config, settings and computer check. Successful creation or start, Cancel and removing a file reset the matching part. The model-provider list keeps its own state; its key field is never stored anywhere.

**Model field (`ModelCombobox`).** One text box that is also a list of the models the provider offers, filled by itself: for a key already set, the server reads it from its own environment by the variable's name (`POST /api/models` with `secretName`); for a typed key (8+ characters) after a 600ms pause; for Ollama at once; for a key that was set after Studio started, a note says to restart Studio and a model can still be typed. It is `role=combobox` with `aria-autocomplete=list`, a listbox of rows (model id, then "Input tokens: ..." and "Output tokens: ...", never a price), whole when it opens and narrowed only while typing (any part of a name, any case); arrows, Enter and Escape work and Escape closes only the list. Under it one status line: loading, "N models available. Listed from the lowest to the highest cost.", the error, or the hint.

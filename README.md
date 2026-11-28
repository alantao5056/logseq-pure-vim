# Logseq Pure Vim

Edit a Logseq page as if it were its markdown file in vim: lines are real
lines, the cursor moves seamlessly from block to block, and you get real
normal / insert / visual modes. Built for file-based (markdown) Logseq.

## Install (development)

```sh
npm install
npm run build
```

In Logseq: **Settings → Advanced → Developer mode** on, then
**Plugins → Load unpacked plugin** and pick this folder. After rebuilding,
reload the plugin from the Plugins page.
Disable other plugins that intercept keys while editing (e.g. *VIM shortcuts*).

Toggle it any time in the plugin's settings (**Enable vim mode**).

## Model

- **Buffer** = the visible blocks of the current page, in on-screen order,
  ignoring hierarchy. Children of collapsed blocks are skipped. Journals,
  linked references, embeds and query results are separate buffers.
- **Lines** are real lines: a multi-line block (soft newlines) is several
  lines. `dd`, `yy`, `cc`, `V`, `J`, `G` all work on lines.
  - Deleting every line of a block deletes the block (its children move up
    into its place). Deleting only its first line keeps the block.
  - `o` on the last line of a block opens a new block; inside a multi-line
    block it opens a new line in that block. `O` likewise (a new block above
    when on a block's first line).
  - Yanked lines remember whether they started a block. Pasting a block line
    creates a block; pasting it in the middle of a multi-line block splits
    that block, as it would in the markdown file. Joining (`J`, charwise
    deletes) across blocks merges them.
- `{` / `}` jump to the previous / next block on the same outline level
  (skipping children), falling back to the parent level.
- Opening a page starts editing its first block in **normal** mode on the
  first character. Clicking into a block: from normal → normal, from insert →
  stays insert, from visual → selection cleared, insert mode. `Esc` in
  normal mode does nothing.
- Block cursor in normal/visual mode, thin caret in insert mode, mode shown
  in a status pill at the bottom left.

## Keys

| | |
|---|---|
| Motions | `h j k l` arrows `w W b B e E ge gE 0 ^ $ g_ \| gg G { } f F t T ; ,` `% + - _ Enter Backspace Space`, counts |
| Scrolling | `zz zt zb`, `z. z<CR> z-` |
| Insert | `i a I A gI o O` (Enter in insert mode creates a block, like Logseq) |
| Operators | `d c y g~ gu gU` + any motion or text object, doubled for lines (`dd cc yy guu`) |
| Edits | `x X D C s S Y p P J gJ r ~ .` |
| Text objects | `iw aw iW aW i" a" i' a'` and backtick quotes, `i( a( ib ab i[ a[ i{ a{ iB aB i< a<` |
| Visual | `v` characters, `V` lines (both can span blocks); `d x c s y p P J r ~ u U o I A` |
| Undo | `u` / `Ctrl+r` → Logseq's own undo / redo |

Yanks and deletes go to the system clipboard. Pasting text copied elsewhere is
charwise.

Left to Logseq on purpose: `Tab`/`Shift+Tab` (indent/outdent),
`Alt+Shift+↑/↓` (move block), `Ctrl+Enter` (TODO), `Ctrl+↑/↓` (collapse/expand)
and every other Ctrl/Alt/Cmd shortcut, plus `Shift+arrows`.

## Development

- `src/engine/` – pure vim engine over a markdown-like line model (no
  Logseq dependency), unit-tested with `npm test`.
- `src/controller.ts` – key capture, command queue, block switching.
- `src/api.ts` – calls Logseq's API synchronously on the main window
  (`logseq.api.*`), falling back to the async plugin API.
- `src/apply.ts` – replays engine operations on the graph.
- `src/ui.ts` – block cursor overlay, status pill, visual highlights.
- `npm run dev` rebuilds on change; reload the plugin in Logseq afterwards.

## Known limitations

- Undo granularity follows Logseq: deleting a block with children is a few
  undo steps (move children, remove block).
- In visual mode across blocks, blocks other than the one being edited are
  highlighted as a whole (only the edited block can show a partial selection).
- Very long pages that Logseq renders lazily only expose the rendered blocks.
- Dot-repeat of an insert that pressed Enter (created blocks) repeats the
  command but not the typed text.

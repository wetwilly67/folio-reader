# Folio: a PDF reader that feels like a book

## Desktop app (Windows)
To install it, download the installer from the repo's **Releases** page. Use `-x64` for Intel/AMD PCs and `-arm64` for Windows on ARM. You get a Start-menu entry and a desktop shortcut, and Folio appears under **Open with** for PDFs in File Explorer. It works fully offline. F11 or F toggles full screen.

To work on it:
```powershell
npm install      # also copies pdf.js + fonts into vendor/
npm start        # run Folio from source
npm run dist     # build both installers (arm64 + x64) into dist/
```
`desktop/main.js` is the Electron window and `desktop/preload.js` passes files opened from Explorer to the page. The page itself is the plain web app below. It also runs in a browser if you serve the folder from a local web server.

## What it does
- **Turning pages.** Click or tap the outer edge of a page, use the arrow keys, Space or the mouse wheel, or grab a page corner and drag it. The sheet curls as it lifts, casts a shadow and makes a soft paper sound.
- **Two-page spreads** with a centred cover. The block of pages gets thicker on the left as you read. On narrow windows it switches to one page at a time.
- **Paper:** White, Cream, Sepia, Newsprint, Glossy magazine and Night. There are also sliders for paper grain and warm "lamp" light. The PDF is printed onto the paper (multiply blend), so white areas take on the paper colour and texture.
- **Book text mode.** The PDF's text is re-typeset in a book typeface (Garamond, Literata, Baskerville, Crimson, Lora or a magazine sans), with your choice of size, line spacing and margins. It has justified, hyphenated text, small-caps chapter titles and drop caps. This only works for PDFs that contain real text, not scans.
- **Highlights and notes.** Select text on a page and pick a highlighter colour, or add a note. The note is written on a little slip of paper. Click a highlight to recolour it, edit its note or delete it. Highlights are saved with each book and show up in both Original pages and Book text. The Notes panel (N) lists them all by page, and Export saves them as a Markdown file.
- **Full screen** (F). The controls fade away while you read.
- **Bookshelf.** Books you open are kept in the browser, and each one remembers your page.

## Keys
| Key | Action |
|---|---|
| → / Space / PageDown | next page |
| ← / Shift+Space / PageUp | previous page |
| Home / End | first / last page |
| F | full screen |
| A | appearance panel |
| C | contents |
| N | highlights & notes |
| Esc | close panel / back to shelf |

## Files
- `js/flipbook.js`: the page-turn engine (3D strips, curl, drag)
- `js/reflow.js`: text extraction and pagination for Book text mode
- `js/highlights.js`: highlights, notes, the Notes panel and export
- `js/app.js`: shelf, layout, settings, controls
- `js/store.js`: IndexedDB / localStorage persistence
- `css/reader.css`: paper themes, page and book styling

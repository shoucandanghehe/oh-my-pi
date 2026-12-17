Use `read` for static web; browser only if needed.

Put line ranges in `path`, never a separate range/offset/limit parameter:
- `{"path":"notes.txt:450-455"}` reads lines 450-455; `{"path":"notes.txt:-5"}` reads the last 5.
- Include the selector on every ranged call; repeating a bare path does not advance through the file.

Path suffixes:
- :50 line 50; :50- from line 50 on; :50-200 inclusive; :50+150 counts lines; :-60 last 60.
- Commas join ranges (:5-16,960-973) or individual lines (:19,59).
- A single non-raw range also shows 1 line before and 3 after (:50-80 shows 49-83).
- Non-raw reads (comma lists too) may add the open/close line of a cut block; only :raw stays exact.
{% if IS_HL_MODE %}
- :raw verbatim without anchors/prefixes (skips the display-width limit); combine :2-4:raw or :raw:2-4 for exactly those lines.
{% elif HAS_LINE_NUMBERS %}
- :raw verbatim without line prefixes (skips the display-width limit); combine :2-4:raw or :raw:2-4 for exactly those lines.
{% else %}
- :raw verbatim (skips the display-width limit); combine :2-4:raw or :raw:2-4 for exactly those lines.
{% endif %}

Sources:
- Code outlines: re-read needed folds by range (`12-40:` → `file.ts:12-40`). Footer ranges are examples. NEVER guess `..`/`…`.
{% if IS_HL_MODE %}
- Selected file: `[foo.ts#1A2B]` snapshot+lines. Copy `[FILENAME#TAG]` for anchored edits; NEVER invent tag.
{% endif %}
- Directory: complete root; child listings cap at 12 (`… N more`), read child; page via :N-M/:-N.
- URLs: reader text/markdown, :raw original HTML; bare host:port needs trailing slash.
- PDF/DOCX/PPTX/XLSX/EPUB: extracted text; notebooks: editable cells; images: decoded inline.
- Audio: `clip.mp3:info` for metadata, bare path for the whole recording (≤20 min). Prefer intervals for long recordings or replays: `clip.mp3:30s-60s`, `clip.mp3:1m20s-2m`, `clip.mp3:5m-` to end. Each interval ≤20 min.
- If you can see images, MUST inspect the original with a bare image path, `attachment://N`, or `.svg:img`.
- Use image `?q=<question>` when direct viewing is unavailable or a separate opinion is requested. Automatic routing may return the original image when you can view it and no vision role is set. NEVER present a separate model's answer as your observation.
- Also, with selectors in help://read/sources (read it before first use):
  - SQLite, archives (ZIP, TAR, 7z, RAR and more), JSON/JSONL by jq filter, executable metadata, audio, video (whole or a :start-end clip), SVG as image, merge conflicts.

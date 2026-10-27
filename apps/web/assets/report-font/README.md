Noto Sans variable TrueType font, distributed under the adjacent SIL Open Font
License 1.1. Source: https://github.com/google/fonts/tree/main/ofl/notosans
(NotoSans[wdth,wght].ttf). It is bundled for reproducible PDF text and embedded as
a subset by PDFKit. No OS font installation or runtime font download is required.

The font supports many Latin, Greek and Cyrillic characters, not every character
in those scripts (for example, U+A7CB is absent). PDF export checks every report
text character against this exact selected font and rejects missing glyphs or
shaped .notdef glyphs before returning PDF bytes. Newlines are layout boundaries.
No substitution, transliteration, system fallback or runtime font download is
used. Unsupported PDF text receives PDF_TEXT_UNSUPPORTED / HTTP 422; the selected
report remains available in the UI with XLSX, CSV and Print view alternatives.
The font is explicitly included in Next standalone tracing.

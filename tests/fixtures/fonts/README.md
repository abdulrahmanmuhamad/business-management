# Authored receipt fixture fonts

Both regular faces are Liberation Fonts 2.1.5, taken from the Ubuntu
24.04 `fonts-liberation` package version `1:2.1.5-3` (also present on the failed
CI runner). SHA-256:

- `LiberationMono-Regular.ttf`: `395fa5ab8d40c8eba390ced528744ea75a7f69aabf3e68b6f925ca0e39a27370`
- `LiberationSans-Regular.ttf`: `4659bc0c58c5028dd488ec928d41d9265db43d9b669fc14ca8b0832daca7b144`

The adjacent unmodified package copyright/license records the SIL Open Font
License 1.1 and upstream attribution. This is a public font, not report evidence.
The synthetic receipt helper supplies these files explicitly to Sharp/Pango;
Mono renders the site and serial identifiers, and Sans renders the other lines. It
must not depend on the host's Arial fallback. No production OCR font/model or
preprocessing is changed.

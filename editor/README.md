# Typing an image with parentheses in its path

[Base](https://github.com/stablyai/orca/commit/a76f493afc3d986fb5f9792030f7ad434d61548a) · [Change](https://github.com/teavamc/orca/commit/630b522274200fd390e3d45ddce46ad2ea481cbd)

In a rich Markdown document with an adjacent file named `chart(1).svg`, type `![plot](chart(1).svg)` one key at a time. Look at the document immediately after the first closing parenthesis, then after the last one. Compare with loading the serialized Markdown and with typing `![plot](chart-1.svg)`.

| Observation | [Base trace](before/results.json) | [Changed trace](after/results.json) |
| --- | --- | --- |
| After typing through `chart(1)` | Image with src `chart(1` | Editable text |
| Completed reference | Broken image followed by `.svg)` | Single image with src `chart(1).svg` |
| Natural width of the three images in order | 0, 156, 156 px | 156, 156, 156 px |
| Exactly one image with the requested destination when typed | 3/7 | 7/7 |
| Same check when reopened from the serialized text | 7/7 | 7/7 |
| Press Backspace just after typing the final delimiter | Deletes just that last character | Restores editable literal text, including the delimiter |

[Before screenshot](before/keyboard.png) · [After screenshot](after/keyboard.png) · [Before recording](before/typing.webm) · [After recording](after/typing.webm)

## Replay

Install the pinned dependencies in a checkout of each revision and run `pnpm build:packages`. From the checkout root run this command with OUT set to an absolute path to a writable copy of this directory. Use MODE=before or MODE=after for the output folder. Install Playwright FFmpeg and set VIDEO=1 for the recordings.

```sh
ORCA_BACKGROUND_LAUNCH=1 CHROMIUM=/usr/bin/chromium timeout 65 node "$OUT/run.mjs" "$MODE"
```

The same assertions run on both versions. The script saves results before asserting. Expect the base to fail at the first filename. The seven cases cover a parenthesized suffix, nesting, multiple path segments, an absolute URL, a hyphen, URL encoding and a plain name. The assertion checks the editor nodes and the round trip in memory. Only the chart and its hyphen control have an SVG response. The other paths check the document structure alone.

The extra observations cover a quoted title, empty and code-formatted alt text, escaped punctuation and angle brackets. The latter two check when the shortcut fires. The existing rule still passes the captured spelling through to the image node. This exercise makes no claim that every escaped path can be loaded.

## Scope

Linux x86_64, Node 24.22.3 and headless Chromium 156.0.8078.79, 750 × 494 CSS pixels. [The fixture](run.mjs) uses Orca's createRichMarkdownExtensions, image node view, input rules and Markdown codec. Playwright types into the contenteditable element. The shell and SVG responses are seeded. No filesystem-backed image access, Electron shell, SSH session, provider or disk save. Local file services, syntax highlighting, the code block view and image error UI are stubbed. The display failure leaves the example's serialized Markdown intact.

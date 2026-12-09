# Lab and provider logos

The SVG files in this folder are unmodified copies from
[Lobe Icons](https://github.com/lobehub/lobe-icons), npm package
`@lobehub/icons-static-svg` version 1.107.0, published under the MIT licence
(see `LICENSE` in this folder, copyright LobeHub).

Only the monochrome variant of each logo is used. Every file draws with `currentColor` on a
24 by 24 view box, so a logo follows the surrounding text colour on any theme.

The logos are trademarks of their respective owners. Iris uses them only to identify which
lab made a model or which provider serves it.

## Adding a logo

1. Copy the monochrome `<name>.svg` from the same package into this folder, unchanged.
2. Import it in `src/lib/labIcons.ts` and add it to `ICON_SOURCES`.
3. Add the lab to `LABS` (or the provider to `PROVIDER_ICONS`) in `src/lib/modelDisplay.ts`.

`src/lib/labIcons.test.ts` fails when a file here is not imported, is not monochrome, or has
another view box.

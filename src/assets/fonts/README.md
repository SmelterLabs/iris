# Fonts

Unmodified copies of the official releases, both under the SIL Open Font License 1.1.

| Files | Font | Source | Licence |
|---|---|---|---|
| `InterVariable*.woff2` | Inter 4.1 | [rsms/inter](https://github.com/rsms/inter), tag `v4.1`, `docs/font-files/` | [Inter](../../../public/licenses/Inter-LICENSE.txt) |
| `IBMPlexMono-*.woff2` | IBM Plex Mono 2.5.0 | npm package `@ibm/plex-mono`, `fonts/complete/woff2/` | [IBM Plex Mono](../../../public/licenses/IBM-Plex-Mono-LICENSE.txt) |

[`fonts.css`](../../theme/fonts.css) declares them. The licences are in `public/licenses/`, so they
ship with every build: the installer puts them in a `licenses` folder beside the program, and
`iris-web` serves them under `/licenses/`.

- Do not take Inter from Google Fonts or Fontsource: those files leave out part of the
  font.
- Inter is used with its ordinary letter shapes. Do not turn on its alternates
  (`font-feature-settings`) for the page: `cv11` swaps the "a" for a single-storey one.
- The slashed zero of IBM Plex Mono is its `ss03`, set in `fonts.css` on that font alone.
- Do not subset or convert the Plex files: "Plex" is a reserved name, so a changed file may not
  keep it.
- IBM Plex Mono has no ligatures, so `===` stays three characters. Keep fonts that join them
  (Cascadia Code, JetBrains Mono, Fira Code) out of `--font-mono`.

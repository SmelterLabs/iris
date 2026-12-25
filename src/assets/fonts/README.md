# Fonts

Unmodified copies of the official releases, both under the SIL Open Font License 1.1.

| Files | Font | Source | Licence |
|---|---|---|---|
| `InterVariable*.woff2` | Inter 4.1 | [rsms/inter](https://github.com/rsms/inter), tag `v4.1`, `docs/font-files/` | [Inter](../../../public/licenses/Inter-LICENSE.txt) |
| `IBMPlexMono-*.woff2` | IBM Plex Mono 2.5.0 | npm package `@ibm/plex-mono`, `fonts/complete/woff2/` | [IBM Plex Mono](../../../public/licenses/IBM-Plex-Mono-LICENSE.txt) |

[`fonts.css`](../../theme/fonts.css) declares them. The licences are in `public/licenses/`, so they
ship with every build: the installer puts them in a `licenses` folder beside the program, and
`iris-web` serves them under `/licenses/`.

- Do not take Inter from Google Fonts or Fontsource: those files leave out the letter shapes
  (`cv11`, `ss03`) that `glass.css` turns on.
- Do not subset or convert the Plex files: "Plex" is a reserved name, so a changed file may not
  keep it.
- IBM Plex Mono has no ligatures, so `===` stays three characters. Keep fonts that join them
  (Cascadia Code, JetBrains Mono, Fira Code) out of `--font-mono`.

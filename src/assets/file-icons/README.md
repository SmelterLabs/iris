# File icons

The icons in front of file names, from [Catppuccin for VS Code icons](https://github.com/catppuccin/vscode-icons)
under the [MIT licence](../../../public/licenses/Catppuccin-icons-LICENSE.txt), which ships with every
build. `dusk/` is its Mocha set and `morning/` its Latte set, with the white space between tags removed;
`file.svg` is `_file.svg` there.

To add one, copy it into both folders, name it in [`fileIcons.ts`](../../lib/fileIcons.ts) and give it a
rule for each theme in [`file-icons.css`](../../theme/file-icons.css).

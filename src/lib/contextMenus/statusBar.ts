/**
 * Right-click on the status bar: copy the session's figures, and choose which items the bar
 * shows. `StatusBar.svelte` supplies the figures and saves the choice.
 */
import type { MenuEntry } from '../contextMenu.svelte';
import { HIDEABLE_STATUS_ITEMS } from '../statusBar';

export interface StatusBarMenuInput {
  /** The text "Copy usage figures" copies; empty when no session is in view. */
  usage: string;
  /** Ids of the items the user has hidden. */
  hidden: readonly string[];
}

export interface StatusBarMenuActions {
  copyUsage: () => void | Promise<void>;
  /** Hide an item, or show it again. Absent: the bar cannot save the choice here. */
  toggleItem?: ((id: string) => void) | null;
}

export function statusBarMenuItems(input: StatusBarMenuInput, actions: StatusBarMenuActions): MenuEntry[] {
  const toggle = actions.toggleItem;
  return [
    {
      id: 'copy-usage',
      label: 'Copy usage figures',
      icon: 'copy',
      disabled: !input.usage,
      title: input.usage ? undefined : 'Open a session to see its figures',
      run: actions.copyUsage,
    },
    { separator: true },
    ...(toggle
      ? HIDEABLE_STATUS_ITEMS.map(({ id, label }) => {
          const hidden = input.hidden.includes(id);
          return {
            id: `toggle-${id}`,
            label: `${hidden ? 'Show' : 'Hide'} ${label}`,
            run: () => toggle(id),
          };
        })
      : []),
  ];
}

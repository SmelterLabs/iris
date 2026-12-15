/**
 * Right-click on a tab of the right rail's tab strip.
 *
 * The strip belongs to `RightRailFrame.svelte`, which knows nothing about what a tab shows,
 * and a tab's body is imported only when its tab is first shown. So a body says what its
 * header offers while it is mounted:
 *
 *   $effect(() => provideRailTabActions('files', () => ({ reload: { run: refresh } })));
 *
 * and the frame asks for it when the header is right-clicked. A tab whose body is not
 * mounted has nothing to reload or close.
 */
import type { MenuEntry } from '../contextMenu.svelte';
import type { RightRailTabId } from '../rightRail';

export interface RailTabActions {
  /** Read again what the tab shows. Left out: the tab has nothing to reload. */
  reload?: { run: () => void | Promise<void>; disabled?: boolean; title?: string } | null;
  /** Further items of this tab, shown after Reload. */
  extra?: MenuEntry[];
}

const providers = new Map<RightRailTabId, () => RailTabActions>();

/** Say what a tab's header offers while its body is mounted. Returns the undo. */
export function provideRailTabActions(tab: RightRailTabId, actions: () => RailTabActions): () => void {
  providers.set(tab, actions);
  return () => {
    if (providers.get(tab) === actions) providers.delete(tab);
  };
}

export function railTabActions(tab: RightRailTabId): RailTabActions | null {
  return providers.get(tab)?.() ?? null;
}

export interface RailTabMenuInput {
  label: string;
  /** The tab on screen. */
  selected: boolean;
  /** The tab's body is mounted: it was shown since the rail opened and still holds its state. */
  mounted: boolean;
  actions: RailTabActions | null;
}

export interface RailTabMenuHandlers {
  /** Unmount the body of a tab that is not on screen, ending what it runs. */
  closeTab: () => void;
  /** Close this split pane while keeping the other pane open. Only supplied while split. */
  closePane?: (() => void) | null;
  /** Close the whole rail, as its close button does. */
  closeRail: () => void;
}

export function railTabMenuItems(input: RailTabMenuInput, handlers: RailTabMenuHandlers): MenuEntry[] {
  const reload = input.mounted ? input.actions?.reload : null;
  return [
    reload && {
      id: 'reload',
      label: 'Reload',
      icon: 'refresh',
      disabled: Boolean(reload.disabled),
      title: reload.title,
      run: reload.run,
    },
    ...(input.mounted ? (input.actions?.extra ?? []) : []),
    { separator: true },
    ...(input.selected
      ? [
          handlers.closePane && {
            id: 'close-pane',
            label: 'Close pane',
            icon: 'close' as const,
            title: 'Close this pane and keep the other pane open.',
            run: handlers.closePane,
          },
          {
            id: 'close-rail',
            label: 'Close workspace rail',
            icon: 'close' as const,
            title: 'Close the rail. Its tabs end what they are running.',
            run: handlers.closeRail,
          },
        ]
      : [
          input.mounted && {
            id: 'close-tab',
            label: 'Close tab',
            icon: 'close' as const,
            title: `End what ${input.label} is running. The other tabs stay as they are.`,
            run: handlers.closeTab,
          },
        ]),
  ];
}

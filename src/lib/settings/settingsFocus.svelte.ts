/**
 * One-shot request to a Settings section from outside Settings: open the editor of one
 * project in "Agents & projects" (a project's "Change folder" in the sidebar).
 *
 * The Settings view is mounted only while it is open, so the asker leaves the request here
 * and opens Settings on the section; the section takes the request once it has loaded.
 * Taking it removes it. Nothing here is saved.
 */
const pending = $state<{ projectId: string | null }>({ projectId: null });

export const settingsFocus = {
  /** The project whose editor is asked for, if any. Reading it does not take it. */
  get projectId(): string | null {
    return pending.projectId;
  },

  editProject(projectId: string): void {
    pending.projectId = projectId || null;
  },

  takeProject(): string | null {
    const id = pending.projectId;
    pending.projectId = null;
    return id;
  },
};

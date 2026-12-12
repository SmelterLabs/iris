<script lang="ts">
  import { tick } from 'svelte';
  import BrowserImportDialog from '../components/BrowserImportDialog.svelte';
  import SettingRow from './SettingRow.svelte';

  /**
   * The "Import sign-ins" entry of Settings → Browser: a row with a button that opens the
   * import dialog. Nothing is asked of the backend until the button is pressed.
   */
  let open = $state(false);
  let button = $state<HTMLButtonElement | null>(null);

  async function close() {
    open = false;
    await tick();
    button?.focus();
  }
</script>

<SettingRow
  label="Import sign-ins"
  description="Copies sign-ins (cookies) for the sites you choose from Chrome, Edge, another Chromium browser or Firefox into the Browser tab."
>
  <button
    type="button"
    class="iris-control px-3 py-1.5 text-xs"
    aria-haspopup="dialog"
    data-browser-import-open
    bind:this={button}
    onclick={() => (open = true)}
  >
    Import sign-ins…
  </button>
</SettingRow>
<BrowserImportDialog {open} onClose={close} />

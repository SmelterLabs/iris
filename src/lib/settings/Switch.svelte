<script lang="ts">
  /**
   * Immediate on/off switch for settings that take effect right away without a Save button.
   * Responds to pointer clicks as well as Space and Enter keys.
   */
  interface Props {
    checked: boolean;
    /** Accessible name announced by screen readers. */
    label: string;
    id?: string;
    disabled?: boolean;
    title?: string;
    onChange: (checked: boolean) => void;
    [key: string]: unknown;
  }

  let {
    checked,
    label,
    id,
    disabled = false,
    title,
    onChange,
    ...rest
  }: Props = $props();

  function toggle() {
    if (disabled) return;
    onChange(!checked);
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key !== ' ' && e.key !== 'Enter') return;
    e.preventDefault();
    toggle();
  }
</script>

<button
  {id}
  type="button"
  role="switch"
  aria-checked={checked}
  aria-label={label}
  {disabled}
  {title}
  class="iris-switch"
  onclick={toggle}
  onkeydown={handleKeydown}
  {...rest}
>
  <span class="iris-switch-track" aria-hidden="true"></span>
</button>

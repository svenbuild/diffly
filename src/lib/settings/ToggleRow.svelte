<script lang="ts">
  export let label: string
  export let description: string
  export let checked: boolean
  export let spanFull = false
  export let onToggle: () => void
</script>

<label class="settings-row settings-row-interactive" class:settings-row-span-full={spanFull}>
  <div class="settings-row-copy">
    <strong>{label}</strong>
    <p>{description}</p>
  </div>
  <span class="settings-control">
    <span class="settings-switch">
      <input {checked} role="switch" type="checkbox" on:change={onToggle} />
      <span aria-hidden="true" class="settings-switch-ui"></span>
    </span>
  </span>
</label>

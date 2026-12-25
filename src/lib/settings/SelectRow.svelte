<script lang="ts">
  import Dropdown, { type DropdownOption } from '../components/Dropdown.svelte'

  export let label: string
  export let description: string
  export let options: DropdownOption[]
  export let value: string
  export let onChange: (value: string) => void
</script>

<div class="settings-row">
  <div class="settings-row-copy">
    <strong>{label}</strong>
    <p>{description}</p>
  </div>
  <div class="settings-control">
    <Dropdown ariaLabel={label} {options} {value} {onChange} />
  </div>
</div>

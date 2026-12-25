<script lang="ts">
  export let label: string
  export let description: string
  export let min: number
  export let max: number
  export let step: number | undefined = undefined
  export let value: number
  export let onChange: (value: number) => void

  function readNumber(event: Event) {
    const next = (event.currentTarget as HTMLInputElement).valueAsNumber
    return Number.isFinite(next) ? next : 0
  }
</script>

<div class="settings-row">
  <div class="settings-row-copy">
    <strong>{label}</strong>
    <p>{description}</p>
  </div>
  <div class="settings-control">
    <input {min} {max} {step} type="number" {value} on:input={(event) => onChange(readNumber(event))} />
  </div>
</div>

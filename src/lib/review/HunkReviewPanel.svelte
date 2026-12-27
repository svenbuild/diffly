<script lang="ts">
  import type { ReviewDecision, ReviewDecisionStatus, ReviewHunkSummary } from '../review-types'
  import { listReviewDecisions, resetReviewDecisions, setReviewDecision } from '../api'
  import { hunkResolution } from './hunk-resolution-store'
  import { workspaceHunkController } from './hunk-controller'

  export let sessionId: string
  export let entryId: string
  let decisions: ReviewDecision[] = []
  let requestedHunkKey = ''
  let requestedDecisionKey = ''

  $: hunks = $hunkResolution.hunksByEntry.get(entryId) ?? []

  $: hunkKey = `${sessionId}:${entryId}`
  $: if (requestedHunkKey !== hunkKey) {
    requestedHunkKey = hunkKey
    void workspaceHunkController.load(sessionId, entryId)
  }
  $: if (requestedDecisionKey !== hunkKey) {
    requestedDecisionKey = hunkKey
    void loadDecisions(sessionId, entryId, hunkKey)
  }

  async function loadDecisions(nextSessionId: string, nextEntryId: string, key: string) {
    const loaded = await listReviewDecisions(nextSessionId, nextEntryId)
    if (`${sessionId}:${entryId}` === key) decisions = loaded
  }

  function decisionFor(hunk: ReviewHunkSummary, changeIndex: number | null) {
    return decisions.find((decision) =>
      decision.fingerprint.changeHash === hunk.fingerprint.changeHash && decision.changeIndex === changeIndex)?.status ?? null
  }

  async function decide(hunk: ReviewHunkSummary, status: ReviewDecisionStatus | null, changeIndex: number | null = null) {
    decisions = await setReviewDecision(sessionId, entryId, hunk.fingerprint, changeIndex, status)
  }

  async function resetDecisions() {
    await resetReviewDecisions(sessionId, entryId)
    decisions = []
  }
</script>

<aside class="hunk-review-panel" aria-label="Hunk review">
  <header><strong>Review changes</strong><span>{hunks.length} hunks</span></header>
  {#if $hunkResolution.loadingEntryId === entryId}<p>Loading hunks…</p>{/if}
  {#if $hunkResolution.error}<p class="error">{$hunkResolution.error}</p>{/if}
  <div class="hunk-review-list">
    <!-- The same change can be in a file twice. -->
    {#each hunks as hunk (hunk.index)}
      <section id={`hunk-${entryId}-${hunk.fingerprint.changeHash}`}>
        <code>{hunk.header}</code>
        <div class="hunk-actions">
          <button class:active={decisionFor(hunk, null) === 'accepted'} type="button" on:click={() => decide(hunk, 'accepted')}>Accepted</button>
          <button class:active={decisionFor(hunk, null) === 'rejected'} type="button" on:click={() => decide(hunk, 'rejected')}>Rejected</button>
          <button class:active={decisionFor(hunk, null) === 'needsChanges'} type="button" on:click={() => decide(hunk, 'needsChanges')}>Needs changes</button>
          <button class="secondary" type="button" on:click={() => decide(hunk, null)}>Reset</button>
        </div>
        {#if hunk.changeCount > 1}
          <div class="change-block-actions">
            {#each Array(hunk.changeCount) as _, changeIndex}
              <button class:active={decisionFor(hunk, changeIndex) === 'accepted'} type="button" on:click={() => decide(hunk, 'accepted', changeIndex)}>Block {changeIndex + 1}: Accept</button>
              <button class:active={decisionFor(hunk, changeIndex) === 'rejected'} type="button" on:click={() => decide(hunk, 'rejected', changeIndex)}>Reject</button>
            {/each}
          </div>
        {/if}
      </section>
    {/each}
  </div>
  {#if decisions.length > 0}
    <footer><span>{decisions.length} decisions</span><button class="secondary" type="button" on:click={resetDecisions}>Reset all</button></footer>
  {/if}
</aside>

<style>
  .hunk-review-panel { min-height: 0; display: grid; grid-template-rows: auto minmax(0, 1fr) auto; background: var(--panel-surface); }
  header, footer { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border-bottom: 1px solid var(--border-color); }
  header span, p { color: var(--muted-text); font-size: 11px; }
  p { padding: 8px 10px; }
  p.error { color: var(--danger); }
  .hunk-review-list { min-height: 0; overflow: auto; }
  .hunk-review-list section { display: grid; gap: 7px; padding: 9px; border-bottom: 1px solid var(--border-color); }
  .hunk-review-list code { color: var(--muted-text); font-size: 11px; }
  .hunk-actions, .change-block-actions, footer { display: flex; flex-wrap: wrap; gap: 5px; }
  button { min-height: 25px; padding: 2px 7px; }
  button.active { color: var(--accent); border-color: var(--accent); }
  footer { border-top: 1px solid var(--border-color); border-bottom: 0; justify-content: flex-start; }
</style>

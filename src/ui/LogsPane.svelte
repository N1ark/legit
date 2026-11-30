<script lang="ts">
  // Settings ▸ Logs: what went wrong lately, kept up to date while shown, to copy into a bug report.
  import { Button, copyText, toast } from 'purr';
  import { CopyRegular } from 'purr/glyphs';
  import { loadLogs } from './lib/logs.ts';

  let text = $state<string | null>(null);
  let build = $state('');
  let pre = $state<HTMLPreElement>();

  async function load() {
    try {
      const got = await loadLogs();
      build = got.build;
      if (got.text === text) return;
      // Follow new lines unless scrolled up to read older ones.
      const atEnd = !pre || pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 4;
      text = got.text;
      if (atEnd) requestAnimationFrame(() => pre && (pre.scrollTop = pre.scrollHeight));
    } catch (e) {
      if (text === null) toast.error(e);
      text ??= '';
    }
  }

  $effect(() => {
    load();
    // Only while the window is seen: what was missed shows on the next tick.
    const poll = setInterval(() => document.hidden || load(), 2000);
    return () => clearInterval(poll);
  });

  async function copy() {
    // Which legit wrote them goes first: the first thing a bug report needs.
    if (await copyText(`Legit ${build}\n${text ?? ''}`)) toast('Copied the logs');
    else toast.error("Couldn't copy the logs");
  }
</script>

<div class="logs">
  <div class="bar">
    {#if build}<span class="build muted mono" title="This Legit's version and commit">Legit {build}</span>{/if}
    <Button size="sm" variant="ghost" disabled={!text} onclick={copy}><CopyRegular /> Copy</Button>
  </div>
  {#if text}
    <pre class="mono" bind:this={pre}>{text}</pre>
  {:else if text === ''}
    <p class="muted">Nothing logged.</p>
  {/if}
</div>

<style>
  .logs {
    display: flex;
    flex-direction: column;
    gap: var(--gap-2);
    height: 100%;
    min-height: 0;
  }

  .bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }

  .build {
    font-size: var(--fs-xs);
    user-select: text;
  }

  /* Copy stays at the right with or without the version beside it. */
  .bar > :global(:last-child) {
    margin-left: auto;
  }

  pre {
    flex: 1;
    min-height: 0;
    margin: 0;
    overflow: auto;
    font-size: var(--fs-xs);
    line-height: 1.5;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    user-select: text;
  }
</style>

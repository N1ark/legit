<script lang="ts">
  // Uncommitted changes: a commit form, and each file's changes from HEAD to the working tree.
  // What's picked in them is what's staged: picking a line, block or file stages or unstages
  // it right away (only the index changes). Discarding is in the menus.
  import { Button, Checkbox, ConfirmButton, Kbd, hasOverlay, matches, toast, tooltip } from 'purr';
  import { ArrowDownRegular, ArrowUpRegular, CheckBold, TrashRegular } from 'purr/glyphs';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import type { CommitInfo, DiffSummary, FileSummary, OpResult, Selection, WorkState } from '../shared/types.ts';
  import Coauthors from './Coauthors.svelte';
  import DiffView from './DiffView.svelte';
  import { type DiffPosition, app, request, shortSha } from './lib/app.svelte.ts';
  import { discardChanges } from './lib/discard.ts';
  import { inert } from './lib/submodule.ts';
  import { formatPerson, parsePeople } from './lib/people.ts';
  import { refComplete } from './gh/ref-complete.svelte.ts';
  import { tip } from './lib/tip.ts';
  import { commitTitle } from './lib/title.ts';

  type Sel = Record<string, SvelteSet<number>>;
  let work = $state.raw<WorkState | null>(null);
  let staged = $state<Sel>({});
  let error = $state<string | null>(null);
  let diffView = $state<DiffView>();
  // Each new diff (files changing as they're written) opens where the last one was.
  let at = $state.raw<DiffPosition | null>(null);

  const stagedSel = (d: DiffSummary): Sel => Object.fromEntries(d.files.map((f) => [f.path, new SvelteSet<number>(f.staged ?? [])]));

  let loading = false;
  let again = false;
  /** The response `work` was made from. */
  let shown: string | null = null;
  /** Show what's staged again even if the snapshot is the same (a pick failed). */
  let resync = false;
  async function load() {
    // While picks are still on their way, what's shown is ahead of the index: load once they're in.
    if (loading || pending) {
      again = true;
      return;
    }
    loading = true;
    try {
      const res = await fetch('/api/work');
      const text = await res.text();
      const w: WorkState | { error: string } = JSON.parse(text);
      if ('error' in w) {
        error = w.error;
        shown = null;
      } else if (!pending) {
        error = null;
        if (resync || w.changes.sha !== work?.changes.sha) staged = stagedSel(w.changes);
        resync = false;
        // The same answer again (most refreshes change nothing here) has nothing to redraw.
        if (text !== shown) {
          if (w.content !== work?.content) at = diffView?.position() ?? null;
          [work, shown] = [w, text];
        }
      } else again = true;
    } catch (e) {
      // The server out of reach (stopped, or the machine asleep): said, and tried again on the next change or focus.
      error = `Couldn't load the changes: ${e instanceof Error ? e.message : String(e)}`;
      shown = null;
    } finally {
      loading = false;
      if (again) {
        again = false;
        load();
      }
    }
  }

  // Derived, so a refresh that brings a new state but the same HEAD doesn't load the changes again.
  const headSha = $derived(app.repo?.head);
  $effect(() => {
    void app.workTick;
    void headSha;
    load();
  });

  onMount(() => app.scrollToTop());

  // Picks are sent one after the other, each as soon as it's made, against the snapshot they
  // were made on (the server refuses a file that changed since; what's staged may have).
  let pending = 0;
  let queue: Promise<unknown> = Promise.resolve();
  function stage(path: string, lines: number[] | 'all', on: boolean) {
    stageMany({ [path]: lines }, on);
  }

  function stageMany(selection: Selection, on: boolean) {
    if (!work || !Object.keys(selection).length) return;
    const key = work.changes.sha;
    pending++;
    queue = queue.then(async () => {
      // The state the last pick brought back is the one to show (asked for again only if it failed).
      let r: OpResult | null = null;
      try {
        r = await request<OpResult>(on ? '/api/stage' : '/api/unstage', { key, selection });
      } catch (e) {
        toast.error(e);
        resync = true;
      } finally {
        if (--pending === 0) {
          if (r) app.took(r);
          else app.refresh();
          load();
        }
      }
    });
  }

  const all = (files: FileSummary[]): Selection => Object.fromEntries(files.map((f) => [f.path, 'all']));
  const isStaged = (f: FileSummary) => !!staged[f.path]?.size || !!f.unshown || !!f.mixed?.length;
  const stagedFiles = $derived(work ? work.changes.files.filter(isStaged).length : 0);
  const isUnstaged = (f: FileSummary) => !!f.unshown || !!f.mixed?.length || (staged[f.path]?.size ?? 0) < Math.max(1, f.added + f.removed);
  const unstagedFiles = $derived(work ? work.changes.files.filter(isUnstaged) : []);

  function stageAll(on: boolean) {
    if (work) stageFiles(work.changes.files, on);
  }

  /** Stage or unstage whole files (of those, the ones not already so), shown checked or not at once. */
  function stageFiles(files: FileSummary[], on: boolean) {
    const which = files.filter(on ? isUnstaged : isStaged);
    for (const f of which) {
      const s = staged[f.path];
      if (on) for (let k = 0; k < Math.max(1, f.added + f.removed); k++) s.add(k);
      else s.clear();
    }
    stageMany(all(which), on);
  }

  // Discarding saves what it throws away first (refs/legit/discarded); the toast can undo it.
  // Staged changes go out of the index as well as the files.
  async function discard(selection: Selection, submodule?: string) {
    if (!work || app.busy) return;
    await queue;
    await discardChanges(work.changes.sha, selection, submodule);
    await load();
  }

  // Commit form, as it was left if the window has shown this repo before.
  type Amended = { sha: string; subject: string; body: string; coauthors: string[] };
  type Kept = {
    subject: string; own: boolean; body: string; coauthors: string[]; amend: boolean; typed: typeof typed;
    /** The last commit the message being amended was taken from (missing when kept by an older version). */
    amendOf?: Amended | null;
  };
  const back = app.restore<Kept>('work');
  let subject = $state(back?.subject ?? '');
  // The title starts as a default naming what's staged, until typed over (or set by amending).
  let own = $state(back?.own ?? !!back?.subject);
  let keepSelected = false;
  const title = $derived(own ? subject : work ? commitTitle(work.changes.files.filter(isStaged)) : '');
  let body = $state(back?.body ?? '');
  let coauthors = $state<string[]>(back?.coauthors ?? []);
  const people = $derived(parsePeople(coauthors));
  const head = $derived(app.commits.find((c) => c.sha === app.repo?.head) ?? null);
  let amend = $state(back?.amend ?? false);
  let amendOf: Amended | null = back?.amend ? (back.amendOf ?? null) : null;
  const canCommit = $derived(
    title.trim() !== '' && people !== null && !app.repo?.blocked && (amend ? !!head : stagedFiles > 0),
  );

  // Amending starts from the last commit's message; turning it off brings back what was typed.
  let typed: { subject: string; own: boolean; body: string; coauthors: string[] } | null = back?.typed ?? null;
  const kept = (): Kept => ({ subject, own, body, coauthors, amend, typed, amendOf });
  $effect(() => app.keep('work', kept));
  // Looking at a commit and coming back finds the message as it was left.
  onDestroy(() => {
    if (subject || body || coauthors.some((c) => c.trim()) || amend) app.park('work', kept());
  });
  function amendFrom(h: CommitInfo) {
    amendOf = { sha: h.sha, subject: h.subject, body: h.body, coauthors: h.coauthors.map(formatPerson) };
    ({ subject, body } = amendOf);
    coauthors = [...amendOf.coauthors];
    own = true;
  }
  function stopAmend() {
    amend = false;
    amendOf = null;
    if (typed) {
      ({ subject, own, body } = typed);
      coauthors = typed.coauthors;
      typed = null;
    }
  }
  function toggleAmend() {
    if (!head) return;
    if (amend) return stopAmend();
    amend = true;
    typed = { subject, own, body, coauthors: [...coauthors] };
    amendFrom(head);
  }

  let committing = false;
  // The last commit changed under the form (commits moved, an undo, a pull): the message shown is another commit's.
  // Left as it was, it's that one's, so it follows; edited, amending is turned off rather than rename the new one.
  $effect(() => {
    const h = head;
    untrack(() => {
      if (!amend || !h || committing || amendOf?.sha === h.sha) return;
      const untouched =
        amendOf && subject === amendOf.subject && body === amendOf.body && coauthors.join('\n') === amendOf.coauthors.join('\n');
      if (untouched) return amendFrom(h);
      stopAmend();
      toast(`The last commit is now "${h.subject}": amending was turned off, so its message isn't replaced.`, { timeout: 10_000 });
    });
  });

  // A message handed over by the app (the commit that was just undone).
  $effect(() => {
    const d = app.workDraft;
    if (!d) return;
    untrack(() => {
      subject = d.subject;
      own = true;
      body = d.body;
      coauthors = d.coauthors.map(formatPerson);
      amend = false;
      amendOf = null;
      typed = null;
      app.workDraft = null;
    });
  });

  async function commit() {
    if (!canCommit || app.busy) return;
    await queue;
    committing = true;
    try {
      if (!(await app.op('commit', { subject: title, body, coauthors: people, amend }))) return;
      subject = '';
      own = false;
      body = '';
      coauthors = [];
      amend = false;
      amendOf = null;
      typed = null;
      // Stay here while there's more to commit; otherwise show the new commit.
      if (!app.hasWork && app.repo?.head) app.select(app.repo.head);
    } finally {
      committing = false;
    }
  }

  function onWindowKey(e: KeyboardEvent) {
    // ⌘↩ commits wherever the focus is, so picking changes in the diff doesn't need a click back.
    if (matches('⌘↩', e) && !e.isComposing && !hasOverlay()) {
      e.preventDefault();
      commit();
    }
  }

  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
</script>

<svelte:window onkeydown={onWindowKey} />

<div class="view">
  <div class="top">
    <h2>Uncommitted changes</h2>
  </div>

  <div class="meta">
    <input
      class="field-input subject"
      value={title}
      placeholder="Commit title"
      aria-label="Commit title"
      spellcheck="true"
      oninput={(e) => {
        subject = e.currentTarget.value;
        own = true;
      }}
      onfocus={(e) => {
        if (own) return;
        e.currentTarget.select();
        keepSelected = true;
      }}
      onmouseup={(e) => {
        // A click's mouseup would put the caret in the default title it just selected.
        if (keepSelected) e.preventDefault();
        keepSelected = false;
      }}
      onblur={() => {
        // Emptied, it goes back to the default.
        if (!subject.trim()) own = false;
      }}
      {@attach refComplete}
    />
    <textarea class="field-input body" bind:value={body} placeholder="Description" aria-label="Description" rows="2" spellcheck="true" {@attach refComplete}></textarea>
    <div class="people">
      <span class="muted label">Co-authors</span>
      <Coauthors bind:value={coauthors} />
    </div>
    <div class="actions">
      <Button variant="primary" onclick={commit} disabled={!canCommit || app.busy}>
        <CheckBold />
        {#if amend && head}
          Amend {shortSha(head)}
        {:else}
          Commit {stagedFiles ? plural(stagedFiles, 'file') : ''}
        {/if}
        <Kbd hint="⌘↩" />
      </Button>
      <span use:tooltip={"Fold what's staged into the last commit and replace its message"}>
        <Checkbox label="Amend last commit" checked={amend} onchange={toggleAmend} disabled={!head?.editable} />
      </span>
      {#if amend && head?.pushed}
        <span class="warn">Pushed: amending means force pushing</span>
      {/if}
    </div>
    {#if head?.editable && !head.merge && !amend}
      <div class="last muted">
        Last commit <span class="mono sha">{shortSha(head)}</span>
        <span class="last-subject">{head.subject}</span> ·
        {#if head.pushed}
          <ConfirmButton
            variant="link"
            confirmLabel="It was pushed. Click again to undo it"
            onconfirm={() => app.uncommit()}
            disabled={app.busy}
            {@attach tip('Undo it; its changes stay staged')}>Undo</ConfirmButton
          >
        {:else}
          <Button variant="link" onclick={() => app.uncommit()} disabled={app.busy} {@attach tip('Undo it; its changes stay staged')}>Undo</Button>
        {/if}
      </div>
    {/if}
  </div>

  {#if error}
    <p class="muted empty">{error}</p>
  {:else if work}
    {@const files = work.changes.files}
    <section>
      <div class="shead">
        {#if files.length}
          <Button onclick={() => stageAll(true)} disabled={!unstagedFiles.length}><ArrowUpRegular /> Stage all</Button>
          <Button onclick={() => stageAll(false)} disabled={!stagedFiles}><ArrowDownRegular /> Unstage all</Button>
          <ConfirmButton
            variant="ghost"
            confirmLabel="Discard all {plural(files.length, 'file')}? Click again"
            onconfirm={() => discard(all(files))}
            disabled={app.busy}
            {@attach tip('Throw away every uncommitted change, untracked files included; saved first, so it can be restored')}
            ><TrashRegular /> Discard all</ConfirmButton
          >
        {/if}
        <span class="spacer"></span>
        <h3>Changes</h3>
        <span class="muted">{plural(files.length, 'file')} · {stagedFiles} staged</span>
      </div>
      {#if files.length}
        {#key work.content}
          <DiffView
            bind:this={diffView}
            summary={work.changes}
            initial={at}
            sel={staged}
            readonly={false}
            onstage={stage}
            changeActions={(f, line, block) => [
              {
                label: 'Discard this change',
                icon: TrashRegular,
                danger: true,
                confirm: 'Click again to discard',
                note: 'From your file, and the index if staged. It can be restored.',
                run: () => discard({ [f.path]: line }),
              },
              block.length > line.length && {
                label: `Discard these ${block.length} changes`,
                icon: TrashRegular,
                danger: true,
                confirm: 'Click again to discard',
                note: 'The block around this line. It can be restored.',
                run: () => discard({ [f.path]: block }),
              },
              'separator',
            ]}
            fileActions={(f) => [
              f.submodule && !f.untracked
                ? {
                    label: 'Discard the submodule’s new commit',
                    icon: TrashRegular,
                    danger: true,
                    disabled: inert(f),
                    confirm: 'Click again to discard',
                    note: inert(f)
                      ? 'Its changes are inside it: discard them in the submodule'
                      : 'Checks out the commit the last commit points it at, index included. It can be restored.',
                    run: () => discard({ [f.path]: 'all' }, f.path),
                  }
                : {
                    label: "Discard this file's changes",
                    icon: TrashRegular,
                    danger: true,
                    confirm: 'Click again to discard',
                    // A nested repository's history is its own: legit doesn't delete it.
                    disabled: !!f.submodule,
                    note: f.submodule ? 'A repository of its own: delete its folder yourself' : f.untracked ? 'Deletes the file. It can be restored.' : 'Back to the last commit, index included. It can be restored.',
                    run: () => discard({ [f.path]: 'all' }),
                  },
            ]}
            folderActions={(_, files) => [
              { label: 'Stage folder', icon: ArrowUpRegular, disabled: !files.some(isUnstaged), run: () => stageFiles(files, true) },
              { label: 'Unstage folder', icon: ArrowDownRegular, disabled: !files.some(isStaged), run: () => stageFiles(files, false) },
              'separator',
              {
                label: "Discard this folder's changes",
                icon: TrashRegular,
                danger: true,
                confirm: 'Click again to discard',
                note: `${plural(files.length, 'file')}, back to the last commit, index included. It can be restored.`,
                run: () => discard(all(files)),
              },
            ]}
          />
        {/key}
      {:else}
        <p class="muted empty">No changes.</p>
      {/if}
    </section>
  {:else}
    <p class="muted empty">Loading changes…</p>
  {/if}
</div>

<style>
  .view {
    display: flex;
    flex-direction: column;
    min-height: 100%;
  }

  .top {
    display: flex;
    align-items: baseline;
    gap: var(--sp-4);
    padding: var(--sp-5) var(--sp-5) 0;
  }

  h2 {
    margin: 0;
    font-size: var(--fs-xl);
    color: var(--color2);
  }

  .meta {
    display: flex;
    flex-direction: column;
    gap: var(--gap-4);
    padding: var(--sp-4) var(--sp-5) var(--sp-5);
    border-bottom: 1px solid var(--border);
  }

  .subject {
    font-size: var(--fs-xl);
    font-weight: 600;
    padding: var(--sp-3) var(--sp-4);
  }

  .body {
    field-sizing: content;
    min-height: 52px;
    max-height: 40vh;
    font-size: var(--fs-base);
    line-height: 1.5;
    padding: var(--sp-3) var(--sp-4);
  }

  .people {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: var(--gap-3) var(--sp-4);
    align-items: start;
  }

  .label {
    padding-top: var(--gap-3);
    font-size: var(--fs-sm);
  }

  .actions {
    display: flex;
    align-items: center;
    gap: var(--sp-4);
  }

  .warn {
    color: var(--warn);
    font-size: var(--fs-sm);
  }

  .last {
    display: flex;
    align-items: baseline;
    gap: var(--gap-3);
    font-size: var(--fs-sm);
    min-width: 0;
  }

  .last .sha {
    color: var(--theme2);
  }

  .last-subject {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 50%;
  }

  section {
    border-bottom: 1px solid var(--border);
  }

  .shead {
    display: flex;
    align-items: baseline;
    gap: var(--sp-4);
    padding: var(--sp-5) var(--sp-5) 0;
  }

  h3 {
    margin: 0;
    font-size: var(--fs-base);
    color: var(--color2);
  }

  .spacer {
    flex: 1;
  }

  .empty {
    padding: var(--gap-4) var(--sp-5) var(--sp-5);
    margin: 0;
  }
</style>

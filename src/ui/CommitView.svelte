<script module lang="ts">
  /** The top bar's height as the last view had it: the next starts with it, so nothing moves once it's measured. */
  let knownBar = 0;
</script>

<script lang="ts">
  import { Button, ConfirmButton, IconButton, Kbd, Segmented, Tag, formatAbsolute, hasOverlay, isTyping, matches, toast, tooltip } from 'purr';
  import { ArrowCounterClockwiseRegular, ArrowUUpLeftRegular, ChatCircleTextRegular, CheckBold, CloudCheckRegular, EraserRegular, GitMergeRegular, PencilSimpleLineRegular, ScissorsRegular, TrashRegular, XRegular } from 'purr/glyphs';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import type { CommitInfo, DiffSummary, Selection } from '../shared/types.ts';
  import Coauthors from './Coauthors.svelte';
  import DiffView from './DiffView.svelte';
  import Markdown from './Markdown.svelte';
  import PersonField from './PersonField.svelte';
  import ReviewButton from './gh/ReviewButton.svelte';
  import { DiffReview } from './lib/gh-review.svelte.ts';
  import { formatPerson, parseAuthor, parsePeople } from './lib/people.ts';
  import { splitTitle } from './lib/split.ts';
  import { type DiffPosition, app, shortSha } from './lib/app.svelte.ts';
  import { refComplete } from './gh/ref-complete.svelte.ts';
  import { tip } from './lib/tip.ts';
  import { sized } from './lib/size.ts';

  let { commit }: { commit: CommitInfo } = $props();

  const fmt = formatPerson;

  // Metadata form, initialised from the commit (the view is re-created when the commit changes), or
  // as it was left when the window last showed this repo.
  const init = untrack(() => commit);
  const back = app.restore<Kept>(`commit:${init.sha}`) ?? app.restore<Kept>('commit', (k) => k.sha === init.sha);
  let subject = $state(back?.subject ?? init.subject);
  let body = $state(back?.body ?? init.body);
  let author = $state(back?.author ?? fmt(init.author));
  let coauthors = $state(back?.coauthors ?? init.coauthors.map(fmt));

  const readonly = $derived(!commit.editable || !!app.repo?.blocked);
  const parsedAuthor = $derived(parseAuthor(author));
  const parsedCo = $derived(parsePeople(coauthors));
  const valid = $derived(subject.trim() !== '' && parsedAuthor !== null && parsedCo !== null);
  const dirty = $derived(
    subject !== commit.subject ||
      body !== commit.body ||
      author.trim() !== fmt(commit.author) ||
      coauthors.filter((s) => s.trim()).join('\n') !== commit.coauthors.map(fmt).join('\n'),
  );

  // Title and description show rendered, and turn into fields to edit them (on a click, or Tab).
  let editing = $state<'subject' | 'body' | null>(null);

  function edit(field: 'subject' | 'body') {
    if (!readonly) editing = field;
  }

  /** A click on a link follows it rather than starting to edit. */
  function keepLinks(e: MouseEvent) {
    if ((e.target as HTMLElement).closest('a')) e.preventDefault();
  }

  function focusEnd(el: HTMLInputElement | HTMLTextAreaElement) {
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }

  function save() {
    if (!dirty || !valid || !parsedAuthor || readonly) return;
    app.rewriteInPlace('edit', {
      sha: commit.sha,
      subject,
      body,
      author: parsedAuthor,
      coauthors: parsedCo ?? [],
    }, diffView?.position() ?? null);
  }

  function revert() {
    subject = commit.subject;
    body = commit.body;
    author = fmt(commit.author);
    coauthors = commit.coauthors.map(fmt);
  }

  // Diff + split selection.
  let diff = $state.raw<DiffSummary | null>(null);
  let diffError = $state<string | null>(null);
  let sel = $state<Record<string, SvelteSet<number>>>({});
  let splitMessage = $state('');
  let where = $state<'before' | 'after'>('after');

  // A new commit starts at the top; one rewritten from its own diff, where the old one was.
  const position = app.takeDiffPosition(init.sha) ?? back?.position ?? null;
  let diffView = $state<DiffView>();
  /** The top bar stays in view as the commit scrolls; the diff's own view starts below it. */
  let barHeight = $state(knownBar);
  let scrolled = $state(false);
  let bar = $state<HTMLElement>();
  $effect(() => {
    const scroller = bar?.closest('[data-scroller]');
    if (!scroller) return;
    const onscroll = () => (scrolled = scroller.scrollTop > 0);
    // First read once laid out (the observer's first call), not as the view mounts, which would lay it out at once.
    const ro = new ResizeObserver(onscroll);
    ro.observe(scroller);
    scroller.addEventListener('scroll', onscroll, { passive: true });
    return () => {
      ro.disconnect();
      scroller.removeEventListener('scroll', onscroll);
    };
  });
  const review = new DiffReview(init.sha, [init.sha]);
  onMount(() => {
    if (!position) app.scrollToTop();
  });

  app.diff(init.sha).then(
    (d) => {
      sel = Object.fromEntries(d.files.map((f) => [f.path, new SvelteSet<number>()]));
      diff = d;
    },
    (e) => (diffError = e instanceof Error ? e.message : String(e)),
  );

  const picked = $derived.by(() => {
    let lines = 0;
    let files = 0;
    for (const s of Object.values(sel)) {
      if (s.size) files++;
      lines += s.size;
    }
    return { lines, files };
  });

  /** Commenting on GitHub on the picked lines, when this commit is in the branch's pull request. */
  const comment = $derived(picked.files ? (diffView?.pickedComment() ?? null) : null);

  function selection(): Selection {
    const out: Selection = {};
    for (const f of diff?.files ?? []) {
      const s = sel[f.path];
      const n = f.added + f.removed;
      if (!s?.size) continue;
      out[f.path] = n === 0 || s.size === n ? 'all' : [...s];
    }
    return out;
  }

  // The new commit's title starts as a default (the original's, naming the picked files), until typed over.
  let splitTyped = $state(false);
  let keepSelected = false;
  const splitDefault = $derived(splitTitle(commit.subject, Object.keys(sel).filter((p) => sel[p].size)));
  const splitTitleNow = $derived(splitTyped ? splitMessage : splitDefault);
  $effect(() => {
    if (!picked.files) splitTyped = false;
  });

  function split() {
    if (!picked.files || !splitTitleNow.trim() || readonly) return;
    app.rewriteInPlace(
      'split',
      { sha: commit.sha, selection: selection(), message: splitTitleNow, before: where === 'before' },
      diffView?.position() ?? null,
    );
  }

  /**
   * Take changes out of this commit (and so out of the commits after it, and your files).
   * It's undoable like any rewrite; the toast says so.
   */
  async function remove(selection: Selection) {
    const n = Object.values(selection).reduce((k, v) => k + (v === 'all' ? 1 : v.length), 0);
    if (!n || readonly) return;
    const what = Object.values(selection).some((v) => v === 'all') ? 'changes' : n === 1 ? 'a change' : `${n} changes`;
    const { sha, subject } = commit;
    if ((await app.editDiff('removeChanges', { sha, selection }, diffView?.position() ?? null)) && !app.repo?.conflict) {
      // Undoing brings this commit back, so show it again rather than the newest one.
      const undo = async () => (await app.undo()) && app.select(sha);
      toast(`Removed ${what} from "${subject}".`, { timeout: 8000, action: { label: 'Undo', run: undo } });
    }
  }

  function editLine(path: string, line: number, text: string | null, count: number) {
    return app.editDiff('editLine', { sha: commit.sha, path, line, text, count }, diffView?.position() ?? null);
  }

  const clear = () => Object.values(sel).forEach((s) => s.clear());

  type Kept = {
    sha: string; subject: string; body: string; author: string; coauthors: string[];
    position: DiffPosition | null;
  };
  $effect(() =>
    app.keep('commit', (): Kept => ({
      sha: commit.sha, subject, body, author, coauthors, position: diffView?.position() ?? null,
    })),
  );
  // Another commit shown with this one's message edited: coming back to it finds the edits (its diff at the top, as
  // for any commit shown anew). Not once it's gone from the list (saved, so rewritten).
  onDestroy(() => {
    const edited = subject !== init.subject || body !== init.body || author.trim() !== fmt(init.author) ||
      coauthors.filter((s) => s.trim()).join('\n') !== init.coauthors.map(fmt).join('\n');
    if (!edited) return;
    const kept: Kept = { sha: init.sha, subject, body, author, coauthors, position: null };
    // Once the change that took this view away is through (read during it, the list is still as it was).
    queueMicrotask(() => app.bySha.has(init.sha) && app.park(`commit:${init.sha}`, kept));
  });
  const isHead = $derived(commit.sha === app.head);

  async function copySha() {
    await app.copy(commit.sha, shortSha(commit));
  }

  function onFormKey(e: KeyboardEvent) {
    if (e.key === 'Escape' && dirty) {
      e.preventDefault();
      revert();
    } else if (e.key === 'Escape' && editing) {
      e.preventDefault();
      editing = null;
    }
  }

  function onWindowKey(e: KeyboardEvent) {
    // ⌘↩ saves wherever the focus is: after clicking away from a field, say.
    if (matches('⌘↩', e) && !e.isComposing && dirty && !readonly && !hasOverlay()) {
      e.preventDefault();
      save();
      return;
    }
    if (!picked.files || isTyping(e.target) || hasOverlay()) return;
    if (e.key === 'Escape') clear();
    else if ((e.key === 'Backspace' || e.key === 'Delete') && !readonly) {
      e.preventDefault();
      // Once per press, not again and again while it's held: each is a rewrite.
      if (!e.repeat) remove(selection());
    }
  }

  function onSplitKey(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      split();
    }
  }

  const date = formatAbsolute(init.author.time * 1000);
</script>

<svelte:window onkeydown={onWindowKey} />

<div class="view">
  <div class="top" class:scrolled bind:this={bar} {@attach sized((el) => el.offsetHeight, (h) => (barHeight = knownBar = h))}>
    <button class="btn btn--ghost sha mono" onclick={copySha} use:tooltip={'Copy full SHA'}>{shortSha(commit)}</button>
    <span class="muted">{date}</span>
    {#if commit.pushed}
      <span use:tooltip={"On a remote branch: rewriting it means force-pushing"}>
        <Tag color="var(--warn)"><span class="tag-icon"><CloudCheckRegular /> pushed</span></Tag>
      </span>
    {/if}
    <span class="spacer"></span>
    <ReviewButton />
    {#if commit.merge && !commit.side}
      {@const open = commit.sha in app.expanded}
      <Button variant="ghost" onclick={() => app.toggleMerge(commit.sha)} {@attach tip('List the commits it brought in under it (→ / ←)')}>
        <GitMergeRegular /> {open ? 'Hide' : 'Show'} merged
      </Button>
    {/if}
    {#if !readonly && !commit.merge}
      <Button
        variant="ghost"
        onclick={() => app.editCommit(commit.sha)}
        disabled={app.busy}
        {@attach tip('Check it out to change its files in your editor; finishing amends them into it and replays the commits after it')}
      >
        <PencilSimpleLineRegular /> Edit files
      </Button>
    {/if}
    {#if !readonly && isHead && !commit.merge}
      {#if commit.pushed}
        <ConfirmButton
          variant="ghost"
          confirmLabel="It was pushed. Click again"
          onconfirm={() => app.uncommit()}
          disabled={app.busy}
          {@attach tip('Undo this commit; its changes stay staged')}
        >
          <ArrowUUpLeftRegular /> Undo commit
        </ConfirmButton>
      {:else}
        <Button variant="ghost" onclick={() => app.uncommit()} disabled={app.busy} {@attach tip('Undo this commit; its changes stay staged')}>
          <ArrowUUpLeftRegular /> Undo commit
        </Button>
      {/if}
    {/if}
    {#if !readonly}
      <ConfirmButton
        variant="ghost"
        class="btn--danger"
        timeout={3000}
        confirmLabel="Click again to drop"
        onconfirm={() => app.drop([commit])}
        disabled={app.busy}
        aria-label="Drop this commit"
        {@attach tip('Drop this commit')}
      >
        <span class="glyph"><TrashRegular /></span>
      </ConfirmButton>
    {/if}
  </div>

  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="meta" onkeydown={onFormKey}>
    {#if editing === 'subject'}
      <input
        class="field-input subject"
        bind:value={subject}
        placeholder="Commit title"
        aria-label="Commit title"
        spellcheck="true"
        onblur={() => editing === 'subject' && (editing = null)}
        {@attach focusEnd}
        {@attach refComplete}
      />
    {:else}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div
        class="field-input subject shown"
        class:readonly
        tabindex={readonly ? undefined : 0}
        onfocus={() => edit('subject')}
        onmousedown={keepLinks}
      >
        {#if subject}<Markdown text={subject} inline />{:else}<span class="placeholder">Commit title</span>{/if}
      </div>
    {/if}
    {#if editing === 'body'}
      <textarea
        class="field-input body"
        bind:value={body}
        placeholder="Description"
        aria-label="Description"
        rows="3"
        spellcheck="true"
        onblur={() => editing === 'body' && (editing = null)}
        {@attach focusEnd}
        {@attach refComplete}
      ></textarea>
    {:else if body.trim() || !readonly}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div
        class="field-input body shown"
        class:readonly
        tabindex={readonly ? undefined : 0}
        onfocus={() => edit('body')}
        onmousedown={keepLinks}
      >
        {#if body.trim()}<Markdown text={body} />{:else}<span class="placeholder">Description</span>{/if}
      </div>
    {/if}

    <div class="people">
      <label for="author" class="muted">Author</label>
      <PersonField id="author" bind:value={author} required {readonly} />

      <span class="muted label">Co-authors</span>
      <Coauthors bind:value={coauthors} {readonly} />
    </div>

    {#if dirty && !readonly}
      <div class="actions">
        <Button variant="primary" onclick={save} disabled={!valid || app.busy}>
          <CheckBold /> Save <Kbd hint="⌘↩" />
        </Button>
        <Button onclick={revert}><ArrowCounterClockwiseRegular /> Revert <Kbd hint="Esc" /></Button>
      </div>
    {/if}
  </div>

  {#if diff}
    <DiffView
      bind:this={diffView}
      summary={diff}
      {sel}
      {readonly}
      initial={position}
      inset={barHeight}
      {review}
      onremove={remove}
      oneditline={readonly ? undefined : editLine}
      fileActions={(f) => [
        !readonly && {
          label: 'Remove file from commit',
          icon: EraserRegular,
          note:
            f.status === 'A' || f.status === 'C' ? "The file won't be added" : f.status === 'D' ? 'The file stays'
            : f.status === 'R' ? `It goes back to ${f.oldPath}, as it was` : 'It goes back to how it was before',
          run: () => remove({ [f.path]: 'all' }),
        },
      ]}
      folderActions={(_, files) => [
        !readonly && {
          label: 'Remove folder from commit',
          icon: EraserRegular,
          note: files.length === 1 ? "Takes its file's changes out of the commit" : `Takes its ${files.length} files' changes out of the commit`,
          run: () => remove(Object.fromEntries(files.map((f) => [f.path, 'all' as const]))),
        },
      ]}
    />
  {:else if diffError}
    <p class="muted loading">Couldn't load the diff: {diffError}</p>
  {:else}
    <p class="muted loading">Loading diff…</p>
  {/if}

  {#if picked.files && !readonly}
    <div class="split">
      <ScissorsRegular />
      <span class="count">
        Split <b>{picked.lines || picked.files}</b>
        {picked.lines ? (picked.lines === 1 ? 'change' : 'changes') : picked.files === 1 ? 'file' : 'files'}
        into a new commit
      </span>
      <Segmented
        label="Where the new commit goes"
        size="sm"
        options={[
          { id: 'before', label: 'before' },
          { id: 'after', label: 'after' },
        ]}
        bind:value={where}
      />
      <input
        class="field-input msg"
        value={splitTitleNow}
        placeholder="New commit title"
        aria-label="New commit title"
        oninput={(e) => {
          splitMessage = e.currentTarget.value;
          splitTyped = true;
        }}
        onfocus={(e) => {
          if (splitTyped) return;
          e.currentTarget.select();
          keepSelected = true;
        }}
        onmouseup={(e) => {
          // A click's mouseup would put the caret in the default title it just selected.
          if (keepSelected) e.preventDefault();
          keepSelected = false;
        }}
        onkeydown={onSplitKey}
      />
      <Button variant="primary" onclick={split} disabled={!splitTitleNow.trim() || app.busy}>Split <Kbd hint="↩" /></Button>
      <Button
        onclick={() => remove(selection())}
        disabled={app.busy}
        {@attach tip("Take these changes out of the commit (added lines go, removed lines stay); the commits after it and your files lose them too")}
      >
        <EraserRegular /> Remove <Kbd hint="⌫" />
      </Button>
      {#if comment}
        <Button onclick={comment.run} disabled={!!comment.why} {@attach tip(comment.why ?? 'Comment on these lines on GitHub')}>
          <ChatCircleTextRegular /> Comment
        </Button>
      {/if}
      <IconButton label="Clear selection" shortcut="Esc" onclick={clear}><XRegular /></IconButton>
    </div>
  {/if}
</div>

<style>
  .view {
    display: flex;
    flex-direction: column;
    min-height: 100%;
  }

  .top {
    position: sticky;
    top: 0;
    z-index: calc(var(--z-sticky) + 1);
    display: flex;
    align-items: center;
    gap: var(--sp-4);
    padding: var(--sp-4) var(--sp-5) var(--sp-3);
    background: var(--bg);
    border-bottom: 1px solid transparent;
  }

  .top.scrolled {
    border-bottom-color: var(--border);
  }

  .sha {
    margin-left: calc(-1 * var(--sp-3));
    color: var(--theme2);
  }

  .spacer {
    flex: 1;
  }

  /* Tag puts its content in an inline span, where an icon would sit on the text's baseline. */
  .tag-icon {
    display: inline-flex;
    align-items: center;
    gap: var(--gap-1);
    vertical-align: top;
  }

  .glyph {
    display: inline-flex;
    font-size: var(--icon-lg);
  }

  .meta {
    display: flex;
    flex-direction: column;
    gap: var(--gap-4);
    padding: var(--sp-1) var(--sp-5) var(--sp-5);
    border-bottom: 1px solid var(--border);
  }

  .subject {
    font-size: var(--fs-xl);
    font-weight: 600;
    padding: var(--sp-3) var(--sp-4);
  }

  .body {
    field-sizing: content;
    min-height: 60px;
    max-height: 50vh;
    font-size: var(--fs-base);
    line-height: 1.5;
    padding: var(--sp-3) var(--sp-4);
  }

  .shown {
    cursor: text;
    overflow-wrap: anywhere;
  }

  .subject.shown {
    line-height: 1.4;
  }

  .body.shown {
    height: auto;
    max-height: none;
  }

  .placeholder {
    color: var(--muted);
    font-weight: normal;
  }

  .shown.readonly {
    cursor: auto;
    user-select: text;
  }

  .field-input:disabled,
  .shown.readonly {
    background: transparent;
    border-color: transparent;
    opacity: 1;
  }

  .people {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: var(--gap-3) var(--sp-4);
    align-items: start;
  }

  .people > label,
  .people > .label {
    padding-top: var(--gap-3);
    font-size: var(--fs-sm);
  }

  .actions {
    display: flex;
    gap: var(--gap-3);
  }

  .loading {
    padding: var(--sp-5);
  }

  .split {
    position: sticky;
    bottom: var(--sp-4);
    margin: auto var(--sp-5) var(--sp-4);
    display: flex;
    align-items: center;
    gap: var(--sp-4);
    padding: var(--gap-4) var(--gap-4) var(--gap-4) var(--sp-5);
    border-radius: var(--radius-lg);
    background: var(--surface);
    box-shadow: var(--shadow-lg);
    border: 1px solid var(--theme-mid);
    color: var(--theme2);
    animation: rise var(--dur) var(--ease);
    z-index: var(--z-sticky);
  }

  @keyframes rise {
    from {
      transform: translateY(8px);
      opacity: 0;
    }
  }

  .count {
    color: var(--color);
    white-space: nowrap;
  }

  .msg {
    flex: 1;
  }
</style>

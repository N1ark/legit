<script lang="ts">
  import {
    ContextMenuHost,
    DialogHost,
    IS_TAURI,
    IconButton,
    Kbd,
    MOD,
    ResizeEdge,
    ShortcutsOverlay,
    Spinner,
    ToastHost,
    toast,
    createKeymap,
    hasOverlay,
    isTyping,
    persisted,
    tooltip,
    type Binding,
  } from 'purr';
  import { ArrowLineUpRegular, ArrowUUpLeftRegular, ArrowUUpRightRegular, GearRegular, PencilSimpleLineBold, WarningBold } from 'purr/glyphs';
  import { onMount, untrack } from 'svelte';
  import Backups from './Backups.svelte';
  import StashBanner from './StashBanner.svelte';
  import StashPanel from './StashPanel.svelte';
  import NewWorktreeDialog from './NewWorktreeDialog.svelte';
  import CloneDialog from './CloneDialog.svelte';
  import { cloneRepository } from './lib/clone.svelte.ts';
  import SwitchDialog from './SwitchDialog.svelte';
  import BranchPicker from './BranchPicker.svelte';
  import CommitList from './CommitList.svelte';
  import PushButton from './PushButton.svelte';
  import RebaseOnBase from './RebaseOnBase.svelte';
  import RepoPicker from './RepoPicker.svelte';
  import CommitView from './CommitView.svelte';
  import WorkView from './WorkView.svelte';
  import Brand from './Brand.svelte';
  import GoneView from './GoneView.svelte';
  import { WORK, app, sideBySide } from './lib/app.svelte.ts';
  import { gh, ghChanged } from './lib/github.svelte.ts';
  import { tracking } from './lib/gh-files.svelte.ts';
  import { reviews } from './lib/gh-review.svelte.ts';
  import { inbox } from './lib/gh-inbox.svelte.ts';
  import { prDiffs } from './lib/gh-prdiff.svelte.ts';
  import { emojis } from './lib/gh-emojis.svelte.ts';
  import { invoke, remember } from './lib/desktop.ts';
  import { finder } from './lib/finder.svelte.ts';
  import { formatPerson } from './lib/people.ts';
  import { newWorktree } from './lib/worktrees.svelte.ts';
  import { rebuildOn } from './lib/branches.svelte.ts';
  import { lazy, preload } from './lib/lazy.svelte.ts';

  const Settings = lazy(() => import('./Settings.svelte'));
  const ConflictView = lazy(() => import('./ConflictView.svelte'));
  const EditView = lazy(() => import('./EditView.svelte'));
  const FindBar = lazy(() => import('./FindBar.svelte'));
  const SquashView = lazy(() => import('./SquashView.svelte'));
  const StashView = lazy(() => import('./StashView.svelte'));
  const PrView = lazy(() => import('./gh/PrView.svelte'));
  const PrDiffView = lazy(() => import('./gh/PrDiffView.svelte'));
  const QuickSwitcher = lazy(() => import('./QuickSwitcher.svelte'));
  // Shown once `github` is set, after the first screen: loaded then, not with it.
  const PrChip = lazy(() => import('./gh/PrChip.svelte'));
  const ChecksChip = lazy(() => import('./gh/ChecksChip.svelte'));
  const Notifications = lazy(() => import('./gh/Notifications.svelte'));
  const PullRequests = lazy(() => import('./gh/PullRequests.svelte'));
  const GithubMenu = lazy(() => import('./gh/GithubMenu.svelte'));

  let branchPicker = $state<BranchPicker>();
  let repoPicker = $state<RepoPicker>();
  let help = $state(false);
  // The views' scroller, and whether it's far enough down to offer going back to the top (px).
  let scroller = $state<HTMLElement>();
  let scrolled = $state(false);
  const TO_TOP = 600;
  /** The settings' section shown, while they're open. */
  let settings = $state<string | null>(null);
  let switcher = $state(false);
  /** GitHub waits for the first screen to be painted, so its requests and renders don't hold that up. */
  let github = $state(false);

  // The commit list's width: dragged live, remembered when the drag ends.
  const LIST_WIDTH = 440;
  const savedListWidth = persisted('legit:list-width', LIST_WIDTH);
  let listWidth = $state(savedListWidth.value);

  // Called by the desktop app: its menu (Edit ▸ Undo/Redo take ⌘Z before the page sees it), and before switching repo.
  const typing = () => isTyping(document.activeElement);
  (window as any).__legit = {
    undo: () => (typing() ? document.execCommand('undo') : app.undo()),
    redo: () => (typing() ? document.execCommand('redo') : app.redo()),
    branch: (mode?: 'merge' | 'rebase' | 'upstream') => branchPicker?.show(mode),
    rebaseOnBase: () => app.rebaseOnBase(),
    rebuild: () => rebuildOn(app.selection.map((c) => c.sha)),
    newWorktree: () => newWorktree(),
    clone: () => cloneRepository(),
    help: () => (help = true),
    logs: () => (settings = 'logs'),
    // The app is about to switch repo: refuse while something runs, else keep what's shown.
    leave: async (id: number) => {
      const why = app.switchBlocker;
      if (why) toast(why);
      else if (!app.gone) await remember(app.snapshot());
      invoke('answer_leave', { id, ok: !why });
    },
  };

  onMount(() => {
    app.start().then(() => {
      requestAnimationFrame(() => setTimeout(() => (github = true)));
      preload();
    });
    const events = new EventSource('/api/events');
    // `blind`: the server can't watch for changes any more, so anything may have changed whenever the window is focused.
    let blind = false;
    events.onmessage = (e) => {
      if (e.data === 'blind') blind = true;
      if (e.data === 'work' || e.data === 'blind') app.workChanged();
      else app.refresh();
    };
    events.addEventListener('progress', (e) => app.gotProgress(JSON.parse(e.data)));
    events.addEventListener('github', (e) => ghChanged(JSON.parse(e.data)));
    // Connected again after the connection dropped (a busy or sleeping machine): what changed meanwhile wasn't said.
    let connected = false;
    events.onopen = () => {
      if (connected) app.workChanged();
      connected = true;
    };
    // Left open: while a page is on it, its server stays (to say it's gone).
    events.addEventListener('gone', (e) => app.lost(JSON.parse(e.data)));
    const focus = () => {
      if (blind) app.workChanged();
      else app.refresh();
      gh.refreshIfOlder(30_000);
    };
    const poll = setInterval(() => document.hidden || gh.refreshIfOlder(60_000), 60_000);
    const leave = () => {
      if (!app.gone) remember(app.snapshot());
      prDiffs.leave();
    };
    window.addEventListener('focus', focus);
    window.addEventListener('pagehide', leave);
    return () => {
      clearInterval(poll);
      events.close();
      window.removeEventListener('focus', focus);
      window.removeEventListener('pagehide', leave);
    };
  });

  // GitHub's emoji shortcodes, for messages and comments, once it's reachable.
  $effect(() => emojis.load());

  // A pull request's hidden refs go once it's no longer shown.
  $effect(() => prDiffs.showing(app.ghView?.number ?? null));

  // The branch's pull request follows the branch, its tip and what was last fetched of it.
  $effect(() => {
    void [app.repo?.branch, app.repo?.head, app.repo?.push?.tip];
    if (app.repo && github) untrack(() => gh.follow());
  });

  type Action =
    | 'undo' | 'redo' | 'branch' | 'repo' | 'help' | 'down' | 'up' | 'addDown' | 'addUp' | 'moveDown' | 'moveUp'
    | 'open' | 'close' | 'settings' | 'merge' | 'rebase' | 'pr' | 'prs' | 'find' | 'findNext' | 'findPrev' | 'goto' | 'viewed' | 'sideBySide' | 'comment';
  const C = 'Commits';
  const bindings: Binding<Action>[] = [
    { keys: 'j', action: 'down', label: 'Next commit', group: C },
    { keys: '↓', action: 'down', label: 'Next commit', group: C },
    { keys: 'k', action: 'up', label: 'Previous commit', group: C },
    { keys: '↑', action: 'up', label: 'Previous commit', group: C },
    { keys: '⇧↓', action: 'addDown', label: 'Select the next one too', group: C },
    { keys: '⇧↑', action: 'addUp', label: 'Select the previous one too', group: C },
    { keys: '⌥↓', action: 'moveDown', label: 'Move down', group: C },
    { keys: '⇧J', action: 'moveDown', label: 'Move down', group: C },
    { keys: '⌥j', action: 'moveDown', label: 'Move down', group: C, hidden: true },
    { keys: '⌥↑', action: 'moveUp', label: 'Move up', group: C },
    { keys: '⇧K', action: 'moveUp', label: 'Move up', group: C },
    { keys: '⌥k', action: 'moveUp', label: 'Move up', group: C, hidden: true },
    { keys: '→', action: 'open', label: "Show a merge's commits", group: C },
    { keys: '←', action: 'close', label: "Hide a merge's commits", group: C },
    // In a field, ⌘Z is the field's own undo.
    { keys: '⌘Z', action: 'undo', label: 'Undo', typing: false },
    { keys: '⇧⌘Z', action: 'redo', label: 'Redo', typing: false },
    // Not in a field, where ⌃K deletes to the end of the line, nor over another overlay.
    { keys: '⌘K', action: 'goto', label: 'Go to a branch, commit or repository', typing: false, overlay: false },
    { keys: 'b', action: 'branch', label: 'Switch branch' },
    { keys: 'm', action: 'merge', label: 'Merge a branch into this one' },
    { keys: 'r', action: 'rebase', label: 'Rebase this branch onto another' },
    { keys: 'p', action: 'pr', label: "Show the branch's pull request" },
    { keys: 'c', action: 'comment', label: "Comment on the picked lines, in a pull request's diff" },
    { keys: 'v', action: 'viewed', label: "Mark the file at the top of the pull request's diff viewed, or not" },
    { keys: '⇧P', action: 'prs', label: "The repository's pull requests" },
    // Only the desktop app has other repositories to switch to (and ⌘T opens a tab in a browser).
    ...(IS_TAURI ? [{ keys: '⌘T', action: 'repo' as const, label: 'Switch repository or worktree' }] : []),
    { keys: '⌘,', action: 'settings', label: 'Settings' },
    { keys: '⌘F', action: 'find', label: 'Find in the diff' },
    { keys: '⌘G', action: 'findNext', label: 'Next match' },
    { keys: '⇧⌘G', action: 'findPrev', label: 'Previous match' },
    { keys: 's', action: 'sideBySide', label: 'Diffs side by side, or one above the other' },
    { keys: '?', action: 'help', label: 'Show shortcuts' },
  ];
  const keymap = createKeymap(bindings);
  const shortcuts = keymap.help({
    groups: ['General', C],
    extra: [
      { label: 'Select several (click)', hints: [MOD, '⇧'], group: C },
      { label: 'Save, commit, squash, finish editing or continue a merge', hints: ['⌘↩'] },
      { label: "Remove picked changes from the commit", hints: ['⌫'] },
      { label: 'Editing a line (double-click it): save / add a line', hints: ['↩', '⇧↩'] },
      { label: 'Revert edits, clear picked changes', hints: ['Esc'] },
      { label: "Branch list: a branch's commits to cherry-pick / pick them", hints: ['→', '⌘↩'] },
      { label: 'Pull requests (⇧P): the next list / check one out / review it in a worktree', hints: ['⇥', '⌘↩', '⌥↩'] },
    ],
  });

  function run(action: Action) {
    if (action === 'undo') app.undo();
    else if (action === 'redo') app.redo();
    else if (action === 'branch') branchPicker?.show();
    else if (action === 'merge' || action === 'rebase') branchPicker?.show(action);
    else if (action === 'repo') repoPicker?.show();
    else if (action === 'goto') switcher = !switcher;
    else if (action === 'help') help = true;
    else if (action === 'pr') gh.togglePr();
    else if (action === 'viewed') tracking.key();
    else if (action === 'comment') reviews.commentKey();
    else if (action === 'prs') inbox.toggle();
    else if (action === 'settings') settings = 'syntax';
    // Over another overlay (the settings, a dialog), ⌘F and ⌘G are its own, or the browser's; the find bar is one itself.
    else if ((action === 'find' || action === 'findNext' || action === 'findPrev') && hasOverlay() && !finder.focused) return false;
    else if (action === 'find') finder.start();
    else if (action === 'sideBySide') sideBySide.value = !sideBySide.value;
    else if (action === 'findNext' || action === 'findPrev') {
      if (finder.open) finder.step(action === 'findNext' ? 1 : -1);
      else finder.start();
    }
    else if (action === 'down' || action === 'up') app.step(action === 'down' ? 1 : -1);
    else if (action === 'addDown' || action === 'addUp') app.step(action === 'addDown' ? 1 : -1, true);
    else if (action === 'open' || action === 'close') {
      const c = app.selection.length === 1 ? app.selection[0] : null;
      const merge = c?.side ?? (c?.merge ? c.sha : null);
      if (merge) app.toggleMerge(merge, action === 'open');
    }
    else app.move(action === 'moveDown' ? 1 : -1);
  }
</script>

<svelte:window onkeydown={(e) => keymap.handle(e, run)} />

<div class="shell">
  {#if app.gone}
    <GoneView gone={app.gone} />
  {:else}
  <header class:desktop={IS_TAURI} data-tauri-drag-region>
    {#if !IS_TAURI}<Brand />{/if}
    {#if app.repo}
      <RepoPicker bind:this={repoPicker} />
      <BranchPicker bind:this={branchPicker} />
      {#if github}
        <PrChip.component />
        <ChecksChip.component />
      {/if}
    {/if}
    <span class="spacer" data-tauri-drag-region></span>
    {#if app.busy}<Spinner label="Working" />{/if}
    <RebaseOnBase />
    <PushButton />
    <IconButton label="Undo" shortcut="⌘Z" size="lg" disabled={!app.repo?.canUndo || app.busy} onclick={app.undo}>
      <ArrowUUpLeftRegular />
    </IconButton>
    <IconButton label="Redo" shortcut="⇧⌘Z" size="lg" disabled={!app.repo?.canRedo || app.busy} onclick={app.redo}>
      <ArrowUUpRightRegular />
    </IconButton>
    {#if github}<PullRequests.component /><Notifications.component />{/if}
    <StashPanel />
    <Backups />
    {#if github}<GithubMenu.component />{/if}
    <IconButton label="Settings" shortcut="⌘," size="lg" onclick={() => (settings = 'syntax')}><GearRegular /></IconButton>
  </header>

  {#if app.repo?.conflict?.edit}
    {@const edit = app.repo.conflict.edit}
    <div class="blocked editing">
      <PencilSimpleLineBold />
      <span class="what" use:tooltip={`Editing "${edit.subject}": your files are as they were in it`}>Editing "{edit.subject}"</span>
      <button class="btn btn--link" onclick={() => app.selectWork()} use:tooltip={'Finish or cancel the edit'}>Finish</button>
    </div>
  {:else if app.repo?.blocked}
    <div class="blocked">
      <WarningBold />
      <span use:tooltip={'History is read-only until it ends'}>{app.repo.blocked}</span>
      {#if app.repo.conflict}
        <button class="btn btn--link" onclick={() => app.selectWork()} use:tooltip={'Resolve, continue or abort it'}>Resolve</button>
      {/if}
    </div>
  {/if}

  <main style:grid-template-columns="min({listWidth}px, 70%) 1fr">
    <aside>
      <ResizeEdge
        side="left"
        label="Resize the commit list"
        size={listWidth}
        min={260}
        max={900}
        preset={LIST_WIDTH}
        onresize={(w) => (listWidth = w)}
        oncommit={(w) => (savedListWidth.value = w)}
      />
      <StashBanner />
      <CommitList />
      <footer class="muted">
        <span><Kbd hint="j" /><Kbd hint="k" /> move</span>
        <span><Kbd hint="⌥↑" /><Kbd hint="⌥↓" /> reorder</span>
        <span><Kbd hint={MOD} />/<Kbd hint="⇧" />+click select</span>
        <button class="btn btn--link more" onclick={() => (help = true)}><Kbd hint="?" /> shortcuts</button>
      </footer>
    </aside>
    <section data-scroller bind:this={scroller} onscroll={(e) => (scrolled = e.currentTarget.scrollTop > TO_TOP)}>
      {#if finder.open}
        <div class="find"><div class="bar"><FindBar.component /></div></div>
      {/if}
      {#if gh.view?.kind === 'pr'}
        {#key gh.view.number}
          <PrView.component number={gh.view.number} />
        {/key}
      {:else if gh.view?.kind === 'prdiff'}
        {#key gh.view}
          <PrDiffView.component number={gh.view.number} show={gh.view.show} />
        {/key}
      {:else if app.stash}
        {#key app.stash.sha}
          <StashView.component stash={app.stash} />
        {/key}
      {:else if app.selected[0] === WORK && app.repo?.conflict?.edit}
        <EditView.component />
      {:else if app.selected[0] === WORK && app.repo?.conflict}
        <ConflictView.component />
      {:else if app.selected[0] === WORK}
        <WorkView />
      {:else if app.selection.length > 1}
        <SquashView.component commits={app.selection} />
      {:else if app.selection.length === 1}
        {#key app.selection[0].sha}
          <CommitView commit={app.selection[0]} />
        {/key}
      {:else if app.repo}
        <p class="empty muted">{app.repo.blocked ?? 'No commit selected.'}</p>
      {/if}
      {#if scrolled}
        <div class="to-top">
          <span class="lift"
            ><IconButton label="Back to top" variant="default" size="lg" onclick={() => scroller && (scroller.scrollTop = 0)}><ArrowLineUpRegular /></IconButton></span
          >
        </div>
      {/if}
    </section>
  </main>
  {/if}
</div>

<!-- Suggestions for every `Name <email>` field (PersonField). -->
<datalist id="people">
  {#each app.people as p (p.email)}<option value={formatPerson(p)}></option>{/each}
</datalist>

<ContextMenuHost />
<DialogHost />
<SwitchDialog />
<NewWorktreeDialog />
<CloneDialog />
<ToastHost position="bottom-end" />
{#if settings}
  <Settings.component {shortcuts} bind:section={settings} onclose={() => (settings = null)} />
{/if}
{#if switcher && QuickSwitcher.component}
  <QuickSwitcher.component onclose={() => (switcher = false)} />
{/if}
{#if help}
  <ShortcutsOverlay groups={shortcuts} onclose={() => (help = false)} />
{/if}

<style>
  .shell {
    display: flex;
    flex-direction: column;
    height: 100%;
  }

  header {
    display: flex;
    align-items: center;
    gap: var(--sp-4);
    padding: var(--gap-4) var(--sp-4) var(--gap-4) var(--sp-5);
    border-bottom: 1px solid var(--border);
    background:
      linear-gradient(90deg, var(--theme-soft), transparent 60%),
      var(--bg2);
    flex-shrink: 0;
  }

  header.desktop {
    height: 50px;
    padding-left: 88px;
  }

  .spacer {
    flex: 1;
  }

  .blocked {
    display: flex;
    align-items: center;
    gap: var(--gap-3);
    padding: var(--gap-3) var(--sp-5);
    background: var(--del-bg);
    color: var(--warn);
    border-bottom: 1px solid var(--border);
  }

  .blocked.editing {
    background: var(--theme-soft);
    color: var(--theme2);
  }

  .what {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }

  main {
    flex: 1;
    display: grid;
    min-height: 0;
  }

  aside {
    position: relative;
    display: flex;
    flex-direction: column;
    border-right: 1px solid var(--border);
    background: var(--bg2);
    min-height: 0;
  }

  aside footer {
    display: flex;
    flex-wrap: wrap;
    gap: var(--gap-2) var(--sp-4);
    padding: var(--gap-3) var(--sp-4);
    border-top: 1px solid var(--border);
    font-size: var(--fs-xs);
  }

  footer span,
  footer .more {
    display: inline-flex;
    align-items: baseline;
    gap: var(--gap-1);
  }

  footer .more {
    font-size: inherit;
    color: inherit;
  }

  section {
    overflow: auto;
    min-width: 0;
  }

  /* Pinned to the scroller's bottom right corner: sticky at the end of its content. */
  .to-top {
    position: sticky;
    bottom: 0;
    z-index: var(--z-sticky);
    height: 0;
    display: flex;
    align-items: flex-end;
    justify-content: flex-end;
    padding-right: var(--sp-5);
  }

  .lift {
    display: flex;
    margin-bottom: var(--sp-5);
    border-radius: var(--radius);
    background: var(--surface);
    box-shadow: var(--shadow-lg);
  }

  /* Over the diff's top right corner, wherever it's scrolled. */
  .find {
    position: sticky;
    top: 0;
    z-index: var(--z-popover);
    height: 0;
    display: flex;
    align-items: flex-start;
    justify-content: flex-end;
    padding-right: var(--sp-5);
  }

  .bar {
    margin-top: var(--gap-3);
  }

  .empty {
    padding: 40px;
    text-align: center;
  }
</style>

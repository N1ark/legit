// Native shell for legit: one window, backed by a `legit-server` sidecar (the Node engine
// compiled into a standalone binary) for the repository it shows. Opening another repository
// points the window at a server for it: one kept from showing it before, or a spare started
// ahead of need. The old one is kept running for a while, so going back to it is quick.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

struct Server {
    repo: PathBuf,
    child: Child,
    /// Where it serves the UI, "http://127.0.0.1:<port>/".
    url: Url,
}

impl Server {
    /// The page's origin, "http://127.0.0.1:<port>".
    fn origin(&self) -> String {
        self.url.origin().ascii_serialization()
    }
}

/// The server of the window's repository.
#[derive(Default)]
struct Current(Mutex<Option<Server>>);

impl Current {
    fn repo(&self) -> Option<PathBuf> {
        self.0.lock().unwrap().as_ref().map(|s| s.repo.clone())
    }
}

/// Servers of repositories shown before, most recent first, kept running so that going back to
/// one skips starting a server, and its caches (and the page's, by origin) are still warm.
#[derive(Default)]
struct Warm(Mutex<Vec<Server>>);

/// How many servers besides the window's are kept running.
const WARM_MAX: usize = 3;

/// A server started ahead of need, waiting on stdin for the repository to serve (see sidecar.ts),
/// so opening a repository doesn't wait for one to load.
#[derive(Default)]
struct Spare(Mutex<Option<Child>>);

/// How long after a spare is used another is started, so it doesn't slow down the page loading.
const SPARE_DELAY: Duration = Duration::from_secs(3);

/// What each repository's page last asked to keep (selection, drafts, scroll), so coming back to
/// it finds things as they were, by repository; and every server's origin, to know a page's
/// repository even once it's been switched away from. Memory only.
#[derive(Default)]
struct Views {
    kept: Mutex<HashMap<PathBuf, String>>,
    origins: Mutex<HashMap<String, PathBuf>>,
}

/// Switches the window was asked to make, numbered as they're asked: only the last one asked for
/// (that the page agreed to) goes ahead, however long each one's server takes to get ready.
#[derive(Default)]
struct Switches {
    /// The last switch asked for that can go ahead.
    wanted: AtomicU64,
    /// Held while the window is pointed at a server, so `Current` always names the one it shows.
    showing: Mutex<()>,
    /// The origin of the page the window may show (see `may_navigate`).
    origin: Mutex<Option<String>>,
}

static NEXT_SWITCH: AtomicU64 = AtomicU64::new(1);

/// Questions to the page about leaving its repository, waiting for its `answer_leave`.
#[derive(Default)]
struct Leaving(Mutex<HashMap<u64, mpsc::Sender<bool>>>);

static NEXT_ASK: AtomicU64 = AtomicU64::new(1);

/// How long a page gets to answer; one that doesn't (hung, or still loading) doesn't hold up the switch.
const ASK_TIMEOUT: Duration = Duration::from_secs(2);

/// How long the page shown gets to go to another server's itself before it's sent there (see `replace_page`).
const REPLACE_TIMEOUT: Duration = Duration::from_secs(3);

/// The one window's label (capabilities/default.json grants it the app's commands).
const WINDOW: &str = "repo";

/// The window's page zoom, as `f64` bits; WebKit keeps it across the window's navigations.
static ZOOM: AtomicU64 = AtomicU64::new(0x3FF0_0000_0000_0000);
const ZOOM_STEPS: [f64; 9] = [0.5, 0.67, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 2.0];

/// How long a server gets to finish an in-flight operation before it's killed.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(20);

fn main() {
    #[cfg(target_os = "macos")]
    no_substitutions();
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            // `legit <path>` or a second launch: open the repo in this instance's window.
            match repo_arg(&argv, Path::new(&cwd)) {
                Some(path) => open_repo(app, path),
                None => focus_any(app),
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .manage(Current::default())
        .manage(Warm::default())
        .manage(Spare::default())
        .manage(Recent::default())
        .manage(Views::default())
        .manage(Leaving::default())
        .manage(Switches::default())
        .menu(build_menu)
        .invoke_handler(tauri::generate_handler![
            commands::recent_repos,
            commands::open_repo,
            commands::open_worktree,
            commands::open_submodule,
            commands::pick_repo,
            commands::forget_repo,
            commands::remember_view,
            commands::recall_view,
            commands::answer_leave
        ])
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => pick_repo(app, false),
            "recent-clear" => update_recent(app, |list| list.clear()),
            id if id.starts_with("recent:") => open_repo(app, PathBuf::from(&id["recent:".len()..])),
            "undo" => eval_focused(app, "window.__legit?.undo()"),
            "redo" => eval_focused(app, "window.__legit?.redo()"),
            "reload" => eval_focused(app, "location.reload()"),
            "zoom-in" => zoom(app, 1),
            "zoom-out" => zoom(app, -1),
            "zoom-reset" => zoom(app, 0),
            "branch" => eval_focused(app, "window.__legit?.branch()"),
            "merge" => eval_focused(app, "window.__legit?.branch('merge')"),
            "rebase" => eval_focused(app, "window.__legit?.branch('rebase')"),
            "rebase-base" => eval_focused(app, "window.__legit?.rebaseOnBase()"),
            "rebuild" => eval_focused(app, "window.__legit?.rebuild()"),
            "upstream" => eval_focused(app, "window.__legit?.branch('upstream')"),
            "worktree" => eval_focused(app, "window.__legit?.newWorktree()"),
            "clone" => eval_focused(app, "window.__legit?.clone()"),
            "shortcuts" => eval_focused(app, "window.__legit?.help()"),
            "logs" => eval_focused(app, "window.__legit?.logs()"),
            _ => {}
        })
        .on_window_event(|window, event| {
            if let WindowEvent::Destroyed = event {
                let servers = take_all(window.app_handle());
                thread::spawn(move || stop(servers));
            }
        })
        .setup(|app| {
            let handle = app.handle().clone();
            let cwd = std::env::current_dir().unwrap_or_default();
            let args: Vec<String> = std::env::args().collect();
            match repo_arg(&args, &cwd).or_else(|| recent(&handle).into_iter().next()) {
                Some(path) => open_repo(&handle, path),
                None => pick_repo(&handle, true),
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to start legit")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                stop(take_all(app));
            }
        });
}

/// No smart dashes or quotes, autocorrect or text replacement in the page's text fields: commit
/// messages and code keep `--`, `"` and what was typed. WebKit reads these defaults once it checks text.
#[cfg(target_os = "macos")]
fn no_substitutions() {
    use objc2_foundation::{NSString, NSUserDefaults};
    let defaults = NSUserDefaults::standardUserDefaults();
    for key in [
        "WebAutomaticDashSubstitutionEnabled",
        "WebAutomaticQuoteSubstitutionEnabled",
        "WebAutomaticSpellingCorrectionEnabled",
        "WebAutomaticTextReplacementEnabled",
    ] {
        defaults.setBool_forKey(false, &NSString::from_str(key));
    }
}

/// First non-flag argument after the program name, resolved against `cwd`.
fn repo_arg(argv: &[String], cwd: &Path) -> Option<PathBuf> {
    argv.iter().skip(1).find(|a| !a.starts_with('-')).map(|a| cwd.join(a))
}

/// Recently opened repositories, most recent first: one path per line in the config dir.
#[derive(Default)]
struct Recent(Mutex<()>);

const RECENT_MAX: usize = 30;

fn config_file(app: &AppHandle, name: &str) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join(name))
}

/// The recent repositories that still exist (older versions only kept `last-repo`).
fn recent(app: &AppHandle) -> Vec<PathBuf> {
    let read = |name| config_file(app, name).and_then(|f| std::fs::read_to_string(f).ok());
    let text = read("recent-repos").or_else(|| read("last-repo")).unwrap_or_default();
    let mut list: Vec<PathBuf> = Vec::new();
    for path in text.lines().filter(|l| !l.trim().is_empty()).map(PathBuf::from) {
        if path.is_dir() && !list.contains(&path) {
            list.push(path);
        }
    }
    list
}

/// Change the recent list, save it, and rebuild the Open Recent menu.
fn update_recent(app: &AppHandle, change: impl FnOnce(&mut Vec<PathBuf>)) {
    {
        let state = app.state::<Recent>();
        let _lock = state.0.lock().unwrap();
        let mut list = recent(app);
        change(&mut list);
        let mut seen = Vec::new();
        list.retain(|p| !seen.contains(p) && {
            seen.push(p.clone());
            true
        });
        list.truncate(RECENT_MAX);
        if let Some(file) = config_file(app, "recent-repos") {
            let text: Vec<&str> = list.iter().filter_map(|p| p.to_str()).collect();
            let _ = std::fs::create_dir_all(file.parent().unwrap());
            let _ = std::fs::write(file, text.join("\n"));
        }
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Ok(menu) = build_menu(&handle) {
            let _ = handle.set_menu(menu);
        }
    });
}

/// A folder git would treat as a repository's root (a `.git` dir, or a `.git` file for worktrees).
fn is_repo(path: &Path) -> bool {
    path.is_dir() && path.join(".git").exists()
}

/// Apps launched from Finder get a minimal PATH; find git where a terminal would.
fn git_path() -> String {
    format!("/opt/homebrew/bin:/usr/local/bin:{}", std::env::var("PATH").unwrap_or_default())
}

/// The worktrees of the repository at `repo` (`git worktree list`), main one first. A bare
/// repository's own entry isn't one (it has no files to show), so its first linked one comes first,
/// as the server picks it to go to when the one shown is removed.
fn worktrees(repo: &Path) -> Vec<PathBuf> {
    let out = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(["worktree", "list", "--porcelain", "-z"])
        .env("PATH", git_path())
        .stdin(Stdio::null())
        .output();
    let Ok(out) = out.map(|o| o.stdout) else { return Vec::new() };
    String::from_utf8_lossy(&out)
        .split("\0\0")
        .filter(|block| !block.split('\0').any(|line| line == "bare"))
        .filter_map(|block| block.split('\0').find_map(|line| line.strip_prefix("worktree ")))
        .map(|p| PathBuf::from(p).canonicalize().unwrap_or_else(|_| PathBuf::from(p)))
        .collect()
}

/// "~/code/legit" for a path under the home directory.
fn short_path(app: &AppHandle, path: &Path) -> String {
    match app.path().home_dir().ok().and_then(|home| path.strip_prefix(home).ok().map(Path::to_path_buf)) {
        Some(rest) => format!("~/{}", rest.display()),
        None => path.display().to_string(),
    }
}

fn repo_name(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.display().to_string())
}

/// What the window's page may call (see capabilities/default.json): the recent list, and
/// opening only what's already in it, or what the user picks in the native dialog.
mod commands {
    use super::*;

    #[derive(serde::Serialize)]
    pub struct RecentRepo {
        path: String,
        name: String,
        /// Shortened for display: "~/code/legit".
        short: String,
        /// Shown now.
        current: bool,
    }

    #[tauri::command]
    pub fn recent_repos(app: AppHandle) -> Vec<RecentRepo> {
        let current = app.state::<Current>().repo();
        recent(&app)
            .into_iter()
            .filter_map(|p| {
                Some(RecentRepo {
                    path: p.to_str()?.to_string(),
                    name: repo_name(&p),
                    short: short_path(&app, &p),
                    current: current.as_ref() == Some(&p),
                })
            })
            .collect()
    }

    /// Open a repository from the recent list, nothing else.
    #[tauri::command]
    pub fn open_repo(app: AppHandle, path: String) -> Result<(), String> {
        let path = PathBuf::from(path);
        if !recent(&app).contains(&path) {
            return Err("That repository isn't in the recent list.".into());
        }
        if !is_repo(&path) {
            return Err(format!("{} isn't a git repository anymore.", path.display()));
        }
        super::open_repo(&app, path);
        Ok(())
    }

    /// Open another worktree of the repository shown, nothing else.
    #[tauri::command]
    pub fn open_worktree(app: AppHandle, path: String) -> Result<(), String> {
        let current = app.state::<Current>().repo().ok_or("No repository is open.")?;
        let path = PathBuf::from(path);
        let path = path.canonicalize().unwrap_or(path);
        // The worktree shown was just removed: going to a main worktree is still allowed, or to any
        // worktree of a repository that still lists it (its main one may be gone too).
        let allowed = if current.exists() {
            worktrees(&current)
        } else {
            let theirs = worktrees(&path);
            if theirs.contains(&current) { theirs } else { theirs.into_iter().take(1).collect() }
        };
        if !allowed.contains(&path) {
            return Err(format!("{} isn't a worktree of this repository.", path.display()));
        }
        if !is_repo(&path) {
            return Err(format!("{} isn't a git worktree anymore.", path.display()));
        }
        super::open_repo(&app, path);
        Ok(())
    }

    /// Open a submodule checked out in the repository shown, nothing else.
    #[tauri::command]
    pub fn open_submodule(app: AppHandle, path: String) -> Result<(), String> {
        let current = app.state::<Current>().repo().ok_or("No repository is open.")?;
        let current = current.canonicalize().unwrap_or(current);
        let path = PathBuf::from(path);
        let path = path.canonicalize().unwrap_or(path);
        // Its superproject, as git says, must be the repository shown.
        let out = Command::new("git")
            .arg("-C")
            .arg(&path)
            .args(["rev-parse", "--show-superproject-working-tree"])
            .env("PATH", git_path())
            .stdin(Stdio::null())
            .output();
        let parent = out.ok().filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
        let parent = parent.filter(|p| !p.is_empty()).map(PathBuf::from);
        let parent = parent.map(|p| p.canonicalize().unwrap_or(p));
        if path == current || !path.starts_with(&current) || parent.as_ref() != Some(&current) || !is_repo(&path) {
            return Err(format!("{} isn't a submodule of this repository.", path.display()));
        }
        super::open_repo(&app, path);
        Ok(())
    }

    #[tauri::command]
    pub fn pick_repo(app: AppHandle) {
        super::pick_repo(&app, false);
    }

    #[tauri::command]
    pub fn forget_repo(app: AppHandle, path: String) {
        update_recent(&app, |list| list.retain(|p| p != Path::new(&path)));
    }

    /// Keep a page's view of its repository. By origin, so a page still unloading after the window
    /// switched files it under its own repository, not the new one.
    #[tauri::command]
    pub fn remember_view(app: AppHandle, origin: String, state: String) {
        let views = app.state::<Views>();
        let repo = views.origins.lock().unwrap().get(&origin).cloned();
        if let Some(repo) = repo.filter(|_| state.len() <= 1 << 20) {
            views.kept.lock().unwrap().insert(repo, state);
        }
    }

    /// The page's answer to `page_allows_leaving`.
    #[tauri::command]
    pub fn answer_leave(app: AppHandle, id: u64, ok: bool) {
        if let Some(tx) = app.state::<Leaving>().0.lock().unwrap().remove(&id) {
            let _ = tx.send(ok);
        }
    }

    /// What was kept for the page's repository, once.
    #[tauri::command]
    pub fn recall_view(app: AppHandle, origin: String) -> Option<String> {
        let views = app.state::<Views>();
        let repo = views.origins.lock().unwrap().get(&origin).cloned()?;
        let kept = views.kept.lock().unwrap().remove(&repo);
        kept
    }
}

fn pick_repo(app: &AppHandle, quit_if_cancelled: bool) {
    let handle = app.clone();
    app.dialog().file().set_title("Open a git repository").pick_folder(move |folder| {
        match folder.and_then(|f| f.into_path().ok()) {
            Some(path) => open_repo(&handle, path),
            None if quit_if_cancelled && handle.webview_windows().is_empty() => handle.exit(0),
            None => {}
        }
    });
}

fn focus_any(app: &AppHandle) {
    match app.webview_windows().values().next() {
        Some(w) => {
            let _ = w.set_focus();
        }
        None => pick_repo(app, true),
    }
}

/// Show `path` in the window: start a server for it, then open the window on it, or switch the
/// window to it once the page agrees (see `page_allows_leaving`). The server gets ready while the
/// page is asked, so a switch waits for the slower of the two, not both.
fn open_repo(app: &AppHandle, path: PathBuf) {
    let path = path.canonicalize().unwrap_or(path);
    let ticket = NEXT_SWITCH.fetch_add(1, Ordering::SeqCst);
    let window = app.get_webview_window(WINDOW);
    if let Some(window) = &window {
        let _ = window.unminimize();
        let _ = window.set_focus();
        if app.state::<Current>().repo().as_ref() == Some(&path) {
            // Staying on the repository shown: a switch away still on its way is called off.
            app.state::<Switches>().wanted.fetch_max(ticket, Ordering::SeqCst);
            return;
        }
    }

    let app = app.clone();
    thread::spawn(move || {
        let ready = {
            let (app, path) = (app.clone(), path.clone());
            thread::spawn(move || server_for(&app, &path))
        };
        let allowed = window.is_none_or(|w| page_allows_leaving(&app, &w));
        if allowed {
            app.state::<Switches>().wanted.fetch_max(ticket, Ordering::SeqCst);
        }
        let server = ready.join().unwrap_or_else(|_| Err("The legit server failed to start.".into()));
        if !allowed {
            // Staying: a server kept from before is kept again, one started for this stops.
            match server {
                Ok((server, true)) => keep_warm(&app, server),
                Ok((server, false)) => {
                    thread::spawn(move || stop(vec![server.child]));
                }
                Err(_) => {}
            }
            return;
        }
        if let Err(err) = server.and_then(|(server, _)| show(&app, &path, server, ticket)) {
            eprintln!("legit: couldn't open {}: {err}", path.display());
            app.dialog()
                .message(err)
                .title("Couldn't open repository")
                .kind(MessageDialogKind::Error)
                .show(move |_| {});
            if app.webview_windows().is_empty() {
                pick_repo(&app, true);
            }
        }
    });
}

/// Ask the page whether it can leave its repository: it refuses while an operation it started is
/// running (and says why), and otherwise keeps what it shows for coming back. The page is the one
/// that knows: its server only sees operations once they reach it, and not fetches.
fn page_allows_leaving(app: &AppHandle, window: &WebviewWindow) -> bool {
    let id = NEXT_ASK.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = mpsc::channel();
    app.state::<Leaving>().0.lock().unwrap().insert(id, tx);
    let js = format!("window.__legit?.leave({id}) ?? window.__TAURI_INTERNALS__.invoke('answer_leave', {{ id: {id}, ok: true }})");
    let ok = window.eval(&js).is_err() || rx.recv_timeout(ASK_TIMEOUT).unwrap_or(true);
    app.state::<Leaving>().0.lock().unwrap().remove(&id);
    ok
}

/// ~/Library/Logs/com.n1ark.legit/server.log, started over once past 1 MB; stderr if it can't be opened.
fn server_log(app: &AppHandle) -> Box<dyn std::io::Write + Send> {
    let open = || -> std::io::Result<std::fs::File> {
        let dir = app.path().app_log_dir().map_err(std::io::Error::other)?;
        std::fs::create_dir_all(&dir)?;
        let path = dir.join("server.log");
        let big = std::fs::metadata(&path).map(|m| m.len() > 1 << 20).unwrap_or(false);
        std::fs::OpenOptions::new().create(true).append(!big).write(true).truncate(big).open(path)
    };
    match open() {
        Ok(file) => Box::new(file),
        Err(_) => Box::new(std::io::stderr()),
    }
}

/// Launch a server: for `repo`, or a spare waiting to be told which (see `Spare`).
fn launch(app: &AppHandle, repo: Option<&Path>) -> Result<Child, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let sidecar = exe.with_file_name("legit-server");
    let dist = app.path().resource_dir().map_err(|e| e.to_string())?.join("dist");
    let mut command = Command::new(&sidecar);
    if let Some(repo) = repo {
        command.arg(repo);
    }
    command
        .arg("--dist")
        .arg(&dist)
        .env("PATH", git_path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Couldn't start {}: {e}", sidecar.display()))
}

/// The spare, told to serve `repo`; None if there's none, or it can't be told (it died, or the
/// path won't fit on a line).
fn use_spare(app: &AppHandle, repo: &Path) -> Option<Child> {
    let path = repo.to_str().filter(|p| !p.contains('\n'))?;
    let mut spare = app.state::<Spare>().0.lock().unwrap().take()?;
    refill_spare(app);
    let alive = matches!(spare.try_wait(), Ok(None));
    if alive && writeln!(spare.stdin.as_mut()?, "{path}").is_ok() {
        return Some(spare);
    }
    stop(vec![spare]);
    None
}

/// Start another spare in a while, unless there's one already or the window has gone.
fn refill_spare(app: &AppHandle) {
    let app = app.clone();
    thread::spawn(move || {
        thread::sleep(SPARE_DELAY);
        let state = app.state::<Spare>();
        let mut spare = state.0.lock().unwrap();
        if spare.is_none() && app.get_webview_window(WINDOW).is_some() {
            *spare = launch(&app, None).ok();
        }
    });
}

/// Start a server for `repo` (the spare, if there is one); returns it and the URL it serves the UI on.
fn spawn_server(app: &AppHandle, repo: &Path) -> Result<(Child, Url), String> {
    let mut child = match use_spare(app, repo) {
        Some(child) => child,
        None => {
            refill_spare(app);
            launch(app, Some(repo))?
        }
    };

    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut url = String::new();
    stdout.read_line(&mut url).map_err(|e| e.to_string())?;
    let url = url.trim().to_string();
    if !url.starts_with("http://") {
        let mut err = String::new();
        let _ = child.stderr.take().unwrap().read_to_string(&mut err);
        let _ = child.wait();
        return Err(if err.trim().is_empty() { "The legit server failed to start.".into() } else { err.trim().into() });
    }
    // Keep draining the server's output so it never blocks on a full pipe. Its errors (and why it
    // died, if it does) go to a log, since an app opened from Finder has nowhere to show them.
    let mut stderr = child.stderr.take().unwrap();
    let mut log = server_log(app);
    thread::spawn(move || std::io::copy(&mut stdout, &mut std::io::sink()));
    thread::spawn(move || std::io::copy(&mut stderr, &mut log));
    match Url::parse(&url) {
        Ok(url) => Ok((child, url)),
        Err(e) => {
            stop(vec![child]);
            Err(e.to_string())
        }
    }
}

/// The server kept for `repo`, if it's still running and the repository's still there.
fn take_warm(app: &AppHandle, repo: &Path) -> Option<Server> {
    let mut server = {
        let state = app.state::<Warm>();
        let mut warm = state.0.lock().unwrap();
        let i = warm.iter().position(|s| s.repo == repo)?;
        warm.remove(i)
    };
    if matches!(server.child.try_wait(), Ok(None)) && is_repo(repo) {
        return Some(server);
    }
    thread::spawn(move || stop(vec![server.child]));
    None
}

/// Keep the server the window just left running, stopping the least recently shown past `WARM_MAX`
/// (and this one if another serves its repository already: two switches to it raced).
fn keep_warm(app: &AppHandle, server: Server) {
    let shown = app.state::<Current>().repo();
    let state = app.state::<Warm>();
    let mut warm = state.0.lock().unwrap();
    if shown.as_ref() == Some(&server.repo) || warm.iter().any(|s| s.repo == server.repo) {
        drop(warm);
        thread::spawn(move || stop(vec![server.child]));
        return;
    }
    warm.insert(0, server);
    let keep = warm.len().min(WARM_MAX);
    let extra: Vec<Child> = warm.split_off(keep).into_iter().map(|s| s.child).collect();
    if !extra.is_empty() {
        thread::spawn(move || stop(extra));
    }
}

/// Every server: the window's, the warm ones and the spare.
fn take_all(app: &AppHandle) -> Vec<Child> {
    let mut all: Vec<Child> = app.state::<Warm>().0.lock().unwrap().drain(..).map(|s| s.child).collect();
    all.extend(app.state::<Current>().0.lock().unwrap().take().map(|s| s.child));
    all.extend(app.state::<Spare>().0.lock().unwrap().take());
    all
}

/// A server for `repo`: the one kept from showing it before (and true), or a new one.
fn server_for(app: &AppHandle, repo: &Path) -> Result<(Server, bool), String> {
    if let Some(server) = take_warm(app, repo) {
        return Ok((server, true));
    }
    let (child, url) = spawn_server(app, repo)?;
    Ok((Server { repo: repo.to_path_buf(), child, url }, false))
}

/// Point the window at `server` (opening it the first time), keeping the one it leaves running;
/// unless a later switch (`ticket` is this one's) was asked for meanwhile, which goes ahead instead.
fn show(app: &AppHandle, repo: &Path, server: Server, ticket: u64) -> Result<(), String> {
    let switches = app.state::<Switches>();
    let _showing = switches.showing.lock().unwrap();
    if switches.wanted.load(Ordering::SeqCst) > ticket {
        keep_warm(app, server);
        return Ok(());
    }
    app.state::<Views>().origins.lock().unwrap().insert(server.origin(), repo.to_path_buf());
    let name = repo_name(repo);
    let opened = repo.to_path_buf();
    let before = switches.origin.lock().unwrap().replace(server.origin());
    if let Some(window) = app.get_webview_window(WINDOW) {
        // The page loads afresh from the new server, so nothing of the old repository carries over.
        // Named current first: the new page asks which one is (`recent_repos`, `open_worktree`).
        let url = server.url.clone();
        let old = app.state::<Current>().0.lock().unwrap().replace(server);
        if let Err(e) = replace_page(app, &window, url) {
            *switches.origin.lock().unwrap() = before;
            let failed = std::mem::replace(&mut *app.state::<Current>().0.lock().unwrap(), old);
            stop(failed.into_iter().map(|s| s.child).collect());
            return Err(e.to_string());
        }
        let _ = window.set_title(&name);
        if let Some(old) = old {
            keep_warm(app, old);
        }
        update_recent(app, move |list| list.insert(0, opened));
        return Ok(());
    }

    let handle = app.clone();
    let window = WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::External(server.url.clone()))
        .title(&name)
        .inner_size(1320.0, 860.0)
        .min_inner_size(760.0, 480.0)
        .disable_drag_drop_handler()
        // The page's header doubles as the title bar, with the traffic lights inset into it.
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(16.0, 26.0))
        .on_navigation(move |url| may_navigate(&handle, url))
        .build();
    if let Err(e) = window {
        *switches.origin.lock().unwrap() = before;
        stop(vec![server.child]);
        return Err(e.to_string());
    }
    *app.state::<Current>().0.lock().unwrap() = Some(server);
    update_recent(app, move |list| list.insert(0, opened));
    Ok(())
}

/// Show `url` in place of the page shown, which replaces it in the window's history (`location.replace`):
/// navigated to, the old page stayed in WebKit's back-forward cache, a whole repository's page kept in
/// memory for a going back that never happens. A page that hasn't gone within `REPLACE_TIMEOUT`
/// (hung, say) is navigated away from, unless the window has been pointed elsewhere since.
fn replace_page(app: &AppHandle, window: &WebviewWindow, url: Url) -> tauri::Result<()> {
    if window.eval(&format!("location.replace({:?})", url.as_str())).is_err() {
        return window.navigate(url);
    }
    let (app, window) = (app.clone(), window.clone());
    thread::spawn(move || {
        thread::sleep(REPLACE_TIMEOUT);
        let origin = url.origin().ascii_serialization();
        let wanted = app.state::<Switches>().origin.lock().unwrap().as_deref() == Some(origin.as_str());
        if wanted && window.url().map_or(true, |now| now.origin() != url.origin()) {
            let _ = window.navigate(url);
        }
    });
    Ok(())
}

/// The window only goes where `show` points it, on the page of the server it shows. Going back
/// (⌫ outside a field, a swipe, a mouse's back button) would show the repository shown before, from
/// the server kept warm for it, under the app's back: a web link opens in the browser instead.
fn may_navigate(app: &AppHandle, url: &Url) -> bool {
    if !matches!(url.scheme(), "http" | "https") {
        return true;
    }
    let origin = url.origin().ascii_serialization();
    if app.state::<Switches>().origin.lock().unwrap().as_deref() == Some(origin.as_str()) {
        return true;
    }
    let local = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    if !local {
        let _ = Command::new("open").arg(url.as_str()).stdin(Stdio::null()).spawn();
    }
    false
}

/// Close the servers' stdin so each exits once any running operation is done; kill those that
/// haven't after a grace period.
fn stop(mut children: Vec<Child>) {
    for child in &mut children {
        drop(child.stdin.take());
    }
    let deadline = Instant::now() + SHUTDOWN_GRACE;
    while Instant::now() < deadline {
        children.retain_mut(|c| !matches!(c.try_wait(), Ok(Some(_))));
        if children.is_empty() {
            return;
        }
        thread::sleep(Duration::from_millis(25));
    }
    for child in &mut children {
        let _ = child.kill();
        let _ = child.wait();
    }
}

/// Steps the window's zoom up (`1`), down (`-1`) or back to 100% (`0`).
fn zoom(app: &AppHandle, step: i32) {
    let now = f64::from_bits(ZOOM.load(Ordering::Relaxed));
    let i = ZOOM_STEPS.iter().position(|z| (z - now).abs() < 1e-6).unwrap_or(4) as i32;
    let next = match step {
        0 => 1.0,
        _ => ZOOM_STEPS[(i + step).clamp(0, ZOOM_STEPS.len() as i32 - 1) as usize],
    };
    if let Some(w) = app.get_webview_window(WINDOW) {
        if w.set_zoom(next).is_ok() {
            ZOOM.store(next.to_bits(), Ordering::Relaxed);
        }
    }
}

fn eval_focused(app: &AppHandle, js: &str) {
    if let Some(w) = app.webview_windows().values().find(|w| w.is_focused().unwrap_or(false)) {
        let _ = w.eval(js);
    }
}

fn build_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let sep = || PredefinedMenuItem::separator(app);
    let app_menu = Submenu::with_items(
        app,
        "Legit",
        true,
        &[
            &PredefinedMenuItem::about(app, Some("About Legit"), None)?,
            &sep()?,
            &PredefinedMenuItem::services(app, None)?,
            &sep()?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &sep()?,
            &PredefinedMenuItem::quit(app, None)?,
        ],
    )?;
    // Open Recent: by name, with the folder when two share a name.
    let list = recent(app);
    let open_recent = Submenu::new(app, "Open Recent", true)?;
    for path in list.iter().filter(|p| p.to_str().is_some()) {
        let name = repo_name(path);
        let clash = list.iter().filter(|p| repo_name(p) == name).count() > 1;
        let label = if clash { format!("{name} — {}", short_path(app, path)) } else { name };
        open_recent.append(&MenuItem::with_id(app, format!("recent:{}", path.display()), label, true, None::<&str>)?)?;
    }
    if !list.is_empty() {
        open_recent.append(&sep()?)?;
    }
    open_recent.append(&MenuItem::with_id(app, "recent-clear", "Clear Menu", !list.is_empty(), None::<&str>)?)?;
    let file = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &MenuItem::with_id(app, "open", "Open Repository…", true, Some("CmdOrCtrl+O"))?,
            &MenuItem::with_id(app, "clone", "Clone Repository…", true, None::<&str>)?,
            &open_recent,
            &sep()?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;
    // Undo/redo go to the page, which undoes text edits in a focused field and history
    // rewrites otherwise. The native items would swallow ⌘Z before the page sees it.
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &MenuItem::with_id(app, "undo", "Undo", true, Some("CmdOrCtrl+Z"))?,
            &MenuItem::with_id(app, "redo", "Redo", true, Some("CmdOrCtrl+Shift+Z"))?,
            &sep()?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let view = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &MenuItem::with_id(app, "reload", "Reload", true, Some("CmdOrCtrl+R"))?,
            &sep()?,
            &MenuItem::with_id(app, "zoom-reset", "Actual Size", true, Some("CmdOrCtrl+0"))?,
            &MenuItem::with_id(app, "zoom-in", "Zoom In", true, Some("CmdOrCtrl+="))?,
            &MenuItem::with_id(app, "zoom-out", "Zoom Out", true, Some("CmdOrCtrl+-"))?,
            &sep()?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )?;
    // The page's own keys (b, m, r) aren't accelerators here: they'd fire while typing in a field.
    let branch = Submenu::with_items(
        app,
        "Branch",
        true,
        &[
            &MenuItem::with_id(app, "branch", "Switch Branch…", true, None::<&str>)?,
            &MenuItem::with_id(app, "merge", "Merge a Branch…", true, None::<&str>)?,
            &MenuItem::with_id(app, "rebase", "Rebase on a Branch…", true, None::<&str>)?,
            &MenuItem::with_id(app, "rebuild", "Rebuild on a Branch with the Selected Commits…", true, None::<&str>)?,
            &sep()?,
            &MenuItem::with_id(app, "rebase-base", "Rebase on the Default Branch", true, None::<&str>)?,
            &sep()?,
            &MenuItem::with_id(app, "upstream", "Set Upstream…", true, None::<&str>)?,
            &sep()?,
            &MenuItem::with_id(app, "worktree", "New Worktree…", true, None::<&str>)?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[&PredefinedMenuItem::minimize(app, None)?, &PredefinedMenuItem::maximize(app, Some("Zoom"))?],
    )?;
    #[cfg(target_os = "macos")]
    window.set_as_windows_menu_for_nsapp()?;
    let help = Submenu::with_items(
        app,
        "Help",
        true,
        &[
            &MenuItem::with_id(app, "shortcuts", "Keyboard Shortcuts", true, None::<&str>)?,
            &MenuItem::with_id(app, "logs", "Logs", true, None::<&str>)?,
        ],
    )?;
    #[cfg(target_os = "macos")]
    help.set_as_help_menu_for_nsapp()?;
    Menu::with_items(app, &[&app_menu, &file, &edit, &view, &branch, &window, &help])
}

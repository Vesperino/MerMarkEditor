//! Opt-in Git bar backend.
//!
//! Design rules (owner requirements for #188):
//! - Nothing here runs by itself: every command is called by the UI only after
//!   the user enabled the Git bar and, for network/commit/push, clicked a button.
//! - A command only works for a folder the user opened as a workspace
//!   (`register_workspace_root`, called from `read_workspace_tree`).
//! - Reads never touch the network and never take git's optional locks.
//! - A commit contains only the files the user selected; there is no `add -A`.
//! - Every git process is spawned without a console window on Windows, never
//!   prompts, and is killed when it runs longer than its time limit.
//! - Errors are machine-readable codes, so the UI can translate them.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde::Serialize;

const LOCAL_TIMEOUT: Duration = Duration::from_secs(30);
const NETWORK_TIMEOUT: Duration = Duration::from_secs(120);
/// Commit may run the repository's own hooks (pre-commit, ...), so it gets more time.
const COMMIT_TIMEOUT: Duration = Duration::from_secs(120);
/// Upper bound for what we read from one git process (a status of a huge tree).
const MAX_OUTPUT_BYTES: u64 = 32 * 1024 * 1024;
/// How many changed files are sent to the UI; `dirty` and commit validation use the full list.
const MAX_CHANGES_SENT: usize = 500;
const MAX_DETAIL_CHARS: usize = 2000;
/// After SIGTERM git gets this long to remove its own lock files before the
/// whole process group is killed.
#[cfg(unix)]
const TERM_GRACE: Duration = Duration::from_secs(2);

// ============== Errors ==============

/// Serialized to the frontend as `{ code, detail? }`; the UI maps `code` to a
/// translated message and shows `detail` (raw git output) as secondary text.
#[derive(Debug, Serialize, PartialEq)]
pub struct GitError {
    pub code: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl GitError {
    fn new(code: &'static str) -> Self {
        Self { code, detail: None }
    }

    fn with(code: &'static str, detail: impl Into<String>) -> Self {
        let mut detail: String = detail.into();
        if detail.chars().count() > MAX_DETAIL_CHARS {
            detail = detail.chars().take(MAX_DETAIL_CHARS).collect();
        }
        Self { code, detail: Some(detail) }
    }
}

type GitResult<T> = Result<T, GitError>;

// ============== Workspace scope ==============

/// Workspace roots the user opened in this session (canonical paths).
static WORKSPACE_ROOTS: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

/// Remember a workspace root. Called when its tree is loaded, i.e. when the
/// user opened the folder.
pub fn register_workspace_root(canonical_root: &Path) {
    if let Ok(mut roots) = WORKSPACE_ROOTS.lock() {
        if !roots.iter().any(|r| r == canonical_root) {
            roots.push(canonical_root.to_path_buf());
        }
    }
}

fn is_within_roots(canonical: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|root| canonical.starts_with(root))
}

/// The folder a git command may run in: an existing directory that is (inside)
/// a workspace the user opened. Returns the path as given (not the `\\?\` form).
fn resolve_workspace_dir(path: &str) -> GitResult<PathBuf> {
    let requested = PathBuf::from(path);
    let canonical = std::fs::canonicalize(&requested).map_err(|_| GitError::new("invalid_path"))?;
    if !canonical.is_dir() {
        return Err(GitError::new("invalid_path"));
    }
    let allowed = WORKSPACE_ROOTS
        .lock()
        .map(|roots| is_within_roots(&canonical, &roots))
        .unwrap_or(false);
    if !allowed {
        return Err(GitError::new("path_outside_workspace"));
    }
    Ok(requested)
}

// ============== Running git ==============

struct GitOutput {
    success: bool,
    stdout: String,
    stderr: String,
}

fn git_command(cwd: &Path, args: &[&str]) -> Command {
    let mut cmd = Command::new("git");
    cmd.current_dir(cwd)
        // A repository's own config must not run programs for read-only calls
        // (core.fsmonitor), and `ext::` remotes can run arbitrary commands.
        .args(["-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never"])
        .args(args)
        // Do not take optional locks (index refresh) so we never collide with an IDE or terminal.
        .env("GIT_OPTIONAL_LOCKS", "0")
        // Never wait for a password or a confirmation: fail instead of hanging.
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        // Stable English output, so a failure is shown the same way everywhere.
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // Git must act on the folder the user opened, not on whatever repository
    // or askpass helper the app's own launch environment points to.
    for var in INHERITED_ENV_TO_DROP {
        cmd.env_remove(var);
    }
    // Own process group, so a timeout can stop git together with the ssh,
    // git-remote-https and hook processes it started (see `stop_git`).
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    // No flashing console window on Windows (same helper the AI CLI uses).
    crate::ai::cli::hide_console_std(&mut cmd);
    cmd
}

/// Variables from the parent environment that would redirect git to another
/// repository, or pop up a password dialog instead of failing quietly.
/// Credential helpers configured in git itself keep working.
const INHERITED_ENV_TO_DROP: [&str; 9] = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_PREFIX",
    "GIT_ASKPASS",
    "SSH_ASKPASS",
];

fn drain<R: Read + Send + 'static>(reader: Option<R>) -> mpsc::Receiver<Vec<u8>> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(r) = reader {
            let _ = r.take(MAX_OUTPUT_BYTES).read_to_end(&mut buf);
        }
        let _ = tx.send(buf);
    });
    rx
}

/// Windows: a job object holds git and everything it starts, however the
/// processes are related (the MSYS `sh` of Git for Windows starts hooks in a
/// way that `taskkill /T` does not follow).
///
/// The job has no limits and no "kill on close": after a normal exit the
/// handle is just closed and whatever git left running (`maintenance --detach`,
/// a credential helper) keeps running as before. Only `terminate` ends it, and
/// only the timeout calls that.
///
/// git is started normally and assigned to the job right after the spawn.
/// `cmd\git.exe` of Git for Windows is a small wrapper that starts the real
/// git; if it ever did so before the assignment, that child would be outside the
/// job. Children of a process in a job join the job, so the window is only the
/// time between `CreateProcess` and the assignment. Should that race be lost, or
/// the assignment be refused, the timeout still runs `taskkill /T`.
#[cfg(windows)]
mod job {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
        QueryInformationJobObject, TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    };

    pub struct Job(HANDLE);

    // SAFETY: a job handle is just a kernel object handle; it may be used from any thread.
    unsafe impl Send for Job {}

    impl Job {
        pub fn new() -> Option<Job> {
            // SAFETY: no attributes, no name: a plain anonymous job object.
            unsafe { CreateJobObjectW(None, None).ok().map(Job) }
        }

        pub fn assign(&self, child: &Child) -> bool {
            // SAFETY: the process handle is owned by `child`, which outlives the call.
            unsafe { AssignProcessToJobObject(self.0, HANDLE(child.as_raw_handle())).is_ok() }
        }

        pub fn terminate(&self) {
            // SAFETY: valid job handle owned by `self`.
            unsafe {
                let _ = TerminateJobObject(self.0, 1);
            }
        }

        fn active_processes(&self) -> Option<u32> {
            let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
            // SAFETY: `info` is a properly sized buffer for this information class.
            unsafe {
                QueryInformationJobObject(
                    Some(self.0),
                    JobObjectBasicAccountingInformation,
                    &mut info as *mut _ as *mut c_void,
                    std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                    None,
                )
                .ok()?;
            }
            Some(info.ActiveProcesses)
        }

        /// Wait until the processes of a terminated job are really gone.
        pub fn wait_until_empty(&self, limit: Duration) -> bool {
            let until = Instant::now() + limit;
            loop {
                match self.active_processes() {
                    Some(0) => return true,
                    None => return false,
                    Some(_) if Instant::now() >= until => return false,
                    Some(_) => std::thread::sleep(Duration::from_millis(20)),
                }
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            // SAFETY: closing our own handle, once.
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

/// A running git and, on Windows, the job object that holds everything it starts.
struct GitProcess {
    child: std::process::Child,
    #[cfg(windows)]
    job: Option<job::Job>,
}

fn spawn_git(cwd: &Path, args: &[&str]) -> GitResult<GitProcess> {
    let cmd = &mut git_command(cwd, args);
    // Created before the spawn so that nothing but the assignment is left to do
    // once git runs. No job (creation or assignment refused) is not an error:
    // git runs as before and the timeout falls back to `taskkill /T`.
    #[cfg(windows)]
    let job = job::Job::new();
    let child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            GitError::new("git_not_found")
        } else {
            GitError::with("git_spawn_failed", e.to_string())
        }
    })?;
    #[cfg(windows)]
    {
        let job = job.filter(|j| j.assign(&child));
        Ok(GitProcess { child, job })
    }
    #[cfg(not(windows))]
    Ok(GitProcess { child })
}

/// Stop git and everything it started, and return only when they are gone.
///
/// Unix: SIGTERM first, so git removes its own lock files (`index.lock`) in its
/// signal handler; whatever is still alive after `TERM_GRACE` gets SIGKILL.
/// Windows has no such signal: the job object ends everything at once, and the
/// caller removes the lock file itself (see `IndexLockWatch`).
///
/// Returns `false` only when processes of the Windows job are still alive after
/// the wait; the caller must then leave the lock file alone.
fn stop_git(proc: &mut GitProcess) -> bool {
    #[cfg(unix)]
    {
        // `git_command` made the child a process group leader (pgid == pid):
        // signal the whole group, not just git.
        let pgid = proc.child.id() as libc::pid_t;
        // SAFETY: plain syscalls with a pid we own; a negative pid targets the group.
        unsafe {
            libc::kill(-pgid, libc::SIGTERM);
        }
        let until = Instant::now() + TERM_GRACE;
        while Instant::now() < until && !matches!(proc.child.try_wait(), Ok(Some(_))) {
            std::thread::sleep(Duration::from_millis(20));
        }
        // SAFETY: as above; signal 0 only asks whether the group still has members.
        unsafe {
            if libc::kill(-pgid, 0) == 0 {
                libc::kill(-pgid, libc::SIGKILL);
            }
        }
    }
    #[cfg(windows)]
    {
        if let Some(job) = &proc.job {
            job.terminate();
        }
        // Belt and braces for the case without a job object: kill the tree.
        let mut tk = Command::new("taskkill");
        tk.args(["/PID", &proc.child.id().to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        crate::ai::cli::hide_console_std(&mut tk);
        let _ = tk.status();
    }
    let _ = proc.child.kill();
    let _ = proc.child.wait();
    #[cfg(windows)]
    if let Some(job) = &proc.job {
        return job.wait_until_empty(Duration::from_secs(5));
    }
    true
}

/// Remembers whether `index.lock` was there before a command that takes it
/// (add, commit, switch, pull) started, so that after a timeout we remove it
/// only when it is certainly the stopped command's own.
struct IndexLockWatch {
    lock: PathBuf,
    existed_before: bool,
    started: SystemTime,
}

impl IndexLockWatch {
    /// `git_dir` is the directory that holds the index (`--absolute-git-dir`,
    /// which is the per-worktree one in a linked worktree).
    fn new(git_dir: &Path) -> Self {
        let lock = git_dir.join("index.lock");
        // Anything but a clear "not there" counts as "was there".
        let existed_before = !matches!(
            std::fs::symlink_metadata(&lock),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound
        );
        Self { lock, existed_before, started: SystemTime::now() }
    }

    /// Call after the stopped command and its processes are gone. Removes the
    /// lock only if it did not exist before the command started, exists now, and
    /// was last written during the command, not after we began to stop it (then
    /// someone else took it). A lock that was there before is never touched.
    fn release_if_ours(&self, stop_started: SystemTime) -> bool {
        if self.existed_before {
            return false;
        }
        let Ok(modified) = std::fs::metadata(&self.lock).and_then(|m| m.modified()) else {
            return false;
        };
        // File times are coarse: allow a little slack on both sides.
        let before_start = self.started.duration_since(modified).map_or(false, |d| d > Duration::from_secs(2));
        let after_stop = modified.duration_since(stop_started).map_or(false, |d| d > Duration::from_secs(1));
        if before_start || after_stop {
            return false;
        }
        std::fs::remove_file(&self.lock).is_ok()
    }
}

/// Run git and return its output whatever the exit status; only a spawn
/// failure or a timeout is an `Err`.
fn run_git_raw(cwd: &Path, args: &[&str], timeout: Duration) -> GitResult<GitOutput> {
    run_git_raw_watched(cwd, args, timeout, None)
}

/// `run_git_raw` for a command that takes `index.lock`: when it times out, the
/// processes are stopped and a lock that the command left behind is removed.
fn run_git_raw_watched(cwd: &Path, args: &[&str], timeout: Duration, watch: Option<&IndexLockWatch>) -> GitResult<GitOutput> {
    let mut proc = spawn_git(cwd, args)?;
    let out_rx = drain(proc.child.stdout.take());
    let err_rx = drain(proc.child.stderr.take());

    let deadline = Instant::now() + timeout;
    let status = loop {
        match proc.child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(e) => return Err(GitError::with("git_spawn_failed", e.to_string())),
        }
        if Instant::now() >= deadline {
            let stop_started = SystemTime::now();
            let gone = stop_git(&mut proc);
            if let (true, Some(watch)) = (gone, watch) {
                watch.release_if_ours(stop_started);
            }
            return Err(GitError::new("timeout"));
        }
        std::thread::sleep(Duration::from_millis(10));
    };

    let grace = Duration::from_secs(5);
    let stdout = out_rx.recv_timeout(grace).unwrap_or_default();
    let stderr = err_rx.recv_timeout(grace).unwrap_or_default();
    Ok(GitOutput {
        success: status.success(),
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
    })
}

/// Run git and require exit status 0; a failure carries git's own message.
fn run_git(cwd: &Path, args: &[&str], timeout: Duration) -> GitResult<String> {
    require_success(run_git_raw(cwd, args, timeout)?)
}

/// `run_git` for a command that takes `index.lock` (see `run_git_raw_watched`).
fn run_git_watched(cwd: &Path, args: &[&str], timeout: Duration, watch: &IndexLockWatch) -> GitResult<String> {
    require_success(run_git_raw_watched(cwd, args, timeout, Some(watch))?)
}

fn require_success(out: GitOutput) -> GitResult<String> {
    if out.success {
        return Ok(out.stdout);
    }
    let detail = if out.stderr.trim().is_empty() { out.stdout } else { out.stderr };
    Err(GitError::with("git_failed", detail.trim()))
}

// ============== Status parsing ==============

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitChange {
    /// Path relative to the repository root, `/`-separated. Untracked folders end with `/`.
    pub path: String,
    /// Previous path of a staged rename/copy.
    pub orig_path: Option<String>,
    /// One letter: M modified, A added, D deleted, R renamed, C copied, T type change, U unmerged, ? untracked.
    pub code: String,
    /// Absolute path (repository root + `path`), for matching against the editor's files.
    pub abs_path: String,
}

#[derive(Debug, Default, PartialEq)]
struct ParsedStatus {
    head: Option<String>,
    oid: Option<String>,
    upstream: Option<String>,
    ahead: u32,
    behind: u32,
    changes: Vec<GitChange>,
}

fn summarize_code(xy: &str) -> String {
    let mut chars = xy.chars();
    let x = chars.next().unwrap_or('.');
    let y = chars.next().unwrap_or('.');
    if x == 'U' || y == 'U' || (x == 'A' && y == 'A') || (x == 'D' && y == 'D') {
        return "U".to_string();
    }
    let pick = if y != '.' && y != ' ' { y } else { x };
    pick.to_string()
}

/// Parse `git status --porcelain=v2 --branch -z` (see git-status(1)).
fn parse_status_v2(raw: &str, repo_root: &str) -> ParsedStatus {
    let root = repo_root.trim_end_matches(['/', '\\']);
    let abs = |rel: &str| format!("{}/{}", root, rel);
    let mut parsed = ParsedStatus::default();
    let mut records = raw.split('\0').filter(|r| !r.is_empty());

    while let Some(rec) = records.next() {
        if let Some(header) = rec.strip_prefix("# ") {
            if let Some(v) = header.strip_prefix("branch.head ") {
                parsed.head = Some(v.to_string());
            } else if let Some(v) = header.strip_prefix("branch.oid ") {
                parsed.oid = Some(v.to_string());
            } else if let Some(v) = header.strip_prefix("branch.upstream ") {
                parsed.upstream = Some(v.to_string());
            } else if let Some(v) = header.strip_prefix("branch.ab ") {
                let mut it = v.split_whitespace();
                parsed.ahead = it.next().and_then(|s| s.trim_start_matches('+').parse().ok()).unwrap_or(0);
                parsed.behind = it.next().and_then(|s| s.trim_start_matches('-').parse().ok()).unwrap_or(0);
            }
            continue;
        }
        let kind = rec.as_bytes().first().copied().unwrap_or(b' ');
        match kind {
            b'1' => {
                let f: Vec<&str> = rec.splitn(9, ' ').collect();
                if f.len() == 9 {
                    parsed.changes.push(GitChange {
                        path: f[8].to_string(),
                        orig_path: None,
                        code: summarize_code(f[1]),
                        abs_path: abs(f[8]),
                    });
                }
            }
            b'2' => {
                let f: Vec<&str> = rec.splitn(10, ' ').collect();
                // The original path is the next NUL-separated record.
                let orig = records.next().map(str::to_string);
                if f.len() == 10 {
                    parsed.changes.push(GitChange {
                        path: f[9].to_string(),
                        orig_path: orig,
                        code: summarize_code(f[1]),
                        abs_path: abs(f[9]),
                    });
                }
            }
            b'u' => {
                let f: Vec<&str> = rec.splitn(11, ' ').collect();
                if f.len() == 11 {
                    parsed.changes.push(GitChange {
                        path: f[10].to_string(),
                        orig_path: None,
                        code: "U".to_string(),
                        abs_path: abs(f[10]),
                    });
                }
            }
            b'?' => {
                if let Some(p) = rec.strip_prefix("? ") {
                    parsed.changes.push(GitChange {
                        path: p.to_string(),
                        orig_path: None,
                        code: "?".to_string(),
                        abs_path: abs(p),
                    });
                }
            }
            _ => {} // ignored files ("!") and unknown records
        }
    }
    parsed
}

// ============== Context ==============

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitContext {
    repo_root: String,
    current_branch: String,
    branches: Vec<String>,
    tracking_branch: Option<String>,
    /// True when the workspace folder has uncommitted changes.
    dirty: bool,
    ahead: u32,
    behind: u32,
    operation_in_progress: bool,
    /// Changed files inside the workspace folder (capped at `MAX_CHANGES_SENT`).
    changes: Vec<GitChange>,
    changes_truncated: bool,
}

struct RepoInfo {
    repo_root: String,
    git_dir: PathBuf,
}

/// `None` when the folder is not inside a git working tree (exit status, not message text).
fn repo_info(cwd: &Path) -> GitResult<Option<RepoInfo>> {
    let out = run_git_raw(cwd, &["rev-parse", "--show-toplevel", "--absolute-git-dir"], LOCAL_TIMEOUT)?;
    if !out.success {
        return Ok(None);
    }
    let mut lines = out.stdout.lines().map(str::trim).filter(|l| !l.is_empty());
    match (lines.next(), lines.next()) {
        (Some(root), Some(dir)) => Ok(Some(RepoInfo { repo_root: root.to_string(), git_dir: PathBuf::from(dir) })),
        _ => Ok(None),
    }
}

/// A watch on the index lock of the repository that holds `cwd`.
fn index_lock_watch(cwd: &Path) -> GitResult<IndexLockWatch> {
    let info = repo_info(cwd)?.ok_or_else(|| GitError::new("not_a_repo"))?;
    Ok(IndexLockWatch::new(&info.git_dir))
}

fn operation_in_progress(git_dir: &Path) -> bool {
    ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "BISECT_LOG"]
        .iter()
        .any(|marker| git_dir.join(marker).exists())
}

fn local_branches(cwd: &Path) -> GitResult<Vec<String>> {
    // lstrip=2 (not `short`) so a tag with the same name cannot turn "foo" into "heads/foo".
    let out = run_git(cwd, &["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"], LOCAL_TIMEOUT)?;
    Ok(out.lines().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect())
}

/// Status of the workspace folder only (`-- .`), read-only and offline.
fn read_status(cwd: &Path, info: &RepoInfo) -> GitResult<ParsedStatus> {
    let raw = run_git(
        cwd,
        &["--literal-pathspecs", "status", "--porcelain=v2", "--branch", "-z", "--", "."],
        LOCAL_TIMEOUT,
    )?;
    Ok(parse_status_v2(&raw, &info.repo_root))
}

fn build_context(cwd: &Path, info: RepoInfo, status: ParsedStatus) -> GitResult<GitContext> {
    let branches = local_branches(cwd)?;
    let detached = status.head.as_deref() == Some("(detached)");
    let current_branch = if detached {
        status.oid.as_deref().map(|o| o.chars().take(7).collect()).unwrap_or_else(|| "HEAD".to_string())
    } else {
        status.head.clone().unwrap_or_else(|| "HEAD".to_string())
    };
    let dirty = !status.changes.is_empty();
    let changes_truncated = status.changes.len() > MAX_CHANGES_SENT;
    let mut changes = status.changes;
    changes.truncate(MAX_CHANGES_SENT);
    Ok(GitContext {
        operation_in_progress: operation_in_progress(&info.git_dir),
        repo_root: info.repo_root,
        current_branch,
        branches,
        tracking_branch: status.upstream,
        dirty,
        ahead: status.ahead,
        behind: status.behind,
        changes,
        changes_truncated,
    })
}

fn collect_context(cwd: &Path) -> GitResult<Option<GitContext>> {
    let Some(info) = repo_info(cwd)? else { return Ok(None) };
    let status = read_status(cwd, &info)?;
    build_context(cwd, info, status).map(Some)
}

fn require_context(cwd: &Path) -> GitResult<GitContext> {
    collect_context(cwd)?.ok_or_else(|| GitError::new("not_a_repo"))
}

// ============== Validation ==============

/// A branch the user may switch to: it must be one of the repository's local
/// branches (so a file name or an option such as `--force` is never accepted).
fn validate_branch(branch: &str, known: &[String]) -> GitResult<String> {
    let name = branch.trim();
    if name.is_empty() || name.starts_with('-') || name.contains('\0') || !known.iter().any(|b| b == name) {
        return Err(GitError::new("invalid_branch"));
    }
    Ok(name.to_string())
}

/// Files the user selected must be entries of the current status (so only
/// really changed files inside the workspace can be staged). Returns the
/// entries to add and the pathspecs for the commit (renames include the old path).
fn select_changes<'a>(selected: &[String], all: &'a [GitChange]) -> GitResult<Vec<&'a GitChange>> {
    if selected.is_empty() {
        return Err(GitError::new("nothing_selected"));
    }
    let mut chosen: Vec<&GitChange> = Vec::new();
    for rel in selected {
        let change = all.iter().find(|c| &c.path == rel).ok_or_else(|| GitError::with("unknown_file", rel.clone()))?;
        if change.code == "U" {
            return Err(GitError::with("unmerged_file", rel.clone()));
        }
        if !chosen.iter().any(|c| c.path == change.path) {
            chosen.push(change);
        }
    }
    Ok(chosen)
}

/// Pick the remote to publish a new branch to: `origin`, else the first one.
fn pick_remote(remotes: &str) -> Option<String> {
    let names: Vec<&str> = remotes.lines().map(str::trim).filter(|s| !s.is_empty()).collect();
    names.iter().find(|n| **n == "origin").or_else(|| names.first()).map(|s| s.to_string())
}

// ============== Commands ==============

/// Result of an explicit Sync click.
#[derive(Debug, Serialize)]
pub struct GitSyncResult {
    state: GitContext,
    /// up_to_date | pulled | no_upstream | behind_dirty | behind_unsaved | pull_failed
    outcome: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<String>,
}

async fn blocking<T, F>(f: F) -> GitResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> GitResult<T> + Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| GitError::with("internal", e.to_string()))?
}

fn context_impl(path: &str) -> GitResult<Option<GitContext>> {
    collect_context(&resolve_workspace_dir(path)?)
}

fn checkout_impl(path: &str, branch: &str) -> GitResult<GitContext> {
    let cwd = resolve_workspace_dir(path)?;
    let ctx = require_context(&cwd)?;
    if ctx.operation_in_progress {
        return Err(GitError::new("operation_in_progress"));
    }
    let name = validate_branch(branch, &ctx.branches)?;
    let watch = index_lock_watch(&cwd)?;
    run_git_watched(&cwd, &["switch", "--end-of-options", &name], LOCAL_TIMEOUT, &watch)?;
    require_context(&cwd)
}

fn sync_impl(path: &str, allow_pull: bool) -> GitResult<GitSyncResult> {
    let cwd = resolve_workspace_dir(path)?;
    require_context(&cwd)?;
    if run_git(&cwd, &["remote"], LOCAL_TIMEOUT)?.trim().is_empty() {
        return Err(GitError::new("no_remote"));
    }
    run_git(&cwd, &["fetch", "--prune"], NETWORK_TIMEOUT)?;

    let state = require_context(&cwd)?;
    let (outcome, detail) = if state.tracking_branch.is_none() {
        ("no_upstream", None)
    } else if state.behind == 0 {
        ("up_to_date", None)
    } else if state.dirty || state.operation_in_progress {
        ("behind_dirty", None)
    } else if !allow_pull {
        ("behind_unsaved", None)
    } else {
        let watch = index_lock_watch(&cwd)?;
        match run_git_watched(&cwd, &["pull", "--ff-only", "--no-rebase"], NETWORK_TIMEOUT, &watch) {
            Ok(_) => ("pulled", None),
            Err(e) if e.code == "timeout" => return Err(e),
            Err(e) => ("pull_failed", e.detail),
        }
    };
    Ok(GitSyncResult { state: require_context(&cwd)?, outcome, detail })
}

fn commit_impl(path: &str, message: &str, files: &[String]) -> GitResult<GitContext> {
    commit_with_timeout(path, message, files, COMMIT_TIMEOUT)
}

/// `commit_impl` with the time limit of the commit step itself (hooks run in it).
fn commit_with_timeout(path: &str, message: &str, files: &[String], commit_timeout: Duration) -> GitResult<GitContext> {
    let cwd = resolve_workspace_dir(path)?;
    let msg = message.trim();
    if msg.is_empty() {
        return Err(GitError::new("empty_message"));
    }
    let info = repo_info(&cwd)?.ok_or_else(|| GitError::new("not_a_repo"))?;
    if operation_in_progress(&info.git_dir) {
        return Err(GitError::new("operation_in_progress"));
    }
    let status = read_status(&cwd, &info)?;
    let chosen = select_changes(files, &status.changes)?;
    // Status paths are relative to the repository root, so stage and commit from there.
    let cwd = PathBuf::from(&info.repo_root);

    // Without a git identity the commit fails after staging; check up front instead.
    if !run_git_raw(&cwd, &["var", "GIT_COMMITTER_IDENT"], LOCAL_TIMEOUT)?.success {
        return Err(GitError::new("identity_unknown"));
    }

    let mut add_args: Vec<&str> = vec!["--literal-pathspecs", "add", "--"];
    add_args.extend(chosen.iter().map(|c| c.path.as_str()));
    run_git_watched(&cwd, &add_args, LOCAL_TIMEOUT, &IndexLockWatch::new(&info.git_dir))?;

    // A rename also removes the old path from the commit.
    let mut specs: Vec<&str> = Vec::new();
    for c in &chosen {
        specs.push(c.path.as_str());
        if let Some(old) = c.orig_path.as_deref() {
            specs.push(old);
        }
    }

    let mut diff_args: Vec<&str> = vec!["--literal-pathspecs", "diff", "--cached", "--quiet", "--"];
    diff_args.extend(specs.iter().copied());
    if run_git_raw(&cwd, &diff_args, LOCAL_TIMEOUT)?.success {
        return Err(GitError::new("nothing_to_commit"));
    }

    // `--only` commits just these paths, even when other files are already staged.
    let mut commit_args: Vec<&str> = vec!["--literal-pathspecs", "commit", "-m", msg, "--only", "--"];
    commit_args.extend(specs.iter().copied());
    run_git_watched(&cwd, &commit_args, commit_timeout, &IndexLockWatch::new(&info.git_dir))?;
    require_context(&cwd)
}

fn push_impl(path: &str) -> GitResult<GitContext> {
    let cwd = resolve_workspace_dir(path)?;
    let ctx = require_context(&cwd)?;
    if ctx.operation_in_progress {
        return Err(GitError::new("operation_in_progress"));
    }
    let head = run_git(&cwd, &["symbolic-ref", "--short", "-q", "HEAD"], LOCAL_TIMEOUT)
        .map_err(|_| GitError::new("detached_head"))?;
    let branch = head.trim().to_string();
    if branch.is_empty() {
        return Err(GitError::new("detached_head"));
    }
    if ctx.tracking_branch.is_some() {
        run_git(&cwd, &["push"], NETWORK_TIMEOUT)?;
    } else {
        // A new local branch has no upstream yet: publish it and set tracking.
        let remote = pick_remote(&run_git(&cwd, &["remote"], LOCAL_TIMEOUT)?).ok_or_else(|| GitError::new("no_remote"))?;
        run_git(&cwd, &["push", "--set-upstream", &remote, &branch], NETWORK_TIMEOUT)?;
    }
    require_context(&cwd)
}

/// Offline, read-only status of a workspace folder (`None`: not a git repository).
#[tauri::command]
pub async fn git_get_context(path: String) -> GitResult<Option<GitContext>> {
    blocking(move || context_impl(&path)).await
}

#[tauri::command]
pub async fn git_checkout_branch(path: String, branch: String) -> GitResult<GitContext> {
    blocking(move || checkout_impl(&path, &branch)).await
}

/// `fetch --prune`, then `pull --ff-only` when that is safe. Only ever called
/// from the Sync button. `allow_pull` is false while the editor has unsaved files.
#[tauri::command]
pub async fn git_sync(path: String, allow_pull: bool) -> GitResult<GitSyncResult> {
    blocking(move || sync_impl(&path, allow_pull)).await
}

/// Commit exactly the files the user selected (nothing else), without pushing.
#[tauri::command]
pub async fn git_commit(path: String, message: String, files: Vec<String>) -> GitResult<GitContext> {
    blocking(move || commit_impl(&path, &message, &files)).await
}

/// Push the current branch. Only ever called from the Push button.
#[tauri::command]
pub async fn git_push(path: String) -> GitResult<GitContext> {
    blocking(move || push_impl(&path)).await
}

// ============== Tests ==============

#[cfg(test)]
mod tests {
    use super::*;

    fn n(parts: &[&str]) -> String {
        parts.join("\0") + "\0"
    }

    #[test]
    fn parses_branch_headers_and_ahead_behind() {
        let raw = n(&[
            "# branch.oid 1234567890abcdef",
            "# branch.head feature/x",
            "# branch.upstream origin/feature/x",
            "# branch.ab +2 -3",
        ]);
        let p = parse_status_v2(&raw, "C:/repo");
        assert_eq!(p.head.as_deref(), Some("feature/x"));
        assert_eq!(p.upstream.as_deref(), Some("origin/feature/x"));
        assert_eq!((p.ahead, p.behind), (2, 3));
        assert!(p.changes.is_empty());
    }

    #[test]
    fn upstream_that_was_deleted_has_no_ahead_behind() {
        let raw = n(&["# branch.head main", "# branch.upstream origin/main"]);
        let p = parse_status_v2(&raw, "/r");
        assert_eq!(p.upstream.as_deref(), Some("origin/main"));
        assert_eq!((p.ahead, p.behind), (0, 0));
    }

    #[test]
    fn parses_changed_renamed_untracked_and_unmerged_entries() {
        let raw = n(&[
            "# branch.head main",
            "1 .M N... 100644 100644 100644 aaa bbb docs/a b.md",
            "1 D. N... 100644 000000 000000 aaa 000 gone.md",
            "2 R. N... 100644 100644 100644 aaa bbb R100 new name.md",
            "old name.md",
            "u UU N... 100644 100644 100644 100644 a b c conflict.md",
            "? docs/new/",
            "! ignored.log",
        ]);
        let p = parse_status_v2(&raw, "/r/");
        let paths: Vec<(&str, &str)> = p.changes.iter().map(|c| (c.path.as_str(), c.code.as_str())).collect();
        assert_eq!(
            paths,
            vec![("docs/a b.md", "M"), ("gone.md", "D"), ("new name.md", "R"), ("conflict.md", "U"), ("docs/new/", "?")]
        );
        assert_eq!(p.changes[2].orig_path.as_deref(), Some("old name.md"));
        assert_eq!(p.changes[0].abs_path, "/r/docs/a b.md");
    }

    #[test]
    fn path_with_spaces_and_unicode_survives() {
        let raw = n(&["1 .M N... 100644 100644 100644 a b zażółć gęślą.md"]);
        assert_eq!(parse_status_v2(&raw, "/r").changes[0].path, "zażółć gęślą.md");
    }

    #[test]
    fn rejects_branch_names_that_are_options_files_or_unknown() {
        let known = vec!["main".to_string(), "dev".to_string()];
        assert_eq!(validate_branch(" dev ", &known).unwrap(), "dev");
        for bad in ["", "  ", "--force", "-f", "README.md", "heads/dev", "main\0", "origin/main", "dev --"] {
            assert_eq!(validate_branch(bad, &known).unwrap_err().code, "invalid_branch", "{bad:?}");
        }
        // Even a known branch that looks like an option is refused.
        let tricky = vec!["-x".to_string()];
        assert!(validate_branch("-x", &tricky).is_err());
    }

    fn change(path: &str, code: &str, orig: Option<&str>) -> GitChange {
        GitChange { path: path.into(), orig_path: orig.map(Into::into), code: code.into(), abs_path: format!("/r/{path}") }
    }

    #[test]
    fn selection_must_be_real_changed_files() {
        let all = vec![change("a.md", "M", None), change("b.md", "?", None), change("c.md", "U", None)];
        let ok = select_changes(&["a.md".to_string(), "a.md".to_string()], &all).unwrap();
        assert_eq!(ok.len(), 1);
        assert_eq!(select_changes(&[], &all).unwrap_err().code, "nothing_selected");
        for bad in ["../outside.md", "/etc/passwd", ":(top)a.md", "*.md", "not-changed.md", "a.md/"] {
            assert_eq!(select_changes(&[bad.to_string()], &all).unwrap_err().code, "unknown_file", "{bad}");
        }
        assert_eq!(select_changes(&["c.md".to_string()], &all).unwrap_err().code, "unmerged_file");
    }

    #[test]
    fn picks_origin_then_first_remote() {
        assert_eq!(pick_remote("upstream\norigin\n").as_deref(), Some("origin"));
        assert_eq!(pick_remote("fork\nbackup\n").as_deref(), Some("fork"));
        assert_eq!(pick_remote("\n"), None);
    }

    #[test]
    fn only_registered_workspace_roots_are_allowed() {
        let roots = vec![PathBuf::from("/work/notes")];
        assert!(is_within_roots(Path::new("/work/notes"), &roots));
        assert!(is_within_roots(Path::new("/work/notes/docs"), &roots));
        assert!(!is_within_roots(Path::new("/work/notes-other"), &roots));
        assert!(!is_within_roots(Path::new("/work"), &roots));
        assert!(!is_within_roots(Path::new("/etc"), &[]));
    }

    #[test]
    fn unregistered_folder_is_refused_before_git_runs() {
        let dir = std::env::temp_dir();
        let err = resolve_workspace_dir(dir.to_str().unwrap()).unwrap_err();
        assert_eq!(err.code, "path_outside_workspace");
        assert_eq!(resolve_workspace_dir("Z:/definitely/not/here").unwrap_err().code, "invalid_path");
    }

    #[test]
    fn error_serializes_as_code_and_optional_detail() {
        assert_eq!(serde_json::to_string(&GitError::new("timeout")).unwrap(), r#"{"code":"timeout"}"#);
        assert_eq!(
            serde_json::to_string(&GitError::with("git_failed", "boom")).unwrap(),
            r#"{"code":"git_failed","detail":"boom"}"#
        );
    }

    #[test]
    fn summarize_prefers_worktree_state() {
        assert_eq!(summarize_code(".M"), "M");
        assert_eq!(summarize_code("A."), "A");
        assert_eq!(summarize_code("AM"), "M");
        assert_eq!(summarize_code("UU"), "U");
        assert_eq!(summarize_code("DD"), "U");
    }
}

/// End-to-end tests against the real `git` binary. They create throwaway
/// repositories (plus a local bare "remote") under `MERMARK_GIT_TEST_DIR` and
/// are skipped when it is not set, so a plain `cargo test` never touches disk
/// outside the build directory.
#[cfg(test)]
mod real_git_tests {
    use super::*;
    use std::fs;
    use std::process::Command;

    fn base() -> Option<PathBuf> {
        std::env::var_os("MERMARK_GIT_TEST_DIR").map(PathBuf::from)
    }

    fn sh(cwd: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .current_dir(cwd)
            .args(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always"])
            .args(args)
            .output()
            .expect("git runs");
        assert!(out.status.success(), "git {:?} failed: {}", args, String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).to_string()
    }

    struct Fixture {
        work: PathBuf,
        remote: PathBuf,
        work_str: String,
    }

    /// `work` has one commit on `main`, tracking `remote` (a bare repo).
    fn fixture(name: &str) -> Option<Fixture> {
        let root = base()?.join(name);
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let remote = root.join("remote.git");
        let work = root.join("work");
        fs::create_dir_all(&work).unwrap();
        sh(&root, &["init", "--bare", "-b", "main", "remote.git"]);
        sh(&work, &["init", "-b", "main"]);
        sh(&work, &["config", "user.name", "Test"]);
        sh(&work, &["config", "user.email", "test@example.invalid"]);
        sh(&work, &["config", "core.autocrlf", "false"]);
        fs::write(work.join("a.md"), "a\n").unwrap();
        fs::write(work.join("b.md"), "b\n").unwrap();
        sh(&work, &["add", "."]);
        sh(&work, &["commit", "-m", "init"]);
        sh(&work, &["remote", "add", "origin", remote.to_str().unwrap()]);
        sh(&work, &["push", "-u", "origin", "main"]);
        let canon = fs::canonicalize(&work).unwrap();
        register_workspace_root(&canon);
        let work_str = work.to_string_lossy().to_string();
        Some(Fixture { work, remote, work_str })
    }

    fn last_subject(dir: &Path) -> String {
        sh(dir, &["log", "-1", "--format=%s"]).trim().to_string()
    }

    fn committed_files(dir: &Path) -> Vec<String> {
        sh(dir, &["show", "--no-renames", "--name-only", "--format=", "HEAD"]).lines().map(|s| s.to_string()).collect()
    }

    #[test]
    fn context_lists_modified_untracked_and_deleted_files_offline() {
        let Some(f) = fixture("ctx") else { return };
        fs::write(f.work.join("a.md"), "changed\n").unwrap();
        fs::write(f.work.join("new file.md"), "x\n").unwrap();
        fs::remove_file(f.work.join("b.md")).unwrap();
        let ctx = context_impl(&f.work_str).unwrap().unwrap();
        assert_eq!(ctx.current_branch.as_str(), "main");
        assert_eq!(ctx.tracking_branch.as_deref(), Some("origin/main"));
        assert!(ctx.dirty);
        let codes: Vec<(String, String)> = ctx.changes.iter().map(|c| (c.path.clone(), c.code.to_string())).collect();
        assert!(codes.contains(&("a.md".into(), "M".into())), "{codes:?}");
        assert!(codes.contains(&("b.md".into(), "D".into())), "{codes:?}");
        assert!(codes.contains(&("new file.md".into(), "?".into())), "{codes:?}");
    }

    #[test]
    fn non_repo_folder_is_reported_as_none() {
        let Some(base) = base() else { return };
        let dir = base.join("plain");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        register_workspace_root(&fs::canonicalize(&dir).unwrap());
        assert!(context_impl(&dir.to_string_lossy()).unwrap().is_none());
    }

    #[test]
    fn commit_only_takes_the_selected_files_even_if_others_are_staged() {
        let Some(f) = fixture("commit-only") else { return };
        fs::write(f.work.join("a.md"), "changed a\n").unwrap();
        fs::write(f.work.join("b.md"), "changed b\n").unwrap();
        fs::write(f.work.join("untracked.md"), "u\n").unwrap();
        // b.md is staged by the user (e.g. from another tool) but not selected.
        sh(&f.work, &["add", "b.md"]);
        let ctx = commit_impl(&f.work_str, "docs: update a", &["a.md".to_string()]).unwrap();
        assert_eq!(last_subject(&f.work), "docs: update a");
        assert_eq!(committed_files(&f.work), vec!["a.md".to_string()]);
        // b.md stays staged-and-uncommitted, untracked.md stays untracked.
        let left: Vec<&str> = ctx.changes.iter().map(|c| c.path.as_str()).collect();
        assert!(left.contains(&"b.md") && left.contains(&"untracked.md") && !left.contains(&"a.md"), "{left:?}");
        // nothing was pushed
        assert_eq!(ctx.ahead, 1);
        assert_eq!(sh(&f.remote, &["log", "-1", "--format=%s"]).trim(), "init");
    }

    #[test]
    fn commit_can_take_an_untracked_file_a_deleted_file_and_a_staged_rename() {
        let Some(f) = fixture("commit-kinds") else { return };
        fs::write(f.work.join("new.md"), "n\n").unwrap();
        fs::remove_file(f.work.join("a.md")).unwrap();
        sh(&f.work, &["mv", "b.md", "renamed.md"]);
        let ctx = context_impl(&f.work_str).unwrap().unwrap();
        let renamed = ctx.changes.iter().find(|c| c.path == "renamed.md").unwrap();
        assert_eq!(renamed.orig_path.as_deref(), Some("b.md"));
        let files = vec!["new.md".to_string(), "a.md".to_string(), "renamed.md".to_string()];
        let after = commit_impl(&f.work_str, "chore: mixed", &files).unwrap();
        assert!(after.changes.is_empty(), "{:?}", after.changes.iter().map(|c| &c.path).collect::<Vec<_>>());
        let mut got = committed_files(&f.work);
        got.sort();
        assert_eq!(got, vec!["a.md", "b.md", "new.md", "renamed.md"]);
    }

    #[test]
    fn commit_refuses_files_that_are_not_changed_and_empty_messages() {
        let Some(f) = fixture("commit-refuse") else { return };
        fs::write(f.work.join("a.md"), "changed\n").unwrap();
        assert_eq!(commit_impl(&f.work_str, "  ", &["a.md".to_string()]).unwrap_err().code, "empty_message");
        assert_eq!(commit_impl(&f.work_str, "m", &[]).unwrap_err().code, "nothing_selected");
        assert_eq!(commit_impl(&f.work_str, "m", &["b.md".to_string()]).unwrap_err().code, "unknown_file");
        assert_eq!(commit_impl(&f.work_str, "m", &["../x".to_string()]).unwrap_err().code, "unknown_file");
        assert_eq!(last_subject(&f.work), "init");
    }

    #[test]
    fn glob_characters_in_file_names_are_literal() {
        let Some(f) = fixture("literal") else { return };
        fs::write(f.work.join("[x].md"), "1\n").unwrap();
        fs::write(f.work.join("x.md"), "2\n").unwrap();
        commit_impl(&f.work_str, "only the bracket file", &["[x].md".to_string()]).unwrap();
        assert_eq!(committed_files(&f.work), vec!["[x].md".to_string()]);
        let left = context_impl(&f.work_str).unwrap().unwrap();
        assert_eq!(left.changes.len(), 1);
        assert_eq!(left.changes[0].path, "x.md");
    }

    #[test]
    fn workspace_in_a_subfolder_only_sees_and_commits_its_own_files() {
        let Some(f) = fixture("subfolder") else { return };
        fs::create_dir_all(f.work.join("docs")).unwrap();
        fs::write(f.work.join("docs").join("d.md"), "d\n").unwrap();
        fs::write(f.work.join("outside.md"), "o\n").unwrap();
        let docs = f.work.join("docs");
        register_workspace_root(&fs::canonicalize(&docs).unwrap());
        let docs_str = docs.to_string_lossy().to_string();
        let ctx = context_impl(&docs_str).unwrap().unwrap();
        let seen: Vec<&str> = ctx.changes.iter().map(|c| c.path.as_str()).collect();
        // an untracked folder is reported as one entry
        assert_eq!(seen, vec!["docs/"]);
        // a file outside the workspace folder cannot be smuggled into the commit
        assert_eq!(commit_impl(&docs_str, "m", &["outside.md".to_string()]).unwrap_err().code, "unknown_file");
        commit_impl(&docs_str, "docs", &["docs/".to_string()]).unwrap();
        assert_eq!(committed_files(&f.work), vec!["docs/d.md".to_string()]);
    }

    #[test]
    fn push_with_upstream_publishes_and_without_upstream_sets_it() {
        let Some(f) = fixture("push") else { return };
        fs::write(f.work.join("a.md"), "changed\n").unwrap();
        commit_impl(&f.work_str, "second", &["a.md".to_string()]).unwrap();
        let ctx = push_impl(&f.work_str).unwrap();
        assert_eq!(ctx.ahead, 0);
        assert_eq!(sh(&f.remote, &["log", "-1", "--format=%s", "main"]).trim(), "second");

        sh(&f.work, &["switch", "-c", "feature/new"]);
        let ctx = context_impl(&f.work_str).unwrap().unwrap();
        assert!(ctx.tracking_branch.is_none());
        let ctx = push_impl(&f.work_str).unwrap();
        assert_eq!(ctx.tracking_branch.as_deref(), Some("origin/feature/new"));
    }

    #[test]
    fn push_on_detached_head_is_refused() {
        let Some(f) = fixture("detached") else { return };
        sh(&f.work, &["checkout", "--detach"]);
        assert_eq!(push_impl(&f.work_str).unwrap_err().code, "detached_head");
    }

    #[test]
    fn checkout_switches_known_branches_and_refuses_everything_else() {
        let Some(f) = fixture("checkout") else { return };
        sh(&f.work, &["branch", "other"]);
        let ctx = checkout_impl(&f.work_str, "other").unwrap();
        assert_eq!(ctx.current_branch.as_str(), "other");
        for bad in ["--orphan", "-f", "nope", "a.md", "", "other; rm -rf /"] {
            assert_eq!(checkout_impl(&f.work_str, bad).unwrap_err().code, "invalid_branch", "{bad}");
        }
        assert_eq!(context_impl(&f.work_str).unwrap().unwrap().current_branch.as_str(), "other");
    }

    #[test]
    fn sync_fetches_and_fast_forwards_only_a_clean_tree() {
        let Some(f) = fixture("sync") else { return };
        // a second clone pushes a new commit
        let other = f.work.parent().unwrap().join("other");
        sh(f.work.parent().unwrap(), &["clone", f.remote.to_str().unwrap(), "other"]);
        fs::write(other.join("a.md"), "from other\n").unwrap();
        sh(&other, &["commit", "-am", "remote change"]);
        sh(&other, &["push"]);

        // dirty tree: fetch happens, no pull
        fs::write(f.work.join("b.md"), "dirty\n").unwrap();
        let r = sync_impl(&f.work_str, true).unwrap();
        assert_eq!(r.outcome, "behind_dirty");
        assert_eq!(r.state.behind, 1);
        assert_eq!(last_subject(&f.work), "init");

        // clean but unsaved editor files: no pull
        sh(&f.work, &["checkout", "--", "b.md"]);
        let r = sync_impl(&f.work_str, false).unwrap();
        assert_eq!(r.outcome, "behind_unsaved");
        assert_eq!(last_subject(&f.work), "init");

        // clean: fast-forward
        let r = sync_impl(&f.work_str, true).unwrap();
        assert_eq!(r.outcome, "pulled");
        assert_eq!(last_subject(&f.work), "remote change");
        assert_eq!(sync_impl(&f.work_str, true).unwrap().outcome, "up_to_date");
    }

    #[test]
    fn sync_does_not_merge_diverged_history() {
        let Some(f) = fixture("diverged") else { return };
        let other = f.work.parent().unwrap().join("other");
        sh(f.work.parent().unwrap(), &["clone", f.remote.to_str().unwrap(), "other"]);
        fs::write(other.join("a.md"), "remote\n").unwrap();
        sh(&other, &["commit", "-am", "remote change"]);
        sh(&other, &["push"]);
        fs::write(f.work.join("b.md"), "local\n").unwrap();
        sh(&f.work, &["commit", "-am", "local change"]);
        let r = sync_impl(&f.work_str, true).unwrap();
        assert_eq!(r.outcome, "pull_failed");
        assert_eq!(last_subject(&f.work), "local change");
        assert!(context_impl(&f.work_str).unwrap().unwrap().changes.is_empty());
    }

    #[test]
    fn sync_without_a_remote_or_upstream_says_so() {
        let Some(base) = base() else { return };
        let dir = base.join("norem");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        sh(&dir, &["init", "-b", "main"]);
        fs::write(dir.join("a.md"), "a\n").unwrap();
        sh(&dir, &["add", "."]);
        sh(&dir, &["commit", "-m", "init"]);
        register_workspace_root(&fs::canonicalize(&dir).unwrap());
        assert_eq!(sync_impl(&dir.to_string_lossy(), true).unwrap_err().code, "no_remote");

        let Some(f) = fixture("noup") else { return };
        sh(&f.work, &["switch", "-c", "local-only"]);
        assert_eq!(sync_impl(&f.work_str, true).unwrap().outcome, "no_upstream");
    }

    #[test]
    fn commit_without_a_git_identity_is_reported_before_anything_is_staged() {
        let Some(f) = fixture("noident") else { return };
        fs::write(f.work.join("a.md"), "x\n").unwrap();
        sh(&f.work, &["config", "--unset", "user.name"]);
        sh(&f.work, &["config", "--unset", "user.email"]);
        // isolate from the machine's own global identity (other tests use repo-local config)
        std::env::set_var("GIT_CONFIG_GLOBAL", f.work.parent().unwrap().join("empty.gitconfig"));
        std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");
        let r = commit_impl(&f.work_str, "m", &["a.md".to_string()]);
        std::env::remove_var("GIT_CONFIG_GLOBAL");
        std::env::remove_var("GIT_CONFIG_NOSYSTEM");
        assert_eq!(r.unwrap_err().code, "identity_unknown");
        assert!(sh(&f.work, &["diff", "--cached", "--name-only"]).trim().is_empty());
    }

    #[test]
    fn rebase_or_merge_in_progress_blocks_commit_and_checkout() {
        let Some(f) = fixture("inprogress") else { return };
        let git_dir = f.work.join(".git");
        fs::write(git_dir.join("MERGE_HEAD"), "0000000000000000000000000000000000000000\n").unwrap();
        fs::write(f.work.join("a.md"), "x\n").unwrap();
        assert_eq!(commit_impl(&f.work_str, "m", &["a.md".to_string()]).unwrap_err().code, "operation_in_progress");
        assert_eq!(checkout_impl(&f.work_str, "main").unwrap_err().code, "operation_in_progress");
        assert!(context_impl(&f.work_str).unwrap().unwrap().operation_in_progress);
    }

    #[test]
    fn status_never_takes_the_index_lock() {
        let Some(f) = fixture("nolock") else { return };
        // a stale-looking index.lock must not make the read-only status fail or be created
        fs::write(f.work.join("a.md"), "x\n").unwrap();
        let lock = f.work.join(".git").join("index.lock");
        fs::write(&lock, "").unwrap();
        assert!(context_impl(&f.work_str).is_ok());
        assert!(lock.exists());
    }

    #[test]
    fn a_hanging_git_command_is_killed_at_the_deadline() {
        let Some(f) = fixture("timeout") else { return };
        // `git -c alias.slow=!sleep 30 slow` would be an alias; use a hook-free way: a pager-less
        // `git credential-cache`-style hang is not portable, so use an alias with the shell.
        let cwd = fs::canonicalize(&f.work).unwrap();
        let started = std::time::Instant::now();
        let r = run_git_raw(&cwd, &["-c", "alias.slow=!sleep 30", "slow"], Duration::from_millis(700));
        let elapsed = started.elapsed();
        match r {
            Err(e) => assert_eq!(e.code, "timeout"),
            Ok(o) => panic!("expected timeout, got success={}", o.success),
        }
        assert!(elapsed < Duration::from_secs(10), "{elapsed:?}");
    }

    /// The timeout must stop what git started too (ssh, hooks, helpers), not only git.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_timeout_kills_the_processes_git_started() {
        let Some(f) = fixture("timeout-tree") else { return };
        let cwd = fs::canonicalize(&f.work).unwrap();
        let pid_file = f.work.parent().unwrap().join("grandchild.pid");
        // git -> sh (alias) -> sleep: write the pid of the long-running grandchild, then wait.
        let alias = format!("alias.slow=!echo $$ > '{}'; exec sleep 30", pid_file.display());
        let r = run_git_raw(&cwd, &["-c", &alias, "slow"], Duration::from_millis(1500));
        assert_eq!(r.err().map(|e| e.code), Some("timeout"));

        let pid: u32 = fs::read_to_string(&pid_file).expect("the alias ran").trim().parse().unwrap();
        // Dead = no /proc entry, or a zombie that only waits to be reaped.
        let alive = |pid: u32| {
            fs::read_to_string(format!("/proc/{pid}/stat"))
                .map(|s| !s.rsplit(')').next().unwrap_or("").trim_start().starts_with('Z'))
                .unwrap_or(false)
        };
        for _ in 0..50 {
            if !alive(pid) {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(!alive(pid), "the grandchild process {pid} survived the timeout");
    }

    fn install_slow_pre_commit_hook(work: &Path, seconds: &str) {
        install_pre_commit_hook(work, &format!("sleep {seconds}"));
    }

    fn install_pre_commit_hook(work: &Path, body: &str) {
        let hook = work.join(".git").join("hooks").join("pre-commit");
        fs::create_dir_all(hook.parent().unwrap()).unwrap();
        fs::write(&hook, format!("#!/bin/sh\n{body}\n")).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    /// A commit that hits the time limit inside a slow hook must not leave
    /// `index.lock` behind: the next commit (also one from a terminal) has to work.
    #[test]
    fn a_commit_that_times_out_in_a_slow_hook_leaves_the_repository_usable() {
        let Some(f) = fixture("hook-timeout") else { return };
        install_slow_pre_commit_hook(&f.work, "40");
        fs::write(f.work.join("a.md"), "changed\n").unwrap();
        let r = commit_with_timeout(&f.work_str, "slow", &["a.md".to_string()], Duration::from_secs(3));
        assert_eq!(r.unwrap_err().code, "timeout");
        let lock = f.work.join(".git").join("index.lock");
        assert!(!lock.exists(), "index.lock was left behind by the stopped commit");

        fs::remove_file(f.work.join(".git").join("hooks").join("pre-commit")).unwrap();
        commit_impl(&f.work_str, "second", &["a.md".to_string()]).unwrap();
        assert_eq!(last_subject(&f.work), "second");
    }

    /// Unix: a hook that ignores SIGTERM (`trap '' TERM`, inherited by its
    /// `sleep`) survives the polite stop; after the grace period the group must
    /// get SIGKILL, so nothing is left running and the lock is gone.
    #[cfg(unix)]
    #[test]
    fn a_hook_that_ignores_sigterm_is_killed_after_the_grace_period() {
        fn alive(pid: &str) -> bool {
            let out = Command::new("ps").args(["-o", "stat=", "-p", pid]).output().unwrap();
            let stat = String::from_utf8_lossy(&out.stdout);
            let stat = stat.trim();
            !stat.is_empty() && !stat.starts_with('Z')
        }
        let Some(f) = fixture("hook-ignores-term") else { return };
        let pids = f.work.join("hook-pids.txt");
        install_pre_commit_hook(
            &f.work,
            &format!("trap '' TERM\necho $$ > '{p}'\nsleep 40 &\necho $! >> '{p}'\nwait", p = pids.display()),
        );
        fs::write(f.work.join("a.md"), "changed\n").unwrap();
        let started = Instant::now();
        let r = commit_with_timeout(&f.work_str, "slow", &["a.md".to_string()], Duration::from_secs(3));
        assert_eq!(r.unwrap_err().code, "timeout");
        assert!(started.elapsed() < Duration::from_secs(15), "the stop took too long: {:?}", started.elapsed());
        assert!(!f.work.join(".git").join("index.lock").exists(), "index.lock was left behind");
        let written = fs::read_to_string(&pids).expect("the hook did not run");
        let ids: Vec<&str> = written.split_whitespace().collect();
        assert_eq!(ids.len(), 2, "hook pids: {written:?}");
        for id in &ids {
            assert!(!alive(id), "process {id} of the hook survived the stop");
        }

        fs::remove_file(f.work.join(".git").join("hooks").join("pre-commit")).unwrap();
        commit_impl(&f.work_str, "second", &["a.md".to_string()]).unwrap();
        assert_eq!(last_subject(&f.work), "second");
    }

    #[cfg(windows)]
    fn sleep_processes_with(needle: &str) -> usize {
        let script = format!(
            "(Get-CimInstance Win32_Process -Filter \"Name='sleep.exe'\" | Where-Object {{ $_.CommandLine -like '*{needle}*' }} | Measure-Object).Count"
        );
        let out = Command::new("powershell").args(["-NoProfile", "-NonInteractive", "-Command", &script]).output().unwrap();
        String::from_utf8_lossy(&out.stdout).trim().parse().unwrap_or(0)
    }

    /// A sleep duration no other run of the tests (or anything else) uses, so
    /// back-to-back runs do not count each other's leftover `sleep.exe`.
    #[cfg(windows)]
    fn unique_sleep_seconds(base: u32) -> String {
        let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().subsec_nanos();
        format!("{base}.{:06}", (n / 1000) % 1_000_000)
    }

    #[cfg(windows)]
    fn kill_sleep_processes_with(needle: &str) {
        let script = format!(
            "Get-CimInstance Win32_Process -Filter \"Name='sleep.exe'\" | Where-Object {{ $_.CommandLine -like '*{needle}*' }} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force }}"
        );
        let _ = Command::new("powershell").args(["-NoProfile", "-NonInteractive", "-Command", &script]).output();
    }

    /// Windows: `sh` of Git for Windows starts `sleep` through MSYS, so the
    /// grandchild is not in the process tree that `taskkill /T` walks.
    #[cfg(windows)]
    #[test]
    fn a_timeout_leaves_no_msys_grandchild_running_on_windows() {
        let Some(f) = fixture("timeout-msys") else { return };
        let cwd = fs::canonicalize(&f.work).unwrap();
        let needle = unique_sleep_seconds(47);
        let watched = needle.clone();
        // Looks every ~250 ms until it sees the sleep or git has been stopped, so
        // a slow machine (the query itself takes long under load) cannot make it
        // look too late.
        let finished = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_looking = finished.clone();
        let seen = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(500));
            loop {
                let n = sleep_processes_with(&watched);
                if n >= 1 {
                    return n;
                }
                if stop_looking.load(std::sync::atomic::Ordering::SeqCst) {
                    return 0;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
        });
        let alias = format!("alias.slow=!sleep {needle}; true");
        let r = run_git_raw(&cwd, &["-c", &alias, "slow"], Duration::from_secs(3));
        finished.store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(r.err().map(|e| e.code), Some("timeout"));
        assert!(seen.join().unwrap() >= 1, "the test did not start its sleep process");
        let mut left = sleep_processes_with(&needle);
        for _ in 0..40 {
            if left == 0 {
                break;
            }
            std::thread::sleep(Duration::from_millis(250));
            left = sleep_processes_with(&needle);
        }
        kill_sleep_processes_with(&needle);
        assert_eq!(left, 0, "{left} sleep process(es) started by git survived the timeout");
    }

    /// A lock that was already there when the command started belongs to someone
    /// else (an IDE, a terminal): a timeout must never remove it.
    #[test]
    fn an_index_lock_that_existed_before_is_never_removed() {
        let Some(f) = fixture("lock-before") else { return };
        let cwd = fs::canonicalize(&f.work).unwrap();
        let git_dir = cwd.join(".git");
        let lock = git_dir.join("index.lock");
        fs::write(&lock, "").unwrap();
        let watch = IndexLockWatch::new(&git_dir);
        let r = run_git_raw_watched(&cwd, &["-c", "alias.slow=!sleep 30", "slow"], Duration::from_millis(700), Some(&watch));
        assert_eq!(r.err().map(|e| e.code), Some("timeout"));
        assert!(lock.exists(), "a lock that existed before the command was removed");
        assert!(!watch.release_if_ours(SystemTime::now()));
        assert!(lock.exists());
    }

    #[test]
    fn a_lock_created_during_the_command_is_removed_but_not_one_taken_after_the_stop() {
        let Some(f) = fixture("lock-during") else { return };
        let git_dir = fs::canonicalize(&f.work).unwrap().join(".git");
        let lock = git_dir.join("index.lock");

        let watch = IndexLockWatch::new(&git_dir);
        fs::write(&lock, "").unwrap();
        assert!(watch.release_if_ours(SystemTime::now()));
        assert!(!lock.exists());
        assert!(!watch.release_if_ours(SystemTime::now()), "nothing to remove");

        // Written long after the stop began: another process took it, so it stays.
        let watch = IndexLockWatch::new(&git_dir);
        fs::write(&lock, "").unwrap();
        let stop_long_ago = SystemTime::now() - Duration::from_secs(3600);
        assert!(!watch.release_if_ours(stop_long_ago));
        assert!(lock.exists());
    }

    /// Windows: after a normal exit the job object is closed, but what git left
    /// running (maintenance --detach, a credential helper) must keep running.
    #[cfg(windows)]
    #[test]
    fn a_normal_exit_does_not_kill_what_git_left_running_on_windows() {
        let Some(f) = fixture("normal-exit") else { return };
        let cwd = fs::canonicalize(&f.work).unwrap();
        let needle = unique_sleep_seconds(23);
        let alias = format!("alias.bg=!sleep {needle} >/dev/null 2>&1 & echo started");
        let out = run_git_raw(&cwd, &["-c", &alias, "bg"], Duration::from_secs(20)).unwrap();
        assert!(out.success, "{}", out.stderr);
        std::thread::sleep(Duration::from_millis(1500));
        let alive = sleep_processes_with(&needle);
        kill_sleep_processes_with(&needle);
        assert_eq!(alive, 1, "the background process must outlive the normal exit");
    }

    #[test]
    fn git_does_not_inherit_variables_that_redirect_it() {
        let cmd = git_command(Path::new("."), &["status"]);
        let envs: Vec<_> = cmd.get_envs().collect();
        for var in INHERITED_ENV_TO_DROP {
            assert!(
                envs.iter().any(|(k, v)| *k == std::ffi::OsStr::new(var) && v.is_none()),
                "{var} must be removed from the child environment"
            );
        }
        // The hardening variables stay.
        assert!(envs.iter().any(|(k, v)| *k == std::ffi::OsStr::new("GIT_TERMINAL_PROMPT") && v.is_some()));
    }
}

use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};
use std::collections::{HashMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::{Manager, Emitter, WebviewUrl, WebviewWindowBuilder, RunEvent, WindowEvent};
use tauri_plugin_fs::FsExt;
use serde::{Deserialize, Serialize};
use font_kit::source::SystemSource;

mod ai;
mod flatpak;
mod portable;
#[cfg(target_os = "macos")]
mod macos_context_menu;
#[cfg(any(windows, target_os = "linux"))]
mod selection_menu;

// Store the file path to be opened (from CLI args or file association)
pub struct OpenFileState(pub Mutex<Option<String>>);

// Global registry of open files: file_path -> window_label
pub struct OpenFilesRegistry(pub Mutex<HashMap<String, String>>);

// Counter for unique window IDs
static WINDOW_COUNTER: AtomicU32 = AtomicU32::new(1);

fn is_supported_markdown_path(path: &str) -> bool {
    Path::new(path)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown"))
        .unwrap_or(false)
}

// Payload for transferring tabs between windows
#[derive(Clone, Serialize, Deserialize)]
pub struct TabTransferPayload {
    pub file_path: String,
    pub source_window: String,
    pub target_window: String,
}

#[tauri::command]
fn get_open_file_path(state: tauri::State<'_, OpenFileState>) -> Option<String> {
    let mut path = state.0.lock().unwrap();
    path.take()
}

// Register a file as open in a specific window
#[tauri::command]
fn register_open_file(
    registry: tauri::State<'_, OpenFilesRegistry>,
    file_path: String,
    window_label: String,
) {
    let mut files = registry.0.lock().unwrap();
    files.insert(file_path, window_label);
}

// Unregister a file when it's closed
#[tauri::command]
fn unregister_open_file(
    registry: tauri::State<'_, OpenFilesRegistry>,
    file_path: String,
) {
    let mut files = registry.0.lock().unwrap();
    files.remove(&file_path);
}

// Unregister all files for a specific window (when window closes)
#[tauri::command]
fn unregister_window_files(
    registry: tauri::State<'_, OpenFilesRegistry>,
    window_label: String,
) {
    let mut files = registry.0.lock().unwrap();
    files.retain(|_, label| label != &window_label);
}

// Check if a file is already open and return the window label if so
#[tauri::command]
fn check_file_open(
    registry: tauri::State<'_, OpenFilesRegistry>,
    file_path: String,
) -> Option<String> {
    let files = registry.0.lock().unwrap();
    files.get(&file_path).cloned()
}

// Focus the window that has a specific file open
#[tauri::command]
async fn focus_window_with_file(
    app: tauri::AppHandle,
    registry: tauri::State<'_, OpenFilesRegistry>,
    file_path: String,
) -> Result<bool, String> {
    let window_label = {
        let files = registry.0.lock().unwrap();
        files.get(&file_path).cloned()
    };

    if let Some(label) = window_label {
        if let Some(window) = app.get_webview_window(&label) {
            // Bring window to front even if minimized (#49)
            if window.is_minimized().unwrap_or(false) {
                let _ = window.unminimize();
            }
            if !window.is_visible().unwrap_or(true) {
                let _ = window.show();
            }
            window.set_focus().map_err(|e| e.to_string())?;
            // Emit event to switch to the tab with this file
            window.emit("focus-file", file_path).map_err(|e| e.to_string())?;
            return Ok(true);
        }
    }
    Ok(false)
}

// Dedicated window that renders the print-ready document for native printing.
const PRINT_WINDOW_LABEL: &str = "window-print";
// Custom URI scheme that serves the print-ready HTML from memory.
const PRINT_SCHEME: &str = "mermarkprint";

// Holds the print-ready HTML served to the print window by the custom protocol.
pub struct PrintHtmlState(pub Mutex<Option<String>>);

#[tauri::command]
fn get_all_windows(app: tauri::AppHandle) -> Vec<String> {
    app.webview_windows()
        .keys()
        .filter(|label| *label != PRINT_WINDOW_LABEL)
        .cloned()
        .collect()
}

/// WebKitGTK lays pages out from the GtkPageSetup, not CSS `@page`, so the paper
/// size must reach the print operation. Paged.js has already drawn the margins,
/// headers and footers inside each page, so the setup adds no margins (#163).
#[cfg(target_os = "linux")]
fn print_with_page_setup(window: &tauri::WebviewWindow, page_size: String) {
    let owner = window.clone();
    let _ = window.with_webview(move |webview| {
        use gtk::prelude::*;
        use webkit2gtk::PrintOperationExt;
        let view = webview.inner();
        let setup = gtk::PageSetup::new();
        let paper = match page_size.as_str() {
            "Letter" => "na_letter",
            "A3" => "iso_a3",
            _ => "iso_a4",
        };
        setup.set_paper_size(&gtk::PaperSize::new(Some(paper)));
        setup.set_top_margin(0.0, gtk::Unit::Mm);
        setup.set_right_margin(0.0, gtk::Unit::Mm);
        setup.set_bottom_margin(0.0, gtk::Unit::Mm);
        setup.set_left_margin(0.0, gtk::Unit::Mm);
        let operation = webkit2gtk::PrintOperation::new(&view);
        operation.set_page_setup(&setup);
        let finished = owner.clone();
        operation.connect_finished(move |_| { let _ = finished.close(); });
        let parent = view.toplevel().and_then(|w| w.downcast::<gtk::Window>().ok());
        if operation.run_dialog(parent.as_ref()) == webkit2gtk::PrintOperationResponse::Cancel {
            let _ = owner.close();
        }
    });
}

/// Render the print-ready HTML in a dedicated webview window and fire the native
/// print dialog on it. WKWebView (macOS) ignores `print()` on iframes, so the
/// in-app preview iframe could never print there (#103).
///
/// The window loads its content from the in-memory `mermarkprint://` protocol
/// rather than `file://` (which WKWebView refuses via `loadRequest:`) or post-
/// load JS injection (which rendered blank). `async` keeps window creation off
/// the main thread, since creating a webview from a sync command can deadlock.
#[tauri::command]
async fn print_document(app: tauri::AppHandle, html: String, page_size: String) -> Result<(), String> {
    *app.state::<PrintHtmlState>().0.lock().unwrap() = Some(html);

    if let Some(existing) = app.get_webview_window(PRINT_WINDOW_LABEL) {
        let _ = existing.close();
    }

    // Custom schemes resolve to `scheme://localhost` on macOS/Linux but
    // `http://scheme.localhost` on Windows/Android.
    let url = if cfg!(any(windows, target_os = "android")) {
        format!("http://{PRINT_SCHEME}.localhost/")
    } else {
        format!("{PRINT_SCHEME}://localhost/")
    };
    let url = tauri::Url::parse(&url).map_err(|e| e.to_string())?;

    WebviewWindowBuilder::new(&app, PRINT_WINDOW_LABEL, WebviewUrl::CustomProtocol(url))
        .title("MerMark — Print / PDF")
        .inner_size(900.0, 1100.0)
        .center()
        .initialization_script("window.addEventListener('afterprint',function(){window.close();});")
        // on_page_load runs on the UI thread — which WKWebView's print() requires —
        // and firing on Finished prints exactly when the document is ready.
        .on_page_load(move |window, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                #[cfg(target_os = "linux")]
                print_with_page_setup(&window, page_size.clone());
                #[cfg(not(target_os = "linux"))]
                {
                    let _ = &page_size;
                    let _ = window.print();
                }
            }
        })
        .build()
        .map_err(|e| e.to_string())?;

    Ok(())
}

#[tauri::command]
fn get_current_window_label(window: tauri::Window) -> String {
    window.label().to_string()
}

#[tauri::command]
fn is_flatpak() -> bool {
    flatpak::is_sandboxed()
}

#[tauri::command]
fn is_portable() -> bool {
    portable::is_portable()
}

#[tauri::command]
async fn transfer_tab_to_window(
    app: tauri::AppHandle,
    file_path: String,
    source_window: String,
    target_window: String,
) -> Result<(), String> {
    let payload = TabTransferPayload {
        file_path,
        source_window,
        target_window: target_window.clone(),
    };

    if let Some(target) = app.get_webview_window(&target_window) {
        target.emit("tab-transfer", payload).map_err(|e| e.to_string())?;
        target.set_focus().map_err(|e| e.to_string())?;
    } else {
        return Err(format!("Window {} not found", target_window));
    }

    Ok(())
}

// ============== AI commands (storage + health) ==============

use ai::types::{AccessMap, AuditEntry, CliKind, HealthStatus, SessionMapping, SnapshotIndexEntry};

#[tauri::command]
async fn ai_health_check(cli: CliKind, override_path: Option<String>) -> HealthStatus {
    ai::health::check(cli, override_path.as_deref()).await
}

#[tauri::command]
async fn ai_ollama_models(base_url: Option<String>) -> Result<Vec<String>, String> {
    ai::process::ollama::list_models(base_url.as_deref()).await
}

#[tauri::command]
async fn ai_openai_models(base_url: Option<String>) -> Result<Vec<String>, String> {
    ai::process::openai::list_models(base_url.as_deref()).await
}

#[tauri::command]
async fn ai_codex_models(cli_path: Option<String>) -> Vec<ai::process::codex::CodexModelOption> {
    ai::process::codex::list_models(cli_path.as_deref()).await
}

#[tauri::command]
async fn ai_cli_latest_version(cli: CliKind) -> Result<String, String> {
    ai::update::latest_version(cli).await
}

#[tauri::command]
async fn ai_cli_update(cli: CliKind, cli_path: Option<String>) -> Result<String, String> {
    ai::update::run_update(cli, cli_path.as_deref()).await
}

#[tauri::command]
async fn ai_claude_models() -> Vec<ai::process::claude::ClaudeModelOption> {
    ai::process::claude::list_models().await
}

#[tauri::command]
fn ai_access_load(app: tauri::AppHandle, doc_path: String) -> Result<AccessMap, String> {
    ai::access_map::load(&app, &doc_path)
}

#[tauri::command]
fn ai_access_save(app: tauri::AppHandle, doc_path: String, map: AccessMap) -> Result<(), String> {
    ai::access_map::save(&app, &doc_path, &map)
}

#[tauri::command]
fn ai_access_migrate(app: tauri::AppHandle, old_path: String, new_path: String) -> Result<(), String> {
    ai::access_map::migrate(&app, &old_path, &new_path)
}

#[tauri::command]
fn ai_session_get(app: tauri::AppHandle, doc_path: String) -> Result<Option<SessionMapping>, String> {
    ai::sessions::get(&app, &doc_path)
}

#[tauri::command]
fn ai_session_upsert(app: tauri::AppHandle, mapping: SessionMapping) -> Result<(), String> {
    ai::sessions::upsert(&app, mapping)
}

#[tauri::command]
fn ai_session_remove(app: tauri::AppHandle, doc_path: String) -> Result<(), String> {
    ai::sessions::remove(&app, &doc_path)
}

#[tauri::command]
fn ai_session_migrate(app: tauri::AppHandle, old_path: String, new_path: String) -> Result<(), String> {
    ai::sessions::migrate(&app, &old_path, &new_path)
}

#[tauri::command]
fn ai_session_recover_by_hash(app: tauri::AppHandle, content_hash: String, cli: CliKind) -> Result<Option<SessionMapping>, String> {
    ai::sessions::recover_by_hash(&app, &content_hash, cli)
}

#[tauri::command]
fn ai_snapshot_list(app: tauri::AppHandle, doc_path: String) -> Result<Vec<SnapshotIndexEntry>, String> {
    ai::snapshots::list(&app, &doc_path)
}

#[tauri::command]
fn ai_snapshot_create(app: tauri::AppHandle, doc_path: String, content: String, source_session_id: Option<String>, keep: usize) -> Result<SnapshotIndexEntry, String> {
    ai::snapshots::create(&app, &doc_path, &content, source_session_id, keep)
}

#[tauri::command]
fn ai_snapshot_restore(app: tauri::AppHandle, doc_path: String, id: String) -> Result<String, String> {
    ai::snapshots::restore(&app, &doc_path, &id)
}

#[tauri::command]
fn ai_snapshot_set_pinned(app: tauri::AppHandle, doc_path: String, id: String, pinned: bool) -> Result<(), String> {
    ai::snapshots::set_pinned(&app, &doc_path, &id, pinned)
}

#[tauri::command]
fn ai_snapshot_delete(app: tauri::AppHandle, doc_path: String, id: String) -> Result<(), String> {
    ai::snapshots::delete(&app, &doc_path, &id)
}

#[tauri::command]
fn ai_snapshot_export(app: tauri::AppHandle, doc_path: String, id: String, dest: String) -> Result<(), String> {
    ai::snapshots::export(&app, &doc_path, &id, std::path::Path::new(&dest))
}

#[tauri::command]
fn ai_snapshot_migrate(app: tauri::AppHandle, old_path: String, new_path: String) -> Result<(), String> {
    ai::snapshots::migrate(&app, &old_path, &new_path)
}

#[tauri::command]
fn ai_audit_append(app: tauri::AppHandle, entry: AuditEntry) -> Result<(), String> {
    ai::audit::append(&app, entry)
}

#[tauri::command]
fn ai_audit_read(app: tauri::AppHandle, since: Option<String>, until: Option<String>) -> Result<Vec<AuditEntry>, String> {
    ai::audit::read(&app, since.as_deref(), until.as_deref())
}

#[tauri::command]
fn ai_audit_clear(app: tauri::AppHandle) -> Result<(), String> {
    ai::audit::clear(&app)
}

#[tauri::command]
async fn ai_send(
    app: tauri::AppHandle,
    window: tauri::Window,
    registry: tauri::State<'_, ai::process::ChildRegistry>,
    req: ai::process::AiSendRequest,
    request_id: String,
) -> Result<String, String> {
    ai::process::spawn(app, window.label().to_string(), registry, req, request_id).await
}

#[tauri::command]
fn ai_cancel(
    app: tauri::AppHandle,
    window: tauri::Window,
    registry: tauri::State<'_, ai::process::ChildRegistry>,
    request_id: String,
) {
    ai::process::cancel(&app, window.label(), &registry, &request_id);
}

/// Persist an image (clipboard paste, drag-drop, etc.) to a temporary file
/// inside `<app_data>/ai/images/` and return its absolute path. The frontend
/// then references that path via `convertFileSrc` for previews and forwards
/// it through `AiSendRequest.images` so the backend can attach it to claude
/// or codex.
#[tauri::command]
fn ai_image_save(
    app: tauri::AppHandle,
    bytes: Vec<u8>,
    extension: String,
) -> Result<String, String> {
    let dir = ai::paths::images_dir(&app)?;
    let safe_ext = extension.trim().trim_start_matches('.').to_ascii_lowercase();
    let allowed = matches!(safe_ext.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp");
    let ext = if allowed { safe_ext.as_str() } else { "png" };
    let name = format!("{}.{}", uuid::Uuid::new_v4(), ext);
    let path = dir.join(name);
    std::fs::write(&path, &bytes).map_err(|e| format!("write image failed: {}", e))?;
    Ok(path.to_string_lossy().into_owned())
}

// ============== Workspace (folder browser) commands ==============

#[derive(Serialize)]
struct WorkspaceNode {
    name: String,
    path: String,
    /// "file" or "folder"
    kind: &'static str,
    /// None for files; Some for folders (may be empty).
    children: Option<Vec<WorkspaceNode>>,
    /// Last-modified time in milliseconds since the Unix epoch (0 if unavailable).
    /// Used by the frontend to offer "sort by modified" in the workspace tree.
    modified: u64,
}

const WORKSPACE_TREE_MAX_DEPTH: usize = 50;

fn is_workspace_markdown(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".md") || lower.ends_with(".markdown") || lower.ends_with(".mdx")
}

fn is_workspace_image(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".bmp"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

fn is_workspace_visible(name: &str) -> bool {
    is_workspace_markdown(name) || is_workspace_image(name)
}

fn is_workspace_hidden(name: &str) -> bool {
    name.starts_with('.') || name == "node_modules"
}

fn read_workspace_subtree(path: &Path, depth: usize) -> Result<WorkspaceNode, String> {
    let metadata = std::fs::metadata(path)
        .map_err(|e| format!("read metadata for {}: {}", path.display(), e))?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned());
    let path_str = path.to_string_lossy().into_owned();
    let modified_ms = metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    if metadata.is_file() {
        return Ok(WorkspaceNode {
            name,
            path: path_str,
            kind: "file",
            children: None,
            modified: modified_ms,
        });
    }

    if !metadata.is_dir() {
        return Err(format!("path is neither file nor directory: {}", path.display()));
    }

    let mut children: Vec<WorkspaceNode> = Vec::new();
    if depth < WORKSPACE_TREE_MAX_DEPTH {
        let entries = std::fs::read_dir(path)
            .map_err(|e| format!("read_dir {}: {}", path.display(), e))?;
        let mut folders: Vec<PathBuf> = Vec::new();
        let mut files: Vec<PathBuf> = Vec::new();
        for entry in entries.flatten() {
            let entry_path = entry.path();
            let entry_name = entry.file_name().to_string_lossy().into_owned();
            if is_workspace_hidden(&entry_name) {
                continue;
            }
            let entry_type = match entry.file_type() {
                Ok(t) => t,
                Err(_) => continue,
            };
            if entry_type.is_dir() {
                folders.push(entry_path);
            } else if entry_type.is_file() {
                if is_workspace_visible(&entry_name) {
                    files.push(entry_path);
                }
            }
        }
        // Folders first then files, both alphabetical (case-insensitive).
        folders.sort_by_key(|p| p.file_name().map(|n| n.to_string_lossy().to_ascii_lowercase()).unwrap_or_default());
        files.sort_by_key(|p| p.file_name().map(|n| n.to_string_lossy().to_ascii_lowercase()).unwrap_or_default());

        for folder in folders {
            match read_workspace_subtree(&folder, depth + 1) {
                Ok(node) => children.push(node),
                Err(_) => {
                    // Skip folders we cannot read (perms, broken symlinks, etc.)
                    continue;
                }
            }
        }
        for file in files {
            if let Ok(node) = read_workspace_subtree(&file, depth + 1) {
                children.push(node);
            }
        }
    }

    Ok(WorkspaceNode {
        name,
        path: path_str,
        kind: "folder",
        children: Some(children),
        modified: modified_ms,
    })
}

#[tauri::command]
async fn read_workspace_tree(app: tauri::AppHandle, root: String) -> Result<WorkspaceNode, String> {
    let requested_path = PathBuf::from(&root);
    if !requested_path.exists() {
        return Err(format!("workspace path does not exist: {}", root));
    }
    if !requested_path.is_dir() {
        return Err(format!("workspace path is not a directory: {}", root));
    }

    // The dialog plugin grants a selected folder to the fs plugin only for the
    // current process. Restored workspaces do not pass through the dialog, and
    // on Unix the generic `**` capability deliberately excludes dot-prefixed
    // path segments. Re-grant the persisted workspace root on every tree load.
    // Canonicalization matters for visible symlinks pointing into hidden dirs:
    // plugin-fs canonicalizes a file before checking its runtime scope too.
    let scoped_path = std::fs::canonicalize(&requested_path)
        .map_err(|e| format!("canonicalize workspace {}: {}", root, e))?;
    app.fs_scope()
        .allow_directory(&scoped_path, true)
        .map_err(|e| format!("allow workspace {}: {}", root, e))?;

    // Walking a large folder is CPU/IO bound and can take seconds. Run it on
    // tokio's blocking pool so the Tauri command thread (and the renderer
    // IPC) stays responsive — the UI shows its loading state in the meantime.
    tokio::task::spawn_blocking(move || {
        read_workspace_subtree(&requested_path, 0)
    })
    .await
    .map_err(|e| format!("worker join: {}", e))?
}

#[tauri::command]
fn create_md_file(parent: String, name: String) -> Result<String, String> {
    let parent_path = Path::new(&parent);
    if !parent_path.is_dir() {
        return Err(format!("parent is not a directory: {}", parent));
    }
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("file name cannot be empty".into());
    }
    if trimmed.contains('/') || trimmed.contains('\\') {
        return Err("file name cannot contain path separators".into());
    }
    let final_name = if is_workspace_markdown(trimmed) {
        trimmed.to_string()
    } else {
        format!("{}.md", trimmed)
    };
    let full = parent_path.join(&final_name);
    if full.exists() {
        return Err(format!("file already exists: {}", full.display()));
    }
    std::fs::write(&full, "").map_err(|e| format!("create file: {}", e))?;
    Ok(full.to_string_lossy().into_owned())
}

#[tauri::command]
fn create_folder(parent: String, name: String) -> Result<String, String> {
    let parent_path = Path::new(&parent);
    if !parent_path.is_dir() {
        return Err(format!("parent is not a directory: {}", parent));
    }
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("folder name cannot be empty".into());
    }
    if trimmed.contains('/') || trimmed.contains('\\') {
        return Err("folder name cannot contain path separators".into());
    }
    let full = parent_path.join(trimmed);
    if full.exists() {
        return Err(format!("folder already exists: {}", full.display()));
    }
    std::fs::create_dir(&full).map_err(|e| format!("create folder: {}", e))?;
    Ok(full.to_string_lossy().into_owned())
}

#[tauri::command]
fn rename_path(from: String, to: String) -> Result<(), String> {
    let from_path = Path::new(&from);
    let to_path = Path::new(&to);
    if !from_path.exists() {
        return Err(format!("source does not exist: {}", from));
    }
    if to_path.exists() {
        return Err(format!("destination already exists: {}", to));
    }
    std::fs::rename(from_path, to_path).map_err(|e| format!("rename: {}", e))?;
    Ok(())
}

#[derive(Serialize)]
struct ClassifiedPath {
    path: String,
    /// "file", "folder" or "missing"
    kind: &'static str,
}

fn path_kind(path: &Path) -> &'static str {
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_dir() => "folder",
        Ok(meta) if meta.is_file() => "file",
        _ => "missing",
    }
}

/// Classify dropped OS paths so the frontend can tell a folder drop (add a
/// workspace) from a file drop (open a tab / insert an image).
#[tauri::command]
fn classify_paths(paths: Vec<String>) -> Vec<ClassifiedPath> {
    paths
        .into_iter()
        .map(|p| {
            let kind = path_kind(Path::new(&p));
            ClassifiedPath { path: p, kind }
        })
        .collect()
}

#[tauri::command]
fn delete_path(path: String) -> Result<(), String> {
    let target = Path::new(&path);
    if !target.exists() {
        return Err(format!("path does not exist: {}", path));
    }
    let metadata = std::fs::metadata(target).map_err(|e| format!("stat: {}", e))?;
    if metadata.is_dir() {
        std::fs::remove_dir_all(target).map_err(|e| format!("remove dir: {}", e))?;
    } else {
        std::fs::remove_file(target).map_err(|e| format!("remove file: {}", e))?;
    }
    Ok(())
}

// ============== Content search across open workspaces ==============

#[derive(Serialize)]
struct ContentSearchHit {
    path: String,
    /// 1-based line number where the match was found.
    line: usize,
    /// The matching line, trimmed and capped to 240 chars for display.
    snippet: String,
}

/// Substring-search the content of every `.md/.markdown/.mdx` file under any
/// of the supplied roots. Case-insensitive. Async + multi-threaded so a
/// 5000-file workspace stays interactive.
///
/// Hard limits to keep the worst case bounded:
///   - Max 5_000 files visited per call (early-stops; UI explains via `truncated`).
///   - Max 500 KB read per file (markdown is text — bigger means binary garbage).
///   - Max 200 hit lines returned overall.
///   - Total wall-clock budget: 4 s, then early-stop with whatever we have.
#[tauri::command]
async fn search_workspace_content(
    roots: Vec<String>,
    query: String,
) -> Result<Vec<ContentSearchHit>, String> {
    let q = query.trim().to_string();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let q_lower = q.to_ascii_lowercase();

    tokio::task::spawn_blocking(move || -> Result<Vec<ContentSearchHit>, String> {
        let start = std::time::Instant::now();
        let budget = std::time::Duration::from_secs(4);
        const MAX_FILES: usize = 5_000;
        const MAX_FILE_BYTES: usize = 512 * 1024;
        const MAX_HITS: usize = 200;

        let mut files_visited: usize = 0;
        let mut hits: Vec<ContentSearchHit> = Vec::new();

        // Iterative DFS so we can early-stop cleanly.
        let mut stack: Vec<PathBuf> = roots
            .into_iter()
            .map(PathBuf::from)
            .filter(|p| p.is_dir())
            .collect();

        while let Some(dir) = stack.pop() {
            if start.elapsed() > budget || hits.len() >= MAX_HITS || files_visited >= MAX_FILES {
                break;
            }
            let entries = match std::fs::read_dir(&dir) {
                Ok(rd) => rd,
                Err(_) => continue,
            };
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if is_workspace_hidden(&name) {
                    continue;
                }
                let path = entry.path();
                let file_type = match entry.file_type() {
                    Ok(t) => t,
                    Err(_) => continue,
                };
                if file_type.is_dir() {
                    stack.push(path);
                    continue;
                }
                if !file_type.is_file() || !is_workspace_markdown(&name) {
                    continue;
                }
                files_visited += 1;
                if files_visited > MAX_FILES {
                    break;
                }
                // Read up to MAX_FILE_BYTES — markdown files are text, bigger
                // is almost certainly bad data we don't want to scan.
                let bytes = match read_file_capped(&path, MAX_FILE_BYTES) {
                    Ok(b) => b,
                    Err(_) => continue,
                };
                let text = match std::str::from_utf8(&bytes) {
                    Ok(s) => s,
                    Err(_) => continue,
                };
                for (idx, line) in text.lines().enumerate() {
                    if line.to_ascii_lowercase().contains(&q_lower) {
                        let trimmed = line.trim();
                        let snippet = if trimmed.len() > 240 {
                            format!("{}…", &trimmed.chars().take(240).collect::<String>())
                        } else {
                            trimmed.to_string()
                        };
                        hits.push(ContentSearchHit {
                            path: path.to_string_lossy().into_owned(),
                            line: idx + 1,
                            snippet,
                        });
                        if hits.len() >= MAX_HITS {
                            break;
                        }
                    }
                }
            }
        }

        Ok(hits)
    })
    .await
    .map_err(|e| format!("worker join: {}", e))?
}

fn read_file_capped(path: &Path, max_bytes: usize) -> std::io::Result<Vec<u8>> {
    use std::io::Read;
    let mut f = std::fs::File::open(path)?;
    let mut buf = Vec::with_capacity(max_bytes.min(64 * 1024));
    let mut chunk = [0u8; 8192];
    while buf.len() < max_bytes {
        let n = f.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        let take = n.min(max_bytes - buf.len());
        buf.extend_from_slice(&chunk[..take]);
        if take < n {
            break;
        }
    }
    Ok(buf)
}

// ============== Git (business-friendly workspace sync) commands ==============

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GitContext {
    repo_root: String,
    current_branch: String,
    branches: Vec<String>,
    tracking_branch: Option<String>,
    dirty: bool,
    ahead: u32,
    behind: u32,
    operation_in_progress: bool,
}

#[derive(Serialize)]
struct GitSyncResult {
    state: GitContext,
    fetched: bool,
    pulled: bool,
    message: String,
}

fn run_git(repo: &Path, args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .args(args)
        .current_dir(repo)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|e| format!("failed to run git {:?}: {}", args, e))?;

    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        Err(format!("git {:?} failed: {}", args, detail))
    }
}

fn maybe_run_git(repo: &Path, args: &[&str]) -> Option<String> {
    run_git(repo, args).ok().filter(|s| !s.is_empty())
}

fn resolve_git_repo_root(path: &Path) -> Option<PathBuf> {
    let base = if path.is_dir() {
        path.to_path_buf()
    } else {
        path.parent()?.to_path_buf()
    };
    let out = Command::new("git")
        .args(["rev-parse", "--show-toplevel"])
        .current_dir(&base)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let root = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if root.is_empty() { None } else { Some(PathBuf::from(root)) }
}

fn parse_ahead_behind(raw: &str) -> (u32, u32) {
    let mut parts = raw.split_whitespace();
    let ahead = parts.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
    let behind = parts.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
    (ahead, behind)
}

fn git_operation_in_progress(repo: &Path) -> bool {
    let git_dir_raw = match maybe_run_git(repo, &["rev-parse", "--git-dir"]) {
        Some(v) => v,
        None => return false,
    };
    let git_dir = PathBuf::from(git_dir_raw);
    let git_dir = if git_dir.is_absolute() { git_dir } else { repo.join(git_dir) };
    [
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "rebase-merge",
        "rebase-apply",
        "BISECT_LOG",
    ]
    .iter()
    .any(|marker| git_dir.join(marker).exists())
}

fn collect_git_context(repo: &Path) -> Result<GitContext, String> {
    let repo_root = run_git(repo, &["rev-parse", "--show-toplevel"])?;
    let current_branch = maybe_run_git(repo, &["symbolic-ref", "--short", "HEAD"])
        .or_else(|| maybe_run_git(repo, &["rev-parse", "--short", "HEAD"]))
        .unwrap_or_else(|| "HEAD".to_string());
    let branches = run_git(repo, &["for-each-ref", "--format=%(refname:short)", "refs/heads"])?
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .collect::<Vec<_>>();
    let tracking_branch = maybe_run_git(repo, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
    let dirty = !run_git(repo, &["status", "--porcelain"])?.trim().is_empty();
    let (ahead, behind) = match tracking_branch {
        Some(_) => maybe_run_git(repo, &["rev-list", "--left-right", "--count", "HEAD...@{u}"])
            .map(|raw| parse_ahead_behind(&raw))
            .unwrap_or((0, 0)),
        None => (0, 0),
    };

    Ok(GitContext {
        repo_root,
        current_branch,
        branches,
        tracking_branch,
        dirty,
        ahead,
        behind,
        operation_in_progress: git_operation_in_progress(repo),
    })
}

#[tauri::command]
async fn git_get_context(path: String) -> Result<Option<GitContext>, String> {
    let target = PathBuf::from(path);
    tokio::task::spawn_blocking(move || {
        let Some(repo) = resolve_git_repo_root(&target) else {
            return Ok(None);
        };
        collect_git_context(&repo).map(Some)
    })
    .await
    .map_err(|e| format!("worker join: {}", e))?
}

#[tauri::command]
async fn git_checkout_branch(path: String, branch: String) -> Result<GitContext, String> {
    let target = PathBuf::from(path);
    tokio::task::spawn_blocking(move || {
        let repo = resolve_git_repo_root(&target)
            .ok_or_else(|| "no git repository found for this workspace".to_string())?;
        run_git(&repo, &["checkout", branch.trim()])?;
        collect_git_context(&repo)
    })
    .await
    .map_err(|e| format!("worker join: {}", e))?
}

#[tauri::command]
async fn git_sync(path: String, auto_pull: bool, allow_pull: bool) -> Result<GitSyncResult, String> {
    let target = PathBuf::from(path);
    tokio::task::spawn_blocking(move || {
        let repo = resolve_git_repo_root(&target)
            .ok_or_else(|| "no git repository found for this workspace".to_string())?;

        run_git(&repo, &["fetch", "--prune"])?;
        let mut state = collect_git_context(&repo)?;
        let mut pulled = false;
        let mut message = "Fetched remote updates.".to_string();

        let can_pull = allow_pull
            && auto_pull
            && state.tracking_branch.is_some()
            && !state.dirty
            && !state.operation_in_progress
            && state.behind > 0;

        if can_pull {
            match run_git(&repo, &["pull", "--ff-only", "--no-rebase"]) {
                Ok(_) => {
                    pulled = true;
                    message = "Pulled latest changes.".to_string();
                }
                Err(err) => {
                    message = format!("Fetch succeeded, pull skipped: {}", err);
                }
            }
        } else if state.behind > 0 {
            message = "Remote updates available. Commit or save local work, then sync.".to_string();
        }

        state = collect_git_context(&repo)?;
        Ok(GitSyncResult {
            state,
            fetched: true,
            pulled,
            message,
        })
    })
    .await
    .map_err(|e| format!("worker join: {}", e))?
}

/// Push the current branch, automatically setting up tracking on the first
/// push of a brand-new local branch. Business users creating a branch (e.g.
/// `dev`) and committing have no reason to know about `--set-upstream` —
/// plain `git push` fails with "No configured push destination" until a
/// remote tracking branch exists, so this detects exactly that failure and
/// retries once with `--set-upstream <remote> <branch>`. Prefers the `origin`
/// remote when present, falling back to whichever remote is configured.
fn push_with_upstream_fallback(repo: &Path, branch: &str) -> Result<(), String> {
    if let Err(err) = run_git(repo, &["push"]) {
        let needs_upstream = err.contains("No configured push destination")
            || err.contains("has no upstream branch")
            || err.contains("set-upstream");
        if !needs_upstream {
            return Err(err);
        }
        let remotes = maybe_run_git(repo, &["remote"]).unwrap_or_default();
        let remote = remotes
            .lines()
            .map(str::trim)
            .find(|s| *s == "origin")
            .or_else(|| remotes.lines().map(str::trim).find(|s| !s.is_empty()))
            .map(str::to_string)
            .ok_or_else(|| "no git remote configured to push to".to_string())?;
        run_git(repo, &["push", "--set-upstream", &remote, branch])?;
    }
    Ok(())
}

#[tauri::command]
async fn git_commit_and_push(path: String, message: String) -> Result<GitContext, String> {
    let target = PathBuf::from(path);
    tokio::task::spawn_blocking(move || {
        let repo = resolve_git_repo_root(&target)
            .ok_or_else(|| "no git repository found for this workspace".to_string())?;

        let msg = message.trim();
        if msg.is_empty() {
            return Err("commit message cannot be empty".to_string());
        }
        if git_operation_in_progress(&repo) {
            return Err("git operation in progress (merge/rebase/cherry-pick). Resolve it first.".to_string());
        }

        run_git(&repo, &["add", "-A"])?;
        let commit_out = run_git(&repo, &["commit", "-m", msg]);
        if let Err(err) = commit_out {
            if err.contains("nothing to commit") || err.contains("no changes added to commit") {
                return Err("nothing to commit".to_string());
            }
            return Err(err);
        }
        let branch = maybe_run_git(&repo, &["symbolic-ref", "--short", "HEAD"])
            .ok_or_else(|| "cannot push a detached HEAD".to_string())?;
        push_with_upstream_fallback(&repo, &branch)?;
        collect_git_context(&repo)
    })
    .await
    .map_err(|e| format!("worker join: {}", e))?
}

/// `Some(open target)` when `path` is a filesystem root — a drive (`C:`) or a UNC
/// share (`\\server\share`). A root cannot be selected inside a parent, and
/// `/select,` on one drops explorer at "This PC", so roots get opened directly.
#[cfg(any(test, target_os = "windows"))]
fn windows_reveal_root(path: &str) -> Option<String> {
    if let Some(rest) = path.strip_prefix(r"\\") {
        let mut parts = rest.split('\\').filter(|s| !s.is_empty());
        let server = parts.next()?;
        let share = parts.next();
        if parts.next().is_some() {
            return None;
        }
        return Some(match share {
            Some(share) => format!(r"\\{}\{}", server, share),
            None => format!(r"\\{}", server),
        });
    }

    let bytes = path.as_bytes();
    if bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Some(format!("{}\\", path));
    }
    None
}

/// Build the raw `explorer.exe` command line for revealing `path` (#125).
///
/// This has to bypass `Command::arg`: std wraps any argument containing a space
/// in quotes, and explorer parses the resulting `"/select,C:\a b\c.md"` as a path
/// rather than a switch, then silently falls back to the user's Documents folder.
/// Explorer also only understands backslashes — a `C:/…` path lands it on "This PC".
#[cfg(any(test, target_os = "windows"))]
fn windows_reveal_arg(path: &str) -> String {
    let normalized = path.replace('/', "\\");
    let target = normalized.trim_end_matches('\\');
    match windows_reveal_root(target) {
        Some(root) => format!("\"{}\"", root),
        None => format!("/select,\"{}\"", target),
    }
}

/// Reveal a file or folder in the host OS file manager.
/// On Windows uses `explorer /select,"<path>"`; on macOS uses `open -R <path>`;
/// on Linux falls back to opening the parent folder via xdg-open.
#[tauri::command]
fn reveal_in_os(path: String) -> Result<(), String> {
    let target = Path::new(&path);
    if !target.exists() {
        return Err(format!("path does not exist: {}", path));
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("explorer.exe")
            .raw_arg(windows_reveal_arg(&path))
            .spawn()
            .map_err(|e| format!("explorer: {}", e))?;
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .args(["-R", &path])
            .spawn()
            .map_err(|e| format!("open: {}", e))?;
        return Ok(());
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let parent = target
            .parent()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.clone());
        std::process::Command::new("xdg-open")
            .arg(&parent)
            .spawn()
            .map_err(|e| format!("xdg-open: {}", e))?;
        return Ok(());
    }

    #[allow(unreachable_code)]
    Err("reveal_in_os: unsupported platform".into())
}

/// List all font family names installed on the system.
/// Returns a sorted, deduplicated list of font family names.
#[tauri::command]
fn list_system_fonts() -> Vec<String> {
    let source = SystemSource::new();
    let mut families = BTreeSet::new();

    if let Ok(all_fonts) = source.all_families() {
        for family in all_fonts {
            // Skip hidden/internal fonts (starting with . or #)
            if !family.starts_with('.') && !family.starts_with('#') {
                families.insert(family);
            }
        }
    }

    families.into_iter().collect()
}

#[tauri::command]
async fn create_new_window(app: tauri::AppHandle, file_path: Option<String>) -> Result<String, String> {
    let window_id = WINDOW_COUNTER.fetch_add(1, Ordering::SeqCst);
    let window_label = format!("window-{}", window_id);

    let url = match &file_path {
        Some(path) => {
            let encoded_path = urlencoding::encode(path);
            format!("index.html?file={}", encoded_path)
        }
        None => "index.html".to_string()
    };

    let window = WebviewWindowBuilder::new(
        &app,
        &window_label,
        WebviewUrl::App(url.into())
    )
    .title("MerMark Editor")
    .inner_size(1200.0, 800.0)
    .resizable(true)
    .center()
    .build()
    .map_err(|e| e.to_string())?;

    #[cfg(any(windows, target_os = "linux"))]
    selection_menu::install(&window);
    window.set_focus().map_err(|e| e.to_string())?;

    Ok(window_label)
}

#[cfg(any(test, target_os = "linux"))]
#[derive(Clone, Copy)]
struct StartupEnvOverride {
    key: &'static str,
    value: &'static str,
}

// Helps with rendering glitches on fragile GPU stacks (NVIDIA, VMs) where EGL
// itself works. NOTE: these vars cannot prevent the `Could not create default
// EGL display: EGL_BAD_PARAMETER` abort from #106 — since WebKitGTK 2.46 the
// WebProcess initializes its EGL display before the preference store is applied
// (WebPage.cpp: drawingArea->updatePreferences runs ahead of updatePreferences),
// so the abort is reachable regardless. The actual #106 fix is in release.yml:
// the AppImage must not bundle libwayland-client.so.0.
#[cfg(any(test, target_os = "linux"))]
const LINUX_WEBKIT_RENDER_OVERRIDES: [StartupEnvOverride; 2] = [
    StartupEnvOverride { key: "WEBKIT_DISABLE_DMABUF_RENDERER", value: "1" },
    StartupEnvOverride { key: "WEBKIT_DISABLE_COMPOSITING_MODE", value: "1" },
];

// Inject an override only when the user has not already set a meaningful value,
// so an explicit `WEBKIT_DISABLE_*` from the environment stays authoritative.
#[cfg(any(test, target_os = "linux"))]
fn should_apply_webkit_override(current: Option<&std::ffi::OsStr>) -> bool {
    match current {
        Some(value) => value.to_string_lossy().trim().is_empty(),
        None => true,
    }
}

// Must run before the first webview spawns and while still single-threaded
// (top of `run`), since `set_var` is only sound before other threads read env.
#[cfg(any(test, target_os = "linux"))]
fn apply_linux_webkit_overrides() {
    for ov in LINUX_WEBKIT_RENDER_OVERRIDES {
        if should_apply_webkit_override(std::env::var_os(ov.key).as_deref()) {
            std::env::set_var(ov.key, ov.value);
        }
    }
}

// The AppImage AppRun hook shipped by linuxdeploy-plugin-gtk used to pin
// `GDK_BACKEND=x11`, so a GNOME/Wayland session got XWayland and its resize bugs
// (#126). release.yml now strips that line, and the preference is pinned here so
// it no longer depends on the compiled-in backend order of whichever GTK build a
// distro package links against. `wayland,x11` keeps the X11 fallback for
// sessions where the Wayland backend cannot connect.
#[cfg(any(test, target_os = "linux"))]
const LINUX_WAYLAND_GDK_BACKEND: &str = "wayland,x11";

#[cfg(any(test, target_os = "linux"))]
fn wayland_gdk_backend(
    gdk_backend: Option<&std::ffi::OsStr>,
    wayland_display: Option<&std::ffi::OsStr>,
    session_type: Option<&std::ffi::OsStr>,
) -> Option<&'static str> {
    let user_pinned_backend = gdk_backend
        .map(|v| !v.to_string_lossy().trim().is_empty())
        .unwrap_or(false);
    if user_pinned_backend {
        return None;
    }
    let has_wayland_socket = wayland_display
        .map(|v| !v.to_string_lossy().trim().is_empty())
        .unwrap_or(false);
    let is_wayland_session = session_type
        .map(|v| v.to_string_lossy().trim().eq_ignore_ascii_case("wayland"))
        .unwrap_or(false);

    (has_wayland_socket || is_wayland_session).then_some(LINUX_WAYLAND_GDK_BACKEND)
}

#[cfg(any(test, target_os = "linux"))]
fn apply_linux_gdk_backend() {
    if let Some(backend) = wayland_gdk_backend(
        std::env::var_os("GDK_BACKEND").as_deref(),
        std::env::var_os("WAYLAND_DISPLAY").as_deref(),
        std::env::var_os("XDG_SESSION_TYPE").as_deref(),
    ) {
        std::env::set_var("GDK_BACKEND", backend);
    }
}

// The sandbox may only own D-Bus names under its own app id, so the default
// `com.mermark.editor.SingleInstance` would be refused inside Flatpak.
fn single_instance_builder<R: tauri::Runtime>() -> tauri_plugin_single_instance::Builder<R> {
    let builder = tauri_plugin_single_instance::Builder::new();
    match flatpak::app_id() {
        Some(id) => builder.dbus_id(id),
        None => builder,
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "linux")]
    apply_linux_webkit_overrides();
    #[cfg(target_os = "linux")]
    apply_linux_gdk_backend();

    tauri::Builder::default()
        .register_uri_scheme_protocol(PRINT_SCHEME, |ctx, _request| {
            let html = ctx
                .app_handle()
                .state::<PrintHtmlState>()
                .0
                .lock()
                .unwrap()
                .clone()
                .unwrap_or_default();
            tauri::http::Response::builder()
                .header("Content-Type", "text/html; charset=utf-8")
                .body(html.into_bytes())
                .unwrap()
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(single_instance_builder().callback(|app, args, _cwd| {
            // When another instance is launched with arguments (file association)
            // Send the file path to the existing window
            if let Some(window) = app.get_webview_window("main") {
                // Bring window to front even if minimized (#49)
                if window.is_minimized().unwrap_or(false) {
                    let _ = window.unminimize();
                }
                if !window.is_visible().unwrap_or(true) {
                    let _ = window.show();
                }
                let _ = window.set_focus();

                if args.len() > 1 {
                    let file_path = &args[1];
                    if is_supported_markdown_path(file_path) {
                        let _ = window.emit("open-file", file_path.clone());
                    }
                }
            }
        }).build())
        .manage(OpenFileState(Mutex::new(None)))
        .manage(OpenFilesRegistry(Mutex::new(HashMap::new())))
        .manage(PrintHtmlState(Mutex::new(None)))
        .manage(ai::process::ChildRegistry::new())
        .invoke_handler(tauri::generate_handler![
            #[cfg(target_os = "macos")]
            macos_context_menu::prepare_macos_selection_menu,
            #[cfg(any(windows, target_os = "linux"))]
            selection_menu::prepare_selection_menu,
            get_open_file_path,
            create_new_window,
            get_all_windows,
            get_current_window_label,
            is_flatpak,
            is_portable,
            print_document,
            transfer_tab_to_window,
            register_open_file,
            unregister_open_file,
            unregister_window_files,
            check_file_open,
            focus_window_with_file,
            list_system_fonts,
            read_workspace_tree,
            create_md_file,
            create_folder,
            rename_path,
            delete_path,
            classify_paths,
            reveal_in_os,
            search_workspace_content,
            git_get_context,
            git_checkout_branch,
            git_sync,
            git_commit_and_push,
            ai_health_check,
            ai_ollama_models,
            ai_openai_models,
            ai_codex_models,
            ai_claude_models,
            ai_cli_latest_version,
            ai_cli_update,
            ai_access_load,
            ai_access_save,
            ai_access_migrate,
            ai_session_get,
            ai_session_upsert,
            ai_session_remove,
            ai_session_migrate,
            ai_session_recover_by_hash,
            ai_snapshot_list,
            ai_snapshot_create,
            ai_snapshot_restore,
            ai_snapshot_set_pinned,
            ai_snapshot_delete,
            ai_snapshot_export,
            ai_snapshot_migrate,
            ai_audit_append,
            ai_audit_read,
            ai_audit_clear,
            ai_send,
            ai_cancel,
            ai_image_save
        ])
        .setup(|app| {
            // Check for CLI arguments (file association on first launch)
            let args: Vec<String> = std::env::args().collect();
            if args.len() > 1 {
                let file_path = &args[1];
                if is_supported_markdown_path(file_path) {
                    // Store the file path to be retrieved by frontend
                    let state = app.state::<OpenFileState>();
                    *state.0.lock().unwrap() = Some(file_path.clone());
                }
            }

            #[cfg(any(target_os = "macos", windows, target_os = "linux", debug_assertions))]
            {
                let window = app.get_webview_window("main").unwrap();
                #[cfg(target_os = "macos")]
                macos_context_menu::install(&window);
                #[cfg(any(windows, target_os = "linux"))]
                selection_menu::install(&window);
                #[cfg(debug_assertions)]
                window.open_devtools();
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            match event {
                RunEvent::ExitRequested { .. } => {
                    if let Some(reg) = app.try_state::<ai::process::ChildRegistry>() {
                        reg.kill_all();
                    }
                }
                #[cfg(target_os = "macos")]
                RunEvent::Opened { urls } => {
                    // macOS: Finder double-click on already-running app dispatches
                    // NSApplicationDelegate application:openURLs: (no new process,
                    // so single_instance plugin never fires). Handle it here. (#63)
                    let file_paths: Vec<String> = urls
                        .into_iter()
                        .filter_map(|url| url.to_file_path().ok())
                        .map(|path| path.to_string_lossy().to_string())
                        .filter(|path| is_supported_markdown_path(path))
                        .collect();

                    if file_paths.is_empty() {
                        return;
                    }

                    // Always persist the pending file before touching the window.
                    // On cold start macOS can deliver Opened before the webview is
                    // ready, and the frontend later retrieves this value.
                    let state = app.state::<OpenFileState>();
                    *state.0.lock().unwrap() = file_paths.last().cloned();

                    if let Some(window) = app.get_webview_window("main") {
                        if window.is_minimized().unwrap_or(false) {
                            let _ = window.unminimize();
                        }
                        if !window.is_visible().unwrap_or(true) {
                            let _ = window.show();
                        }
                        let _ = window.set_focus();

                        for path in file_paths {
                            let _ = window.emit("open-file", path);
                        }
                    }
                }
                RunEvent::WindowEvent { label, event: WindowEvent::CloseRequested { api, .. }, .. } => {
                    // The print helper window is auxiliary — never let it gate app lifecycle.
                    if label == PRINT_WINDOW_LABEL {
                        return;
                    }
                    let editor_windows = app
                        .webview_windows()
                        .keys()
                        .filter(|l| *l != PRINT_WINDOW_LABEL)
                        .count();
                    if editor_windows <= 1 {
                        return;
                    }
                    if let Some(window) = app.get_webview_window(&label) {
                        let _ = window.destroy();
                    }
                    api.prevent_close();
                }
                _ => {}
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;

    #[test]
    fn webkit_override_applies_when_unset_or_blank() {
        assert!(should_apply_webkit_override(None));
        assert!(should_apply_webkit_override(Some(OsStr::new(""))));
        assert!(should_apply_webkit_override(Some(OsStr::new("   "))));
    }

    #[test]
    fn webkit_override_respects_explicit_user_value() {
        assert!(!should_apply_webkit_override(Some(OsStr::new("1"))));
        assert!(!should_apply_webkit_override(Some(OsStr::new("0"))));
    }

    #[test]
    fn classify_paths_separates_folders_files_and_missing() {
        let dir = std::env::temp_dir().join(format!("mermark-classify-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("note.md");
        std::fs::write(&file, "x").unwrap();
        let missing = dir.join("gone.md");

        let out = classify_paths(vec![
            dir.to_string_lossy().into_owned(),
            file.to_string_lossy().into_owned(),
            missing.to_string_lossy().into_owned(),
        ]);

        let kinds: Vec<&str> = out.iter().map(|e| e.kind).collect();
        assert_eq!(kinds, ["folder", "file", "missing"]);
        assert_eq!(out[1].path, file.to_string_lossy());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn classify_paths_preserves_input_order_and_length() {
        let out = classify_paths(vec!["/definitely/not/here".into(), "/nor/here".into()]);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].path, "/definitely/not/here");
        assert!(out.iter().all(|e| e.kind == "missing"));
    }

    #[test]
    fn linux_webkit_overrides_target_known_egl_workaround_vars() {
        let keys: Vec<&str> = LINUX_WEBKIT_RENDER_OVERRIDES.iter().map(|o| o.key).collect();
        assert_eq!(
            keys,
            ["WEBKIT_DISABLE_DMABUF_RENDERER", "WEBKIT_DISABLE_COMPOSITING_MODE"]
        );
        assert!(LINUX_WEBKIT_RENDER_OVERRIDES.iter().all(|o| o.value == "1"));
        // Symbol must build on every platform so the Linux applier is type-checked in CI.
        let _f: fn() = apply_linux_webkit_overrides;
    }

    #[test]
    fn reveal_arg_quotes_the_path_not_the_whole_switch() {
        assert_eq!(
            windows_reveal_arg(r"C:\Users\edy\My Notes\a.md"),
            "/select,\"C:\\Users\\edy\\My Notes\\a.md\""
        );
        assert_eq!(
            windows_reveal_arg(r"C:\notes\a.md"),
            "/select,\"C:\\notes\\a.md\""
        );
    }

    #[test]
    fn reveal_arg_normalizes_forward_slashes() {
        assert_eq!(
            windows_reveal_arg("C:/Users/edy/My Notes/a.md"),
            "/select,\"C:\\Users\\edy\\My Notes\\a.md\""
        );
    }

    #[test]
    fn reveal_arg_keeps_unc_paths_intact() {
        assert_eq!(
            windows_reveal_arg(r"\\server\share\notes\a.md"),
            "/select,\"\\\\server\\share\\notes\\a.md\""
        );
        assert_eq!(
            windows_reveal_arg("//server/share/notes/a.md"),
            "/select,\"\\\\server\\share\\notes\\a.md\""
        );
    }

    #[test]
    fn reveal_arg_opens_roots_instead_of_selecting_them() {
        assert_eq!(windows_reveal_arg(r"C:\"), "\"C:\\\"");
        assert_eq!(windows_reveal_arg("C:"), "\"C:\\\"");
        assert_eq!(windows_reveal_arg("d:/"), "\"d:\\\"");
        assert_eq!(windows_reveal_arg(r"\\server\share"), "\"\\\\server\\share\"");
        assert_eq!(windows_reveal_arg("//server/share/"), "\"\\\\server\\share\"");
    }

    #[test]
    fn reveal_arg_drops_trailing_separator_on_folders() {
        // A trailing `\` before the closing quote would read as an escaped quote.
        assert_eq!(
            windows_reveal_arg(r"C:\Users\edy\My Notes\"),
            "/select,\"C:\\Users\\edy\\My Notes\""
        );
    }

    #[test]
    fn reveal_arg_preserves_non_ascii_names() {
        assert_eq!(
            windows_reveal_arg(r"C:\Notatki\zażółć gęślą jaźń.md"),
            "/select,\"C:\\Notatki\\zażółć gęślą jaźń.md\""
        );
    }

    #[test]
    fn reveal_root_rejects_paths_below_a_share() {
        assert_eq!(windows_reveal_root(r"\\server\share\notes"), None);
        assert_eq!(windows_reveal_root(r"C:\notes"), None);
    }

    #[test]
    fn gdk_backend_prefers_wayland_when_socket_is_present() {
        assert_eq!(
            wayland_gdk_backend(None, Some(OsStr::new("wayland-0")), None),
            Some("wayland,x11")
        );
    }

    #[test]
    fn gdk_backend_prefers_wayland_for_wayland_session_type() {
        assert_eq!(
            wayland_gdk_backend(None, None, Some(OsStr::new("Wayland"))),
            Some("wayland,x11")
        );
    }

    #[test]
    fn gdk_backend_untouched_without_wayland_session() {
        assert_eq!(wayland_gdk_backend(None, None, None), None);
        assert_eq!(
            wayland_gdk_backend(None, Some(OsStr::new("  ")), Some(OsStr::new("x11"))),
            None
        );
    }

    #[test]
    fn gdk_backend_respects_explicit_user_value() {
        assert_eq!(
            wayland_gdk_backend(
                Some(OsStr::new("x11")),
                Some(OsStr::new("wayland-0")),
                Some(OsStr::new("wayland"))
            ),
            None
        );
        assert_eq!(
            wayland_gdk_backend(
                Some(OsStr::new("broadway")),
                Some(OsStr::new("wayland-0")),
                None
            ),
            None
        );
    }

    #[test]
    fn gdk_backend_applies_over_blank_value_and_keeps_x11_fallback() {
        assert_eq!(
            wayland_gdk_backend(Some(OsStr::new("   ")), Some(OsStr::new("wayland-0")), None),
            Some("wayland,x11")
        );
        assert!(LINUX_WAYLAND_GDK_BACKEND.ends_with(",x11"));
        // Symbol must build on every platform so the Linux applier is type-checked in CI.
        let _f: fn() = apply_linux_gdk_backend;
    }
}

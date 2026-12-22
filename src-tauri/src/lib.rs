use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};
use std::collections::{HashMap, BTreeSet, VecDeque};
use std::path::{Path, PathBuf};
use tauri::{Manager, Emitter, EventTarget, WebviewUrl, WebviewWindowBuilder, RunEvent, WindowEvent};
use tauri_plugin_fs::FsExt;
use serde::{Deserialize, Serialize};
use font_kit::source::SystemSource;

mod ai;
mod flatpak;
mod git;
mod navigation;
mod portable;
#[cfg(unix)]
mod hidden_documents;
#[cfg(target_os = "macos")]
mod macos_context_menu;
#[cfg(any(windows, target_os = "linux"))]
mod selection_menu;

#[derive(Clone, Serialize)]
struct OpenFileRequest {
    id: u64,
    path: String,
}

// Keep each request until the editor finishes handling it. If a window closes
// during an open, the next editor can pick up the request.
#[derive(Default)]
struct PendingOpenFiles {
    last_id: u64,
    requests: VecDeque<OpenFileRequest>,
}

impl PendingOpenFiles {
    fn push(&mut self, path: String) {
        self.last_id += 1;
        self.requests.push_back(OpenFileRequest { id: self.last_id, path });
    }

    fn next(&mut self, completed_id: Option<u64>) -> Option<OpenFileRequest> {
        if completed_id.is_some_and(|id| self.requests.front().is_some_and(|request| request.id == id)) {
            self.requests.pop_front();
        }
        self.requests.front().cloned()
    }
}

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
// The label must not match any window pattern in `capabilities/`: the page only
// needs to be laid out and printed, so it gets no access to the app's commands.
const PRINT_WINDOW_LABEL: &str = "print-document";
// Custom URI scheme that serves the print-ready HTML from memory.
const PRINT_SCHEME: &str = "mermarkprint";
// What the print page may load: its own inline styles, and pictures and fonts
// that are embedded or fetched by address. No scripts, frames or connections.
const PRINT_PAGE_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; img-src data: https: http:; font-src data:; base-uri 'none'; form-action 'none'";

fn print_page_response(html: String) -> tauri::http::Response<Vec<u8>> {
    tauri::http::Response::builder()
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Content-Security-Policy", PRINT_PAGE_CSP)
        .body(html.into_bytes())
        .unwrap()
}

/// Windows that may call the app's own commands. Plugin commands are checked
/// against the window permissions by Tauri; the app's commands are not, so the
/// print window, which has no business calling them, is refused here.
fn may_call_app_commands(window_label: &str) -> bool {
    window_label != PRINT_WINDOW_LABEL
}

/// Wraps the app's command handler so that calls from windows that may not
/// make them are rejected before any command runs.
fn guard_app_commands<R, F>(handler: F) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static
where
    R: tauri::Runtime,
    F: Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
{
    move |invoke| {
        if !may_call_app_commands(invoke.message.webview().label()) {
            invoke.resolver.reject("this window may not call app commands");
            return true;
        }
        handler(invoke)
    }
}

fn file_open_window(app: &tauri::AppHandle, closing_label: Option<&str>) -> Option<tauri::WebviewWindow> {
    // Keep the destination stable even when the app gains or loses focus.
    app.webview_windows()
        .into_values()
        .filter(|window| window.label() != PRINT_WINDOW_LABEL && Some(window.label()) != closing_label)
        .min_by_key(|window| window_order_key(window.label()))
}

// Main first, then windows by numeric suffix so `window-2` precedes `window-10`.
fn window_order_key(label: &str) -> (bool, u64, String) {
    let suffix = label.rsplit('-').next().and_then(|n| n.parse().ok());
    (label != "main", suffix.unwrap_or(u64::MAX), label.to_string())
}

#[tauri::command]
fn next_pending_open_file(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: tauri::State<'_, Mutex<PendingOpenFiles>>,
    completed_id: Option<u64>,
) -> Option<OpenFileRequest> {
    if file_open_window(&app, None).is_some_and(|target| target.label() == window.label()) {
        state.lock().unwrap().next(completed_id)
    } else {
        None
    }
}

fn present_open_file_window(window: &tauri::WebviewWindow) {
    if window.is_minimized().unwrap_or(false) {
        let _ = window.unminimize();
    }
    if !window.is_visible().unwrap_or(true) {
        let _ = window.show();
    }
    let _ = window.set_focus();
    let _ = window.emit_to(EventTarget::window(window.label()), "open-files-available", ());
}

fn dispatch_open_files(app: &tauri::AppHandle, paths: impl IntoIterator<Item = String>) {
    {
        let state = app.state::<Mutex<PendingOpenFiles>>();
        let mut queue = state.lock().unwrap();
        for path in paths {
            queue.push(path);
        }
    }

    if let Some(window) = file_open_window(app, None) {
        present_open_file_window(&window);
    }
}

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

/// Page orientation of a print request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PageOrientation {
    Portrait,
    Landscape,
}

/// Reads the orientation sent with a print request. A caller that sends none
/// gets portrait; only the two known values are accepted.
fn parse_page_orientation(value: Option<&str>) -> Result<PageOrientation, String> {
    match value {
        None | Some("portrait") => Ok(PageOrientation::Portrait),
        Some("landscape") => Ok(PageOrientation::Landscape),
        Some(_) => Err("unknown page orientation".to_string()),
    }
}

/// Paper used for a print request: GTK paper name plus width and height in mm.
/// A landscape page is described by swapping the sides of a portrait setup. The
/// orientation stays portrait: with a landscape orientation set on the page
/// setup, WebKitGTK 2.52 wrote pages without any content.
#[derive(Debug, Clone, Copy, PartialEq)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
struct PrintPaper {
    name: &'static str,
    width_mm: f64,
    height_mm: f64,
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn print_paper(page_size: &str, orientation: PageOrientation) -> PrintPaper {
    let (portrait_name, landscape_name, width_mm, height_mm) = match page_size {
        "Letter" => ("na_letter", "mermark_letter_landscape", 215.9, 279.4),
        "A3" => ("iso_a3", "mermark_a3_landscape", 297.0, 420.0),
        _ => ("iso_a4", "mermark_a4_landscape", 210.0, 297.0),
    };
    match orientation {
        PageOrientation::Portrait => PrintPaper { name: portrait_name, width_mm, height_mm },
        PageOrientation::Landscape => PrintPaper { name: landscape_name, width_mm: height_mm, height_mm: width_mm },
    }
}

/// WebKitGTK lays pages out from the GtkPageSetup, not CSS `@page`, so the paper
/// size must reach the print operation. Paged.js has already drawn the margins,
/// headers and footers inside each page, so the setup adds no margins (#163).
#[cfg(target_os = "linux")]
fn print_with_page_setup(window: &tauri::WebviewWindow, page_size: String, orientation: PageOrientation) {
    let owner = window.clone();
    let _ = window.with_webview(move |webview| {
        use gtk::prelude::*;
        use webkit2gtk::PrintOperationExt;
        let view = webview.inner();
        let setup = gtk::PageSetup::new();
        let paper = print_paper(&page_size, orientation);
        let paper_size = match orientation {
            PageOrientation::Portrait => gtk::PaperSize::new(Some(paper.name)),
            PageOrientation::Landscape => {
                gtk::PaperSize::new_custom(paper.name, paper.name, paper.width_mm, paper.height_mm, gtk::Unit::Mm)
            }
        };
        setup.set_paper_size(&paper_size);
        setup.set_orientation(gtk::PageOrientation::Portrait);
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
async fn print_document(app: tauri::AppHandle, html: String, page_size: String, orientation: Option<String>) -> Result<(), String> {
    let orientation = parse_page_orientation(orientation.as_deref())?;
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

    let builder = WebviewWindowBuilder::new(&app, PRINT_WINDOW_LABEL, WebviewUrl::CustomProtocol(url))
        .title("MerMark — Print / PDF")
        .inner_size(900.0, 1100.0)
        .center()
        .initialization_script("window.addEventListener('afterprint',function(){window.close();});")
        // on_page_load runs on the UI thread — which WKWebView's print() requires —
        // and firing on Finished prints exactly when the document is ready.
        .on_page_load(move |window, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                #[cfg(target_os = "linux")]
                print_with_page_setup(&window, page_size.clone(), orientation);
                #[cfg(not(target_os = "linux"))]
                {
                    let _ = (&page_size, orientation);
                    let _ = window.print();
                }
            }
        });
    navigation::guard_window(builder, navigation::dev_url_for_build(&app))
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

/// Brings the calling window to the front, so that a prompt shown in it is seen.
#[tauri::command]
fn focus_current_window(window: tauri::WebviewWindow) -> Result<(), String> {
    if window.is_minimized().unwrap_or(false) {
        let _ = window.unminimize();
    }
    if !window.is_visible().unwrap_or(true) {
        let _ = window.show();
    }
    window.set_focus().map_err(|e| e.to_string())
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
    // The Git bar may only run inside folders the user opened as a workspace.
    git::register_workspace_root(&scoped_path);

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

    let builder = WebviewWindowBuilder::new(
        &app,
        &window_label,
        WebviewUrl::App(url.into())
    )
    .title("MerMark Editor")
    .inner_size(1200.0, 800.0)
    .resizable(true)
    .center();
    let window = navigation::guard_window(builder, navigation::dev_url_for_build(&app))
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

// WebKitGTK chooses its own rendering path, and MerMark no longer overrides it
// (#189): both variables below switch off hardware acceleration completely, and
// the software path they leave is the less used one. They are applied only when
// the user asks for the old behaviour with `MERMARK_SOFTWARE_RENDERING=1`, which
// can help with rendering glitches. NOTE: these vars do not prevent the `Could
// not create default EGL display: EGL_BAD_PARAMETER` abort from #106: it
// happens the same with and without them (checked on WebKitGTK 2.52.6). The
// actual #106 fix is in release.yml: the AppImage must not bundle
// libwayland-client.so.0.
#[cfg(any(test, target_os = "linux"))]
const LINUX_WEBKIT_RENDER_OVERRIDES: [StartupEnvOverride; 2] = [
    StartupEnvOverride { key: "WEBKIT_DISABLE_DMABUF_RENDERER", value: "1" },
    StartupEnvOverride { key: "WEBKIT_DISABLE_COMPOSITING_MODE", value: "1" },
];

#[cfg(any(test, target_os = "linux"))]
const SOFTWARE_RENDERING_VAR: &str = "MERMARK_SOFTWARE_RENDERING";

// `1`, `true`, `yes` and `on` (any case) turn the fallback on; unset, empty,
// `0` and anything else leave WebKitGTK alone.
#[cfg(any(test, target_os = "linux"))]
fn software_rendering_requested(value: Option<&std::ffi::OsStr>) -> bool {
    value.is_some_and(|v| {
        let v = v.to_string_lossy();
        ["1", "true", "yes", "on"]
            .iter()
            .any(|accepted| v.trim().eq_ignore_ascii_case(accepted))
    })
}

// Inject an override only when the user has not already set a meaningful value,
// so an explicit `WEBKIT_DISABLE_*` from the environment stays authoritative.
#[cfg(any(test, target_os = "linux"))]
fn should_apply_webkit_override(current: Option<&std::ffi::OsStr>) -> bool {
    match current {
        Some(value) => value.to_string_lossy().trim().is_empty(),
        None => true,
    }
}

// Pure decision: which variables to set, given a way to read the environment.
// Nothing by default; with `MERMARK_SOFTWARE_RENDERING` on, each of the two
// WebKit variables the user did not set. Kept free of `set_var` so tests never
// touch the real process environment.
#[cfg(any(test, target_os = "linux"))]
fn webkit_render_env_changes(
    read_env: impl Fn(&str) -> Option<std::ffi::OsString>,
) -> Vec<StartupEnvOverride> {
    if !software_rendering_requested(read_env(SOFTWARE_RENDERING_VAR).as_deref()) {
        return Vec::new();
    }
    LINUX_WEBKIT_RENDER_OVERRIDES
        .into_iter()
        .filter(|ov| should_apply_webkit_override(read_env(ov.key).as_deref()))
        .collect()
}

// Must run before the first webview spawns and while still single-threaded
// (top of `run`), since `set_var` is only sound before other threads read env.
#[cfg(any(test, target_os = "linux"))]
fn apply_linux_webkit_overrides() {
    for ov in webkit_render_env_changes(|key| std::env::var_os(key)) {
        std::env::set_var(ov.key, ov.value);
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

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init());
    #[cfg(unix)]
    let builder = builder.plugin(hidden_documents::init());

    builder
        .register_uri_scheme_protocol(PRINT_SCHEME, |ctx, _request| {
            let html = ctx
                .app_handle()
                .state::<PrintHtmlState>()
                .0
                .lock()
                .unwrap()
                .clone()
                .unwrap_or_default();
            print_page_response(html)
        })
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(single_instance_builder().callback(|app, args, _cwd| {
            let path = args.into_iter().nth(1).filter(|path| is_supported_markdown_path(path));
            #[cfg(all(unix, not(target_os = "macos")))]
            if let Some(path) = &path {
                hidden_documents::allow_opened_file(app, std::path::Path::new(path), false);
            }
            dispatch_open_files(app, path);
        }).build())
        .manage(Mutex::new(PendingOpenFiles::default()))
        .manage(OpenFilesRegistry(Mutex::new(HashMap::new())))
        .manage(PrintHtmlState(Mutex::new(None)))
        .manage(ai::process::ChildRegistry::new())
        .invoke_handler(guard_app_commands(tauri::generate_handler![
            #[cfg(target_os = "macos")]
            macos_context_menu::prepare_macos_selection_menu,
            #[cfg(unix)]
            hidden_documents::save_scoped_document,
            #[cfg(unix)]
            hidden_documents::remember_hidden_document,
            #[cfg(any(windows, target_os = "linux"))]
            selection_menu::prepare_selection_menu,
            next_pending_open_file,
            create_new_window,
            get_all_windows,
            get_current_window_label,
            is_flatpak,
            is_portable,
            print_document,
            transfer_tab_to_window,
            focus_current_window,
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
            git::git_get_context,
            git::git_checkout_branch,
            git::git_sync,
            git::git_commit,
            git::git_push,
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
        ]))
        .setup(|app| {
            // The main window is built here, not from the config, so that it gets
            // the same navigation rules as every other window.
            if let Some(config) = app.config().app.windows.first().cloned() {
                let builder = WebviewWindowBuilder::from_config(app.handle(), &config)?;
                navigation::guard_window(builder, navigation::dev_url_for_build(app.handle())).build()?;
            }

            if let Some(path) = std::env::args().nth(1).filter(|path| is_supported_markdown_path(path)) {
                #[cfg(all(unix, not(target_os = "macos")))]
                hidden_documents::allow_opened_file(app.handle(), std::path::Path::new(&path), false);
                app.state::<Mutex<PendingOpenFiles>>().lock().unwrap().push(path);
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
                    // Finder delivers document URLs directly on macOS, including
                    // when the app is already running and receives no CLI args.
                    let file_paths: Vec<String> = urls
                        .into_iter()
                        .filter_map(|url| url.to_file_path().ok())
                        .filter_map(|path| {
                            let file_path = path.to_string_lossy();
                            if !is_supported_markdown_path(&file_path) {
                                return None;
                            }
                            // The FS plugin grants dropped files individually. Apply
                            // the same grant to documents explicitly opened in Finder.
                            hidden_documents::allow_opened_file(app, &path, true);
                            Some(file_path.into_owned())
                        })
                        .collect();

                    if !file_paths.is_empty() {
                        dispatch_open_files(app, file_paths);
                    }
                }
                RunEvent::WindowEvent { label, event: WindowEvent::Destroyed, .. } => {
                    let registry = app.state::<OpenFilesRegistry>();
                    registry.0.lock().unwrap().retain(|_, owner| owner.as_str() != label.as_str());
                    if !app.state::<Mutex<PendingOpenFiles>>().lock().unwrap().requests.is_empty() {
                        if let Some(window) = file_open_window(app, Some(&label)) {
                            present_open_file_window(&window);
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
    fn page_orientation_defaults_to_portrait_and_accepts_only_known_values() {
        assert_eq!(parse_page_orientation(None), Ok(PageOrientation::Portrait));
        assert_eq!(parse_page_orientation(Some("portrait")), Ok(PageOrientation::Portrait));
        assert_eq!(parse_page_orientation(Some("landscape")), Ok(PageOrientation::Landscape));
        for bad in ["", "Landscape", "LANDSCAPE", " landscape", "reverse-landscape", "sideways", "landscape\0"] {
            assert!(parse_page_orientation(Some(bad)).is_err(), "{bad:?} must be refused");
        }
    }

    #[test]
    fn print_paper_swaps_the_sides_for_landscape_instead_of_rotating() {
        use PageOrientation::{Landscape, Portrait};
        let cases = [
            ("A4", Portrait, "iso_a4", 210.0, 297.0),
            ("A4", Landscape, "mermark_a4_landscape", 297.0, 210.0),
            ("A3", Portrait, "iso_a3", 297.0, 420.0),
            ("A3", Landscape, "mermark_a3_landscape", 420.0, 297.0),
            ("Letter", Portrait, "na_letter", 215.9, 279.4),
            ("Letter", Landscape, "mermark_letter_landscape", 279.4, 215.9),
            // Anything unknown falls back to A4, as before.
            ("", Portrait, "iso_a4", 210.0, 297.0),
            ("B5", Landscape, "mermark_a4_landscape", 297.0, 210.0),
        ];
        for (size, orientation, name, width_mm, height_mm) in cases {
            let paper = print_paper(size, orientation);
            assert_eq!(paper, PrintPaper { name, width_mm, height_mm }, "{size} {orientation:?}");
        }
    }

    #[test]
    fn print_page_is_served_with_a_policy_that_allows_no_scripts() {
        let response = print_page_response("<p>x</p>".to_string());
        let policy = response
            .headers()
            .get("Content-Security-Policy")
            .expect("the print page carries a policy")
            .to_str()
            .unwrap();
        assert_eq!(policy, PRINT_PAGE_CSP);
        assert!(policy.starts_with("default-src 'none'"));
        assert!(!policy.contains("script-src"));
        assert!(!policy.contains("unsafe-eval"));
        assert_eq!(response.body().as_slice(), b"<p>x</p>");
    }

    // `*` in a window pattern matches any run of characters.
    fn window_pattern_matches(pattern: &str, label: &str) -> bool {
        match pattern.split_once('*') {
            None => pattern == label,
            Some((head, tail)) => {
                label.len() >= head.len() + tail.len() && label.starts_with(head) && label.ends_with(tail)
            }
        }
    }

    #[test]
    fn only_the_print_window_is_refused_the_app_commands() {
        assert!(may_call_app_commands("main"));
        assert!(may_call_app_commands("window-3"));
        assert!(!may_call_app_commands(PRINT_WINDOW_LABEL));
    }

    #[test]
    fn print_window_label_matches_no_capability() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
        let mut checked = 0;
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let capability: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
            for pattern in capability["windows"].as_array().into_iter().flatten().filter_map(|p| p.as_str()) {
                checked += 1;
                assert!(
                    !window_pattern_matches(pattern, PRINT_WINDOW_LABEL),
                    "{} would give the print window the permissions of {}",
                    pattern,
                    path.display()
                );
            }
        }
        assert!(checked > 0, "no window patterns were read");
        assert!(window_pattern_matches("window-*", "window-3"));
        assert!(!window_pattern_matches("window-*", PRINT_WINDOW_LABEL));
    }

    #[test]
    fn open_file_window_order_is_numeric() {
        let mut labels = vec!["window-10", "window-2", "main", "window-1"];
        labels.sort_by_key(|label| window_order_key(label));
        assert_eq!(labels, ["main", "window-1", "window-2", "window-10"]);
    }

    #[test]
    fn pending_open_files_wait_for_each_request_to_complete() {
        let mut queue = PendingOpenFiles::default();
        queue.push("first.md".into());
        queue.push("second.md".into());

        let first = queue.next(None).unwrap();
        assert_eq!(queue.next(None).unwrap().id, first.id);
        let second = queue.next(Some(first.id)).unwrap();
        assert_eq!(second.path, "second.md");
        assert_eq!(queue.next(Some(first.id)).unwrap().id, second.id);
        assert!(queue.next(Some(second.id)).is_none());
    }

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

    fn env_of(pairs: &[(&'static str, &'static str)]) -> impl Fn(&str) -> Option<std::ffi::OsString> {
        let owned: Vec<(String, String)> = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        move |key: &str| owned.iter().find(|(k, _)| k == key).map(|(_, v)| std::ffi::OsString::from(v))
    }

    fn changes(pairs: &[(&'static str, &'static str)]) -> Vec<(&'static str, &'static str)> {
        webkit_render_env_changes(env_of(pairs)).iter().map(|c| (c.key, c.value)).collect()
    }

    const BOTH_ON: [(&str, &str); 2] = [
        ("WEBKIT_DISABLE_DMABUF_RENDERER", "1"),
        ("WEBKIT_DISABLE_COMPOSITING_MODE", "1"),
    ];

    #[test]
    fn webkit_rendering_is_left_alone_by_default() {
        assert!(changes(&[]).is_empty());
    }

    #[test]
    fn webkit_rendering_is_left_alone_when_the_fallback_is_off_or_unrecognised() {
        for value in ["", "   ", "0", "false", "no", "off", "2", "maybe"] {
            assert!(
                changes(&[("MERMARK_SOFTWARE_RENDERING", value)]).is_empty(),
                "value {value:?} must not enable the fallback"
            );
        }
    }

    #[test]
    fn software_rendering_fallback_sets_both_webkit_variables() {
        for value in ["1", "true", "TRUE", " yes ", "On"] {
            assert_eq!(
                changes(&[("MERMARK_SOFTWARE_RENDERING", value)]),
                BOTH_ON,
                "value {value:?} must enable the fallback"
            );
        }
    }

    #[test]
    fn software_rendering_fallback_keeps_an_explicit_user_value() {
        assert_eq!(
            changes(&[
                ("MERMARK_SOFTWARE_RENDERING", "1"),
                ("WEBKIT_DISABLE_DMABUF_RENDERER", "0"),
            ]),
            [("WEBKIT_DISABLE_COMPOSITING_MODE", "1")]
        );
        assert_eq!(
            changes(&[
                ("MERMARK_SOFTWARE_RENDERING", "1"),
                ("WEBKIT_DISABLE_COMPOSITING_MODE", "1"),
            ]),
            [("WEBKIT_DISABLE_DMABUF_RENDERER", "1")]
        );
        assert!(changes(&[
            ("MERMARK_SOFTWARE_RENDERING", "1"),
            ("WEBKIT_DISABLE_DMABUF_RENDERER", "0"),
            ("WEBKIT_DISABLE_COMPOSITING_MODE", "0"),
        ])
        .is_empty());
    }

    #[test]
    fn software_rendering_fallback_replaces_blank_webkit_values() {
        assert_eq!(
            changes(&[
                ("MERMARK_SOFTWARE_RENDERING", "1"),
                ("WEBKIT_DISABLE_DMABUF_RENDERER", ""),
                ("WEBKIT_DISABLE_COMPOSITING_MODE", "  "),
            ]),
            BOTH_ON
        );
    }

    #[test]
    fn explicit_webkit_values_alone_are_never_touched() {
        assert!(changes(&[
            ("WEBKIT_DISABLE_DMABUF_RENDERER", "0"),
            ("WEBKIT_DISABLE_COMPOSITING_MODE", "0"),
        ])
        .is_empty());
        assert!(changes(&[
            ("WEBKIT_DISABLE_DMABUF_RENDERER", "1"),
            ("WEBKIT_DISABLE_COMPOSITING_MODE", "1"),
        ])
        .is_empty());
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

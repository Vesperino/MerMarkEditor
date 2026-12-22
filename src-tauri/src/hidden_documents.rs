use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;
use tauri_plugin_fs::FsExt;

// Access to Markdown documents whose path contains a dot-prefixed segment.
// The generic `**` fs capability does not match such segments on Unix, so these
// documents are granted one by one, only from the Rust side, and only for files
// the user handed over (dialog, OS, drop, workspace folder). Grants are kept in
// a private store so they survive a restart.
// The store keeps its original name so existing macOS stores stay valid.
const STORE_NAME: &str = ".finder-file-access.json";
const STAGING_SUFFIX: &str = ".mermark-ai.tmp";

struct DocumentGrants {
    store: PathBuf,
    paths: Mutex<BTreeSet<PathBuf>>,
}

pub fn init() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("mermark-hidden-document-grants")
        .setup(|app, _| {
            let result = restore_grants(app);
            if let Err(error) = result {
                eprintln!("Could not restore saved document access: {error}");
            }
            Ok(())
        })
        .build()
}

fn restore_grants(app: &tauri::AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let store = app.path().app_local_data_dir()?.join(STORE_NAME);
    let scope = app.fs_scope();
    scope.forbid_file(&store)?;

    let saved = read_grants(&store).unwrap_or_else(|error| {
        eprintln!("Could not read saved document access: {error}");
        BTreeSet::new()
    });
    let paths = restorable(saved)
        .into_iter()
        .filter(|path| allow_document(&scope, path).is_ok())
        .collect();
    app.manage(DocumentGrants { store, paths: Mutex::new(paths) });
    Ok(())
}

/// Saved entries are only a hint: each one must still be an absolute, canonical,
/// regular editor document with a dot-prefixed segment.
fn restorable(saved: BTreeSet<PathBuf>) -> BTreeSet<PathBuf> {
    saved
        .into_iter()
        .filter(|path| {
            path.is_absolute()
                && is_hidden_document(path)
                && path.canonicalize().is_ok_and(|resolved| resolved == *path)
                && path.is_file()
        })
        .collect()
}

fn read_grants(store: &Path) -> io::Result<BTreeSet<PathBuf>> {
    // The record is private application state. Refuse links and non-regular
    // files before accepting persisted access from it.
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(store)
    {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(BTreeSet::new()),
        Err(error) => return Err(error),
    };
    let metadata = file.metadata()?;
    // SAFETY: geteuid takes no arguments and has no memory preconditions.
    if !metadata.is_file() || metadata.uid() != unsafe { libc::geteuid() } || metadata.mode() & 0o022 != 0 {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "invalid document access store"));
    }
    Ok(serde_json::from_reader(file)?)
}

fn is_hidden_document(path: &Path) -> bool {
    is_editor_document(path)
        && path.components().any(|part| part.as_os_str().to_string_lossy().starts_with('.'))
}

/// The fixed sibling used for the AI staging copy of a document.
fn staging_sibling(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(STAGING_SUFFIX);
    PathBuf::from(name)
}

/// Grants the document and its staging sibling (exact paths, nothing else).
fn allow_document(scope: &tauri::scope::fs::Scope, path: &Path) -> tauri::Result<()> {
    scope.allow_file(path)?;
    scope.allow_file(staging_sibling(path))
}

/// What a file handed over by the system gets.
#[derive(Debug, PartialEq, Eq)]
enum OpenedAccess {
    /// Nothing: not a supported document, not a regular file, or it does not exist.
    None,
    /// Access to this one file only (no staging copy, nothing remembered).
    File(PathBuf),
    /// Access to the file and its staging copy, remembered across restarts.
    Hidden(PathBuf),
}

/// `plain_documents` says whether the caller also wants access for documents
/// without a dot-prefixed segment (macOS: Finder hands over any document).
fn opened_access(path: &Path, plain_documents: bool) -> OpenedAccess {
    let Ok(path) = path.canonicalize() else { return OpenedAccess::None };
    if !path.to_str().is_some_and(super::is_supported_markdown_path) || !path.is_file() {
        OpenedAccess::None
    } else if is_hidden_document(&path) {
        OpenedAccess::Hidden(path)
    } else if plain_documents {
        OpenedAccess::File(path)
    } else {
        OpenedAccess::None
    }
}

pub fn allow_opened_file(app: &tauri::AppHandle, path: &Path, plain_documents: bool) {
    match opened_access(path, plain_documents) {
        OpenedAccess::None => {}
        OpenedAccess::File(path) => {
            // The same grant a dialog or a drop gives; the save then keeps the
            // file's own metadata instead of replacing the file.
            let _ = app.fs_scope().allow_file(&path);
        }
        OpenedAccess::Hidden(path) => {
            if allow_document(&app.fs_scope(), &path).is_ok() {
                remember(app, path);
            }
        }
    }
}

fn remember(app: &tauri::AppHandle, path: PathBuf) {
    let Some(grants) = app.try_state::<DocumentGrants>() else { return };
    let mut paths = grants.paths.lock().unwrap();
    if paths.insert(path.clone()) {
        if let Err(error) = persist_grants(&grants.store, &paths) {
            paths.remove(&path);
            eprintln!("Could not remember document access: {error}");
        }
    }
}

fn persist_grants(store: &Path, paths: &BTreeSet<PathBuf>) -> io::Result<()> {
    let directory = parent_directory(store)?;
    fs::create_dir_all(directory)?;
    let mut temporary = tempfile::NamedTempFile::new_in(directory)?;
    serde_json::to_writer(&mut temporary, paths)?;
    persist(temporary, store, true)
}

/// Keeps access to a hidden document the webview already may use (it was
/// granted by the dialog, a drop or the OS), so it survives a restart, and
/// grants the fixed AI staging sibling next to it. It never widens access: a
/// path the fs scope does not allow, or that is not a regular editor document
/// with a dot-prefixed segment, is refused.
#[tauri::command]
pub fn remember_hidden_document(app: tauri::AppHandle, file_path: String) -> bool {
    let Some(path) = rememberable(&file_path, |path| app.fs_scope().is_allowed(path)) else {
        return false;
    };
    if allow_document(&app.fs_scope(), &path).is_err() {
        return false;
    }
    remember(&app, path);
    true
}

fn rememberable(file_path: &str, allowed: impl Fn(&Path) -> bool) -> Option<PathBuf> {
    let path = Path::new(file_path).canonicalize().ok()?;
    (path.is_file() && is_hidden_document(&path) && allowed(&path)).then_some(path)
}

// Finder, dialog and drop grants can cover just the document, leaving the
// webview without access to a sibling file needed for an atomic save.
#[tauri::command]
pub async fn save_scoped_document(
    app: tauri::AppHandle,
    file_path: String,
    content: String,
) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || {
        save_document(&file_path, content.as_bytes(), |path| app.fs_scope().is_allowed(path))
    })
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error: io::Error| error.to_string())
}

/// Saves only when the resolved target is an editor document the fs scope allows.
fn save_document(file_path: &str, content: &[u8], allowed: impl Fn(&Path) -> bool) -> io::Result<bool> {
    let path = Path::new(file_path);
    let (path, replace) = match path.canonicalize() {
        Ok(resolved) if resolved.is_file() => (resolved, true),
        Err(error) if error.kind() == io::ErrorKind::NotFound && !path.is_symlink() => {
            let Some(name) = path.file_name() else { return Ok(false) };
            let Ok(directory) = parent_directory(path).and_then(Path::canonicalize) else {
                return Ok(false);
            };
            (directory.join(name), false)
        }
        _ => return Ok(false),
    };
    if !is_editor_document(&path) || !allowed(&path) {
        return Ok(false);
    }
    write_document(&path, content, replace)?;
    Ok(true)
}

fn is_editor_document(path: &Path) -> bool {
    path.file_name().and_then(|name| name.to_str()).is_some_and(|name| {
        super::is_workspace_markdown(name)
            || path.extension().is_some_and(|ext| {
                ext.eq_ignore_ascii_case("txt") || ext.eq_ignore_ascii_case("mermark")
            })
    })
}

fn write_document(path: &Path, content: &[u8], replace: bool) -> io::Result<()> {
    let directory = parent_directory(path)?;
    let mut temporary = if replace {
        // The original file supplies the permissions below.
        tempfile::NamedTempFile::new_in(directory)?
    } else {
        // A new document gets what any new file gets: the kernel applies the
        // umask to this mode when it creates the file.
        tempfile::Builder::new()
            .permissions(fs::Permissions::from_mode(0o666))
            .tempfile_in(directory)?
    };
    if replace {
        copy_metadata(&File::open(path)?, temporary.as_file())?;
    }
    temporary.write_all(content)?;
    persist(temporary, path, replace)
}

#[cfg(not(target_os = "macos"))]
fn copy_metadata(original: &File, temporary: &File) -> io::Result<()> {
    let metadata = original.metadata()?;
    temporary.set_permissions(metadata.permissions())?;
    // Keep the owner when allowed to; an unprivileged user cannot hand a file away.
    // SAFETY: both descriptors stay open for the call.
    let _ = unsafe { libc::fchown(temporary.as_raw_fd(), metadata.uid(), metadata.gid()) };
    Ok(())
}

#[cfg(target_os = "macos")]
fn copy_metadata(original: &File, temporary: &File) -> io::Result<()> {
    // SAFETY: both descriptors stay open for the call. COPYFILE_METADATA
    // preserves ACLs, Unix stat metadata and xattrs without copying content.
    let result = unsafe {
        libc::fcopyfile(
            original.as_raw_fd(),
            temporary.as_raw_fd(),
            std::ptr::null_mut(),
            libc::COPYFILE_METADATA,
        )
    };
    if result != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn parent_directory(path: &Path) -> io::Result<&Path> {
    path.parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing document directory"))
}

fn persist(temporary: tempfile::NamedTempFile, path: &Path, replace: bool) -> io::Result<()> {
    temporary.as_file().sync_all()?;
    let result = if replace { temporary.persist(path) } else { temporary.persist_noclobber(path) };
    result.map_err(|error| error.error)?;
    // The rename has committed. A filesystem that cannot sync its directories
    // should not make the editor report the document as unsaved.
    if let Err(error) = File::open(parent_directory(path)?).and_then(|dir| dir.sync_all()) {
        eprintln!("Could not sync the directory after saving: {error}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn atomic_save_replaces_only_the_document() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("note.md");
        let sibling = directory.path().join("note.md.tmp");
        std::fs::write(&path, "before").unwrap();
        std::fs::write(&sibling, "keep me").unwrap();

        write_document(&path, b"after", true).unwrap();

        assert_eq!(std::fs::read_to_string(path).unwrap(), "after");
        assert_eq!(std::fs::read_to_string(sibling).unwrap(), "keep me");
        assert_eq!(directory.path().read_dir().unwrap().count(), 2);
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn atomic_save_preserves_permissions_ownership_and_extended_attributes() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("tagged.md");
        fs::write(&path, "before").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        let original = File::open(&path).unwrap();
        let metadata = original.metadata().unwrap();
        let name = c"com.mermark.test";
        let value = b"label";
        // SAFETY: the descriptor is open and both pointers refer to live buffers.
        assert_eq!(unsafe {
            libc::fsetxattr(original.as_raw_fd(), name.as_ptr(), value.as_ptr().cast(), value.len(), 0, 0)
        }, 0);

        write_document(&path, b"after", true).unwrap();

        let saved = File::open(&path).unwrap();
        let saved_metadata = saved.metadata().unwrap();
        assert_eq!(saved_metadata.mode(), metadata.mode());
        assert_eq!(saved_metadata.uid(), metadata.uid());
        assert_eq!(saved_metadata.gid(), metadata.gid());
        let mut data = [0u8; 5];
        // SAFETY: the descriptor, C string and output buffer remain live.
        assert_eq!(unsafe {
            libc::fgetxattr(saved.as_raw_fd(), name.as_ptr(), data.as_mut_ptr().cast(), data.len(), 0, 0)
        }, value.len() as isize);
        assert_eq!(&data, value);
    }

    #[test]
    fn a_new_document_gets_the_permissions_of_any_new_file() {
        let directory = tempfile::tempdir().unwrap();
        let ordinary = directory.path().join("ordinary.md");
        let saved = directory.path().join("saved.md");
        fs::write(&ordinary, "text").unwrap();

        write_document(&saved, b"text", false).unwrap();

        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o7777;
        assert_eq!(mode(&saved), mode(&ordinary));
    }

    #[test]
    fn overwriting_a_document_keeps_its_permissions() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("shared.md");
        fs::write(&path, "before").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();

        write_document(&path, b"after", true).unwrap();

        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o7777, 0o640);
        assert_eq!(fs::read_to_string(&path).unwrap(), "after");
    }

    #[test]
    fn a_new_save_does_not_replace_a_file_created_in_the_meantime() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("note.md");
        write_document(&path, b"first", false).unwrap();
        assert_eq!(write_document(&path, b"second", false).unwrap_err().kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read(path).unwrap(), b"first");
    }

    #[test]
    fn finder_grants_can_be_reloaded_but_symlink_stores_are_rejected() {
        let directory = tempfile::tempdir().unwrap();
        let store = directory.path().join("grants.json");
        let paths = BTreeSet::from([directory.path().join(".notes/note.md")]);
        persist_grants(&store, &paths).unwrap();
        assert_eq!(read_grants(&store).unwrap(), paths);

        let link = directory.path().join("link.json");
        symlink(&store, &link).unwrap();
        assert!(read_grants(&link).is_err());
        assert!(read_grants(directory.path()).is_err());
    }

    // A folder whose own name is not dot-prefixed, so visible paths stay visible.
    fn scratch() -> tempfile::TempDir {
        tempfile::Builder::new().prefix("scratch").tempdir().unwrap()
    }

    fn only(allowed: &Path) -> impl Fn(&Path) -> bool + '_ {
        move |path| path == allowed
    }

    #[test]
    fn saves_a_hidden_file_and_a_file_in_hidden_folders_that_were_granted() {
        let guard = scratch();
        let root = guard.path().canonicalize().unwrap();
        let dotfile = root.join(".a.md");
        let nested = root.join(".one/.two/a.md");
        fs::create_dir_all(nested.parent().unwrap()).unwrap();
        fs::write(&dotfile, "old").unwrap();
        fs::write(&nested, "old").unwrap();

        assert!(save_document(dotfile.to_str().unwrap(), b"new", only(&dotfile)).unwrap());
        assert!(save_document(nested.to_str().unwrap(), b"new", only(&nested)).unwrap());
        assert_eq!(fs::read_to_string(&dotfile).unwrap(), "new");
        assert_eq!(fs::read_to_string(&nested).unwrap(), "new");
        // No temporary file is left behind.
        assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
        assert_eq!(fs::read_dir(nested.parent().unwrap()).unwrap().count(), 1);
    }

    #[test]
    fn saves_a_new_file_at_a_granted_hidden_path() {
        let guard = scratch();
        let root = guard.path().canonicalize().unwrap();
        fs::create_dir_all(root.join(".d")).unwrap();
        let target = root.join(".d/new.md");
        assert!(save_document(target.to_str().unwrap(), b"first", only(&target)).unwrap());
        assert_eq!(fs::read_to_string(&target).unwrap(), "first");
    }

    #[test]
    fn refuses_a_path_that_was_never_granted() {
        let guard = scratch();
        let root = guard.path().canonicalize().unwrap();
        let ungranted = root.join(".ssh/notes.md");
        fs::create_dir_all(ungranted.parent().unwrap()).unwrap();
        fs::write(&ungranted, "keep").unwrap();
        let other = root.join("other.md");

        assert!(!save_document(ungranted.to_str().unwrap(), b"x", only(&other)).unwrap());
        assert!(!save_document(root.join(".ssh/new.md").to_str().unwrap(), b"x", only(&other)).unwrap());
        assert_eq!(fs::read_to_string(&ungranted).unwrap(), "keep");
        assert!(!root.join(".ssh/new.md").exists());
    }

    #[test]
    fn refuses_other_file_types_and_links_to_ungranted_targets() {
        let guard = scratch();
        let root = guard.path().canonicalize().unwrap();
        let rc = root.join(".bashrc");
        fs::write(&rc, "keep").unwrap();
        assert!(!save_document(rc.to_str().unwrap(), b"x", |_| true).unwrap());
        assert!(!save_document(root.join(".x.sh").to_str().unwrap(), b"x", |_| true).unwrap());

        let granted = root.join(".link.md");
        symlink(&rc, &granted).unwrap();
        // The grant is for the link name; the resolved target is not granted.
        assert!(!save_document(granted.to_str().unwrap(), b"x", only(&granted)).unwrap());
        assert_eq!(fs::read_to_string(&rc).unwrap(), "keep");

        // A dangling link as a new target is refused too.
        let dangling = root.join(".dangling.md");
        symlink(root.join("missing/target.md"), &dangling).unwrap();
        assert!(!save_document(dangling.to_str().unwrap(), b"x", |_| true).unwrap());
    }

    #[test]
    fn remembers_only_allowed_hidden_regular_documents() {
        let guard = scratch();
        let root = guard.path().canonicalize().unwrap();
        let hidden = root.join(".n/a.md");
        fs::create_dir_all(hidden.parent().unwrap()).unwrap();
        fs::write(&hidden, "x").unwrap();
        let visible = root.join("v.md");
        fs::write(&visible, "x").unwrap();
        let rc = root.join(".bashrc");
        fs::write(&rc, "x").unwrap();
        let link = root.join(".link.md");
        symlink(&rc, &link).unwrap();

        assert_eq!(rememberable(hidden.to_str().unwrap(), |_| true), Some(hidden.clone()));
        assert_eq!(rememberable(hidden.to_str().unwrap(), |_| false), None);
        assert_eq!(rememberable(visible.to_str().unwrap(), |_| true), None);
        assert_eq!(rememberable(rc.to_str().unwrap(), |_| true), None);
        assert_eq!(rememberable(root.join(".n").to_str().unwrap(), |_| true), None);
        assert_eq!(rememberable(link.to_str().unwrap(), |path| path == link), None);
        assert_eq!(rememberable(root.join(".n/gone.md").to_str().unwrap(), |_| true), None);
    }

    #[test]
    fn a_system_opened_plain_document_gets_a_file_grant_only_where_requested() {
        let guard = scratch();
        let root = guard.path().canonicalize().unwrap();
        let plain = root.join("note.md");
        fs::write(&plain, "x").unwrap();

        // macOS: every supported document handed over by the system is granted,
        // as the file itself; no staging copy and nothing remembered.
        assert_eq!(opened_access(&plain, true), OpenedAccess::File(plain.clone()));
        // Command line and second instance (Linux): plain documents stay as they were.
        assert_eq!(opened_access(&plain, false), OpenedAccess::None);
    }

    #[test]
    fn a_system_opened_hidden_document_is_granted_and_remembered_either_way() {
        let guard = scratch();
        let root = guard.path().canonicalize().unwrap();
        let hidden = root.join(".n/a.md");
        fs::create_dir_all(hidden.parent().unwrap()).unwrap();
        fs::write(&hidden, "x").unwrap();
        let dot_file = root.join(".todo.md");
        fs::write(&dot_file, "x").unwrap();

        for plain_documents in [true, false] {
            assert_eq!(opened_access(&hidden, plain_documents), OpenedAccess::Hidden(hidden.clone()));
            assert_eq!(opened_access(&dot_file, plain_documents), OpenedAccess::Hidden(dot_file.clone()));
        }
    }

    #[test]
    fn a_system_opened_path_that_is_no_supported_document_gets_nothing() {
        let guard = scratch();
        let root = guard.path().canonicalize().unwrap();
        let other = root.join("image.png");
        fs::write(&other, "x").unwrap();
        let hidden_other = root.join(".secret.png");
        fs::write(&hidden_other, "x").unwrap();
        let folder = root.join("folder.md");
        fs::create_dir(&folder).unwrap();
        let hidden_folder = root.join(".hidden.md");
        fs::create_dir(&hidden_folder).unwrap();

        for plain_documents in [true, false] {
            for path in [&other, &hidden_other, &folder, &hidden_folder, &root.join("gone.md"), &root.join(".gone.md")] {
                assert_eq!(opened_access(path, plain_documents), OpenedAccess::None, "{path:?}");
            }
        }
    }

    #[test]
    fn a_system_opened_link_is_granted_as_its_resolved_target() {
        let guard = scratch();
        let root = guard.path().canonicalize().unwrap();
        let target = root.join("real.md");
        fs::write(&target, "x").unwrap();
        let link = root.join("link.md");
        symlink(&target, &link).unwrap();
        assert_eq!(opened_access(&link, true), OpenedAccess::File(target));
    }

    #[test]
    fn the_staging_sibling_is_the_fixed_name_next_to_the_document() {
        assert_eq!(staging_sibling(Path::new("/h/.n/a.md")), PathBuf::from("/h/.n/a.md.mermark-ai.tmp"));
    }

    #[test]
    fn saved_access_is_revalidated_on_load() {
        let guard = scratch();
        let root = guard.path().canonicalize().unwrap();
        let good = root.join(".n/a.md");
        fs::create_dir_all(good.parent().unwrap()).unwrap();
        fs::write(&good, "x").unwrap();
        let visible = root.join("v.md");
        fs::write(&visible, "x").unwrap();
        let rc = root.join(".bashrc");
        fs::write(&rc, "x").unwrap();
        let link = root.join(".link.md");
        symlink(&good, &link).unwrap();
        let dir = root.join(".dir.md");
        fs::create_dir(&dir).unwrap();

        let saved = BTreeSet::from([
            good.clone(), visible, rc, link, dir,
            root.join(".gone.md"), PathBuf::from(".relative.md"), root.join(".n/../.n/a.md"),
        ]);
        assert_eq!(restorable(saved), BTreeSet::from([good]));
    }
}

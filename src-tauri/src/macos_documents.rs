use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;
use tauri_plugin_fs::FsExt;

struct FinderGrants {
    store: PathBuf,
    paths: Mutex<BTreeSet<PathBuf>>,
}

pub fn init() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("mermark-finder-grants")
        .setup(|app, _| {
            let result = restore_grants(app);
            if let Err(error) = result {
                eprintln!("Could not restore Finder file access: {error}");
            }
            Ok(())
        })
        .build()
}

fn restore_grants(app: &tauri::AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let store = app.path().app_local_data_dir()?.join(".finder-file-access.json");
    let scope = app.fs_scope();
    scope.forbid_file(&store)?;

    let paths = read_grants(&store).unwrap_or_else(|error| {
        eprintln!("Could not read saved Finder file access: {error}");
        BTreeSet::new()
    })
        .into_iter()
        .filter(|path| {
            path.is_absolute()
                && is_hidden_markdown(path)
                && path.canonicalize().is_ok_and(|resolved| resolved == *path)
                && path.is_file()
                && scope.allow_file(path).is_ok()
        })
        .collect();
    app.manage(FinderGrants { store, paths: Mutex::new(paths) });
    Ok(())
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
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "invalid Finder access store"));
    }
    Ok(serde_json::from_reader(file)?)
}

fn is_hidden_markdown(path: &Path) -> bool {
    path.to_str().is_some_and(super::is_supported_markdown_path)
        && path.components().any(|part| part.as_os_str().to_string_lossy().starts_with('.'))
}

pub fn allow_opened_file(app: &tauri::AppHandle, path: &Path) {
    let Ok(path) = path.canonicalize() else { return };
    if !path.to_str().is_some_and(super::is_supported_markdown_path)
        || !path.is_file()
        || app.fs_scope().allow_file(&path).is_err()
        || !is_hidden_markdown(&path)
    {
        return;
    }
    let Some(grants) = app.try_state::<FinderGrants>() else { return };
    let mut paths = grants.paths.lock().unwrap();
    if paths.insert(path.clone()) {
        if let Err(error) = persist_grants(&grants.store, &paths) {
            paths.remove(&path);
            eprintln!("Could not remember Finder file access: {error}");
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

// Finder, dialog and drop grants can cover just the document, leaving the
// webview without access to a sibling file needed for an atomic save.
#[tauri::command]
pub async fn save_scoped_document(
    app: tauri::AppHandle,
    file_path: String,
    content: String,
) -> Result<bool, String> {
    tokio::task::spawn_blocking(move || {
        let path = Path::new(&file_path);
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
        if !is_editor_document(&path) || !app.fs_scope().is_allowed(&path) {
            return Ok(false);
        }
        write_document(&path, content.as_bytes(), replace)?;
        Ok(true)
    })
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error: io::Error| error.to_string())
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
    let mut temporary = tempfile::NamedTempFile::new_in(parent_directory(path)?)?;
    if replace {
        copy_metadata(&File::open(path)?, temporary.as_file())?;
    }
    temporary.write_all(content)?;
    persist(temporary, path, replace)
}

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
    use std::os::unix::fs::{symlink, PermissionsExt};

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
}

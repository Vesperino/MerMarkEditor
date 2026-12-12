use std::collections::HashSet;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;
use tauri_plugin_fs::FsExt;

#[derive(Default)]
pub struct FinderDocuments(Mutex<HashSet<PathBuf>>);

pub fn allow_opened_file(app: &tauri::AppHandle, path: &Path) {
    if let Ok(path) = path.canonicalize() {
        if path.is_file() && app.fs_scope().allow_file(&path).is_ok() {
            app.state::<FinderDocuments>().0.lock().unwrap().insert(path);
        }
    }
}

// A Finder grant covers the document itself. For files in hidden folders the
// webview may lack scope for the sibling file needed for an atomic save.
#[tauri::command]
pub async fn save_finder_document(
    app: tauri::AppHandle,
    state: tauri::State<'_, FinderDocuments>,
    file_path: String,
    content: String,
) -> Result<bool, String> {
    let Ok(path) = Path::new(&file_path).canonicalize() else { return Ok(false) };
    if !state.0.lock().unwrap().contains(&path) || !app.fs_scope().is_allowed(&path) {
        return Ok(false);
    }

    tokio::task::spawn_blocking(move || write_document(&path, content.as_bytes()))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())?;
    Ok(true)
}

fn write_document(path: &Path, content: &[u8]) -> io::Result<()> {
    let directory = path.parent().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing document directory"))?;
    let permissions = path.metadata()?.permissions();
    let mut temporary = tempfile::NamedTempFile::new_in(directory)?;
    temporary.write_all(content)?;
    temporary.as_file().set_permissions(permissions)?;
    temporary.as_file().sync_all()?;
    temporary.persist(path).map_err(|error| error.error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_save_replaces_only_the_document() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("note.md");
        let sibling = directory.path().join("note.md.tmp");
        std::fs::write(&path, "before").unwrap();
        std::fs::write(&sibling, "keep me").unwrap();

        write_document(&path, b"after").unwrap();

        assert_eq!(std::fs::read_to_string(path).unwrap(), "after");
        assert_eq!(std::fs::read_to_string(sibling).unwrap(), "keep me");
        assert_eq!(directory.path().read_dir().unwrap().count(), 2);
    }
}

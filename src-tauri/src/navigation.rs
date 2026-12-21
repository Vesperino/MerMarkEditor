//! Decides which pages a webview may load. The app only ever shows its own
//! pages, so every other address (web, `file:`, `data:`, `javascript:`, ...) is
//! refused and links to the outside go through the app's own link handling.

use crate::PRINT_SCHEME;
use tauri::webview::NewWindowResponse;
use tauri::{Manager, Runtime, Url, WebviewWindowBuilder};

/// Host name that Tauri serves the bundled front end from on Windows/Android.
const APP_HOST: &str = "tauri.localhost";
/// Scheme of the app's own pages on macOS/Linux (`tauri://localhost`).
const APP_SCHEME: &str = "tauri";

fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

/// `true` when `url` is one of the app's own pages. `dev_url` is the dev
/// server's address and must only be given in debug builds.
pub fn is_allowed_navigation(url: &Url, dev_url: Option<&Url>) -> bool {
    if dev_url.is_some_and(|dev| same_origin(url, dev)) {
        return true;
    }
    if !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return false;
    }
    let host = url.host_str().unwrap_or("");
    let print_host = format!("{PRINT_SCHEME}.localhost");
    match url.scheme() {
        APP_SCHEME | PRINT_SCHEME => host == "localhost",
        "http" | "https" => host == APP_HOST || host == print_host,
        _ => false,
    }
}

/// Applies the navigation rules to a window that is about to be built: it may
/// only load the app's own pages and can never open another window.
pub fn guard_window<'a, R: Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
    dev_url: Option<Url>,
) -> WebviewWindowBuilder<'a, R, M> {
    builder
        .on_navigation(move |url| is_allowed_navigation(url, dev_url.as_ref()))
        .on_new_window(|_url, _features| NewWindowResponse::Deny)
}

/// The dev server's address, only in debug builds.
pub fn dev_url_for_build<R: Runtime, M: Manager<R>>(manager: &M) -> Option<Url> {
    if cfg!(debug_assertions) {
        manager.config().build.dev_url.clone()
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn allows_the_apps_own_pages() {
        for u in [
            "tauri://localhost/",
            "tauri://localhost/index.html?file=a%20b.md",
            "http://tauri.localhost/",
            "https://tauri.localhost/index.html",
            "mermarkprint://localhost/",
            "http://mermarkprint.localhost/",
        ] {
            assert!(is_allowed_navigation(&url(u), None), "{u} should be allowed");
        }
    }

    #[test]
    fn refuses_everything_else() {
        for u in [
            "https://example.com/",
            "http://example.com/",
            "https://tauri.localhost.example.com/",
            "https://example.com/tauri.localhost",
            "http://tauri.localhost:8080/",
            "http://user@tauri.localhost/",
            "http://localhost:1420/",
            "http://127.0.0.1/",
            "file:///C:/Windows/win.ini",
            "data:text/html,<p>x</p>",
            "javascript:alert(1)",
            "blob:http://tauri.localhost/1234",
            "about:blank",
            "ftp://tauri.localhost/",
            "mermark://open",
        ] {
            assert!(!is_allowed_navigation(&url(u), None), "{u} should be refused");
        }
    }

    #[test]
    fn dev_server_is_allowed_only_when_given() {
        let dev = url("http://localhost:1420");
        assert!(is_allowed_navigation(&url("http://localhost:1420/"), Some(&dev)));
        assert!(is_allowed_navigation(&url("http://localhost:1420/index.html?file=x"), Some(&dev)));
        assert!(!is_allowed_navigation(&url("http://localhost:1421/"), Some(&dev)));
        assert!(!is_allowed_navigation(&url("https://localhost:1420/"), Some(&dev)));
        assert!(!is_allowed_navigation(&url("http://localhost:1420/"), None));
        assert!(is_allowed_navigation(&url("tauri://localhost/"), Some(&dev)));
    }
}

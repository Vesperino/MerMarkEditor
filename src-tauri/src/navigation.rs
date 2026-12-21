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

/// What the webview reports for the document of an `<iframe srcdoc>`. WebKit
/// asks the navigation handler about it too, because the handler is called for
/// frames as well as for the window. Such a document has no address of its own:
/// it is the text the page itself put in the attribute, it inherits the page's
/// security policy and it cannot be loaded from outside.
const SRCDOC_URL: &str = "about:srcdoc";

/// `true` when `url` is one of the app's own pages. `dev_url` is the dev
/// server's address and must only be given in debug builds.
pub fn is_allowed_navigation(url: &Url, dev_url: Option<&Url>) -> bool {
    is_allowed_navigation_on(url, dev_url, cfg!(any(windows, target_os = "android")))
}

/// Windows and Android serve the app's pages as `http://<name>.localhost`;
/// the other platforms use `<name>://localhost`. Only the form of the running
/// platform is accepted (the app never turns on the `https` form).
fn is_allowed_navigation_on(url: &Url, dev_url: Option<&Url>, host_form: bool) -> bool {
    if url.as_str() == SRCDOC_URL {
        return true;
    }
    if dev_url.is_some_and(|dev| same_origin(url, dev)) {
        return true;
    }
    if !url.username().is_empty() || url.password().is_some() || url.port().is_some() {
        return false;
    }
    let host = url.host_str().unwrap_or("");
    let print_host = format!("{PRINT_SCHEME}.localhost");
    match (host_form, url.scheme()) {
        (true, "http") => host == APP_HOST || host == print_host,
        (false, APP_SCHEME | PRINT_SCHEME) => host == "localhost",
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

    const HOST_FORM: bool = true;
    const SCHEME_FORM: bool = false;

    #[test]
    fn allows_the_apps_own_pages() {
        for u in [
            "http://tauri.localhost/",
            "http://tauri.localhost/index.html?file=a%20b.md",
            "http://mermarkprint.localhost/",
        ] {
            assert!(is_allowed_navigation_on(&url(u), None, HOST_FORM), "{u} should be allowed on Windows");
        }
        for u in [
            "tauri://localhost/",
            "tauri://localhost/index.html?file=a%20b.md",
            "mermarkprint://localhost/",
        ] {
            assert!(is_allowed_navigation_on(&url(u), None, SCHEME_FORM), "{u} should be allowed on macOS and Linux");
        }
    }

    #[test]
    fn allows_the_document_of_an_inline_frame() {
        let dev = url("http://localhost:1420");
        for host_form in [HOST_FORM, SCHEME_FORM] {
            assert!(is_allowed_navigation_on(&url("about:srcdoc"), None, host_form));
            assert!(is_allowed_navigation_on(&url("about:srcdoc"), Some(&dev), host_form));
        }
    }

    #[test]
    fn refuses_other_documents_that_have_no_address_of_their_own() {
        for u in [
            "about:blank",
            "about:srcdoc#x",
            "about:srcdoc?x",
            "about:srcdoc/x",
            "about:srcdocs",
            "about:config",
            "blob:tauri://localhost/5f1c1c0a-2f6b-4a1e-9a55-0d6a1a9c2b11",
            "blob:mermarkprint://localhost/5f1c1c0a-2f6b-4a1e-9a55-0d6a1a9c2b11",
            "blob:https://example.com/5f1c1c0a-2f6b-4a1e-9a55-0d6a1a9c2b11",
            "blob:null/5f1c1c0a-2f6b-4a1e-9a55-0d6a1a9c2b11",
            "data:text/html;base64,PHA+eDwvcD4=",
            "javascript:void(0)",
        ] {
            for host_form in [HOST_FORM, SCHEME_FORM] {
                assert!(!is_allowed_navigation_on(&url(u), None, host_form), "{u} should be refused");
            }
        }
    }

    #[test]
    fn accepts_only_the_form_of_the_running_platform() {
        for u in ["tauri://localhost/", "mermarkprint://localhost/"] {
            assert!(!is_allowed_navigation_on(&url(u), None, HOST_FORM), "{u} should be refused on Windows");
        }
        for u in ["http://tauri.localhost/", "http://mermarkprint.localhost/"] {
            assert!(!is_allowed_navigation_on(&url(u), None, SCHEME_FORM), "{u} should be refused on macOS and Linux");
        }
    }

    #[test]
    fn refuses_the_secure_form_the_app_does_not_serve() {
        for u in [
            "https://tauri.localhost/",
            "https://tauri.localhost/index.html",
            "https://mermarkprint.localhost/",
        ] {
            for host_form in [HOST_FORM, SCHEME_FORM] {
                assert!(!is_allowed_navigation_on(&url(u), None, host_form), "{u} should be refused");
            }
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
            for host_form in [HOST_FORM, SCHEME_FORM] {
                assert!(!is_allowed_navigation_on(&url(u), None, host_form), "{u} should be refused");
            }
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
        assert!(is_allowed_navigation_on(&url("tauri://localhost/"), Some(&dev), SCHEME_FORM));
        assert!(is_allowed_navigation_on(&url("http://tauri.localhost/"), Some(&dev), HOST_FORM));
    }
}

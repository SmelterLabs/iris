//! Where the main window may go. It holds Iris itself, so a page from anywhere else must never
//! take its place: links open in the browser, and the frontend cancels what would navigate. This
//! is the second line, for whatever gets past that.

use tauri::Url;

/// True when the main window may go to `url`: a page of Iris, or an address such as `mailto:`
/// that the system hands to another app without leaving the page.
pub fn stays_in_iris(url: &Url, dev_url: Option<&Url>) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => {
            url.host_str() == Some("tauri.localhost") && url.port().is_none()
                || dev_url.is_some_and(|dev| dev.origin() == url.origin())
        }
        "about" => url.path() == "blank",
        "blob" => Url::parse(url.path())
            .is_ok_and(|inner| inner.scheme() != "blob" && stays_in_iris(&inner, dev_url)),
        "file" | "data" | "ftp" | "javascript" | "filesystem" | "view-source" => false,
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stays(url: &str, dev: Option<&str>) -> bool {
        let dev = dev.map(|dev| Url::parse(dev).unwrap());
        stays_in_iris(&Url::parse(url).unwrap(), dev.as_ref())
    }

    #[test]
    fn iris_loads_its_own_pages() {
        for url in [
            "http://tauri.localhost/",
            "https://tauri.localhost/index.html?x=1#y",
            "tauri://localhost/",
            "about:blank",
            "blob:http://tauri.localhost/6f1c",
        ] {
            assert!(stays(url, None), "{url}");
        }
        assert!(stays("http://localhost:1420/", Some("http://localhost:1420")));
    }

    #[test]
    fn no_other_page_takes_the_window() {
        for url in [
            "https://example.com/",
            "http://localhost:1420/",
            "http://tauri.localhost.example.com/",
            "http://tauri.localhost:8080/",
            "http://tauri.localhost@example.com/",
            "tauri://example.com/",
            "blob:https://example.com/6f1c",
            "file:///C:/workspace/page.html",
            "file://host-local/share/page.html",
            "data:text/html,hello",
        ] {
            assert!(!stays(url, None), "{url}");
        }
        assert!(!stays("http://localhost:1421/", Some("http://localhost:1420")));
    }

    #[test]
    fn mail_and_phone_links_reach_their_apps() {
        assert!(stays("mailto:alex@example.com", None));
        assert!(stays("tel:+15550100", None));
    }
}

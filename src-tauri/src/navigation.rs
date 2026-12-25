//! Where the main window may go. It holds Iris itself, so a page from anywhere else must never
//! take its place: links open in the browser, and the frontend cancels what would navigate. This
//! is the second line, for whatever gets past that.

use tauri::Url;

/// True when the main window may go to `url`: a page of Iris, or a mail or phone link, which the
/// system hands to another app without leaving the page. Everything else is refused, also a scheme
/// nobody thought of. Pages embedded in Iris are frames, which WebView2 does not ask about.
pub fn stays_in_iris(url: &Url, dev_url: Option<&Url>) -> bool {
    match url.scheme() {
        "mailto" | "tel" => true,
        "about" => url.path() == "blank",
        // A file Iris made in memory carries the address of the page that made it.
        "blob" => Url::parse(url.path()).is_ok_and(|page| is_iris_page(&page, dev_url)),
        _ => is_iris_page(url, dev_url),
    }
}

fn is_iris_page(url: &Url, dev_url: Option<&Url>) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => {
            url.host_str() == Some("tauri.localhost") && url.port().is_none()
                || dev_url.is_some_and(|dev| dev.origin() == url.origin())
        }
        _ => false,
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
            "blob:mailto:alex@example.com",
            "blob:about:blank",
        ] {
            assert!(!stays(url, None), "{url}");
        }
        assert!(!stays("http://localhost:1421/", Some("http://localhost:1420")));
    }

    #[test]
    fn a_scheme_iris_does_not_use_is_refused() {
        for url in [
            "made-up-scheme:anything",
            "made-up-scheme://tauri.localhost/",
            "made-up-scheme://localhost/",
            "ws://tauri.localhost/",
            "about:settings",
            "ftp://example.com/file",
            "javascript:void(0)",
            "view-source:http://tauri.localhost/",
        ] {
            assert!(!stays(url, None), "{url}");
            assert!(!stays(url, Some("http://localhost:1420")), "{url}");
        }
    }

    #[test]
    fn mail_and_phone_links_reach_their_apps() {
        assert!(stays("mailto:alex@example.com", None));
        assert!(stays("tel:+15550100", None));
    }
}

/// The rule in a real, hidden window: what Iris embeds still opens, and the window stays.
#[cfg(all(test, windows, feature = "desktop"))]
mod window_tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    type Log = Arc<Mutex<Vec<String>>>;

    /// Stands in for Iris: a page from an agent, a sandbox, a PDF and a picture, embedded as the
    /// Artifacts and Sandbox tabs do it. Once all are open it tries to leave, then reports.
    const PAGE: &str = r#"<!doctype html><body><script>
const seen = (what) => { new Image().src = '/seen/' + what; };
const opened = [];
const embed = (tag, what, set) => opened.push(new Promise((done) => {
  const element = document.createElement(tag);
  element.onload = () => { seen(what); done(); };
  set(element);
  document.body.append(element);
}));
const file = (text, type) => URL.createObjectURL(new Blob([text], { type }));
embed('iframe', 'page', (f) => {
  f.sandbox = 'allow-scripts';
  f.srcdoc = `<script>new Image().src = '${location.origin}/seen/page-script'<\/script>`;
});
embed('iframe', 'sandbox', (f) => {
  f.sandbox = 'allow-scripts allow-same-origin allow-forms allow-popups';
  f.src = 'OTHER/sandbox';
});
embed('iframe', 'pdf', (f) => { f.src = file('%PDF-1.4\n%%EOF', 'application/pdf'); });
embed('img', 'picture', (i) => {
  i.src = file('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>', 'image/svg+xml');
});
const pause = () => new Promise((done) => setTimeout(done, 500));
Promise.all(opened).then(pause)
  .then(() => { location.href = 'OTHER/window'; }).then(pause)
  .then(() => { location.href = 'made-up-scheme:anything'; }).then(pause)
  .then(() => seen('end'));
</script></body>"#;

    fn answer(mut stream: TcpStream, page: &str, log: &Log) {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let mut request = Vec::new();
        let mut chunk = [0; 2048];
        while !request.windows(4).any(|end| end == b"\r\n\r\n") {
            match stream.read(&mut chunk) {
                Ok(count) if count > 0 => request.extend_from_slice(&chunk[..count]),
                _ => return,
            }
        }
        let request = String::from_utf8_lossy(&request).into_owned();
        let path = request.split(' ').nth(1).unwrap_or_default().to_string();
        let body = if path == "/" { page } else { "<p>embedded</p>" };
        let _ = write!(
            stream,
            "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        );
        log.lock().unwrap().push(path);
    }

    fn serve(listener: TcpListener, page: String) -> Log {
        let log = Log::default();
        let (entries, page) = (log.clone(), Arc::new(page));
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let (entries, page) = (entries.clone(), page.clone());
                std::thread::spawn(move || answer(stream, &page, &entries));
            }
        });
        log
    }

    #[test]
    fn embedded_pages_open_and_the_window_stays() {
        let iris = TcpListener::bind("127.0.0.1:0").unwrap();
        let other = TcpListener::bind("127.0.0.1:0").unwrap();
        let iris_url = Url::parse(&format!("http://{}/", iris.local_addr().unwrap())).unwrap();
        let other_url = format!("http://{}", other.local_addr().unwrap());
        let iris_log = serve(iris, PAGE.replace("OTHER", &other_url));
        let other_log = serve(other, String::new());

        let asked = Log::default();
        let profile = tempfile::tempdir().unwrap();
        let app = tauri::Builder::<tauri::Wry>::default()
            .any_thread()
            .build(tauri::generate_context!())
            .unwrap();
        let (asked_by_window, dev_url) = (asked.clone(), iris_url.clone());
        let _window = tauri::WebviewWindowBuilder::new(
            &app,
            "navigation-test",
            tauri::WebviewUrl::External(iris_url.clone()),
        )
        .visible(false)
        .data_directory(profile.path().to_path_buf())
        .on_navigation(move |url| {
            asked_by_window.lock().unwrap().push(url.to_string());
            stays_in_iris(url, Some(&dev_url))
        })
        .build()
        .unwrap();

        let (handle, reports) = (app.handle().clone(), iris_log.clone());
        std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(40);
            while Instant::now() < deadline && !reports.lock().unwrap().iter().any(|path| path == "/seen/end") {
                std::thread::sleep(Duration::from_millis(50));
            }
            handle.exit(0);
        });
        app.run_return(|_, _| {});

        let reports = iris_log.lock().unwrap().clone();
        for what in ["page", "page-script", "sandbox", "pdf", "picture", "end"] {
            assert!(reports.contains(&format!("/seen/{what}")), "{what} is missing in {reports:?}");
        }
        assert!(other_log.lock().unwrap().iter().any(|path| path == "/sandbox"));
        // The frames were never put to the rule; the two attempts to leave were, and as "end" came
        // after them, the page was still there. (WebView2 may already request a page it then drops.)
        assert_eq!(
            *asked.lock().unwrap(),
            [iris_url.to_string(), format!("{other_url}/window"), "made-up-scheme:anything".to_string()]
        );
    }
}

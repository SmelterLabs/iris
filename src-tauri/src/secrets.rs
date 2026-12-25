use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use thiserror::Error;

#[cfg(feature = "desktop")]
const KEYRING_SERVICE: &str = "dev.iris.desktop";

#[derive(Debug, Error)]
pub enum SecretError {
    #[error("invalid secret reference: {0}")]
    InvalidRef(String),
    #[error("OS credential store error for '{secret_ref}': {message}")]
    Keyring { secret_ref: String, message: String },
    #[error("secrets file: {0}")]
    File(String),
}

pub trait SecretStore: Send + Sync {
    fn get_secret(&self, secret_ref: &str) -> Result<Option<String>, SecretError>;
    fn set_secret(&self, secret_ref: &str, value: &str) -> Result<(), SecretError>;
    fn delete_secret(&self, secret_ref: &str) -> Result<(), SecretError>;

    fn has_secret(&self, secret_ref: &str) -> Result<bool, SecretError> {
        Ok(self
            .get_secret(secret_ref)?
            .map(|v| !v.trim().is_empty())
            .unwrap_or(false))
    }
}

/// Resolves gateway bearer tokens exclusively inside Rust via the OS credential store
/// (Windows Credential Manager, macOS Keychain, Linux Secret Service) or an explicit
/// `env:VAR_NAME` reference. Raw secrets never cross the IPC boundary.
#[cfg(feature = "desktop")]
#[derive(Debug, Default)]
pub struct OsSecretStore;

#[cfg(feature = "desktop")]
impl OsSecretStore {
    pub fn new() -> Self {
        Self
    }

    fn entry(secret_ref: &str) -> Result<keyring::Entry, SecretError> {
        let trimmed = secret_ref.trim();
        if trimmed.is_empty() {
            return Err(SecretError::InvalidRef(
                "secretRef cannot be empty".to_string(),
            ));
        }
        keyring::Entry::new(KEYRING_SERVICE, trimmed).map_err(|e| SecretError::Keyring {
            secret_ref: trimmed.to_string(),
            message: e.to_string(),
        })
    }
}

#[cfg(feature = "desktop")]
impl SecretStore for OsSecretStore {
    fn get_secret(&self, secret_ref: &str) -> Result<Option<String>, SecretError> {
        let trimmed = secret_ref.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        if let Some(var_name) = trimmed.strip_prefix("env:") {
            let var_name = var_name.trim();
            if var_name.is_empty() {
                return Err(SecretError::InvalidRef(
                    "env: secret reference is missing a variable name".to_string(),
                ));
            }
            return Ok(std::env::var(var_name)
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty()));
        }

        let entry = Self::entry(trimmed)?;
        match entry.get_password() {
            Ok(secret) => {
                let cleaned = secret.trim().to_string();
                if cleaned.is_empty() {
                    Ok(None)
                } else {
                    Ok(Some(cleaned))
                }
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(err) => Err(SecretError::Keyring {
                secret_ref: trimmed.to_string(),
                message: err.to_string(),
            }),
        }
    }

    fn set_secret(&self, secret_ref: &str, value: &str) -> Result<(), SecretError> {
        let trimmed = secret_ref.trim();
        if trimmed.starts_with("env:") {
            return Err(SecretError::InvalidRef(
                "cannot write to an env: secret reference".to_string(),
            ));
        }
        let cleaned = value.trim();
        if cleaned.is_empty() {
            return self.delete_secret(trimmed);
        }
        let entry = Self::entry(trimmed)?;
        entry
            .set_password(cleaned)
            .map_err(|e| SecretError::Keyring {
                secret_ref: trimmed.to_string(),
                message: e.to_string(),
            })
    }

    fn delete_secret(&self, secret_ref: &str) -> Result<(), SecretError> {
        let trimmed = secret_ref.trim();
        if trimmed.starts_with("env:") {
            return Err(SecretError::InvalidRef(
                "cannot delete an env: secret reference".to_string(),
            ));
        }
        let entry = Self::entry(trimmed)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) => Err(SecretError::Keyring {
                secret_ref: trimmed.to_string(),
                message: err.to_string(),
            }),
        }
    }
}

/// File-backed secret store for headless server deployments (`iris-web`) where no
/// desktop OS keyring daemon is running. Stores credentials in a private JSON file
/// (`0600` on Unix, or not at all) beside `config.json` and supports `env:VAR_NAME` references.
#[derive(Debug)]
pub struct FileSecretStore {
    path: PathBuf,
    lock: RwLock<()>,
}

impl FileSecretStore {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            lock: RwLock::new(()),
        }
    }

    pub fn beside_config(config_path: &Path) -> Self {
        let path = config_path
            .parent()
            .map(|dir| dir.join("secrets.json"))
            .unwrap_or_else(|| PathBuf::from("secrets.json"));
        Self::new(path)
    }

    fn error(message: String) -> SecretError {
        SecretError::File(message)
    }

    fn read_map(&self) -> Result<HashMap<String, String>, SecretError> {
        match std::fs::read_to_string(&self.path) {
            Ok(raw) => serde_json::from_str(&raw)
                .map_err(|e| Self::error(format!("it could not be parsed: {e}"))),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
            Err(err) => Err(Self::error(format!("it could not be read: {err}"))),
        }
    }

    /// Applies `change` to the stored secrets and saves them. The lock is held from reading to
    /// writing, so two changes at the same moment cannot undo each other.
    fn update(
        &self,
        change: impl FnOnce(&mut HashMap<String, String>),
    ) -> Result<(), SecretError> {
        let _guard = self
            .lock
            .write()
            .map_err(|_| Self::error("lock poisoned".to_string()))?;
        let before = self.read_map()?;
        let mut map = before.clone();
        change(&mut map);
        if map == before {
            return Ok(());
        }
        if let Some(parent) = self.path.parent() {
            crate::private_files::create_dir_all(parent)
                .map_err(|e| Self::error(format!("its folder could not be created: {e}")))?;
        }
        let body = serde_json::to_string_pretty(&map)
            .map_err(|e| Self::error(format!("it could not be put together: {e}")))?;
        let tmp = self.path.with_extension("json.tmp");
        match crate::private_files::write_secret(&tmp, body.as_bytes()) {
            Ok(()) => std::fs::rename(&tmp, &self.path).map_err(|e| {
                let _ = std::fs::remove_file(&tmp);
                Self::error(format!("it could not be replaced: {e}"))
            }),
            // The stored file is as open as a new one would be. Taking a secret out of it must
            // still work, and leaves less in it than before.
            Err(err)
                if err.kind() == std::io::ErrorKind::Unsupported
                    && map.keys().all(|key| map.get(key) == before.get(key)) =>
            {
                std::fs::write(&self.path, body)
                    .map_err(|e| Self::error(format!("it could not be written: {e}")))
            }
            Err(err) if err.kind() == std::io::ErrorKind::Unsupported => Err(Self::error(format!(
                "the token was not saved: {err}. Keep the Iris config folder on a drive with file permissions, or give the token in an environment variable (env: reference)"
            ))),
            Err(err) => Err(Self::error(format!("it could not be written: {err}"))),
        }
    }
}

impl SecretStore for FileSecretStore {
    fn get_secret(&self, secret_ref: &str) -> Result<Option<String>, SecretError> {
        let trimmed = secret_ref.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        if let Some(var_name) = trimmed.strip_prefix("env:") {
            let var_name = var_name.trim();
            if var_name.is_empty() {
                return Err(SecretError::InvalidRef(
                    "env: secret reference is missing a variable name".to_string(),
                ));
            }
            return Ok(std::env::var(var_name)
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty()));
        }
        let _guard = self
            .lock
            .read()
            .map_err(|_| Self::error("lock poisoned".to_string()))?;
        let map = self.read_map()?;
        Ok(map
            .get(trimmed)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty()))
    }

    fn set_secret(&self, secret_ref: &str, value: &str) -> Result<(), SecretError> {
        let trimmed = secret_ref.trim();
        if trimmed.is_empty() {
            return Err(SecretError::InvalidRef(
                "secretRef cannot be empty".to_string(),
            ));
        }
        if trimmed.starts_with("env:") {
            return Err(SecretError::InvalidRef(
                "cannot write to an env: secret reference".to_string(),
            ));
        }
        let cleaned = value.trim();
        self.update(|map| {
            if cleaned.is_empty() {
                map.remove(trimmed);
            } else {
                map.insert(trimmed.to_string(), cleaned.to_string());
            }
        })
    }

    fn delete_secret(&self, secret_ref: &str) -> Result<(), SecretError> {
        let trimmed = secret_ref.trim();
        if trimmed.starts_with("env:") {
            return Err(SecretError::InvalidRef(
                "cannot delete an env: secret reference".to_string(),
            ));
        }
        self.update(|map| {
            map.remove(trimmed);
        })
    }
}

/// In-memory secret store used for deterministic unit tests.
#[derive(Debug, Default)]
pub struct MemorySecretStore {
    values: RwLock<HashMap<String, String>>,
}

impl MemorySecretStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_secret(self, secret_ref: impl Into<String>, value: impl Into<String>) -> Self {
        if let Ok(mut map) = self.values.write() {
            map.insert(secret_ref.into(), value.into());
        }
        self
    }
}

impl SecretStore for MemorySecretStore {
    fn get_secret(&self, secret_ref: &str) -> Result<Option<String>, SecretError> {
        let map = self.values.read().map_err(|_| SecretError::Keyring {
            secret_ref: secret_ref.to_string(),
            message: "lock poisoned".to_string(),
        })?;
        Ok(map.get(secret_ref).cloned())
    }

    fn set_secret(&self, secret_ref: &str, value: &str) -> Result<(), SecretError> {
        let mut map = self.values.write().map_err(|_| SecretError::Keyring {
            secret_ref: secret_ref.to_string(),
            message: "lock poisoned".to_string(),
        })?;
        if value.trim().is_empty() {
            map.remove(secret_ref);
        } else {
            map.insert(secret_ref.to_string(), value.trim().to_string());
        }
        Ok(())
    }

    fn delete_secret(&self, secret_ref: &str) -> Result<(), SecretError> {
        let mut map = self.values.write().map_err(|_| SecretError::Keyring {
            secret_ref: secret_ref.to_string(),
            message: "lock poisoned".to_string(),
        })?;
        map.remove(secret_ref);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_secret_store_roundtrip() {
        let store = MemorySecretStore::new();
        assert!(!store.has_secret("iris:host:local").unwrap());

        store
            .set_secret("iris:host:local", "  test-bearer-token  ")
            .unwrap();
        assert!(store.has_secret("iris:host:local").unwrap());
        assert_eq!(
            store.get_secret("iris:host:local").unwrap().as_deref(),
            Some("test-bearer-token")
        );

        store.delete_secret("iris:host:local").unwrap();
        assert!(!store.has_secret("iris:host:local").unwrap());
    }

    #[cfg(feature = "desktop")]
    #[test]
    fn env_secret_ref_reads_environment_and_rejects_writes() {
        let store = OsSecretStore::new();
        let var = "IRIS_TEST_SECRET_REF_VALUE";
        std::env::set_var(var, "ephemeral-test-token");
        let got = store.get_secret(&format!("env:{var}")).unwrap();
        std::env::remove_var(var);
        assert_eq!(got.as_deref(), Some("ephemeral-test-token"));

        let err = store.set_secret(&format!("env:{var}"), "nope").unwrap_err();
        assert!(matches!(err, SecretError::InvalidRef(_)));
    }

    #[test]
    fn file_secret_store_roundtrip_and_env_ref() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileSecretStore::beside_config(&dir.path().join("config.json"));
        assert!(!store.has_secret("iris:host:local").unwrap());

        store
            .set_secret("iris:host:local", "  file-bearer-token  ")
            .unwrap();
        assert!(store.has_secret("iris:host:local").unwrap());
        assert_eq!(
            store.get_secret("iris:host:local").unwrap().as_deref(),
            Some("file-bearer-token")
        );

        let var = "IRIS_TEST_FILE_SECRET_ENV";
        std::env::set_var(var, "env-bearer");
        assert_eq!(
            store.get_secret(&format!("env:{var}")).unwrap().as_deref(),
            Some("env-bearer")
        );
        std::env::remove_var(var);

        store.delete_secret("iris:host:local").unwrap();
        assert!(!store.has_secret("iris:host:local").unwrap());
    }

    #[test]
    fn tokens_are_never_written_into_a_file_that_was_there_before() {
        use std::io::Read;

        let dir = tempfile::tempdir().unwrap();
        let tmp = dir.path().join("secrets.json.tmp");
        std::fs::write(&tmp, "left over").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644)).unwrap();
        }
        // Someone else opened the file before the tokens are saved.
        let mut watcher = std::fs::File::open(&tmp).unwrap();

        let store = FileSecretStore::beside_config(&dir.path().join("config.json"));
        store.set_secret("iris:host:local", "made-up-bearer-token").unwrap();

        let mut seen = String::new();
        watcher.read_to_string(&mut seen).unwrap();
        assert_eq!(seen, "left over");
        assert!(!tmp.exists());
        assert_eq!(
            store.get_secret("iris:host:local").unwrap().as_deref(),
            Some("made-up-bearer-token")
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let saved = std::fs::metadata(dir.path().join("secrets.json")).unwrap();
            assert_eq!(saved.permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn secrets_saved_at_the_same_moment_are_all_kept() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileSecretStore::beside_config(&dir.path().join("config.json"));
        std::thread::scope(|scope| {
            for host in 0..8 {
                let store = &store;
                scope.spawn(move || {
                    for round in 0..5 {
                        store.set_secret(&format!("iris:host:{host}-{round}"), "made-up").unwrap();
                    }
                });
            }
        });
        assert_eq!(store.read_map().unwrap().len(), 40);
    }

    #[test]
    fn deleting_a_token_that_is_not_there_writes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileSecretStore::beside_config(&dir.path().join("config.json"));
        store.delete_secret("iris:host:local").unwrap();
        assert!(!dir.path().join("secrets.json").exists());
    }
}

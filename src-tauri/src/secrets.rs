use std::collections::HashMap;
use std::sync::RwLock;
use thiserror::Error;

const KEYRING_SERVICE: &str = "dev.iris.desktop";

#[derive(Debug, Error)]
pub enum SecretError {
    #[error("invalid secret reference: {0}")]
    InvalidRef(String),
    #[error("OS credential store error for '{secret_ref}': {message}")]
    Keyring { secret_ref: String, message: String },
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
/// `env:VAR_NAME` reference. Raw secrets never cross the Tauri IPC boundary.
#[derive(Debug, Default)]
pub struct OsSecretStore;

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
}

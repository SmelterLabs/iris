use iris_lib::secrets::{OsSecretStore, SecretStore};

/// Stores a gateway bearer token in the OS credential store from environment variables
/// (`IRIS_SECRET_REF` and `IRIS_SECRET_VALUE`) so secrets never appear in shell history
/// or config files.
fn main() {
    let secret_ref = std::env::var("IRIS_SECRET_REF").unwrap_or_default();
    let secret_value = std::env::var("IRIS_SECRET_VALUE").unwrap_or_default();
    if secret_ref.trim().is_empty() || secret_value.trim().is_empty() {
        eprintln!("Usage: set IRIS_SECRET_REF and IRIS_SECRET_VALUE environment variables.");
        std::process::exit(2);
    }

    let store = OsSecretStore::new();
    match store.set_secret(&secret_ref, &secret_value) {
        Ok(()) => {
            let has = store.has_secret(&secret_ref).unwrap_or(false);
            println!(
                "Stored secret ref '{}' (len={}, verified={})",
                secret_ref.trim(),
                secret_value.trim().len(),
                has
            );
        }
        Err(err) => {
            eprintln!("Failed to store secret '{}': {err}", secret_ref.trim());
            std::process::exit(1);
        }
    }
}

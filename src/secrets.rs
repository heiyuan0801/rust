//! The master key stays outside SQLite. Upstream credentials use authenticated
//! encryption bound to their normalized destination, downstream keys are hashed.
use crate::ApiError;
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::{
    aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey},
    digest,
    rand::{SecureRandom, SystemRandom},
};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::Path,
};

fn random<const N: usize>() -> [u8; N] {
    let mut value = [0; N];
    SystemRandom::new()
        .fill(&mut value)
        .expect("system random generator unavailable");
    value
}
pub fn random_id() -> String {
    URL_SAFE_NO_PAD.encode(random::<16>())
}
pub fn new_token(prefix: &str) -> String {
    format!("{prefix}{}", URL_SAFE_NO_PAD.encode(random::<32>()))
}
pub fn hash(token: &str) -> [u8; 32] {
    digest::digest(&digest::SHA256, token.as_bytes())
        .as_ref()
        .try_into()
        .unwrap()
}

pub(crate) fn write_private(path: &Path, data: &[u8]) -> Result<()> {
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut f = options.open(path)?;
    f.write_all(data)?;
    f.sync_all()?;
    Ok(())
}

fn load_secret(path: &Path, create: bool, make: impl FnOnce() -> Vec<u8>) -> Result<Vec<u8>> {
    if !path.try_exists()? {
        ensure!(
            create,
            "Missing secret {} for existing gateway. Restore it from backup.",
            path.display()
        );
        write_private(path, &make())?;
    }
    let meta = fs::symlink_metadata(path)?;
    ensure!(meta.is_file(), "Invalid credential file");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        ensure!(
            meta.permissions().mode() & 0o077 == 0,
            "Restrict permissions on {} to the current user",
            path.display()
        );
    }
    Ok(fs::read(path)?)
}
pub fn init(home: &Path, create: bool) -> Result<(Vault, [u8; 32])> {
    let master = load_secret(&home.join("master.key"), create, || random::<32>().to_vec())?;
    let admin = load_secret(&home.join("admin.token"), create, || {
        new_token("wg-admin-").into_bytes()
    })?;
    let token = std::str::from_utf8(&admin)?.trim();
    ensure!(
        token.len() >= 32 && token.is_ascii(),
        "Invalid admin token file"
    );
    Ok((
        Vault::new(&master).context("Invalid master key")?,
        hash(token),
    ))
}
pub struct Vault(LessSafeKey);
impl Vault {
    fn new(bytes: &[u8]) -> Result<Self> {
        let key = UnboundKey::new(&AES_256_GCM, bytes)
            .map_err(|_| anyhow::anyhow!("expected 32 bytes"))?;
        Ok(Self(LessSafeKey::new(key)))
    }
    pub fn seal(&self, key: &str, base: &str) -> Result<Vec<u8>, ApiError> {
        let nonce = random::<12>();
        let mut body = key.as_bytes().to_vec();
        self.0
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(base.as_bytes()),
                &mut body,
            )
            .map_err(|_| ApiError::internal())?;
        let mut sealed = Vec::with_capacity(1 + nonce.len() + body.len());
        sealed.push(1);
        sealed.extend(nonce);
        sealed.extend(body);
        Ok(sealed)
    }
    pub fn open(&self, bytes: &[u8], base: &str) -> Result<String, ApiError> {
        if bytes.len() < 29 || bytes[0] != 1 {
            return Err(ApiError::internal());
        }
        let nonce =
            Nonce::try_assume_unique_for_key(&bytes[1..13]).map_err(|_| ApiError::internal())?;
        let mut body = bytes[13..].to_vec();
        let clear = self
            .0
            .open_in_place(nonce, Aad::from(base.as_bytes()), &mut body)
            .map_err(|_| ApiError::internal())?;
        String::from_utf8(clear.to_vec()).map_err(|_| ApiError::internal())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn round_trip_and_target_binding() {
        let vault = Vault::new(&random::<32>()).unwrap();
        let value = vault.seal("test-only", "https://a.example/v1").unwrap();
        assert_eq!(
            vault.open(&value, "https://a.example/v1").unwrap(),
            "test-only"
        );
        assert!(vault.open(&value, "https://b.example/v1").is_err());
        assert!(vault.open(&[0; 4], "https://a.example/v1").is_err());
    }
}

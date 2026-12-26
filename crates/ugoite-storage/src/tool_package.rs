//! Immutable, Space-scoped storage for Tool Package OCI blobs.

use anyhow::{bail, ensure, Context, Result};
use std::collections::BTreeMap;
use ugoite_domain::tool_package::{
    inspect_tool_package_manifest_v1, validate_tool_package_v1, verify_tool_package_blob,
    BuiltToolPackageV1, ToolPackageDigest, ValidatedToolPackageV1, TOOL_PACKAGE_MAX_MANIFEST_BYTES,
    TOOL_PACKAGE_MAX_TOTAL_BYTES,
};
use ugoite_domain::tool_runtime_profile::validate_tool_package_runtime_v1;

use crate::{ConditionalWriteOutcome, OpendalStorage, StorageBackend};

const TOOL_PACKAGE_BLOB_DIRECTORY: &str = "tool-packages/blobs/sha256";

/// Exact bytes and metadata for one verified package closure.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StoredToolPackageV1 {
    pub manifest_bytes: Vec<u8>,
    pub validated: ValidatedToolPackageV1,
    pub blobs: BTreeMap<ToolPackageDigest, Vec<u8>>,
}

/// Storage adapter for one Space's immutable Tool Package blobs.
///
/// `space_prefix` must identify a single Space inside the configured storage
/// backend. A store is never shared across Spaces, even when their content is
/// identical.
#[derive(Clone)]
pub struct ToolPackageStore {
    backend: OpendalStorage,
    space_prefix: String,
}

impl ToolPackageStore {
    pub fn new(backend: OpendalStorage, space_prefix: impl Into<String>) -> Result<Self> {
        let space_prefix = space_prefix.into();
        validate_space_prefix(&space_prefix)?;
        Ok(Self {
            backend,
            space_prefix,
        })
    }

    /// Store a validated package and read each new or reused blob back exactly.
    pub async fn put_package(
        &self,
        package: &BuiltToolPackageV1,
    ) -> Result<ValidatedToolPackageV1> {
        let validated = validate_tool_package_v1(&package.manifest_bytes, &package.blobs)
            .context("validate Tool Package before storage")?;
        ensure!(
            validated.root_digest == package.root_digest,
            "Tool Package root does not match its manifest bytes"
        );
        validate_tool_package_runtime_v1(&validated, &package.blobs)
            .context("validate Tool Package Runtime Profile before storage")?;

        for (digest, bytes) in &package.blobs {
            self.put_blob(digest, bytes).await?;
        }
        self.put_blob(&package.root_digest, &package.manifest_bytes)
            .await?;
        Ok(validated)
    }

    /// Read a package manifest through its known root and verify its exact bytes.
    pub async fn get_manifest(&self, root: &ToolPackageDigest) -> Result<Vec<u8>> {
        let bytes = self
            .backend
            .read_limited(
                &self.blob_path(root),
                TOOL_PACKAGE_MAX_MANIFEST_BYTES as u64,
            )
            .await
            .with_context(|| format!("read Tool Package manifest {root}"))?;
        ensure!(
            !bytes.is_empty() && bytes.len() <= TOOL_PACKAGE_MAX_MANIFEST_BYTES,
            "stored Tool Package manifest exceeds its size limit"
        );
        verify_tool_package_blob(root, bytes.len() as u64, &bytes)
            .context("stored Tool Package manifest failed integrity verification")?;
        Ok(bytes)
    }

    /// Read and verify every blob reachable from an immutable Package root.
    pub async fn get_package(&self, root: &ToolPackageDigest) -> Result<StoredToolPackageV1> {
        let manifest_bytes = self.get_manifest(root).await?;
        let plan = inspect_tool_package_manifest_v1(&manifest_bytes)?;
        ensure!(
            &plan.root_digest == root,
            "Tool Package root does not match the requested digest"
        );
        let mut descriptors = plan
            .descriptors
            .iter()
            .map(|descriptor| (descriptor.digest.clone(), descriptor.size))
            .collect::<BTreeMap<_, _>>();
        descriptors.insert(plan.config_digest, plan.config_size);
        let mut blobs = BTreeMap::new();
        for (digest, size) in descriptors {
            blobs.insert(digest.clone(), self.get_blob(&digest, size).await?);
        }
        let validated = validate_tool_package_v1(&manifest_bytes, &blobs)?;
        Ok(StoredToolPackageV1 {
            manifest_bytes,
            validated,
            blobs,
        })
    }

    /// Read a config or file blob and verify it against the supplied descriptor size.
    pub async fn get_blob(
        &self,
        digest: &ToolPackageDigest,
        expected_size: u64,
    ) -> Result<Vec<u8>> {
        ensure!(
            expected_size <= TOOL_PACKAGE_MAX_TOTAL_BYTES as u64,
            "stored Tool Package blob exceeds the package size limit"
        );
        let bytes = self
            .backend
            .read_limited(&self.blob_path(digest), expected_size)
            .await
            .with_context(|| format!("read Tool Package blob {digest}"))?;
        verify_tool_package_blob(digest, expected_size, &bytes)
            .context("stored Tool Package blob failed integrity verification")?;
        Ok(bytes)
    }

    /// Store one declared blob after verifying both its size and digest.
    /// Callers must check that the digest belongs to the frozen manifest plan.
    pub async fn put_declared_blob(
        &self,
        digest: &ToolPackageDigest,
        expected_size: u64,
        bytes: &[u8],
    ) -> Result<()> {
        ensure!(
            expected_size <= TOOL_PACKAGE_MAX_TOTAL_BYTES as u64,
            "Tool Package blob exceeds the package size limit"
        );
        verify_tool_package_blob(digest, expected_size, bytes)
            .context("uploaded Tool Package blob failed descriptor verification")?;
        self.put_blob(digest, bytes).await
    }

    async fn put_blob(&self, digest: &ToolPackageDigest, bytes: &[u8]) -> Result<()> {
        verify_tool_package_blob(digest, bytes.len() as u64, bytes)
            .context("refuse to store a Tool Package blob with a mismatched digest")?;
        let path = self.blob_path(digest);
        let parent = path
            .rsplit_once('/')
            .map(|(parent, _)| parent)
            .context("Tool Package blob path has no parent")?;
        self.backend
            .create_dir(&format!("{parent}/"))
            .await
            .with_context(|| format!("prepare Space-local Tool Package storage for {digest}"))?;
        match self
            .backend
            .write_if_absent_outcome(&path, bytes.to_vec())
            .await?
        {
            ConditionalWriteOutcome::Created | ConditionalWriteOutcome::AlreadyExists => {
                self.verify_readback(digest, bytes).await
            }
        }
    }

    async fn verify_readback(&self, digest: &ToolPackageDigest, expected: &[u8]) -> Result<()> {
        let bytes = self
            .backend
            .read_limited(&self.blob_path(digest), expected.len() as u64)
            .await
            .with_context(|| format!("read back immutable Tool Package blob {digest}"))?;
        verify_tool_package_blob(digest, expected.len() as u64, &bytes)
            .context("immutable Tool Package readback failed integrity verification")?;
        ensure!(
            bytes == expected,
            "immutable Tool Package blob bytes differ from the requested content"
        );
        self.backend
            .set_private(&self.blob_path(digest))
            .await
            .with_context(|| format!("protect immutable Tool Package blob {digest}"))?;
        Ok(())
    }

    fn blob_path(&self, digest: &ToolPackageDigest) -> String {
        format!(
            "{}/{TOOL_PACKAGE_BLOB_DIRECTORY}/{}",
            self.space_prefix,
            digest.hex()
        )
    }
}

fn validate_space_prefix(prefix: &str) -> Result<()> {
    if prefix.is_empty() || prefix.starts_with('/') || prefix.ends_with('/') || !prefix.is_ascii() {
        bail!("Tool Package Space prefix must be a relative ASCII storage path");
    }
    for segment in prefix.split('/') {
        ensure!(
            !segment.is_empty()
                && segment != "."
                && segment != ".."
                && segment
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.')),
            "Tool Package Space prefix contains an invalid path segment"
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{operator_from_uri, OpendalStorage};
    use ugoite_domain::tool_package::{build_tool_package_v1, ToolPackageInputFile};

    fn package() -> Result<BuiltToolPackageV1> {
        build_tool_package_v1(
            vec![ToolPackageInputFile {
                path: "runtime/index.html".to_string(),
                bytes: b"<!doctype html><meta name=\"ugoite-api\" content=\"1\">".to_vec(),
            }],
            "index.html",
        )
    }

    fn store(name: &str, prefix: &str) -> Result<ToolPackageStore> {
        let operator = operator_from_uri(&format!("memory://{name}"))?;
        ToolPackageStore::new(OpendalStorage::new(operator), prefix)
    }

    #[tokio::test]
    async fn package_store_verifies_create_reuse_and_exact_readback() -> Result<()> {
        let package = package()?;
        let store = store("tool-package-store-verified", "spaces/one")?;
        let validated = store.put_package(&package).await?;
        assert_eq!(validated.root_digest, package.root_digest);
        assert_eq!(
            store.get_manifest(&package.root_digest).await?,
            package.manifest_bytes
        );
        let stored = store.get_package(&package.root_digest).await?;
        assert_eq!(stored.validated.root_digest, package.root_digest);
        assert_eq!(stored.manifest_bytes, package.manifest_bytes);
        assert_eq!(stored.blobs, package.blobs);

        for descriptor in &package.descriptors {
            assert_eq!(
                store.get_blob(&descriptor.digest, descriptor.size).await?,
                package.blobs[&descriptor.digest]
            );
        }
        store.put_package(&package).await?;
        Ok(())
    }

    #[tokio::test]
    async fn storage_limited_read_checks_size_before_returning_bytes() -> Result<()> {
        let store = store("tool-package-store-limited-read", "spaces/one")?;
        store.backend.write("oversized", vec![0; 16]).await?;
        assert!(store.backend.read_limited("oversized", 8).await.is_err());
        assert_eq!(store.backend.read_limited("oversized", 16).await?.len(), 16);
        store.backend.write("empty", Vec::new()).await?;
        assert!(store.backend.read_limited("empty", 0).await?.is_empty());
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn existing_storage_backend_write_if_absent_keeps_conflicts_as_errors() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let operator = operator_from_uri(&directory.path().to_string_lossy())?;
        let storage = OpendalStorage::new(operator);
        storage.create_dir("spaces/legacy-contract/").await?;
        storage
            .write_if_absent("spaces/legacy-contract/claim", b"first".to_vec())
            .await?;
        let duplicate = storage
            .write_if_absent("spaces/legacy-contract/claim", b"second".to_vec())
            .await
            .unwrap_err();
        assert_eq!(
            duplicate
                .downcast_ref::<std::io::Error>()
                .map(std::io::Error::kind),
            Some(std::io::ErrorKind::AlreadyExists)
        );
        Ok(())
    }

    #[tokio::test]
    async fn package_store_handles_concurrent_identical_publication() -> Result<()> {
        let package = package()?;
        let first = store("tool-package-store-concurrent", "spaces/one")?;
        let second = first.clone();
        let (first_result, second_result) =
            tokio::join!(first.put_package(&package), second.put_package(&package));
        assert_eq!(first_result?.root_digest, package.root_digest);
        assert_eq!(second_result?.root_digest, package.root_digest);
        Ok(())
    }

    #[tokio::test]
    async fn package_store_uses_atomic_local_storage() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let operator = operator_from_uri(&directory.path().to_string_lossy())?;
        let store = ToolPackageStore::new(OpendalStorage::new(operator), "spaces/local")?;
        let package = package()?;
        store.put_package(&package).await?;
        assert_eq!(
            store.get_manifest(&package.root_digest).await?,
            package.manifest_bytes
        );
        Ok(())
    }

    #[tokio::test]
    async fn package_store_rejects_corrupt_existing_content() -> Result<()> {
        let package = package()?;
        let store = store("tool-package-store-corrupt", "spaces/one")?;
        store.put_package(&package).await?;
        let digest = package.root_digest.clone();
        let path = store.blob_path(&digest);
        store
            .backend
            .write(&path, b"corrupt but present".to_vec())
            .await?;
        assert!(store.put_package(&package).await.is_err());
        assert!(store.get_manifest(&digest).await.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn identical_content_is_stored_under_each_space_prefix() -> Result<()> {
        let package = package()?;
        let first = store("tool-package-store-space-isolation", "spaces/one")?;
        let second = store("tool-package-store-space-isolation", "spaces/two")?;
        first.put_package(&package).await?;
        assert!(second.get_manifest(&package.root_digest).await.is_err());
        second.put_package(&package).await?;
        assert_eq!(
            second.get_manifest(&package.root_digest).await?,
            package.manifest_bytes
        );
        Ok(())
    }

    #[test]
    fn package_store_rejects_unsafe_space_prefixes() {
        let operator = operator_from_uri("memory://tool-package-store-prefix").unwrap();
        for prefix in [
            "",
            "/spaces/one",
            "spaces/../one",
            "spaces//one",
            "spaces/one/",
        ] {
            assert!(ToolPackageStore::new(OpendalStorage::new(operator.clone()), prefix).is_err());
        }
    }
}

//! Deterministic, Space-portable Tool Package Profile v1.
//!
//! The profile uses OCI image-manifest and descriptor types as its exchange
//! envelope. It does not imply container execution, publisher trust, or access
//! to a blob by knowing its digest.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fmt,
    str::FromStr,
};

use anyhow::{bail, ensure, Context, Result};
use oci_spec::image::{
    Descriptor, DescriptorBuilder, Digest, ImageManifest, ImageManifestBuilder, MediaType,
    SCHEMA_VERSION,
};
use serde::{de, Deserialize, Deserializer, Serialize, Serializer};
use sha2::{Digest as Sha2Digest, Sha256};

pub const TOOL_PACKAGE_ARTIFACT_TYPE: &str = "application/vnd.ugoite.tool.package.v1";
pub const TOOL_PACKAGE_SEMANTIC_ROLE: &str = "ugoite.tool.package";
pub const TOOL_PACKAGE_PROFILE_V1: u32 = 1;
pub const TOOL_PACKAGE_CONFIG_MEDIA_TYPE: &str = "application/vnd.ugoite.tool.config.v1+json";
pub const TOOL_PACKAGE_MANIFEST_MEDIA_TYPE: &str = "application/vnd.oci.image.manifest.v1+json";
pub const TOOL_PACKAGE_PATH_ANNOTATION: &str = "org.opencontainers.image.title";

pub const TOOL_PACKAGE_MAX_MANIFEST_BYTES: usize = 64 * 1024;
pub const TOOL_PACKAGE_MAX_CONFIG_BYTES: usize = 16 * 1024;
pub const TOOL_PACKAGE_MAX_FILES: usize = 256;
pub const TOOL_PACKAGE_MAX_ENTRYPOINT_BYTES: usize = 1_000_000;
pub const TOOL_PACKAGE_MAX_SINGLE_RUNTIME_JS_BYTES: usize = 4 * 1024 * 1024;
pub const TOOL_PACKAGE_MAX_RUNTIME_JS_BYTES: usize = 8 * 1024 * 1024;
pub const TOOL_PACKAGE_MAX_RUNTIME_BYTES: usize = 16 * 1024 * 1024;
pub const TOOL_PACKAGE_MAX_SOURCE_BYTES: usize = 16 * 1024 * 1024;
pub const TOOL_PACKAGE_MAX_TOTAL_BYTES: usize = 32 * 1024 * 1024;
const MAX_PATH_BYTES: usize = 512;
const MAX_PATH_SEGMENT_BYTES: usize = 100;

/// A canonical SHA-256 content identifier used by the package profile.
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct ToolPackageDigest(String);

impl ToolPackageDigest {
    pub fn parse(value: impl Into<String>) -> Result<Self> {
        let value = value.into();
        let Some(hex) = value.strip_prefix("sha256:") else {
            bail!("Tool Package digest must use sha256");
        };
        if hex.len() != 64
            || !hex
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            bail!("Tool Package digest must contain 64 lowercase hexadecimal characters");
        }
        Ok(Self(value))
    }

    pub fn from_bytes(bytes: &[u8]) -> Self {
        let digest = Sha256::digest(bytes);
        Self(format!("sha256:{}", hex::encode(digest)))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn hex(&self) -> &str {
        self.0
            .strip_prefix("sha256:")
            .expect("ToolPackageDigest has a sha256 prefix")
    }
}

impl fmt::Display for ToolPackageDigest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl Serialize for ToolPackageDigest {
    fn serialize<S>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for ToolPackageDigest {
    fn deserialize<D>(deserializer: D) -> std::result::Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let value = String::deserialize(deserializer)?;
        Self::parse(value).map_err(de::Error::custom)
    }
}

/// One file supplied to the deterministic package builder.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ToolPackageInputFile {
    pub path: String,
    pub bytes: Vec<u8>,
}

/// The fixed Ugoite package configuration stored as an OCI config blob.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ToolPackageConfigV1 {
    pub format_version: u32,
    pub runtime_root: String,
    pub entrypoint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_root: Option<String>,
}

/// A file descriptor from a validated Tool Package manifest.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ToolPackageFileDescriptor {
    pub path: String,
    pub media_type: String,
    pub digest: ToolPackageDigest,
    pub size: u64,
}

/// A deterministic package ready for immutable storage.
///
/// `blobs` contains the unique config and file bytes. The manifest bytes are
/// carried separately because their digest is the package root.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BuiltToolPackageV1 {
    pub root_digest: ToolPackageDigest,
    pub manifest_bytes: Vec<u8>,
    pub config_bytes: Vec<u8>,
    pub descriptors: Vec<ToolPackageFileDescriptor>,
    pub blobs: BTreeMap<ToolPackageDigest, Vec<u8>>,
}

/// Verified package metadata after checking its manifest, config and blobs.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ValidatedToolPackageV1 {
    pub root_digest: ToolPackageDigest,
    pub config: ToolPackageConfigV1,
    pub descriptors: Vec<ToolPackageFileDescriptor>,
}

/// A structurally validated manifest whose blobs have not yet been loaded.
/// This is the safe input to the bounded Prepare/Upload/Finalize protocol:
/// callers may learn the declared closure only after authorizing the owning
/// Entry revision, and Finalize still verifies every byte.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ToolPackageManifestPlanV1 {
    pub root_digest: ToolPackageDigest,
    pub config_digest: ToolPackageDigest,
    pub config_size: u64,
    pub descriptors: Vec<ToolPackageFileDescriptor>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ManifestV1 {
    schema_version: u32,
    media_type: String,
    artifact_type: String,
    config: DescriptorV1,
    layers: Vec<DescriptorV1>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DescriptorV1 {
    media_type: String,
    digest: ToolPackageDigest,
    size: u64,
    #[serde(default)]
    annotations: BTreeMap<String, String>,
}

/// Build the only package representation supported by Profile v1.
pub fn build_tool_package_v1(
    files: Vec<ToolPackageInputFile>,
    entrypoint: impl Into<String>,
) -> Result<BuiltToolPackageV1> {
    ensure!(
        !files.is_empty(),
        "Tool Package must contain runtime/index.html"
    );
    ensure!(
        files.len() <= TOOL_PACKAGE_MAX_FILES,
        "Tool Package has too many files"
    );

    let entrypoint = entrypoint.into();
    validate_relative_path(&entrypoint).context("invalid Tool Package entrypoint")?;
    let mut files_by_path = BTreeMap::new();
    for file in files {
        validate_package_path(&file.path)?;
        if files_by_path
            .insert(file.path.clone(), file.bytes)
            .is_some()
        {
            bail!("Tool Package contains a duplicate path");
        }
    }
    validate_path_collisions(files_by_path.keys().map(String::as_str))?;

    let runtime_entrypoint = format!("runtime/{entrypoint}");
    let entrypoint_bytes = files_by_path
        .get(&runtime_entrypoint)
        .context("Tool Package entrypoint file is missing")?;
    ensure!(
        expected_media_type(&runtime_entrypoint) == "text/html",
        "Tool Package entrypoint must be an HTML file"
    );
    ensure!(
        entrypoint_bytes.len() <= TOOL_PACKAGE_MAX_ENTRYPOINT_BYTES,
        "Tool Package entrypoint exceeds the 1 MB limit"
    );
    std::str::from_utf8(entrypoint_bytes).context("Tool Package entrypoint must be UTF-8")?;

    validate_file_limits(&files_by_path)?;
    let has_source = files_by_path.keys().any(|path| path.starts_with("source/"));
    let config = ToolPackageConfigV1 {
        format_version: 1,
        runtime_root: "runtime/".to_string(),
        entrypoint,
        source_root: has_source.then(|| "source/".to_string()),
    };
    let config_bytes = serde_json::to_vec(&config).context("serialize Tool Package config")?;
    ensure!(
        config_bytes.len() <= TOOL_PACKAGE_MAX_CONFIG_BYTES,
        "Tool Package config is too large"
    );

    let config_digest = ToolPackageDigest::from_bytes(&config_bytes);
    let mut blobs = BTreeMap::new();
    blobs.insert(config_digest.clone(), config_bytes.clone());

    let mut descriptors = Vec::with_capacity(files_by_path.len());
    for (path, bytes) in files_by_path {
        let digest = ToolPackageDigest::from_bytes(&bytes);
        let media_type = expected_media_type(&path).to_string();
        blobs.entry(digest.clone()).or_insert_with(|| bytes.clone());
        descriptors.push(ToolPackageFileDescriptor {
            path,
            media_type,
            digest,
            size: bytes.len() as u64,
        });
    }

    let config_descriptor = Descriptor::new(
        MediaType::Other(TOOL_PACKAGE_CONFIG_MEDIA_TYPE.to_string()),
        config_bytes.len() as u64,
        Digest::from_str(config_digest.as_str()).context("parse config digest")?,
    );
    let mut layer_descriptors = Vec::with_capacity(descriptors.len());
    for descriptor in &descriptors {
        let mut annotations = HashMap::new();
        annotations.insert(
            TOOL_PACKAGE_PATH_ANNOTATION.to_string(),
            descriptor.path.clone(),
        );
        layer_descriptors.push(
            DescriptorBuilder::default()
                .media_type(MediaType::Other(descriptor.media_type.clone()))
                .digest(Digest::from_str(descriptor.digest.as_str())?)
                .size(descriptor.size)
                .annotations(annotations)
                .build()?,
        );
    }
    let manifest = ImageManifestBuilder::default()
        .schema_version(SCHEMA_VERSION)
        .media_type(MediaType::ImageManifest)
        .artifact_type(MediaType::Other(TOOL_PACKAGE_ARTIFACT_TYPE.to_string()))
        .config(config_descriptor)
        .layers(layer_descriptors)
        .build()?;
    let manifest_bytes =
        serde_json::to_vec(&manifest).context("serialize Tool Package manifest")?;
    ensure!(
        manifest_bytes.len() <= TOOL_PACKAGE_MAX_MANIFEST_BYTES,
        "Tool Package manifest is too large"
    );
    let root_digest = ToolPackageDigest::from_bytes(&manifest_bytes);

    let package = BuiltToolPackageV1 {
        root_digest,
        manifest_bytes,
        config_bytes,
        descriptors,
        blobs,
    };
    let validated = validate_tool_package_v1(&package.manifest_bytes, &package.blobs)?;
    crate::tool_runtime_profile::validate_tool_package_runtime_v1(&validated, &package.blobs)?;
    Ok(package)
}

/// Inspect and structurally validate a manifest before its blobs are loaded.
pub fn inspect_tool_package_manifest_v1(
    manifest_bytes: &[u8],
) -> Result<ToolPackageManifestPlanV1> {
    ensure!(
        !manifest_bytes.is_empty() && manifest_bytes.len() <= TOOL_PACKAGE_MAX_MANIFEST_BYTES,
        "Tool Package manifest exceeds its size limit"
    );
    reject_duplicate_json_keys(manifest_bytes).context("Tool Package manifest is invalid JSON")?;
    let manifest: ManifestV1 = serde_json::from_slice(manifest_bytes)
        .context("Tool Package manifest does not match Profile v1")?;
    let oci_manifest: ImageManifest = serde_json::from_slice(manifest_bytes)
        .context("Tool Package manifest is not a valid OCI image manifest")?;
    ensure!(
        manifest.schema_version == SCHEMA_VERSION,
        "unsupported Tool Package manifest schema"
    );
    ensure!(
        manifest.media_type == TOOL_PACKAGE_MANIFEST_MEDIA_TYPE,
        "unexpected Tool Package manifest media type"
    );
    ensure!(
        manifest.artifact_type == TOOL_PACKAGE_ARTIFACT_TYPE,
        "unexpected Tool Package artifact type"
    );
    ensure!(
        oci_manifest.schema_version() == SCHEMA_VERSION,
        "invalid OCI schema version"
    );
    ensure!(
        manifest.layers.len() <= TOOL_PACKAGE_MAX_FILES,
        "Tool Package has too many files"
    );
    ensure!(
        !manifest.layers.is_empty(),
        "Tool Package has no runtime files"
    );
    ensure!(
        manifest.config.media_type == TOOL_PACKAGE_CONFIG_MEDIA_TYPE,
        "unexpected Tool Package config media type"
    );
    ensure!(
        manifest.config.annotations.is_empty(),
        "Tool Package config has unsupported annotations"
    );
    ensure!(
        manifest.config.size > 0 && manifest.config.size <= TOOL_PACKAGE_MAX_CONFIG_BYTES as u64,
        "Tool Package config exceeds its size limit"
    );

    let mut descriptors = Vec::with_capacity(manifest.layers.len());
    for layer in manifest.layers {
        ensure!(
            layer.annotations.len() == 1,
            "Tool Package file descriptor must have one path annotation"
        );
        let path = layer
            .annotations
            .get(TOOL_PACKAGE_PATH_ANNOTATION)
            .context("Tool Package file descriptor is missing its path")?
            .clone();
        validate_package_path(&path)?;
        ensure!(
            layer.media_type == expected_media_type(&path),
            "Tool Package file media type does not match its profile"
        );
        descriptors.push(ToolPackageFileDescriptor {
            path,
            media_type: layer.media_type,
            digest: layer.digest,
            size: layer.size,
        });
    }
    descriptors.sort_by(|left, right| left.path.as_bytes().cmp(right.path.as_bytes()));
    validate_path_collisions(
        descriptors
            .iter()
            .map(|descriptor| descriptor.path.as_str()),
    )?;
    validate_descriptor_limits(&descriptors)?;

    Ok(ToolPackageManifestPlanV1 {
        root_digest: ToolPackageDigest::from_bytes(manifest_bytes),
        config_digest: manifest.config.digest,
        config_size: manifest.config.size,
        descriptors,
    })
}

/// Validate an exact manifest byte sequence and every config/file blob it names.
///
/// The blob map must contain exactly the unique config and file descriptors in
/// the manifest. The manifest itself is separately identified by the returned
/// root digest and is not included in that map.
pub fn validate_tool_package_v1(
    manifest_bytes: &[u8],
    blobs: &BTreeMap<ToolPackageDigest, Vec<u8>>,
) -> Result<ValidatedToolPackageV1> {
    let plan = inspect_tool_package_manifest_v1(manifest_bytes)?;
    let expected_blobs = plan
        .descriptors
        .iter()
        .map(|descriptor| descriptor.digest.clone())
        .chain(std::iter::once(plan.config_digest.clone()))
        .collect::<BTreeSet<_>>();
    ensure!(
        blobs.keys().cloned().collect::<BTreeSet<_>>() == expected_blobs,
        "Tool Package blob set does not match its manifest"
    );
    verify_blob(blobs, &plan.config_digest, plan.config_size)?;
    for descriptor in &plan.descriptors {
        verify_blob(blobs, &descriptor.digest, descriptor.size)?;
    }

    let config_bytes = blobs
        .get(&plan.config_digest)
        .context("Tool Package config blob is missing")?;
    ensure!(
        !config_bytes.is_empty() && config_bytes.len() <= TOOL_PACKAGE_MAX_CONFIG_BYTES,
        "Tool Package config exceeds its size limit"
    );
    reject_duplicate_json_keys(config_bytes).context("Tool Package config is invalid JSON")?;
    let config: ToolPackageConfigV1 =
        serde_json::from_slice(config_bytes).context("Tool Package config is invalid")?;
    ensure!(
        config.format_version == 1,
        "unsupported Tool Package config version"
    );
    ensure!(
        config.runtime_root == "runtime/",
        "Tool Package runtime root must be runtime/"
    );
    validate_relative_path(&config.entrypoint).context("invalid Tool Package entrypoint")?;
    let has_source = plan
        .descriptors
        .iter()
        .any(|descriptor| descriptor.path.starts_with("source/"));
    ensure!(
        config.source_root.as_deref() == has_source.then_some("source/"),
        "Tool Package source root does not match its file set"
    );
    let entrypoint_path = format!("runtime/{}", config.entrypoint);
    let entrypoint = plan
        .descriptors
        .iter()
        .find(|descriptor| descriptor.path == entrypoint_path)
        .context("Tool Package entrypoint file is missing")?;
    ensure!(
        entrypoint.media_type == "text/html",
        "Tool Package entrypoint must be HTML"
    );
    ensure!(
        entrypoint.size <= TOOL_PACKAGE_MAX_ENTRYPOINT_BYTES as u64,
        "Tool Package entrypoint exceeds the 1 MB limit"
    );
    let entrypoint_bytes = blobs
        .get(&entrypoint.digest)
        .context("Tool Package entrypoint blob is missing")?;
    std::str::from_utf8(entrypoint_bytes).context("Tool Package entrypoint must be UTF-8")?;

    Ok(ValidatedToolPackageV1 {
        root_digest: plan.root_digest,
        config,
        descriptors: plan.descriptors,
    })
}

/// Check that one blob's size and bytes match its OCI descriptor.
pub fn verify_tool_package_blob(
    digest: &ToolPackageDigest,
    expected_size: u64,
    bytes: &[u8],
) -> Result<()> {
    ensure!(
        bytes.len() as u64 == expected_size,
        "Tool Package blob size does not match its descriptor"
    );
    ensure!(
        ToolPackageDigest::from_bytes(bytes) == *digest,
        "Tool Package blob digest does not match its descriptor"
    );
    Ok(())
}

fn verify_blob(
    blobs: &BTreeMap<ToolPackageDigest, Vec<u8>>,
    digest: &ToolPackageDigest,
    size: u64,
) -> Result<()> {
    let bytes = blobs
        .get(digest)
        .with_context(|| format!("Tool Package blob {digest} is missing"))?;
    verify_tool_package_blob(digest, size, bytes)
}

fn validate_file_limits(files: &BTreeMap<String, Vec<u8>>) -> Result<()> {
    let descriptors = files
        .iter()
        .map(|(path, bytes)| ToolPackageFileDescriptor {
            path: path.clone(),
            media_type: expected_media_type(path).to_string(),
            digest: ToolPackageDigest::from_bytes(bytes),
            size: bytes.len() as u64,
        })
        .collect::<Vec<_>>();
    validate_descriptor_limits(&descriptors)
}

fn validate_descriptor_limits(descriptors: &[ToolPackageFileDescriptor]) -> Result<()> {
    ensure!(
        descriptors.len() <= TOOL_PACKAGE_MAX_FILES,
        "Tool Package has too many files"
    );
    let mut runtime_total = 0usize;
    let mut source_total = 0usize;
    let mut total = 0usize;
    let mut javascript_total = 0usize;
    for descriptor in descriptors {
        let size =
            usize::try_from(descriptor.size).context("Tool Package file size is too large")?;
        total = total
            .checked_add(size)
            .context("Tool Package size overflow")?;
        if descriptor.path.starts_with("runtime/") {
            runtime_total = runtime_total
                .checked_add(size)
                .context("Tool Package runtime size overflow")?;
            if is_runtime_javascript(&descriptor.path) {
                ensure!(
                    size <= TOOL_PACKAGE_MAX_SINGLE_RUNTIME_JS_BYTES,
                    "Tool Package JavaScript file exceeds 4 MiB"
                );
                javascript_total = javascript_total
                    .checked_add(size)
                    .context("Tool Package JavaScript size overflow")?;
            }
        } else if descriptor.path.starts_with("source/") {
            source_total = source_total
                .checked_add(size)
                .context("Tool Package source size overflow")?;
        }
    }
    ensure!(
        runtime_total <= TOOL_PACKAGE_MAX_RUNTIME_BYTES,
        "Tool Package runtime exceeds 16 MiB"
    );
    ensure!(
        source_total <= TOOL_PACKAGE_MAX_SOURCE_BYTES,
        "Tool Package source exceeds 16 MiB"
    );
    ensure!(
        javascript_total <= TOOL_PACKAGE_MAX_RUNTIME_JS_BYTES,
        "Tool Package JavaScript exceeds 8 MiB"
    );
    ensure!(
        total <= TOOL_PACKAGE_MAX_TOTAL_BYTES,
        "Tool Package exceeds 32 MiB"
    );
    Ok(())
}

fn validate_package_path(path: &str) -> Result<()> {
    ensure!(
        path.starts_with("runtime/") || path.starts_with("source/"),
        "Tool Package files must be under runtime/ or source/"
    );
    let relative = path
        .strip_prefix("runtime/")
        .or_else(|| path.strip_prefix("source/"))
        .context("Tool Package file path is outside its roots")?;
    ensure!(!relative.is_empty(), "Tool Package path must name a file");
    validate_relative_path(relative)
}

fn validate_relative_path(path: &str) -> Result<()> {
    ensure!(!path.is_empty(), "Tool Package path is empty");
    ensure!(
        path.len() <= MAX_PATH_BYTES,
        "Tool Package path is too long"
    );
    ensure!(
        path.is_ascii()
            && path.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b'/')
            }),
        "Tool Package path contains unsupported characters"
    );
    ensure!(
        !path.starts_with('/') && !path.ends_with('/'),
        "Tool Package path must be relative and name a file"
    );
    for segment in path.split('/') {
        ensure!(
            !segment.is_empty(),
            "Tool Package path has an empty segment"
        );
        ensure!(
            segment.len() <= MAX_PATH_SEGMENT_BYTES,
            "Tool Package path segment is too long"
        );
        ensure!(
            segment != "." && segment != "..",
            "Tool Package path has a dot segment"
        );
        ensure!(
            !segment.ends_with('.'),
            "Tool Package path segment cannot end with a dot"
        );
        ensure!(
            !is_windows_device_name(segment),
            "Tool Package path uses a reserved device name"
        );
    }
    Ok(())
}

fn is_windows_device_name(segment: &str) -> bool {
    let stem = segment
        .split('.')
        .next()
        .unwrap_or(segment)
        .to_ascii_uppercase();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ["COM", "LPT"].iter().any(|prefix| {
            stem.strip_prefix(prefix).is_some_and(|suffix| {
                matches!(suffix, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9")
            })
        })
}

fn validate_path_collisions<'a>(paths: impl Iterator<Item = &'a str>) -> Result<()> {
    let mut file_paths = BTreeSet::new();
    let mut directory_paths = BTreeSet::new();
    let mut prefix_spellings = BTreeMap::new();
    for path in paths {
        let segments = path.split('/').collect::<Vec<_>>();
        let mut original_prefix = String::new();
        let mut folded_prefix = String::new();
        for (index, segment) in segments.iter().enumerate() {
            if index > 0 {
                original_prefix.push('/');
                folded_prefix.push('/');
            }
            original_prefix.push_str(segment);
            folded_prefix.push_str(&segment.to_ascii_lowercase());
            if let Some(existing) = prefix_spellings.get(&folded_prefix) {
                ensure!(
                    existing == &original_prefix,
                    "Tool Package directory or file names collide after case folding"
                );
            } else {
                prefix_spellings.insert(folded_prefix.clone(), original_prefix.clone());
            }
            if index + 1 < segments.len() {
                directory_paths.insert(folded_prefix.clone());
            }
        }
        ensure!(
            file_paths.insert(folded_prefix),
            "Tool Package paths collide after case folding"
        );
    }
    for file_path in &file_paths {
        ensure!(
            !directory_paths.contains(file_path),
            "Tool Package path collides with a file prefix"
        );
    }
    Ok(())
}

fn expected_media_type(path: &str) -> &'static str {
    if !path.starts_with("runtime/") {
        return "application/octet-stream";
    }
    if path.to_ascii_lowercase().ends_with(".html") {
        "text/html"
    } else if path.to_ascii_lowercase().ends_with(".js") {
        "application/javascript"
    } else {
        "application/octet-stream"
    }
}

fn is_runtime_javascript(path: &str) -> bool {
    path.starts_with("runtime/") && path.to_ascii_lowercase().ends_with(".js")
}

fn reject_duplicate_json_keys(bytes: &[u8]) -> Result<()> {
    let mut deserializer = serde_json::Deserializer::from_slice(bytes);
    let _ = UniqueJsonValue::deserialize(&mut deserializer)?;
    deserializer.end()?;
    Ok(())
}

#[derive(Debug)]
struct UniqueJsonValue(serde_json::Value);

impl<'de> Deserialize<'de> for UniqueJsonValue {
    fn deserialize<D>(deserializer: D) -> std::result::Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        deserializer.deserialize_any(UniqueJsonVisitor)
    }
}

struct UniqueJsonVisitor;

impl<'de> de::Visitor<'de> for UniqueJsonVisitor {
    type Value = UniqueJsonValue;

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("a JSON value without duplicate object keys")
    }

    fn visit_unit<E>(self) -> std::result::Result<Self::Value, E>
    where
        E: de::Error,
    {
        Ok(UniqueJsonValue(serde_json::Value::Null))
    }

    fn visit_none<E>(self) -> std::result::Result<Self::Value, E>
    where
        E: de::Error,
    {
        self.visit_unit()
    }

    fn visit_bool<E>(self, value: bool) -> std::result::Result<Self::Value, E>
    where
        E: de::Error,
    {
        Ok(UniqueJsonValue(serde_json::Value::Bool(value)))
    }

    fn visit_i64<E>(self, value: i64) -> std::result::Result<Self::Value, E>
    where
        E: de::Error,
    {
        Ok(UniqueJsonValue(serde_json::Value::Number(value.into())))
    }

    fn visit_u64<E>(self, value: u64) -> std::result::Result<Self::Value, E>
    where
        E: de::Error,
    {
        Ok(UniqueJsonValue(serde_json::Value::Number(value.into())))
    }

    fn visit_f64<E>(self, value: f64) -> std::result::Result<Self::Value, E>
    where
        E: de::Error,
    {
        serde_json::Number::from_f64(value)
            .map(serde_json::Value::Number)
            .map(UniqueJsonValue)
            .ok_or_else(|| E::custom("non-finite JSON number"))
    }

    fn visit_str<E>(self, value: &str) -> std::result::Result<Self::Value, E>
    where
        E: de::Error,
    {
        Ok(UniqueJsonValue(serde_json::Value::String(
            value.to_string(),
        )))
    }

    fn visit_string<E>(self, value: String) -> std::result::Result<Self::Value, E>
    where
        E: de::Error,
    {
        Ok(UniqueJsonValue(serde_json::Value::String(value)))
    }

    fn visit_seq<A>(self, mut sequence: A) -> std::result::Result<Self::Value, A::Error>
    where
        A: de::SeqAccess<'de>,
    {
        let mut values = Vec::new();
        while let Some(value) = sequence.next_element::<UniqueJsonValue>()? {
            values.push(value.0);
        }
        Ok(UniqueJsonValue(serde_json::Value::Array(values)))
    }

    fn visit_map<A>(self, mut map: A) -> std::result::Result<Self::Value, A::Error>
    where
        A: de::MapAccess<'de>,
    {
        let mut values = serde_json::Map::new();
        while let Some(key) = map.next_key::<String>()? {
            if values.contains_key(&key) {
                return Err(de::Error::custom(format!("duplicate JSON key: {key}")));
            }
            let value = map.next_value::<UniqueJsonValue>()?;
            values.insert(key, value.0);
        }
        Ok(UniqueJsonValue(serde_json::Value::Object(values)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn html() -> Vec<u8> {
        b"<!doctype html><meta name=\"ugoite-api\" content=\"1\"><h1>Tool</h1>".to_vec()
    }

    fn package() -> Result<BuiltToolPackageV1> {
        build_tool_package_v1(
            vec![
                ToolPackageInputFile {
                    path: "runtime/index.html".to_string(),
                    bytes: html(),
                },
                ToolPackageInputFile {
                    path: "runtime/app.js".to_string(),
                    bytes: b"globalThis.ready = true;".to_vec(),
                },
            ],
            "index.html",
        )
    }

    #[test]
    fn package_builder_is_deterministic_and_validates_its_output() -> Result<()> {
        let first = package()?;
        let second = build_tool_package_v1(
            vec![
                ToolPackageInputFile {
                    path: "runtime/app.js".to_string(),
                    bytes: b"globalThis.ready = true;".to_vec(),
                },
                ToolPackageInputFile {
                    path: "runtime/index.html".to_string(),
                    bytes: html(),
                },
            ],
            "index.html",
        )?;
        assert_eq!(first.root_digest, second.root_digest);
        assert_eq!(
            first.root_digest.as_str(),
            "sha256:ffb7b33a948d8c98f59ef30639da2afeddacd3e804d9b6e3cf54431e1d0b9d49"
        );
        assert_eq!(first.manifest_bytes, second.manifest_bytes);
        assert_eq!(
            validate_tool_package_v1(&first.manifest_bytes, &first.blobs)?.root_digest,
            first.root_digest
        );
        Ok(())
    }

    #[test]
    fn manifest_plan_exposes_only_the_validated_blob_closure() -> Result<()> {
        let package = package()?;
        let plan = inspect_tool_package_manifest_v1(&package.manifest_bytes)?;
        assert_eq!(plan.root_digest, package.root_digest);
        assert_eq!(plan.descriptors, package.descriptors);
        assert_eq!(
            plan.config_size,
            package.blobs[&plan.config_digest].len() as u64
        );
        Ok(())
    }

    #[test]
    fn duplicate_content_is_one_blob_and_distinct_file_paths_remain_distinct() -> Result<()> {
        let package = build_tool_package_v1(
            vec![
                ToolPackageInputFile {
                    path: "runtime/index.html".to_string(),
                    bytes: html(),
                },
                ToolPackageInputFile {
                    path: "runtime/a.js".to_string(),
                    bytes: b"same bytes".to_vec(),
                },
                ToolPackageInputFile {
                    path: "runtime/b.js".to_string(),
                    bytes: b"same bytes".to_vec(),
                },
            ],
            "index.html",
        )?;
        assert_eq!(package.descriptors.len(), 3);
        assert_eq!(package.blobs.len(), 3);
        assert_eq!(package.descriptors[0].digest, package.descriptors[1].digest);
        Ok(())
    }

    #[test]
    fn validator_rejects_duplicate_keys_external_urls_and_unsupported_descriptors() -> Result<()> {
        let package = package()?;
        let duplicate = br#"{"schemaVersion":2,"schemaVersion":2}"#;
        assert!(reject_duplicate_json_keys(duplicate).is_err());

        let mut manifest: serde_json::Value = serde_json::from_slice(&package.manifest_bytes)?;
        manifest["layers"][0]["urls"] = serde_json::json!(["https://example.invalid/app.js"]);
        let external = serde_json::to_vec(&manifest)?;
        assert!(validate_tool_package_v1(&external, &package.blobs).is_err());

        manifest["layers"][0]
            .as_object_mut()
            .unwrap()
            .remove("urls");
        manifest["layers"][0]["data"] = serde_json::json!("ZXhhbXBsZQ==");
        let embedded = serde_json::to_vec(&manifest)?;
        assert!(validate_tool_package_v1(&embedded, &package.blobs).is_err());
        Ok(())
    }

    #[test]
    fn paths_reject_traversal_device_names_unicode_and_file_prefix_collisions() -> Result<()> {
        for path in [
            "runtime/../index.html",
            "runtime/CON.txt",
            "runtime/dir\\app.js",
            "runtime/%2e%2e/app.js",
            "runtime/caf\u{00e9}.js",
        ] {
            assert!(validate_package_path(path).is_err(), "accepted {path}");
        }
        assert!(validate_path_collisions(["runtime/a", "runtime/a/b"].into_iter()).is_err());
        assert!(
            validate_path_collisions(["runtime/App.js", "runtime/app.js"].into_iter()).is_err()
        );
        assert!(validate_path_collisions(
            ["runtime/Vendor/a.js", "runtime/vendor/b.js"].into_iter()
        )
        .is_err());
        Ok(())
    }

    #[test]
    fn entrypoint_must_be_html() {
        assert!(build_tool_package_v1(
            vec![ToolPackageInputFile {
                path: "runtime/app.js".to_string(),
                bytes: b"globalThis.ready = true;".to_vec(),
            }],
            "app.js",
        )
        .is_err());
    }

    #[test]
    fn package_digest_requires_lowercase_sha256() {
        assert!(ToolPackageDigest::parse(format!("sha256:{}", "a".repeat(64))).is_ok());
        assert!(ToolPackageDigest::parse(format!("sha256:{}", "A".repeat(64))).is_err());
        assert!(ToolPackageDigest::parse(format!("sha512:{}", "a".repeat(64))).is_err());
    }

    #[test]
    fn package_size_limits_apply_by_profile_category() {
        let oversized = vec![0; TOOL_PACKAGE_MAX_SINGLE_RUNTIME_JS_BYTES + 1];
        assert!(build_tool_package_v1(
            vec![
                ToolPackageInputFile {
                    path: "runtime/index.html".to_string(),
                    bytes: html(),
                },
                ToolPackageInputFile {
                    path: "runtime/app.js".to_string(),
                    bytes: oversized,
                },
            ],
            "index.html",
        )
        .is_err());

        let oversized_source = vec![0; TOOL_PACKAGE_MAX_SOURCE_BYTES + 1];
        assert!(build_tool_package_v1(
            vec![
                ToolPackageInputFile {
                    path: "runtime/index.html".to_string(),
                    bytes: html(),
                },
                ToolPackageInputFile {
                    path: "source/app.ts".to_string(),
                    bytes: oversized_source,
                },
            ],
            "index.html",
        )
        .is_err());
    }
}

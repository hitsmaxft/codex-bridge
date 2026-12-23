use std::fmt::Write as _;
use std::fs::{self, DirBuilder, OpenOptions};
use std::io::Write as _;
use std::os::unix::fs::{DirBuilderExt as _, FileExt as _, OpenOptionsExt as _};
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use codex_bridge::ComposerAttachment;

pub(crate) const MAX_PASTED_TEXT_BYTES: usize = 2 * 1024 * 1024;
pub(crate) const MAX_UPLOADED_FILE_BYTES: usize = 32 * 1024 * 1024;
const FILE_NAME: &str = "pasted-text.txt";
const FILE_HEADING: &str = "## Pasted text.txt: ";
const REQUEST_HEADING: &str = "## My request:\n";

pub(crate) struct PastedTextWrapper<'a> {
    pub paths: Vec<&'a str>,
    pub request: &'a str,
}

fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

pub(crate) fn valid_upload_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn safe_filename(name: &str) -> String {
    let mut safe = String::new();
    for character in name.chars() {
        let replacement = if character.is_control() || matches!(character, '/' | '\\' | ':') {
            '_'
        } else {
            character
        };
        if safe.len() + replacement.len_utf8() > 120 {
            break;
        }
        safe.push(replacement);
    }
    let safe = safe.trim().trim_matches('.');
    if safe.is_empty() {
        "attachment".to_owned()
    } else {
        safe.to_owned()
    }
}

fn upload_path(codex_home: &Path, id: &str, name: &str) -> Result<PathBuf> {
    if !valid_upload_id(id) || safe_filename(name) != name {
        bail!("invalid uploaded-file reference");
    }
    let path = codex_home
        .join("attachments")
        .join(format!("bridge-upload-{id}"))
        .join(name);
    if !fs::symlink_metadata(&path)?.file_type().is_file() {
        bail!("uploaded attachment is not a regular file");
    }
    Ok(path)
}

pub(crate) fn image_home(home: &Path) -> PathBuf {
    home.join("tmp").join("bridge-images")
}

pub(crate) fn image_path(home: &Path, id: &str) -> Result<PathBuf> {
    let root = image_home(home);
    let (name, size) = upload_receipt(&root, id)?.context("missing image receipt")?;
    let path = upload_path(&root, id, &name)?;
    if size == 0 || size > MAX_UPLOADED_FILE_BYTES as u64
        || !fs::symlink_metadata(path.parent().unwrap())?.is_dir()
    {
        bail!("invalid image receipt");
    }
    let reader = image::ImageReader::open(&path)?.with_guessed_format()?;
    use image::ImageFormat::{Gif, Jpeg, Png, WebP};
    if !matches!(reader.format(), Some(Gif | Jpeg | Png | WebP)) {
        bail!("unsupported image format");
    }
    let (width, height) = reader.into_dimensions()?;
    if width == 0 || height == 0 || u64::from(width) * u64::from(height) > 40_000_000 {
        bail!("invalid image dimensions");
    }
    Ok(path)
}

fn random_upload_id() -> Result<String> {
    let mut random = [0u8; 16];
    getrandom::fill(&mut random)?;
    let mut id = String::with_capacity(32);
    for byte in random {
        write!(&mut id, "{byte:02x}")?;
    }
    Ok(id)
}

pub(crate) fn upload_receipt(home: &Path, id: &str) -> Result<Option<(String, u64)>> {
    if !valid_upload_id(id) {
        bail!("invalid upload id");
    }
    let directory = home.join("attachments").join(format!("bridge-upload-{id}"));
    let mut entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let entry = entries.next().context("missing attachment")??;
    if !entry.file_type()?.is_file() || entries.next().is_some() {
        bail!("invalid attachment directory");
    }
    Ok(Some((
        entry
            .file_name()
            .into_string()
            .map_err(|_| anyhow::anyhow!("invalid filename"))?,
        entry.metadata()?.len(),
    )))
}

pub(crate) fn store_upload(
    codex_home: &Path,
    name: &str,
    bytes: &[u8],
    requested_id: Option<String>,
) -> Result<(String, String)> {
    if bytes.is_empty() || bytes.len() > MAX_UPLOADED_FILE_BYTES {
        bail!("invalid upload size");
    }
    let id = match requested_id {
        Some(id) if valid_upload_id(&id) => id,
        Some(_) => bail!("invalid upload id"),
        None => random_upload_id()?,
    };
    let name = safe_filename(name);
    let root = codex_home.join("attachments");
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&root)?;
    let stage = root.join(format!(".upload-{}", random_upload_id()?));
    DirBuilder::new().mode(0o700).create(&stage)?;
    let directory = root.join(format!("bridge-upload-{id}"));
    let commit = || -> Result<()> {
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(stage.join(&name))?
            .write_all(bytes)?;
        // Readers see either no directory or a complete attachment. Concurrent
        // retries cannot replace a populated directory on Unix.
        match fs::rename(&stage, &directory) {
            Ok(()) => Ok(()),
            Err(_) if directory.exists() => {
                let existing = upload_path(codex_home, &id, &name).context("upload id conflict")?;
                if fs::read(existing)? != bytes {
                    bail!("upload id conflict");
                }
                Ok(())
            }
            Err(e) => Err(e.into()),
        }
    };
    let result = commit();
    let _ = fs::remove_dir_all(stage);
    result?;
    Ok((id, name))
}

pub(crate) const UPLOAD_CHUNK_BYTES: usize = 512 * 1024;

// The staging directory is private. Its single writer lock also serializes duplicate
// requests during reconnects and protects unfinished uploads from concurrent cleanup.
pub(crate) fn upload_chunk(
    home: &Path,
    id: &str,
    name: &str,
    total: usize,
    chunk: Option<(usize, &[u8])>,
) -> Result<(String, usize)> {
    let step = UPLOAD_CHUNK_BYTES;
    if !valid_upload_id(id) || !(1..=MAX_UPLOADED_FILE_BYTES).contains(&total) {
        bail!("invalid chunk");
    }
    if let Some((offset, bytes)) = chunk {
        if offset >= total || offset % step != 0 || bytes.len() != step.min(total - offset) {
            bail!("invalid chunk");
        }
    }

    let name = safe_filename(name);
    let root = home.join("attachments");
    let staging = root.join(".partial");
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&staging)?;
    let lock = fs::File::open(&staging)?;
    lock.lock()?;
    if let Some((stored_name, size)) = upload_receipt(home, id)? {
        if stored_name != name || size != total as u64 {
            bail!("upload id conflict");
        }
        if let Some((offset, bytes)) = chunk {
            let file = fs::File::open(upload_path(home, id, &name)?)?;
            verify_chunk_prefix(&file, offset, bytes)?;
        }
        return Ok((name, total));
    }

    let transaction = staging.join(id);
    let payload = transaction.join(total.to_string());
    let path = payload.join(&name);
    if !transaction.exists() {
        if chunk.is_none() {
            return Ok((name, 0));
        }
        if !matches!(chunk, Some((0, _))) {
            bail!("upload offset mismatch");
        }
        prune_partial_uploads(&staging)?;
    }
    // Bind the ID to one size and filename, including after a daemon restart.
    if transaction.exists() && !payload.exists() && fs::read_dir(&transaction)?.next().is_some() {
        bail!("upload id conflict");
    }
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&payload)?;
    if !path.exists() && fs::read_dir(&payload)?.next().is_some() {
        bail!("upload id conflict");
    }
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(&path)?;
    let length = usize::try_from(file.metadata()?.len())?;
    if length > total {
        bail!("upload id conflict");
    }
    let Some((offset, bytes)) = chunk else {
        // A crash can leave an incomplete write or a final chunk awaiting publication.
        return Ok((name, length.min(total - 1) / step * step));
    };
    if offset > length {
        bail!("upload offset mismatch");
    }
    let present = bytes.len().min(length - offset);
    verify_chunk_prefix(&file, offset, &bytes[..present])?;
    file.write_all_at(&bytes[present..], (offset + present) as u64)?;
    file.sync_data()?;
    let received = length.max(offset + bytes.len());
    if received == total {
        fs::rename(&payload, root.join(format!("bridge-upload-{id}")))?;
        let _ = fs::remove_dir(transaction);
    } else {
        fs::File::open(&transaction)?.set_modified(std::time::SystemTime::now())?;
    }
    Ok((
        name,
        if received == total {
            total
        } else {
            received / step * step
        },
    ))
}

fn verify_chunk_prefix(file: &fs::File, offset: usize, bytes: &[u8]) -> Result<()> {
    if !bytes.is_empty() {
        let mut prior = vec![0; bytes.len()];
        file.read_exact_at(&mut prior, offset as u64)?;
        if prior != bytes {
            bail!("upload id conflict");
        }
    }
    Ok(())
}

fn prune_partial_uploads(staging: &Path) -> Result<()> {
    for entry in fs::read_dir(staging)? {
        let entry = entry?;
        if valid_upload_id(&entry.file_name().to_string_lossy())
            && entry.file_type()?.is_dir()
            && entry
                .metadata()?
                .modified()?
                .elapsed()
                .unwrap_or_default()
                .as_secs()
                > 7 * 86400
        {
            fs::remove_dir_all(entry.path())?;
        }
    }
    Ok(())
}

pub(crate) fn materialize(
    codex_home: &Path,
    prompt: &str,
    attachments: &[ComposerAttachment],
) -> Result<String> {
    let pasted = attachments
        .iter()
        .filter_map(|attachment| match attachment {
            ComposerAttachment::PastedText { id, text } => Some((id.as_str(), text.as_str())),
            _ => None,
        })
        .collect::<Vec<_>>();
    let uploaded = attachments
        .iter()
        .filter_map(|attachment| match attachment {
            ComposerAttachment::File { id, name } => Some((id.as_str(), name.as_str())),
            _ => None,
        })
        .collect::<Vec<_>>();
    if pasted.is_empty() && uploaded.is_empty() {
        return Ok(prompt.to_owned());
    }
    if pasted.iter().any(|(id, text)| {
        !valid_id(id) || text.trim().is_empty() || text.len() > MAX_PASTED_TEXT_BYTES
    }) {
        bail!("invalid pasted-text attachment");
    }

    let root = codex_home.join("attachments");
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&root)
        .with_context(|| format!("failed to create {}", root.display()))?;
    let mut paths = Vec::with_capacity(pasted.len());
    for (id, text) in pasted {
        let directory = root.join(format!("bridge-{id}"));
        match DirBuilder::new().mode(0o700).create(&directory) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let metadata = fs::symlink_metadata(&directory)?;
                if !metadata.file_type().is_dir() {
                    bail!("pasted-text attachment directory is not a regular directory");
                }
            }
            Err(error) => return Err(error).context("failed to create pasted-text directory"),
        }
        let path = directory.join(FILE_NAME);
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)
        {
            Ok(mut file) => file
                .write_all(text.as_bytes())
                .context("failed to write pasted-text attachment")?,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                if !fs::symlink_metadata(&path)?.file_type().is_file() {
                    bail!("pasted-text attachment is not a regular file");
                }
                if fs::read(&path).context("failed to read existing pasted text")?
                    != text.as_bytes()
                {
                    bail!("pasted-text attachment id was reused with different content");
                }
            }
            Err(error) => return Err(error).context("failed to create pasted-text attachment"),
        }
        paths.push(path);
    }
    let mut uploaded_paths = Vec::with_capacity(uploaded.len());
    for (id, name) in uploaded {
        let path =
            upload_path(codex_home, id, name).context("uploaded attachment is unavailable")?;
        uploaded_paths.push((name, path));
    }

    let mut wrapped = String::from("# Files mentioned by the user:\n\n");
    let mut pasted_paths = paths.into_iter();
    let mut uploaded_paths = uploaded_paths.into_iter();
    for attachment in attachments {
        match attachment {
            ComposerAttachment::PastedText { .. } => {
                let path = pasted_paths.next().expect("materialized pasted text path");
                wrapped.push_str(FILE_HEADING);
                wrapped.push_str(&path.to_string_lossy());
                wrapped.push_str("\n\n");
            }
            ComposerAttachment::File { .. } => {
                let (name, path) = uploaded_paths.next().expect("resolved uploaded file path");
                wrapped.push_str("## ");
                wrapped.push_str(name);
                wrapped.push_str(": ");
                wrapped.push_str(&path.to_string_lossy());
                wrapped.push_str("\n\n");
            }
            _ => {}
        }
    }
    wrapped.push_str(REQUEST_HEADING);
    wrapped.push_str(prompt);
    Ok(wrapped)
}

pub(crate) fn parse_wrapper(text: &str) -> Option<PastedTextWrapper<'_>> {
    let (files, request) = text.split_once(REQUEST_HEADING)?;
    if !files.starts_with("# Files mentioned by the user:\n") {
        return None;
    }
    let paths = files
        .lines()
        .filter_map(|line| {
            line.strip_prefix("## ")?
                .rsplit_once(": ")
                .map(|(_, path)| path)
        })
        .filter(|path| {
            Path::new(path).is_absolute() && (is_upload_path(path) || is_pasted_path(path))
        })
        .collect::<Vec<_>>();
    (!paths.is_empty()).then_some(PastedTextWrapper { paths, request })
}

pub(crate) fn authorized_path(codex_home: &Path, requested: &str) -> Option<PathBuf> {
    let root = fs::canonicalize(codex_home.join("attachments")).ok()?;
    let path = fs::canonicalize(requested).ok()?;
    let relative = path.strip_prefix(&root).ok()?;
    let mut parts = relative.components();
    let directory = parts.next()?.as_os_str().to_str()?;
    let file = parts.next()?.as_os_str();
    if parts.next().is_some() {
        return None;
    }
    let pasted = directory.strip_prefix("bridge-").is_some_and(valid_id) && file == FILE_NAME;
    let upload = directory
        .strip_prefix("bridge-upload-")
        .is_some_and(valid_upload_id)
        && file
            .to_str()
            .is_some_and(|name| safe_filename(name) == name);
    if !pasted && !upload {
        return None;
    }
    Some(path)
}

pub(crate) fn is_upload_path(path: &str) -> bool {
    Path::new(path)
        .parent()
        .and_then(Path::file_name)
        .and_then(|part| part.to_str())
        .and_then(|part| part.strip_prefix("bridge-upload-"))
        .is_some_and(valid_upload_id)
}

fn is_pasted_path(path: &str) -> bool {
    let path = Path::new(path);
    path.file_name().is_some_and(|name| name == FILE_NAME)
        && path
            .parent()
            .and_then(Path::file_name)
            .and_then(|part| part.to_str())
            .and_then(|part| part.strip_prefix("bridge-"))
            .is_some_and(valid_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pasted_text_is_a_private_file_and_history_wrapper() {
        let root = std::env::temp_dir().join(format!("codex-bridge-paste-{}", std::process::id()));
        let attachment = ComposerAttachment::PastedText {
            id: "d28b8e6c-2ab3-4df6-8d3d-40cb925665d9".into(),
            text: "first line\nsecond line".into(),
        };
        let wrapped = materialize(&root, "Review this", &[attachment.clone()]).unwrap();
        let parsed = parse_wrapper(&wrapped).unwrap();
        assert_eq!(parsed.request, "Review this");
        assert_eq!(parsed.paths.len(), 1);
        let path = Path::new(parsed.paths[0]);
        assert_eq!(fs::read_to_string(path).unwrap(), "first line\nsecond line");
        assert!(!wrapped.contains("first line"));
        assert_eq!(
            authorized_path(&root, parsed.paths[0]),
            Some(fs::canonicalize(path).unwrap())
        );
        assert_eq!(
            materialize(&root, "Review this", &[attachment]).unwrap(),
            wrapped
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn chunks_resume_replay_and_publish_only_complete_files() {
        let root = std::env::temp_dir().join(random_upload_id().unwrap());
        let id = random_upload_id().unwrap();
        let step = UPLOAD_CHUNK_BYTES;
        let total = step * 2 + 3;
        let first = vec![0x42; step];
        let second = vec![0xa5; step];
        let send = |chunk| upload_chunk(&root, &id, "rom.zip", total, chunk).map(|(_, n)| n);
        assert_eq!(send(None).unwrap(), 0);
        assert!(send(Some((step, &second))).is_err());
        assert!(send(Some((0, &first[..10]))).is_err());
        assert_eq!(send(Some((0, &first))).unwrap(), step);
        assert_eq!(send(None).unwrap(), step);
        assert_eq!(send(Some((0, &first))).unwrap(), step);
        assert!(send(Some((0, &second))).is_err());
        assert!(upload_chunk(&root, &id, "other", total, None).is_err());
        assert!(upload_chunk(&root, &id, "rom.zip", total - 1, None).is_err());
        assert!(upload_receipt(&root, &id).unwrap().is_none());
        // Simulate process death part way through an unacknowledged write.
        let part = root
            .join("attachments/.partial")
            .join(&id)
            .join(total.to_string())
            .join("rom.zip");
        OpenOptions::new()
            .append(true)
            .open(part)
            .unwrap()
            .write_all(&second[..17])
            .unwrap();
        assert_eq!(send(None).unwrap(), step);
        assert_eq!(send(Some((step, &second))).unwrap(), 2 * step);
        assert_eq!(send(Some((2 * step, b"end"))).unwrap(), total);
        assert_eq!(send(None).unwrap(), total);
        assert_eq!(send(Some((2 * step, b"end"))).unwrap(), total);
        assert!(send(Some((2 * step, b"bad"))).is_err());
        let path = upload_path(&root, &id, "rom.zip").unwrap();
        assert_eq!(
            fs::read(path).unwrap(),
            [first.as_slice(), &second, b"end"].concat()
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn binary_uploads_keep_bytes_and_are_authorized_only_inside_private_store() {
        let root = std::env::temp_dir().join(format!("codex-bridge-binary-{}", std::process::id()));
        let bin = [0u8, 255, 0, 42];
        let (bin_id, bin_name) = store_upload(&root, "firmware.bin", &bin, None).unwrap();
        let (zip_id, zip_name) =
            store_upload(&root, "design.zip", b"PK\x03\x04\0payload", None).unwrap();
        let attachments = [
            ComposerAttachment::File {
                id: bin_id,
                name: bin_name,
            },
            ComposerAttachment::File {
                id: zip_id,
                name: zip_name,
            },
        ];
        let wrapped = materialize(&root, "Inspect both", &attachments).unwrap();
        let parsed = parse_wrapper(&wrapped).unwrap();
        assert_eq!(parsed.paths.len(), 2);
        assert_eq!(parsed.request, "Inspect both");
        assert_eq!(fs::read(parsed.paths[0]).unwrap(), bin);
        assert_eq!(fs::read(parsed.paths[1]).unwrap(), b"PK\x03\x04\0payload");
        for path in parsed.paths {
            assert!(is_upload_path(path));
            assert!(authorized_path(&root, path).is_some());
        }
        assert!(materialize(
            &root,
            "x",
            &[ComposerAttachment::File {
                id: "0".repeat(32),
                name: "missing.bin".to_owned(),
            }]
        )
        .is_err());
        fs::remove_dir_all(root).unwrap();
    }
}

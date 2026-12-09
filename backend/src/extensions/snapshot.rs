use super::catalog::{McpSpec, Plugin};
use super::{Transport, import};
use crate::error::{Fault, Result};
use crate::files::{Directory, workspace};
use crate::store::Store;
use crate::types::digest;
use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};

const STORAGE: &str = "installed-plugins";
const PREFIX: &str = "package-";
const MAX_ENTRIES: usize = 16_384;
const MAX_BYTES: usize = 512 * 1024 * 1024;
const MAX_FILE: usize = 64 * 1024 * 1024;

pub(super) struct Package {
    pub directory: tempfile::TempDir,
    pub digest: String,
    pub plugin: Plugin,
    pub parts: import::Components,
}

impl Package {
    pub fn capture(data: &Path, source: &Path, preview: bool) -> Result<Self> {
        if !source.is_absolute() {
            return Err(Fault::invalid("use an absolute plugin directory"));
        }
        let source = dunce::canonicalize(source).map_err(|_| Fault::missing("plugin directory"))?;
        let storage = data.join(STORAGE);
        if source.starts_with(data) || data.starts_with(&source) {
            return Err(Fault::invalid(
                "select a plugin directory outside Subwake's data directory",
            ));
        }
        if ![
            "plugin.json",
            "subwake-plugin.json",
            ".codex-plugin/plugin.json",
        ]
        .iter()
        .any(|manifest| source.join(manifest).is_file())
        {
            return Err(Fault::missing("Subwake, portable or Codex plugin manifest"));
        }
        fs::create_dir_all(&storage).map_err(Fault::internal)?;
        let _pin = Directory::pin(data, &storage, false)?;
        let directory = tempfile::Builder::new()
            .prefix(PREFIX)
            .tempdir_in(&storage)
            .map_err(Fault::internal)?;
        let root = directory.path();
        let mut copy = CopyTree {
            count: 0,
            bytes: 0,
            hash: Sha256::new(),
        };
        copy.hash.update(b"subwake-plugin-snapshot-v1\0");
        let identity = source
            .to_str()
            .ok_or_else(|| Fault::invalid("plugin directory must be Unicode"))?;
        copy.hash.update((identity.len() as u64).to_le_bytes());
        copy.hash.update(identity.as_bytes());
        copy.visit(&source, root, Path::new(""), 0)?;
        let digest = format!("{:x}", copy.hash.finalize());
        let (mut plugin, mut parts) = import::inspect(root)?;
        plugin.id = import::stable_id(&source, "plugin", &plugin.name);
        for skill in &mut parts.skills {
            let origin = source.join(skill.root.strip_prefix(root).map_err(Fault::internal)?);
            skill.id = import::stable_id(&source, "skill", &origin.to_string_lossy());
            if preview {
                skill.root = origin;
            }
        }
        for server in &mut parts.servers {
            let mut original = server.spec.clone();
            rebase(&mut original, root, &source);
            server.id = import::stable_id(&source, "mcp", &digest_spec(&original)?);
            if preview {
                server.spec = original;
            } else {
                // Native manifests can use absolute paths to packaged resources as well.
                rebase(&mut server.spec, &source, root);
                if let Transport::Stdio { cwd, .. } = &mut server.spec.transport {
                    cwd.get_or_insert_with(|| root.to_owned());
                }
            }
        }
        plugin.skills = parts.skills.iter().map(|s| s.id.clone()).collect();
        plugin.mcp_servers = parts.servers.iter().map(|s| s.id.clone()).collect();
        if !preview {
            plugin.snapshot = root.file_name().and_then(|n| n.to_str()).map(str::to_owned);
        }
        Ok(Package {
            directory,
            digest,
            plugin,
            parts,
        })
    }
}

fn digest_spec(spec: &McpSpec) -> Result<String> {
    Ok(digest(&serde_json::to_vec(spec)?))
}

fn rebase(spec: &mut McpSpec, from: &Path, to: &Path) {
    if let Transport::Stdio {
        command, args, cwd, ..
    } = &mut spec.transport
    {
        let old = from.to_string_lossy();
        let new = to.to_string_lossy();
        for value in std::iter::once(command).chain(args.iter_mut()) {
            // Root placeholders can be embedded in arguments such as --config=<path>.
            let mut out = String::new();
            let mut offset = 0;
            for (at, found) in value.match_indices(old.as_ref()) {
                let end = at + found.len();
                if end == value.len() || value[end..].starts_with(['/', '\\']) {
                    out.push_str(&value[offset..at]);
                    out.push_str(&new);
                    offset = end;
                }
            }
            out.push_str(&value[offset..]);
            *value = out;
        }
        if let Some(path) = cwd
            && let Ok(relative) = path.strip_prefix(from)
        {
            *path = to.join(relative);
        }
    }
}

struct CopyTree {
    count: usize,
    bytes: usize,
    hash: Sha256,
}

impl CopyTree {
    fn visit(&mut self, source: &Path, target: &Path, relative: &Path, depth: usize) -> Result<()> {
        if depth > 32 {
            return Err(Fault::invalid("plugin nesting exceeds 32 directories"));
        }
        let pinned = Directory::pin(source, &source.join(relative), false)?;
        let mut names: Vec<OsString> = Vec::new();
        for item in fs::read_dir(pinned.path())
            .map_err(|_| Fault::invalid("cannot read plugin directory"))?
        {
            let name = item.map_err(Fault::internal)?.file_name();
            if name == ".git" {
                continue;
            }
            self.count += 1;
            if self.count > MAX_ENTRIES {
                return Err(Fault::invalid("plugin exceeds the package entry limit"));
            }
            names.push(name);
        }
        names.sort_unstable();
        for name in names {
            let nested = relative.join(&name);
            let logical = source.join(&nested);
            let metadata = fs::symlink_metadata(pinned.child(&name)).map_err(Fault::internal)?;
            let dest = target.join(&nested);
            let path = nested
                .to_str()
                .ok_or_else(|| Fault::invalid("plugin path must be Unicode"))?;
            self.hash.update((path.len() as u64).to_le_bytes());
            self.hash.update(path.as_bytes());
            if metadata.is_dir() {
                self.hash.update(b"d");
                fs::create_dir(&dest).map_err(Fault::internal)?;
                self.visit(source, target, &nested, depth + 1)?;
            } else if metadata.is_file() {
                let bytes =
                    workspace::read_scoped(source, &logical, MAX_FILE.min(MAX_BYTES - self.bytes))?;
                self.bytes += bytes.len();
                self.hash.update(b"f");
                self.hash.update((bytes.len() as u64).to_le_bytes());
                self.hash.update(&bytes);
                fs::write(&dest, bytes).map_err(Fault::internal)?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let mode = 0o600 | (metadata.permissions().mode() & 0o111);
                    self.hash.update(mode.to_le_bytes());
                    fs::set_permissions(dest, fs::Permissions::from_mode(mode))
                        .map_err(Fault::internal)?;
                }
            } else {
                return Err(Fault::invalid(
                    "plugin packages must contain regular files and directories",
                ));
            }
        }
        pinned.verify()
    }
}

pub(super) async fn retire(store: &Store, name: Option<&str>) {
    let Some(name) = name.filter(|name| {
        name.starts_with(PREFIX)
            && name[PREFIX.len()..]
                .bytes()
                .all(|b| b.is_ascii_alphanumeric())
            && name.len() > PREFIX.len()
    }) else {
        return;
    };
    if let Err(error) = remove_unused(store, name).await {
        tracing::warn!(%error, "could not retire an unused plugin snapshot");
    }
}

async fn remove_unused(store: &Store, name: &str) -> Result<()> {
    let mut tx = store.write().await?;
    // Direct skill or MCP registrations may still refer to this snapshot.
    let used: bool = sqlx::query_scalar(
        "SELECT EXISTS(
        SELECT 1 FROM plugins WHERE json_extract(spec,'$.snapshot')=? UNION ALL
        SELECT 1 FROM skills WHERE instr(spec,?)>0 UNION ALL
        SELECT 1 FROM mcp_servers WHERE instr(spec,?)>0)",
    )
    .bind(name)
    .bind(name)
    .bind(name)
    .fetch_one(&mut *tx)
    .await?;
    if !used {
        let root = store.root.clone();
        let path = PathBuf::from(name);
        tokio::task::spawn_blocking(move || {
            let storage = Directory::pin(&root, &root.join(STORAGE), false)?;
            let target = storage.child(path.as_os_str());
            if target.exists() {
                fs::remove_dir_all(target).map_err(Fault::internal)?;
            }
            Ok::<_, Fault>(())
        })
        .await
        .map_err(Fault::internal)??;
    }
    tx.commit().await?;
    Ok(())
}

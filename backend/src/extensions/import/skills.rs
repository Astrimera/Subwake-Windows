use crate::error::{Fault, Result};
use crate::extensions::Skill;
use crate::files::{paths, tree::Tree};
use crate::imports::utf8;
use crate::store::Store;
use crate::types::digest;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SkillsImport {
    pub path: PathBuf,
    pub expected_ids: Option<Vec<String>>,
    #[serde(default)]
    pub preview: bool,
}

#[derive(Serialize)]
struct Receipt {
    name: String,
    id: Option<String>,
    status: &'static str,
    files: usize,
    bytes: usize,
    detail: Option<String>,
}

struct Package {
    skill: Skill,
    tree: Tree,
}

impl Package {
    fn read(root: &Path) -> Result<Self> {
        let tree = Tree::read(root)?;
        let entry = tree
            .files
            .iter()
            .find(|(path, _)| path == Path::new("SKILL.md"))
            .ok_or_else(|| Fault::missing("SKILL.md"))?;
        if entry.1.len() > 64 * 1024 {
            return Err(Fault::invalid("SKILL.md exceeds 64 KiB"));
        }
        let mut skill = Skill::parse(root.to_path_buf(), utf8(&entry.1)?)?;
        let identity = format!("{}\0{}", skill.name, tree.key());
        skill.id = format!("skill-{}", digest(identity.as_bytes()));
        Ok(Self { skill, tree })
    }

    fn install(mut self, data: &Path) -> Result<Skill> {
        let storage = data.join("skills");
        std::fs::create_dir_all(&storage).map_err(Fault::internal)?;
        if dunce::canonicalize(&storage).map_err(Fault::internal)? != storage {
            return Err(Fault::conflict("Subwake skill storage path changed"));
        }
        let managed = storage.join(&self.skill.id);
        if !managed.exists() {
            let staging = tempfile::tempdir_in(&storage).map_err(Fault::internal)?;
            for (relative, bytes) in &self.tree.files {
                let path = staging.path().join(relative);
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent).map_err(Fault::internal)?;
                }
                std::fs::write(path, bytes).map_err(Fault::internal)?;
            }
            if let Err(error) = std::fs::rename(staging.path(), &managed)
                && !managed.is_dir()
            {
                return Err(Fault::internal(error));
            }
        }
        if dunce::canonicalize(&managed).map_err(Fault::internal)? != managed {
            return Err(Fault::conflict("managed skill directory changed"));
        }
        self.skill.root = managed;
        Ok(self.skill)
    }
}

impl Store {
    pub async fn import_skills(&self, request: SkillsImport) -> Result<Value> {
        let directories = tokio::task::spawn_blocking(move || candidates(&request.path))
            .await
            .map_err(Fault::internal)??;
        let mut entries = Vec::with_capacity(directories.len());
        for directory in directories {
            let name = directory
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            let package = tokio::task::spawn_blocking(move || Package::read(&directory))
                .await
                .map_err(Fault::internal)?;
            match package {
                Ok(package) => {
                    // The ID covers the full captured tree, including resources.
                    let changed = !request.preview && request.expected_ids.as_ref()
                        .is_some_and(|ids| !ids.contains(&package.skill.id));
                    let mut receipt = self.import_skill(package, request.preview || changed).await?;
                    if changed {
                        receipt.status = "changed";
                        receipt.id = None;
                    }
                    entries.push(receipt);
                }
                Err(error) => entries.push(Receipt {
                    name,
                    id: None,
                    status: "requires_configuration",
                    files: 0,
                    bytes: 0,
                    detail: Some(error.message),
                }),
            }
        }
        Ok(json!({"preview":request.preview,"checks_ids":true,"entries":entries}))
    }

    async fn import_skill(&self, package: Package, preview: bool) -> Result<Receipt> {
        let mut receipt = Receipt {
            name: package.skill.name.clone(),
            id: Some(package.skill.id.clone()),
            status: "ready",
            files: package.tree.files.len(),
            bytes: package.tree.bytes,
            detail: None,
        };
        let registered: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM skills WHERE id=?)")
            .bind(&package.skill.id)
            .fetch_one(&self.pool)
            .await?;
        if registered {
            receipt.status = "already_imported";
        }
        if !preview {
            let storage = self.root.clone();
            let skill = tokio::task::spawn_blocking(move || package.install(&storage))
                .await
                .map_err(Fault::internal)??;
            self.register_skill(skill).await?;
            if !registered {
                receipt.status = "imported";
            }
        }
        Ok(receipt)
    }
}

fn candidates(path: &Path) -> Result<Vec<PathBuf>> {
    if !path.is_absolute() {
        return Err(Fault::invalid("choose an absolute skill path"));
    }
    let selected = dunce::canonicalize(path).map_err(|_| Fault::missing("skill path"))?;
    if selected.is_file() {
        if selected.file_name().is_some_and(|name| name == "SKILL.md") {
            return Ok(vec![selected.parent().unwrap().to_path_buf()]);
        }
        return Err(Fault::invalid("select SKILL.md or a directory of skills"));
    }
    if selected.join("SKILL.md").is_file() {
        return Ok(vec![selected]);
    }
    let mut children = vec![];
    for entry in
        std::fs::read_dir(&selected).map_err(|_| Fault::invalid("cannot open skill directory"))?
    {
        let entry = entry.map_err(|_| Fault::invalid("cannot inspect skill directory"))?;
        if entry.file_type().is_ok_and(|kind| kind.is_dir())
            && entry.path().join("SKILL.md").is_file()
        {
            let name = entry.file_name();
            let name = name
                .to_str()
                .ok_or_else(|| Fault::invalid("skill directory name must be Unicode"))?;
            children.push(paths::existing(&selected, name)?);
        }
        if children.len() > 32 {
            return Err(Fault::invalid("select a folder with at most 32 skills"));
        }
    }
    if children.is_empty() {
        return Err(Fault::missing("SKILL.md in the selected folder"));
    }
    children.sort();
    Ok(children)
}

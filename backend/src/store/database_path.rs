use crate::error::{Fault, Result};
use std::path::{Path, PathBuf};

const CURRENT: &str = "subwake.sqlite3";
const LEGACY: &str = "codey.sqlite3";
const CHOICE: &str = "database-choice.txt";

// Always open an existing database under its original name. SQLite must see
// its original WAL and journal sidecars during recovery. serve holds backend.lock.
pub(super) fn select(root: &Path) -> Result<PathBuf> {
    let current = root.join(CURRENT);
    let legacy = root.join(LEGACY);
    match std::fs::read_to_string(root.join(CHOICE)) {
        Ok(choice) => {
            let selected = match choice.trim_start_matches('\u{feff}').trim() {
                CURRENT => current,
                LEGACY => legacy,
                _ => {
                    return Err(Fault::invalid(
                        "database-choice.txt must contain subwake.sqlite3 or codey.sqlite3",
                    ));
                }
            };
            if !selected.is_file() {
                return Err(Fault::invalid(
                    "The database selected in database-choice.txt is missing",
                ));
            }
            Ok(selected)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            if !legacy.try_exists().map_err(Fault::internal)? {
                return Ok(current);
            }
            if current.try_exists().map_err(Fault::internal)? {
                return Err(Fault::conflict(format!(
                    "Both databases exist. To select one, write codey.sqlite3 or subwake.sqlite3 in UTF-8 to {} and restart.",
                    root.join(CHOICE).display()
                )));
            }
            Ok(legacy)
        }
        Err(error) => Err(Fault::internal(error)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_databases_require_explicit_selection_and_are_preserved() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        for name in [CURRENT, LEGACY] {
            std::fs::write(dir.join(name), name).unwrap();
        }
        assert!(select(dir).is_err());
        for name in [CURRENT, LEGACY] {
            std::fs::write(dir.join(CHOICE), format!("{name}\n")).unwrap();
            assert_eq!(select(dir).unwrap(), dir.join(name));
            assert_eq!(std::fs::read_to_string(dir.join(name)).unwrap(), name);
        }
        std::fs::write(dir.join(CHOICE), "../other.sqlite3").unwrap();
        assert!(select(dir).is_err());
    }
}

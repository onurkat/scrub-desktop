use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::Manager;
pub fn directory(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if let Some(path) = std::env::var_os("SCRUB_DATA_DIR") {
        return Ok(PathBuf::from(path));
    }
    app.path().app_data_dir().map_err(|_| "storageError".into())
}
pub fn read(path: &Path, fallback: Value) -> Result<Value, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| "storageError".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(fallback),
        Err(_) => Err("storageError".into()),
    }
}
pub fn atomic(path: &Path, value: &Value) -> Result<(), String> {
    let parent = path.parent().ok_or("storageError")?;
    fs::create_dir_all(parent).map_err(|_| "storageError")?;
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "storageError")?
        .as_nanos();
    let temp = parent.join(format!(".write-{}-{suffix}.tmp", std::process::id()));
    let result = (|| {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp).map_err(|_| "storageError")?;
        let bytes = serde_json::to_vec(value).map_err(|_| "storageError")?;
        file.write_all(&bytes)
            .and_then(|_| file.sync_all())
            .map_err(|_| "storageError")?;
        fs::rename(&temp, path).map_err(|_| "storageError")?;
        Ok(())
    })();
    if temp.exists() {
        fs::remove_file(&temp).map_err(|_| "storageError")?;
    }
    result.map_err(str::to_string)
}
pub fn empty_store() -> Value {
    json!({"version":1,"current":null,"recent":[]})
}
pub fn mappings(dir: &Path) -> Result<Value, String> {
    let value = read(&dir.join("mappings.json"), empty_store())?;
    if value["version"] != 1 || !value["recent"].is_array() {
        return Err("storageError".into());
    }
    Ok(value)
}
// Called under the store lock. Two clients can extend a conversation at the
// same time. An assigned label may never acquire a second meaning.
fn check_continuation(saved: &Value, next: &Value) -> Result<(), String> {
    let same_row = saved["id"] == next["id"];
    let old = &saved["mapping"];
    let new = &next["mapping"];
    if old["scope"] != new["scope"] || old["scope"].is_null() {
        if !same_row {
            return Ok(());
        }
        if old["scope"] != new["scope"]
            && old["placeholders"]
                .as_object()
                .is_some_and(|m| !m.is_empty())
        {
            return Err("mappingConflict".into());
        }
    }
    if let Some(entries) = old["placeholders"].as_object() {
        for (label, value) in entries {
            match new["placeholders"].get(label) {
                Some(other) if other["value"] != value["value"] => {
                    return Err("mappingConflict".into())
                }
                None if same_row => return Err("mappingConflict".into()),
                _ => {}
            }
        }
    }
    Ok(())
}

// Preserve conversations added by the CLI while a desktop review was open.
pub fn merge_mappings(disk: &Value, incoming: &Value) -> Result<Value, String> {
    let mut rows = incoming["recent"].as_array().ok_or("mappingError")?.clone();
    let saved = disk["recent"].as_array().ok_or("mappingError")?;
    for next in &rows {
        if !saved
            .iter()
            .any(|row| row["id"] == next["id"] && row["mapping"] == next["mapping"])
        {
            for row in saved {
                check_continuation(row, next)?;
            }
        }
    }
    for row in saved {
        if !rows.iter().any(|existing| existing["id"] == row["id"]) {
            rows.push(row.clone());
        }
    }
    rows.sort_by(|a, b| b["time"].as_str().cmp(&a["time"].as_str()));
    // Keep the explicitly selected conversation even when it is older.
    if let Some(index) = rows.iter().position(|r| r["id"] == incoming["current"]) {
        let current = rows.remove(index);
        rows.insert(0, current);
    }
    rows.truncate(10);
    Ok(json!({"version":1,"current":incoming["current"],"recent":rows}))
}

// A clipboard export reserves its labels before the OS sees them. The CLI
// cannot extend the on-disk mapping until the write succeeds or rolls back.
pub struct PendingCopy {
    merged: Value,
    disk: Option<(Lock, PathBuf, Option<Value>)>,
}
impl PendingCopy {
    pub fn reserve(dir: Option<&Path>, memory: &Value, next: &Value) -> Result<Self, String> {
        let merged = merge_mappings(memory, next)?;
        let Some(dir) = dir else {
            return Ok(Self { merged, disk: None });
        };
        let lock = Lock::acquire(dir)?;
        let path = dir.join("mappings.json");
        let old = path
            .try_exists()
            .map_err(|_| "storageError")?
            .then(|| mappings(dir))
            .transpose()?;
        let merged = match &old {
            Some(saved) => merge_mappings(saved, &merged)?,
            None => merged,
        };
        atomic(&path, &merged)?;
        Ok(Self {
            merged,
            disk: Some((lock, path, old)),
        })
    }

    pub fn finish(self, result: Result<(), String>) -> Result<Value, String> {
        if let Err(error) = result {
            if let Some((_lock, path, old)) = self.disk {
                match old {
                    Some(saved) => atomic(&path, &saved),
                    None => fs::remove_file(&path).map_err(|_| "storageError".to_string()),
                }
                .map_err(|_| "clipboardRollbackError")?;
            }
            return Err(error);
        }
        Ok(self.merged)
    }
}
pub struct Lock(PathBuf);
impl Lock {
    pub fn acquire(dir: &Path) -> Result<Self, String> {
        fs::create_dir_all(dir).map_err(|_| "storageError")?;
        let path = dir.join("mappings.lock");
        for _ in 0..30 {
            match fs::create_dir(&path) {
                Ok(()) => return Ok(Self(path)),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    thread::sleep(Duration::from_millis(50))
                }
                Err(_) => return Err("storageError".into()),
            }
        }
        Err("storeBusy".into())
    }
}
impl Drop for Lock {
    fn drop(&mut self) {
        if fs::remove_dir(&self.0).is_err() {
            eprintln!("Scrub: mapping lock cleanup failed");
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn concurrent_cli_conversations_survive_desktop_save() {
        let disk = json!({"version":1,"current":"cli","recent":[{"id":"cli","time":"2026-11-08T10:00:00Z"}]});
        let desktop = json!({"version":1,"current":"desktop","recent":[{"id":"desktop","time":"2026-11-08T09:00:00Z"}]});
        let merged = merge_mappings(&disk, &desktop).unwrap();
        assert_eq!(merged["current"], "desktop");
        assert_eq!(merged["recent"].as_array().unwrap().len(), 2);
        assert_eq!(merge_mappings(&merged, &desktop).unwrap(), merged);
    }
    #[test]
    fn conflicting_conversation_branches_never_replace_a_saved_label() {
        let branch = |id: &str, value: &str| {
            json!({"version":1,"current":id,"recent":[{"id":id,"mapping":{
                "scope":"ABCD23","placeholders":{"[EMAIL_3_ABCD23]":{"category":"EMAIL","value":value}}
            }}]})
        };
        let disk = branch("cli", "audit@example.com");
        for id in ["cli", "other"] {
            let draft = branch(id, "desk@example.com");
            assert_eq!(
                merge_mappings(&disk, &draft).unwrap_err(),
                "mappingConflict"
            );
        }
        let mut continued = disk.clone();
        continued["recent"][0]["mapping"]["placeholders"]["[EMAIL_4_ABCD23]"] =
            json!({"category":"EMAIL","value":"desk@example.com"});
        assert_eq!(merge_mappings(&disk, &continued).unwrap(), continued);
        assert_eq!(
            merge_mappings(&continued, &disk).unwrap_err(),
            "mappingConflict"
        );
        assert_eq!(merge_mappings(&disk, &disk).unwrap(), disk);
    }
    #[test]
    fn failed_clipboard_writes_preserve_session_and_persistent_labels() {
        let dir = std::env::temp_dir().join(format!("scrub-copy-test-{}", std::process::id()));
        let path = dir.join("mappings.json");
        let mut initial = json!({"version":1,"current":"a","recent":[{"id":"a","mapping":{
            "scope":"ABC123","placeholders":{"[EMAIL_1_ABC123]":{"category":"EMAIL","value":"alice@example.org"}}
        }}]});
        let failed = || Err("clipboardError".to_owned());
        let first = PendingCopy::reserve(Some(&dir), &empty_store(), &initial).unwrap();
        assert_eq!(first.finish(failed()).unwrap_err(), "clipboardError");
        assert!(!path.exists());
        atomic(&path, &initial).unwrap();
        let mut continued = initial.clone();
        continued["recent"][0]["mapping"]["placeholders"]["[EMAIL_2_ABC123]"] =
            json!({"category":"EMAIL","value":"bob@example.org"});
        let pending = PendingCopy::reserve(Some(&dir), &initial, &continued).unwrap();
        assert!(dir.join("mappings.lock").exists());
        assert_eq!(mappings(&dir).unwrap(), continued);
        assert_eq!(pending.finish(failed()).unwrap_err(), "clipboardError");
        assert_eq!(mappings(&dir).unwrap(), initial);
        assert!(!dir.join("mappings.lock").exists());
        let written = PendingCopy::reserve(Some(&dir), &initial, &continued)
            .unwrap()
            .finish(Ok(()))
            .unwrap();
        assert_eq!(written, continued);
        assert_eq!(mappings(&dir).unwrap(), continued);
        assert_eq!(
            PendingCopy::reserve(None, &initial, &continued)
                .unwrap()
                .finish(failed())
                .unwrap_err(),
            "clipboardError"
        );
        initial["recent"][0]["mapping"]["placeholders"]["[EMAIL_1_ABC123]"]["value"] =
            json!("bob@example.org");
        assert_eq!(
            PendingCopy::reserve(None, &continued, &initial)
                .err()
                .as_deref(),
            Some("mappingConflict")
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn private_atomic_roundtrip() {
        let dir = std::env::temp_dir().join(format!("scrub-storage-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("settings.json");
        atomic(&p, &json!({"keep":false})).unwrap();
        assert_eq!(read(&p, Value::Null).unwrap()["keep"], false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&p).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        fs::remove_dir_all(dir).unwrap();
    }
}

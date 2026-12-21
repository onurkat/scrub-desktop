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
    let bytes = serde_json::to_vec(value).map_err(|_| "storageError")?;
    atomic_bytes(path, &bytes).map_err(|_| "storageError".into())
}
fn atomic_bytes(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let parent = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(std::io::Error::other)?
        .as_nanos();
    let temp = parent.join(format!(".write-{}-{suffix}.tmp", std::process::id()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temp)?;
    let written = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    let result = written.and_then(|_| fs::rename(&temp, path));
    if result.is_err() {
        fs::remove_file(&temp)?;
    }
    result
}
// Exports can contain original values. Replace a regular destination with a
// private file and never follow a link or replace the shared store.
pub fn export(dir: &Path, path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("fileError")?;
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("fileError")?;
    let reserved = ["settings.json", "mappings.json", "mappings.lock"];
    if reserved.iter().any(|file| name.eq_ignore_ascii_case(file))
        && dir.try_exists().map_err(|_| "storageError")?
        && fs::canonicalize(dir).map_err(|_| "storageError")?
            == fs::canonicalize(parent).map_err(|_| "fileError")?
    {
        return Err("fileError".into());
    }
    match fs::symlink_metadata(path) {
        Ok(info) if info.is_file() && !info.permissions().readonly() => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        _ => return Err("fileError".into()),
    }
    atomic_bytes(path, bytes).map_err(|_| "fileError".into())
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

// The caller holds the mapping lock. Keep the mapping change last so a
// rejected preference write can neither expose nor erase a conversation.
pub fn commit_settings(
    dir: &Path,
    current: &Value,
    next: &Value,
    memory: &Value,
) -> Result<Option<Value>, String> {
    let settings = dir.join("settings.json");
    if current["keepMappings"] == next["keepMappings"] {
        atomic(&settings, next)?;
        return Ok(None);
    }
    let path = dir.join("mappings.json");
    let merged = match next["keepMappings"].as_bool() {
        Some(true) => Some(merge_mappings(&mappings(dir)?, memory)?),
        Some(false) => None,
        None => return Err("settingsError".into()),
    };
    let previous = match fs::read(&settings) {
        Ok(bytes) => Some(bytes),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return Err("storageError".into()),
    };
    atomic(&settings, next)?;
    let result = match &merged {
        Some(value) => atomic(&path, value),
        None => match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err("storageError".to_string()),
        },
    };
    if let Err(error) = result {
        match previous {
            Some(bytes) => atomic_bytes(&settings, &bytes),
            None => fs::remove_file(&settings),
        }
        .map_err(|_| "storageError")?;
        return Err(error);
    }
    Ok(merged)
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

// Reserve labels before publishing a document or writing to the clipboard.
// The CLI cannot extend them until the write succeeds or rolls back.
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
                .map_err(|_| {
                    if error == "clipboardError" {
                        "clipboardRollbackError"
                    } else {
                        "storageError"
                    }
                })?;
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
    fn rejected_settings_never_change_mapping_persistence() {
        let dir = std::env::temp_dir().join(format!("scrub-keep-test-{}", std::process::id()));
        let memory = json!({"version":1,"current":"a","recent":[{"id":"a"}]});
        let off = json!({"keepMappings":false});
        let on = json!({"keepMappings":true});
        let path = dir.join("mappings.json");
        let settings = dir.join("settings.json");
        fs::create_dir_all(&settings).unwrap();
        assert!(commit_settings(&dir, &off, &on, &memory).is_err());
        assert!(!path.exists());
        atomic(&path, &memory).unwrap();
        assert!(commit_settings(&dir, &on, &off, &memory).is_err());
        assert_eq!(mappings(&dir).unwrap(), memory);
        fs::remove_dir(&settings).unwrap();
        commit_settings(&dir, &on, &off, &memory).unwrap();
        assert!(!path.exists());
        assert_eq!(
            commit_settings(&dir, &off, &on, &memory).unwrap(),
            Some(memory.clone())
        );
        assert_eq!(mappings(&dir).unwrap(), memory);
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn failed_mapping_removal_restores_previous_settings_bytes_or_absence() {
        let dir = std::env::temp_dir().join(format!("scrub-unkeep-test-{}", std::process::id()));
        let settings = dir.join("settings.json");
        let off = json!({"keepMappings":false});
        let on = json!({"keepMappings":true});
        fs::create_dir_all(dir.join("mappings.json")).unwrap();
        assert!(commit_settings(&dir, &on, &off, &empty_store()).is_err());
        assert!(!settings.exists());
        let bytes = serde_json::to_vec_pretty(&on).unwrap();
        fs::write(&settings, &bytes).unwrap();
        assert!(commit_settings(&dir, &on, &off, &empty_store()).is_err());
        assert_eq!(fs::read(&settings).unwrap(), bytes);
        fs::remove_dir_all(dir).unwrap();
    }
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
    fn failed_document_export_keeps_the_previous_conversation() {
        let dir = std::env::temp_dir().join(format!("scrub-export-test-{}", std::process::id()));
        let saved = empty_store();
        atomic(&dir.join("mappings.json"), &saved).unwrap();
        let updated = json!({"version":1,"current":"new","recent":[{"id":"new"}]});
        for path in [
            "mappings.json",
            "MAPPINGS.json",
            "settings.json",
            "mappings.lock",
            "missing/file.txt",
        ] {
            let pending = PendingCopy::reserve(Some(&dir), &saved, &updated).unwrap();
            let result = pending.finish(export(&dir, &dir.join(path), b"wrong"));
            assert_eq!(result.unwrap_err(), "fileError");
            assert_eq!(mappings(&dir).unwrap(), saved);
            assert!(!dir.join("mappings.lock").exists());
        }
        let output = dir.join("document.txt");
        let pending = PendingCopy::reserve(Some(&dir), &saved, &updated).unwrap();
        assert_eq!(
            pending.finish(export(&dir, &output, b"masked")).unwrap(),
            updated
        );
        assert_eq!(mappings(&dir).unwrap(), updated);
        assert_eq!(fs::read(output).unwrap(), b"masked");
        fs::remove_dir_all(dir).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn document_export_preserves_link_targets_and_replaces_public_permissions() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = std::env::temp_dir().join(format!("scrub-links-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let original = dir.join("settings.json");
        fs::write(&original, b"original").unwrap();
        let link = dir.join("alias");
        symlink(&original, &link).unwrap();
        assert!(export(&dir, &link, b"overwrite").is_err());
        let folder = dir.join("folder");
        symlink(&dir, &folder).unwrap();
        assert!(export(&dir, &folder.join("settings.json"), b"overwrite").is_err());
        let file = dir.join("other.json");
        fs::hard_link(&original, &file).unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
        export(&dir, &file, b"private").unwrap();
        assert_eq!(fs::read(&original).unwrap(), b"original");
        assert_eq!(fs::read(&file).unwrap(), b"private");
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o600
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

use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::sync::Mutex;

use anyhow::{Context, Result};
use serde_json::Value;

pub struct AsyncQuestionDismissals {
    path: PathBuf,
    entries: Mutex<HashMap<String, HashSet<String>>>,
}

impl AsyncQuestionDismissals {
    pub fn load(path: PathBuf) -> Result<Self> {
        let entries = match fs::read(&path) {
            Ok(bytes) => {
                serde_json::from_slice(&bytes).context("invalid async question dismissals")?
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => HashMap::new(),
            Err(error) => return Err(error).context("cannot read async question dismissals"),
        };
        Ok(Self {
            path,
            entries: Mutex::new(entries),
        })
    }

    pub fn filter(&self, thread_id: &str, questions: Vec<Value>) -> Vec<Value> {
        let entries = self.entries.lock().expect("async question dismissal lock");
        let dismissed = entries.get(thread_id);
        questions
            .into_iter()
            .filter(|question| {
                question
                    .get("item_id")
                    .and_then(Value::as_str)
                    .is_none_or(|item_id| !dismissed.is_some_and(|ids| ids.contains(item_id)))
            })
            .collect()
    }

    pub fn dismiss(&self, thread_id: &str, item_id: &str) -> Result<()> {
        let mut entries = self.entries.lock().expect("async question dismissal lock");
        let mut updated = entries.clone();
        updated
            .entry(thread_id.to_owned())
            .or_default()
            .insert(item_id.to_owned());
        let parent = self.path.parent().context("dismissal file has no parent")?;
        fs::create_dir_all(parent)?;
        let temporary = self.path.with_extension("json.tmp");
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&temporary)?;
        file.write_all(&serde_json::to_vec(&updated)?)?;
        file.sync_all()?;
        fs::rename(&temporary, &self.path)?;
        *entries = updated;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::AsyncQuestionDismissals;
    use serde_json::json;

    #[test]
    fn dismissal_survives_reload_and_only_hides_its_own_item() {
        let dir = std::env::temp_dir().join(format!(
            "codex-async-dismiss-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = dir.join("dismissed.json");
        let store = AsyncQuestionDismissals::load(path.clone()).unwrap();
        store.dismiss("thread-a", "item-1").unwrap();
        let store = AsyncQuestionDismissals::load(path.clone()).unwrap();
        let questions = vec![json!({"item_id":"item-1"}), json!({"item_id":"item-2"})];
        assert_eq!(
            store.filter("thread-a", questions.clone()),
            vec![questions[1].clone()]
        );
        assert_eq!(store.filter("thread-b", questions.clone()), questions);
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }
}

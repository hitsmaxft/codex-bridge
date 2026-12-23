//! Optional, outbound-only Telegram mirror for user-visible session events.
use anyhow::{Context, Result};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::Value;
use std::{
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Seek, SeekFrom},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime},
};
use teloxide::{
    prelude::{Bot, Requester},
    types::{ChatId, InlineKeyboardButton, InlineKeyboardMarkup},
};
use tokio::sync::{broadcast, Notify};

use teloxide::payloads::SendMessageSetters;

use crate::unified_agent::{read_telegram_config, UnifiedAgent};

fn clipped(text: &str, limit: usize) -> String {
    let mut chars = text.trim().chars();
    let mut body: String = chars.by_ref().take(limit).collect();
    if chars.next().is_some() {
        body.push('…');
    }
    body
}

pub(super) fn format_notice(
    source: &str,
    action: &str,
    title: &str,
    body: &str,
    hint: Option<&str>,
) -> String {
    let title = clipped(&title.split_whitespace().collect::<Vec<_>>().join(" "), 80);
    let mut text = format!("{source} · {action}\n{title}\n\n");
    let budget =
        4096 - text.encode_utf16().count() - hint.map_or(0, |h| h.encode_utf16().count() + 2);
    if body.encode_utf16().count() <= budget {
        text.push_str(body);
    } else {
        let mut used = 0;
        text.extend(body.chars().take_while(|c| {
            used += c.len_utf16();
            used < budget
        }));
        text.push('…');
    }
    if let Some(hint) = hint {
        text.push_str("\n\n");
        text.push_str(hint);
    }
    text
}

#[derive(Clone, Copy, PartialEq)]
enum Action {
    Question,
    Update,
    Final,
}

struct Notice {
    action: Action,
    id: String,
    body: String,
}

impl Notice {
    fn new(action: Action, id: &str, text: &str) -> Option<Self> {
        if id.is_empty() || text.trim().is_empty() {
            return None;
        }
        Some(Self {
            action,
            id: id.to_owned(),
            body: clipped(text, if action == Action::Final { 200 } else { 3800 }),
        })
    }

    fn question(id: &str, questions: &Value) -> Option<Self> {
        let mut sections = Vec::new();
        for q in questions.as_array()? {
            let Some(prompt) = q["question"]
                .as_str()
                .or(q["title"].as_str())
                .filter(|s| !s.trim().is_empty())
            else {
                continue;
            };
            let mut section = prompt.trim().to_owned();
            for option in q["options"].as_array().into_iter().flatten() {
                if let Some(label) = option.as_str().or(option["label"].as_str()) {
                    section.push_str("\n  • ");
                    section.push_str(label);
                }
            }
            sections.push(section);
        }
        Self::new(Action::Question, id, &sections.join("\n\n"))
    }

    fn render(&self, title: &str) -> String {
        let (action, hint) = match self.action {
            Action::Question => ("需要澄清", Some("请打开原会话作答。")),
            Action::Update => ("发来消息", None),
            Action::Final => ("本轮已答复", None),
        };
        format_notice("会话", action, title, &self.body, hint)
    }

    fn live(event: &Value) -> Option<(&str, Self)> {
        let msg = &event["message"];
        let p = &msg["params"];
        let thread = p["threadId"].as_str()?;
        let notice = match msg["method"].as_str()? {
            "item/tool/requestUserInput" => Self::question(p["itemId"].as_str()?, &p["questions"])?,
            "item/completed" => {
                let item = &p["item"];
                if item["type"] != "agentMessage" {
                    return None;
                }
                if item["delivery"] == "async" {
                    let id = item["id"].as_str()?;
                    if item["questions"].as_array().is_some_and(|q| !q.is_empty()) {
                        Self::question(id, &item["questions"])?
                    } else {
                        Self::new(Action::Update, id, item["text"].as_str()?)?
                    }
                } else if matches!(item["phase"].as_str(), Some("final_answer" | "finalAnswer")) {
                    Self::new(Action::Final, p["turnId"].as_str()?, item["text"].as_str()?)?
                } else {
                    return None;
                }
            }
            _ => return None,
        };
        Some((thread, notice))
    }

    fn rollout(record: &Value) -> Option<Self> {
        let p = &record["payload"];
        match (record["type"].as_str()?, p["type"].as_str()?) {
            ("response_item", "message")
                if p["role"] == "assistant" && p["phase"] == "final_answer" =>
            {
                let text = p["content"]
                    .as_array()?
                    .iter()
                    .filter(|part| part["type"] == "output_text")
                    .filter_map(|part| part["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                Self::new(
                    Action::Final,
                    p.pointer("/internal_chat_message_metadata_passthrough/turn_id")?
                        .as_str()?,
                    &text,
                )
            }
            ("response_item", "function_call") => {
                let id = p["call_id"].as_str()?;
                let name = p["name"].as_str()?.rsplit('.').next()?;
                if !matches!(
                    name,
                    "send_message_to_user_async"
                        | "request_user_input_async"
                        | "request_user_input"
                ) {
                    return None;
                }
                let args: Value = serde_json::from_str(p["arguments"].as_str()?).ok()?;
                if name == "send_message_to_user_async" {
                    Self::new(Action::Update, id, args["message"].as_str()?)
                } else {
                    Self::question(id, &args["questions"])
                }
            }
            _ => None,
        }
    }
}

struct Outbox {
    path: PathBuf,
    unified: Option<Arc<UnifiedAgent>>,
    wake: Notify,
}

impl Outbox {
    fn add(&self, db: &Connection, thread: &str, title: &str, notice: &Notice) -> Result<()> {
        // The coordinator has its own notification policy and conversational replies.
        if self.unified.as_ref().and_then(|a| a.thread_id()).as_deref() == Some(thread) {
            return Ok(());
        }
        let key = match notice.action {
            Action::Question => "question",
            Action::Update => "update",
            Action::Final => "final",
        };
        let inserted = db.execute(
            "INSERT OR IGNORE INTO notices(thread,kind,event,body) VALUES(?1,?2,?3,?4)",
            params![thread, key, notice.id, notice.render(title)],
        )?;
        if inserted != 0 {
            self.wake.notify_one();
        }
        Ok(())
    }
}

const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS notices(thread TEXT NOT NULL,kind TEXT NOT NULL,event TEXT NOT NULL,body TEXT NOT NULL,sent INTEGER,message_id INTEGER,UNIQUE(kind,event)); CREATE INDEX IF NOT EXISTS pending ON notices(sent);";

const VISIBLE: &str = "archived=0 AND source NOT LIKE '%subagent%'";
const TITLE: &str = "coalesce(nullif(name,''),nullif(title,''),id)";

fn registry(home: &Path) -> Result<Connection> {
    Ok(Connection::open_with_flags(
        home.join("state_5.sqlite"),
        OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?)
}

struct Rollouts {
    since: SystemTime,
    offsets: HashMap<PathBuf, u64>,
}

impl Rollouts {
    fn scan(&mut self, home: &Path, out: &Outbox, baseline: bool) -> Result<()> {
        let registry = registry(home)?;
        let mut stmt = registry.prepare(&format!(
            "SELECT id,{TITLE},rollout_path FROM threads WHERE {VISIBLE}"
        ))?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                PathBuf::from(r.get::<_, String>(2)?),
            ))
        })?;
        let db = Connection::open(&out.path)?;
        for row in rows {
            let (thread, title, path) = row?;
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            if baseline {
                self.offsets.insert(path, meta.len());
                continue;
            }
            let offset = self.offsets.entry(path.clone()).or_default();
            if *offset == meta.len() {
                continue;
            }
            if *offset > meta.len() {
                *offset = 0;
            }
            let Ok(file) = File::open(&path) else {
                continue;
            };
            let mut reader = BufReader::new(file);
            reader.seek(SeekFrom::Start(*offset))?;
            let mut line = Vec::new();
            while reader.read_until(b'\n', &mut line)? > 0 {
                if !line.ends_with(b"\n") {
                    break;
                }
                let length = line.len() as u64;
                // Large image and tool-output records never need JSON decoding.
                if let Ok(raw) = std::str::from_utf8(&line) {
                    if ["final_answer", "user_input", "to_user_async"]
                        .iter()
                        .any(|needle| raw.contains(needle))
                    {
                        if let Ok(record) = serde_json::from_slice::<Value>(&line) {
                            if let Some(notice) = Notice::rollout(&record) {
                                let fresh = record["timestamp"]
                                    .as_str()
                                    .and_then(|t| {
                                        time::OffsetDateTime::parse(
                                            t,
                                            &time::format_description::well_known::Rfc3339,
                                        )
                                        .ok()
                                    })
                                    .is_some_and(|t| t >= time::OffsetDateTime::from(self.since));
                                if fresh {
                                    out.add(&db, &thread, &title, &notice)?;
                                }
                            }
                        }
                    }
                }
                *offset += length;
                line.clear();
            }
        }
        Ok(())
    }
}

async fn send_pending(
    out: Arc<Outbox>,
    bot: Bot,
    chat: ChatId,
    origin: Option<reqwest::Url>,
) -> Result<()> {
    let db = Connection::open(&out.path)?;
    loop {
        let next: Option<(i64, String, String)> = db
            .query_row(
                "SELECT rowid,thread,body FROM notices WHERE sent IS NULL ORDER BY rowid LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        if let Some((id, thread, body)) = next {
            let mut request = bot.send_message(chat, body);
            if let Some(mut url) = origin.clone() {
                url.set_fragment(Some(&format!("session={thread}")));
                request =
                    request.reply_markup(InlineKeyboardMarkup::new([[InlineKeyboardButton::url(
                        "打开会话",
                        url,
                    )]]));
            }
            match request.await {
                Ok(message) => {
                    db.execute(
                        "UPDATE notices SET body='',sent=unixepoch(),message_id=?2 WHERE rowid=?1",
                        params![id, message.id.0],
                    )?;
                }
                Err(error) => {
                    let delay = match error {
                        teloxide::RequestError::RetryAfter(seconds) => seconds.duration(),
                        _ => Duration::from_secs(30),
                    };
                    eprintln!("Telegram session notification delivery deferred");
                    tokio::time::sleep(delay).await;
                }
            }
        } else {
            db.execute("DELETE FROM notices WHERE sent < unixepoch()-604800", [])?;
            tokio::select! { _ = out.wake.notified() => {}, _ = tokio::time::sleep(Duration::from_secs(60)) => {} }
        }
    }
}

async fn run(
    home: PathBuf,
    mut events: Option<broadcast::Receiver<Value>>,
    unified: Option<Arc<UnifiedAgent>>,
    origin: Option<reqwest::Url>,
) -> Result<()> {
    let credentials =
        PathBuf::from(std::env::var_os("HOME").context("missing home")?).join(".config/tgbot.conf");
    let (token, chat) = read_telegram_config(&credentials)?;
    let chat = ChatId(chat.parse().context("invalid private chat id")?);
    anyhow::ensure!(
        chat.0 > 0,
        "session notifications require a private Telegram chat"
    );
    let path = home.join("bridge/telegram-session-sync.sqlite");
    fs::create_dir_all(path.parent().unwrap())?;
    OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(&path)?;
    let db = Connection::open(&path)?;
    db.execute_batch(SCHEMA)?;
    let out = Arc::new(Outbox {
        path,
        unified,
        wake: Notify::new(),
    });
    let sender = send_pending(out.clone(), Bot::new(token), chat, origin);
    let scanner = async {
        let mut rollouts = Rollouts {
            since: SystemTime::now(),
            offsets: HashMap::new(),
        };
        let mut baseline = true;
        loop {
            let home = home.clone();
            let out = out.clone();
            let (state, result) = tokio::task::spawn_blocking(move || {
                let result = rollouts.scan(&home, &out, baseline);
                (rollouts, result)
            })
            .await?;
            rollouts = state;
            if result.is_ok() {
                baseline = false;
            } else {
                eprintln!("Telegram session rollout index unavailable");
            }
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
    };
    drop(db);
    let live = async {
        let db = Connection::open(&out.path)?;
        loop {
            let Some(rx) = events.as_mut() else {
                std::future::pending::<()>().await;
                continue;
            };
            let event = match rx.recv().await {
                Ok(event) => event,
                Err(broadcast::error::RecvError::Closed) => {
                    events = None;
                    continue;
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
            };
            if let Some((thread, notice)) = Notice::live(&event) {
                if let Ok(registry) = registry(&home) {
                    let sql = format!("SELECT {TITLE} FROM threads WHERE id=?1 AND {VISIBLE}");
                    if let Ok(title) = registry.query_row(&sql, [thread], |r| r.get::<_, String>(0))
                    {
                        out.add(&db, thread, &title, &notice)?;
                    }
                }
            }
        }
    };
    tokio::select! { r = sender => r, r = scanner => r, r = live => r }
}

pub fn spawn(
    home: PathBuf,
    events: Option<broadcast::Receiver<Value>>,
    unified: Option<Arc<UnifiedAgent>>,
    origin: Option<reqwest::Url>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        if let Err(error) = run(home, events, unified, origin).await {
            eprintln!("Telegram session sync stopped: {error:#}");
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn session_templates_match_live_and_rollout_events() {
        let questions =
            json!([{"title":"选择版本","options":["稳定版","预览版"]},{"title":"补充说明"}]);
        let live = json!({"message":{"method":"item/completed","params":{"threadId":"thread","turnId":"turn","item":{"type":"agentMessage","delivery":"async","id":"call","questions":questions}}}});
        let raw = json!({"type":"response_item","payload":{"type":"function_call","name":"request_user_input_async","call_id":"call","arguments":json!({"questions":questions}).to_string()}});
        let (_, n) = Notice::live(&live).unwrap();
        let other = Notice::rollout(&raw).unwrap();
        assert_eq!(n.id, other.id);
        assert_eq!(n.render("测试会话"), other.render("测试会话"));
        assert_eq!(n.render("测试会话"),"会话 · 需要澄清\n测试会话\n\n选择版本\n  • 稳定版\n  • 预览版\n\n补充说明\n\n请打开原会话作答。");
        let direct = json!({"type":"response_item","payload":{"type":"function_call","name":"functions.send_message_to_user_async","call_id":"call","arguments":"{\"message\":\"已就绪\"}"}});
        assert_eq!(
            Notice::rollout(&direct).unwrap().render("翻译"),
            "会话 · 发来消息\n翻译\n\n已就绪"
        );
        let text = "漢🙂".repeat(100);
        let raw = |text: &str| json!({"type":"response_item","payload":{"type":"message","role":"assistant","phase":"final_answer","internal_chat_message_metadata_passthrough":{"turn_id":"turn"},"content":[{"type":"output_text","text":text}]}});
        assert_eq!(Notice::rollout(&raw(&text)).unwrap().body, text);
        assert_eq!(
            Notice::rollout(&raw(&format!("{text}尾"))).unwrap().body,
            format!("{text}…")
        );
        let mut commentary = raw(&text);
        commentary["payload"]["phase"] = json!("commentary");
        assert!(Notice::rollout(&commentary).is_none());
        assert!(Notice::live(
            &json!({"message":{"method":"turn/completed","params":{"threadId":"thread"}}})
        )
        .is_none());
    }

    #[test]
    fn rollout_sync_starts_at_end_waits_for_complete_lines_and_deduplicates() {
        use std::io::Write;
        let root = std::env::temp_dir().join(format!("bridge-sync-{}", getrandom::u64().unwrap()));
        fs::create_dir(&root).unwrap();
        let file = root.join("session.jsonl");
        let reg = Connection::open(root.join("state_5.sqlite")).unwrap();
        reg.execute_batch("CREATE TABLE threads(id,name,title,archived,source,rollout_path);")
            .unwrap();
        reg.execute(
            "INSERT INTO threads VALUES('session','翻译','old',0,'cli',?1)",
            [file.to_str().unwrap()],
        )
        .unwrap();
        let out = Outbox {
            path: root.join("out.sqlite"),
            unified: None,
            wake: Notify::new(),
        };
        let db = Connection::open(&out.path).unwrap();
        db.execute_batch(SCHEMA).unwrap();
        let record = |id: &str| {
            json!({"timestamp":"2026-01-01T00:00:00Z","type":"response_item","payload":{"type":"function_call","name":"send_message_to_user_async","call_id":id,"arguments":"{\"message\":\"进度\"}"}}).to_string()
        };
        fs::write(&file, format!("{}\n", record("old"))).unwrap();
        let mut tail = Rollouts {
            since: SystemTime::UNIX_EPOCH,
            offsets: HashMap::new(),
        };
        tail.scan(&root, &out, true).unwrap();
        let mut writer = OpenOptions::new().append(true).open(&file).unwrap();
        write!(writer, "{}", record("new")).unwrap();
        tail.scan(&root, &out, false).unwrap();
        let count = || {
            db.query_row("SELECT count(*) FROM notices", [], |r| r.get::<_, i64>(0))
                .unwrap()
        };
        assert_eq!(count(), 0);
        writeln!(writer).unwrap();
        tail.scan(&root, &out, false).unwrap();
        out.add(
            &db,
            "session",
            "翻译",
            &Notice::new(Action::Update, "new", "进度").unwrap(),
        )
        .unwrap();
        assert_eq!(count(), 1);
        drop(writer);
        drop(db);
        drop(reg);
        fs::remove_dir_all(root).unwrap();
    }
}

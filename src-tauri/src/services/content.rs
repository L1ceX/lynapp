use crate::i18n::{tr, tr_string};
use crate::services::curseforge::{curseforge_available, project_type_for_class, CurseForgeService};
use crate::services::hashes::{
    cf_fingerprint_cached, file_meta_stamp, parallel_map, sha1_cached, write_content_manifest,
};
use crate::services::mods::content_file_error;
use crate::services::ziputil::list_zip_entries;
use crate::store::JsonStore;
use crate::types::{
    ContentImportAdded, ContentImportResult, ContentImportSkipped, InstalledMod, LauncherInstance,
    LocalContentItem, ScreenshotInfo,
};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use chrono::{DateTime, Utc};
use futures_util::future::join_all;
use once_cell::sync::Lazy;
use regex::Regex;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use uuid::Uuid;
use zip::ZipArchive;

const KIND_ORDER: [&str; 4] = ["mod", "resourcepack", "shader", "datapack"];
const DISABLED_SUFFIX: &str = ".disabled";

static TOML_MOD_ID_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r#"(?im)^\s*modId\s*=\s*["']([^"']+)["']"#).unwrap());
static TOML_LOGO_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r#"logoFile\s*=\s*"([^"]+)""#).unwrap());

#[derive(Clone, Default)]
struct JarModMeta {
    mod_ids: Vec<String>,
    provides: Vec<String>,
    depends: Vec<String>,
}

#[derive(Clone)]
struct CachedArchiveInfo {
    meta: JarModMeta,
    icon_checked: bool,
    icon_url: Option<String>,
}

static ARCHIVE_CACHE: Lazy<Mutex<HashMap<String, CachedArchiveInfo>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn kind_dir(kind: &str) -> &'static str {
    match kind {
        "resourcepack" => "resourcepacks",
        "shader" => "shaderpacks",
        "datapack" => "datapacks",
        _ => "mods",
    }
}

fn kind_ext(kind: &str) -> &'static str {
    if kind == "mod" {
        ".jar"
    } else {
        ".zip"
    }
}

fn strip_disabled(name: &str) -> (&str, bool) {
    let split = name
        .len()
        .checked_sub(DISABLED_SUFFIX.len())
        .and_then(|at| name.split_at_checked(at));
    match split {
        Some((base, tail)) if tail.eq_ignore_ascii_case(DISABLED_SUFFIX) => (base, false),
        _ => (name, true),
    }
}

fn normalize_name(name: &str) -> String {
    strip_disabled(name).0.to_lowercase()
}

fn mime_for_ext(ext: &str) -> Option<&'static str> {
    match ext.to_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

fn entry_size(path: &Path) -> u64 {
    let mut total = 0u64;
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    for e in entries.flatten() {
        let Ok(ft) = e.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            total = total.saturating_add(entry_size(&e.path()));
        } else if ft.is_file() {
            if let Ok(meta) = e.metadata() {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

fn world_datapack_dirs(instance_dir: &Path) -> Vec<(String, PathBuf)> {
    let mut out = Vec::new();
    let saves = instance_dir.join("saves");
    let Ok(entries) = fs::read_dir(&saves) else {
        return out;
    };
    for e in entries.flatten() {
        let p = e.path().join("datapacks");
        if p.is_dir() {
            out.push((e.file_name().to_string_lossy().to_string(), p));
        }
    }
    out
}

fn classify_entries(names: &[String]) -> Option<&'static str> {
    let mut list: Vec<String> = names
        .iter()
        .map(|n| n.to_lowercase().trim_start_matches("./").to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let roots: HashSet<String> = list
        .iter()
        .filter_map(|n| n.split('/').next().map(str::to_string))
        .collect();
    if roots.len() == 1 {
        let root = roots.into_iter().next().unwrap();
        if !matches!(root.as_str(), "shaders" | "assets" | "data" | "meta-inf")
            && list.iter().all(|n| n.starts_with(&format!("{root}/")))
        {
            list = list
                .into_iter()
                .map(|n| n[root.len() + 1..].to_string())
                .filter(|s| !s.is_empty())
                .collect();
        }
    }
    let has_pref = |p: &str| list.iter().any(|n| n == p || n.starts_with(&format!("{p}/")));
    if list.iter().any(|n| {
        matches!(
            n.as_str(),
            "fabric.mod.json" | "quilt.mod.json" | "meta-inf/mods.toml" | "meta-inf/neoforge.mods.toml"
        )
    }) {
        return Some("mod");
    }
    if has_pref("shaders") {
        return Some("shader");
    }
    if list.iter().any(|n| n == "pack.mcmeta") {
        if has_pref("data") && !has_pref("assets") {
            return Some("datapack");
        }
        return Some("resourcepack");
    }
    None
}

fn is_builtin_mod_id(id: &str) -> bool {
    matches!(
        id,
        "minecraft"
            | "java"
            | "fabricloader"
            | "fabric_loader"
            | "fabric-loader"
            | "quilt_loader"
            | "quilt-loader"
            | "forge"
            | "neoforge"
            | "fml"
            | "mixinextras"
    )
}

fn read_archive_entry(archive: &mut ZipArchive<BufReader<File>>, name: &str, max_bytes: usize) -> Option<Vec<u8>> {
    let mut entry = archive.by_name(name).ok()?;
    if entry.size() > max_bytes as u64 {
        return None;
    }
    let mut buf = Vec::with_capacity((entry.size() as usize).min(max_bytes));
    let mut limited = entry.by_ref().take((max_bytes + 1) as u64);
    if limited.read_to_end(&mut buf).is_err() || buf.len() > max_bytes {
        return None;
    }
    Some(buf)
}

fn find_name_ci(names: &[(String, String)], wanted: &str) -> Option<String> {
    let clean = wanted.trim().trim_start_matches("./").trim_start_matches('/').to_lowercase().replace('\\', "/");
    if clean.is_empty() {
        return None;
    }
    if let Some((orig, _)) = names.iter().find(|(_, lower)| lower == &clean) {
        return Some(orig.clone());
    }
    let suffix = format!("/{clean}");
    names
        .iter()
        .find(|(_, lower)| lower.ends_with(&suffix))
        .map(|(orig, _)| orig.clone())
}

fn load_icon_from_archive(
    archive: &mut ZipArchive<BufReader<File>>,
    names: &[(String, String)],
    wanted: &str,
) -> Option<String> {
    let found = find_name_ci(names, wanted)?;
    let ext = Path::new(&found).extension()?.to_str()?;
    let mime = mime_for_ext(ext)?;
    let bytes = read_archive_entry(archive, &found, 2 * 1024 * 1024)?;
    Some(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
}

fn inspect_archive(path: &Path, kind: &str, need_icon: bool) -> CachedArchiveInfo {
    let mut meta = JarModMeta::default();
    if kind != "mod" && !need_icon {
        return CachedArchiveInfo {
            meta,
            icon_checked: false,
            icon_url: None,
        };
    }

    let Ok(file) = File::open(path) else {
        return CachedArchiveInfo {
            meta,
            icon_checked: need_icon,
            icon_url: None,
        };
    };
    let Ok(mut archive) = ZipArchive::new(BufReader::new(file)) else {
        return CachedArchiveInfo {
            meta,
            icon_checked: need_icon,
            icon_url: None,
        };
    };

    let mut icon_url: Option<String> = None;

    if kind == "mod" {
        let mut mod_ids = HashSet::new();
        let mut provides = HashSet::new();
        let mut depends = HashSet::new();
        let mut icon_candidates: Vec<String> = Vec::new();
        let add = |set: &mut HashSet<String>, raw: &str| {
            let clean = raw.trim().to_lowercase();
            if !clean.is_empty() && !is_builtin_mod_id(&clean) {
                set.insert(clean);
            }
        };

        if let Some(bytes) = read_archive_entry(&mut archive, "fabric.mod.json", 2 * 1024 * 1024) {
            let text = String::from_utf8_lossy(&bytes).replace(['\r', '\n'], " ");
            if let Ok(v) = serde_json::from_str::<Value>(&text) {
                if let Some(id) = v.get("id").and_then(Value::as_str) {
                    add(&mut mod_ids, id);
                }
                if let Some(arr) = v.get("provides").and_then(Value::as_array) {
                    for p in arr {
                        if let Some(s) = p.as_str() {
                            add(&mut provides, s);
                        } else if let Some(s) = p.get("id").and_then(Value::as_str) {
                            add(&mut provides, s);
                        }
                    }
                }
                if let Some(obj) = v.get("depends").and_then(Value::as_object) {
                    for k in obj.keys() {
                        add(&mut depends, k);
                    }
                }
                if need_icon {
                    if let Some(ic) = v.get("icon").and_then(|ic| {
                        ic.as_str().or_else(|| {
                            ic.as_object()
                                .and_then(|o| o.values().filter_map(Value::as_str).next())
                        })
                    }) {
                        icon_candidates.push(ic.to_string());
                    }
                }
            }
        }

        if let Some(bytes) = read_archive_entry(&mut archive, "quilt.mod.json", 2 * 1024 * 1024) {
            if let Ok(v) = serde_json::from_slice::<Value>(&bytes) {
                if let Some(ql) = v.get("quilt_loader") {
                    if let Some(id) = ql.get("id").and_then(Value::as_str) {
                        add(&mut mod_ids, id);
                    }
                    if let Some(arr) = ql.get("depends").and_then(Value::as_array) {
                        for d in arr {
                            if let Some(s) = d.as_str() {
                                add(&mut depends, s);
                            } else if d.get("optional").and_then(Value::as_bool) != Some(true) {
                                if let Some(s) = d.get("id").and_then(Value::as_str) {
                                    add(&mut depends, s);
                                }
                            }
                        }
                    }
                }
            }
        }

        for toml_name in ["META-INF/neoforge.mods.toml", "META-INF/mods.toml"] {
            if let Some(bytes) = read_archive_entry(&mut archive, toml_name, 2 * 1024 * 1024) {
                let text = String::from_utf8_lossy(&bytes);
                if let Some(cap) = TOML_MOD_ID_RE.captures(&text) {
                    if let Some(m) = cap.get(1) {
                        add(&mut mod_ids, m.as_str());
                    }
                }
                if need_icon {
                    if let Some(logo) = TOML_LOGO_RE.captures(&text).and_then(|c| c.get(1)) {
                        icon_candidates.push(logo.as_str().to_string());
                    }
                }
            }
        }

        for id in &mod_ids {
            depends.remove(id);
        }
        for id in &provides {
            depends.remove(id);
        }
        meta = JarModMeta {
            mod_ids: mod_ids.into_iter().collect(),
            provides: provides.into_iter().collect(),
            depends: depends.into_iter().collect(),
        };

        if need_icon {
            let names: Vec<(String, String)> = archive
                .file_names()
                .map(|n| (n.to_string(), n.to_lowercase().replace('\\', "/")))
                .collect();
            for cand in &icon_candidates {
                if let Some(url) = load_icon_from_archive(&mut archive, &names, cand) {
                    icon_url = Some(url);
                    break;
                }
            }
            if icon_url.is_none() {
                for cand in ["pack.png", "icon.png", "logo.png"] {
                    if let Some(url) = load_icon_from_archive(&mut archive, &names, cand) {
                        icon_url = Some(url);
                        break;
                    }
                }
            }
        }
    } else if need_icon {
        let names: Vec<(String, String)> = archive
            .file_names()
            .map(|n| (n.to_string(), n.to_lowercase().replace('\\', "/")))
            .collect();
        icon_url = load_icon_from_archive(&mut archive, &names, "pack.png");
    }

    CachedArchiveInfo {
        meta,
        icon_checked: need_icon,
        icon_url,
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HashCacheEntry {
    sha1: String,
    project_id: Option<String>,
    checked_at: i64,
    #[serde(default)]
    cf_checked: bool,
}

pub struct ContentService {
    client: Client,
    store: Arc<JsonStore>,
    curseforge: Arc<CurseForgeService>,
}

impl ContentService {
    pub fn new(store: Arc<JsonStore>, curseforge: Arc<CurseForgeService>) -> Self {
        let client = Client::builder()
            .user_agent("lynapp/2.0.0-beta.5")
            .timeout(Duration::from_secs(20))
            .build()
            .unwrap_or_else(|_| Client::new());
        Self {
            client,
            store,
            curseforge,
        }
    }

    pub async fn list(&self, instance_id: &str) -> Result<Vec<LocalContentItem>, String> {
        let data = self.store.get_data().await;
        let instance = data
            .instances
            .iter()
            .find(|i| i.id == instance_id)
            .cloned()
            .ok_or_else(|| tr("Instance not found", "Инстанция не найдена").to_string())?;

        tokio::task::spawn_blocking(move || Self::list_sync(&instance))
            .await
            .map_err(|e| e.to_string())
    }

    fn list_sync(instance: &LauncherInstance) -> Vec<LocalContentItem> {
        let inst_dir = PathBuf::from(&instance.directory);

        let mut records_map: HashMap<(String, String), &InstalledMod> =
            HashMap::with_capacity(instance.mods.len());
        for m in &instance.mods {
            if let Some(fnm) = m.file_name.as_deref() {
                let kind = m.project_type.as_deref().unwrap_or("mod").to_string();
                records_map.entry((kind, normalize_name(fnm))).or_insert(m);
            }
        }

        struct ScannedFile {
            kind: &'static str,
            file_name: String,
            lower_base: String,
            base: String,
            full: PathBuf,
            is_dir: bool,
            enabled: bool,
            size: u64,
            mtime_ms: u128,
            modified: String,
            world: Option<String>,
            cache_key: String,
            has_record_icon: bool,
        }

        let mut scanned: Vec<ScannedFile> = Vec::new();
        let mut seen: HashSet<(String, String)> = HashSet::new();

        for kind in KIND_ORDER {
            let dir = inst_dir.join(kind_dir(kind));
            let _ = fs::create_dir_all(&dir);
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            let dir_str = dir.to_string_lossy().to_string();
            for entry in entries.flatten() {
                let full = entry.path();
                let Ok(meta) = fs::metadata(&full) else {
                    continue;
                };
                let is_dir = meta.is_dir();
                if is_dir && kind == "mod" {
                    continue;
                }
                let file_name = entry.file_name().to_string_lossy().to_string();
                let (base_ref, enabled) = strip_disabled(&file_name);
                let lower_base = base_ref.to_lowercase();
                if !is_dir && !lower_base.ends_with(kind_ext(kind)) {
                    continue;
                }
                let (size, mtime_ms) = file_meta_stamp(&meta);
                let modified = meta
                    .modified()
                    .ok()
                    .map(|t| DateTime::<Utc>::from(t).to_rfc3339())
                    .unwrap_or_else(|| Utc::now().to_rfc3339());
                let rec = records_map.get(&(kind.to_string(), lower_base.clone()));
                let has_record_icon = rec.and_then(|r| r.icon_url.as_ref()).is_some();
                let cache_key = format!("{dir_str}/{lower_base}|{size}|{mtime_ms}|{kind}");
                seen.insert((kind.to_string(), lower_base.clone()));
                scanned.push(ScannedFile {
                    kind,
                    file_name: file_name.clone(),
                    base: base_ref.to_string(),
                    lower_base,
                    full,
                    is_dir,
                    enabled,
                    size,
                    mtime_ms,
                    modified,
                    world: None,
                    cache_key,
                    has_record_icon,
                });
            }
        }

        let mut seen_world: HashSet<(String, String)> = HashSet::new();
        for (world, dir) in world_datapack_dirs(&inst_dir) {
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            let dir_str = dir.to_string_lossy().to_string();
            for entry in entries.flatten() {
                let full = entry.path();
                let Ok(meta) = fs::metadata(&full) else {
                    continue;
                };
                let is_dir = meta.is_dir();
                let file_name = entry.file_name().to_string_lossy().to_string();
                let (base_ref, enabled) = strip_disabled(&file_name);
                let lower_base = base_ref.to_lowercase();
                if !is_dir && !lower_base.ends_with(".zip") {
                    continue;
                }
                if !seen_world.insert((world.clone(), lower_base.clone())) {
                    continue;
                }
                let (size, mtime_ms) = file_meta_stamp(&meta);
                let modified = meta
                    .modified()
                    .ok()
                    .map(|t| DateTime::<Utc>::from(t).to_rfc3339())
                    .unwrap_or_else(|| Utc::now().to_rfc3339());
                let rec = records_map.get(&("datapack".to_string(), lower_base.clone()));
                let has_record_icon = rec.and_then(|r| r.icon_url.as_ref()).is_some();
                let cache_key = format!("{dir_str}/{lower_base}|{size}|{mtime_ms}|datapack");
                seen.insert(("datapack".to_string(), lower_base.clone()));
                scanned.push(ScannedFile {
                    kind: "datapack",
                    file_name: file_name.clone(),
                    base: base_ref.to_string(),
                    lower_base,
                    full,
                    is_dir,
                    enabled,
                    size,
                    mtime_ms,
                    modified,
                    world: Some(world.clone()),
                    cache_key,
                    has_record_icon,
                });
            }
        }

        let mut cached_results: Vec<Option<CachedArchiveInfo>> = vec![None; scanned.len()];
        let mut misses: Vec<usize> = Vec::new();
        {
            let cache = ARCHIVE_CACHE.lock().unwrap();
            for (idx, sf) in scanned.iter().enumerate() {
                if sf.is_dir {
                    continue;
                }
                let need_icon = !sf.has_record_icon && sf.world.is_none();
                if sf.kind != "mod" && !need_icon {
                    continue;
                }
                if let Some(hit) = cache.get(&sf.cache_key) {
                    if !need_icon || hit.icon_checked {
                        cached_results[idx] = Some(hit.clone());
                        continue;
                    }
                }
                misses.push(idx);
            }
        }

        if !misses.is_empty() {
            let computed: Vec<(usize, String, CachedArchiveInfo)> =
                parallel_map(&misses, 12, |&idx| {
                    let sf = &scanned[idx];
                    let need_icon = !sf.has_record_icon && sf.world.is_none();
                    let info = inspect_archive(&sf.full, sf.kind, need_icon);
                    (idx, sf.cache_key.clone(), info)
                });
            let mut cache = ARCHIVE_CACHE.lock().unwrap();
            if cache.len() + computed.len() > 6000 {
                cache.clear();
            }
            for (idx, key, info) in computed {
                cache.insert(key, info.clone());
                cached_results[idx] = Some(info);
            }
        }

        let dir_indices: Vec<usize> = scanned
            .iter()
            .enumerate()
            .filter(|(_, sf)| sf.is_dir)
            .map(|(idx, _)| idx)
            .collect();
        let mut dir_extras: HashMap<usize, (u64, Option<String>)> = HashMap::new();
        if !dir_indices.is_empty() {
            let computed = parallel_map(&dir_indices, 8, |&idx| {
                let sf = &scanned[idx];
                let sz = entry_size(&sf.full);
                let icon = if !sf.has_record_icon && sf.world.is_none() {
                    fs::read(sf.full.join("pack.png"))
                        .ok()
                        .filter(|b| b.len() <= 2 * 1024 * 1024)
                        .map(|b| format!("data:image/png;base64,{}", STANDARD.encode(b)))
                } else {
                    None
                };
                (idx, sz, icon)
            });
            for (idx, sz, icon) in computed {
                dir_extras.insert(idx, (sz, icon));
            }
        }

        let mut items: Vec<LocalContentItem> = Vec::with_capacity(scanned.len() + 8);
        let mut mod_metas: HashMap<usize, JarModMeta> = HashMap::new();

        for (idx, sf) in scanned.into_iter().enumerate() {
            let _ = sf.mtime_ms;
            let rec = records_map.get(&(sf.kind.to_string(), sf.lower_base.clone())).copied();
            let (size, dir_icon) = if sf.is_dir {
                dir_extras.remove(&idx).unwrap_or((0, None))
            } else {
                (sf.size, None)
            };
            let arch = cached_results[idx].take();
            let arch_icon = arch.as_ref().and_then(|a| a.icon_url.clone());
            let icon_url = rec
                .and_then(|r| r.icon_url.clone())
                .or(dir_icon)
                .or(arch_icon);
            let display_name = match &sf.world {
                Some(w) => format!("{} ({w})", rec.map(|r| r.name.as_str()).unwrap_or(&sf.base)),
                None => rec.map(|r| r.name.clone()).unwrap_or(sf.base),
            };
            let item_idx = items.len();
            if sf.kind == "mod" {
                if let Some(a) = arch {
                    mod_metas.insert(item_idx, a.meta);
                }
            }
            items.push(LocalContentItem {
                kind: sf.kind.to_string(),
                file_name: sf.file_name,
                display_name,
                world: sf.world,
                icon_url,
                size,
                modified: sf.modified,
                enabled: sf.enabled,
                source: match rec {
                    Some(r) if r.provider == "curseforge" => "curseforge",
                    Some(_) => "modrinth",
                    None => "manual",
                }
                .to_string(),
                duplicate_of: None,
                dependents: None,
            });
        }

        for m in &instance.mods {
            let kind = m.project_type.as_deref().unwrap_or("mod");
            let Some(fnm) = m.file_name.as_deref() else {
                continue;
            };
            if !KIND_ORDER.contains(&kind)
                || seen.contains(&(kind.to_string(), normalize_name(fnm)))
            {
                continue;
            }
            items.push(LocalContentItem {
                kind: kind.to_string(),
                file_name: fnm.to_string(),
                display_name: m.name.clone(),
                world: None,
                icon_url: m.icon_url.clone(),
                size: 0,
                modified: m.installed_at.clone(),
                enabled: false,
                source: "missing".to_string(),
                duplicate_of: None,
                dependents: None,
            });
        }

        Self::annotate_relations(&records_map, &mod_metas, &mut items);

        items.sort_by(|a, b| {
            let ai = KIND_ORDER.iter().position(|&k| k == a.kind).unwrap_or(9);
            let bi = KIND_ORDER.iter().position(|&k| k == b.kind).unwrap_or(9);
            ai.cmp(&bi)
                .then_with(|| a.display_name.to_lowercase().cmp(&b.display_name.to_lowercase()))
        });
        items
    }

    fn annotate_relations(
        records_map: &HashMap<(String, String), &InstalledMod>,
        mod_metas: &HashMap<usize, JarModMeta>,
        items: &mut [LocalContentItem],
    ) {
        let mod_indices: Vec<usize> = items
            .iter()
            .enumerate()
            .filter(|(_, i)| i.kind == "mod" && i.source != "missing")
            .map(|(idx, _)| idx)
            .collect();
        if mod_indices.len() < 2 {
            return;
        }

        let mut records: HashMap<usize, Option<&InstalledMod>> =
            HashMap::with_capacity(mod_indices.len());
        let mut by_project: HashMap<(String, String), Vec<usize>> = HashMap::new();
        let mut by_mod_id: HashMap<String, Vec<usize>> = HashMap::new();
        let mut offered_to_providers: HashMap<String, Vec<usize>> = HashMap::new();

        for &idx in &mod_indices {
            let lower = normalize_name(&items[idx].file_name);
            let rec = records_map.get(&("mod".to_string(), lower)).copied();
            records.insert(idx, rec);

            let meta = mod_metas.get(&idx);
            if items[idx].enabled {
                if let Some(r) = rec {
                    by_project
                        .entry((r.provider.clone(), r.project_id.clone()))
                        .or_default()
                        .push(idx);
                }
                if let Some(primary_id) = meta.and_then(|m| m.mod_ids.first()) {
                    by_mod_id.entry(primary_id.clone()).or_default().push(idx);
                }
            }

            let mut offered: HashSet<String> = HashSet::new();
            if let Some(m) = meta {
                for id in &m.mod_ids {
                    offered.insert(id.clone());
                }
                for id in &m.provides {
                    offered.insert(id.clone());
                }
            }
            if let Some(r) = rec {
                if let Some(s) = &r.slug {
                    offered.insert(s.to_lowercase());
                }
                if r.project_id == "P7dR8mSH" || r.project_id == "306612" {
                    offered.insert("fabric".to_string());
                    offered.insert("fabric-api".to_string());
                }
            }
            for id in offered {
                offered_to_providers.entry(id).or_default().push(idx);
            }
        }

        for group in by_project.values().chain(by_mod_id.values()) {
            if group.len() < 2 {
                continue;
            }
            let first = group[0];
            let second = group[1];
            let first_name = items[first].file_name.clone();
            let second_name = items[second].file_name.clone();
            if items[first].duplicate_of.is_none() {
                items[first].duplicate_of = Some(second_name);
            }
            for &other in &group[1..] {
                if items[other].duplicate_of.is_none() {
                    items[other].duplicate_of = Some(first_name.clone());
                }
            }
        }

        let mut dep_map: HashMap<usize, Vec<String>> = HashMap::new();
        for &c_idx in &mod_indices {
            if !items[c_idx].enabled {
                continue;
            }
            let Some(meta) = mod_metas.get(&c_idx) else {
                continue;
            };
            if meta.depends.is_empty() {
                continue;
            }
            let dn = items[c_idx].display_name.clone();
            let mut visited_providers: HashSet<usize> = HashSet::new();
            for dep_id in &meta.depends {
                if let Some(providers) = offered_to_providers.get(dep_id) {
                    for &p_idx in providers {
                        if p_idx != c_idx && visited_providers.insert(p_idx) {
                            let list = dep_map.entry(p_idx).or_default();
                            if !list.contains(&dn) {
                                list.push(dn.clone());
                            }
                        }
                    }
                }
            }
        }
        for (p_idx, dependents) in dep_map {
            if !dependents.is_empty() {
                items[p_idx].dependents = Some(dependents);
            }
        }
    }

    fn find_entry(
        inst_dir: &Path,
        file_name: &str,
        only_kind: Option<&str>,
        world: Option<&str>,
    ) -> Result<Option<(String, PathBuf, String)>, String> {
        if file_name.is_empty()
            || file_name.contains("..")
            || file_name.contains('/')
            || file_name.contains('\\')
        {
            return Err(tr_string(
                format!("Unsafe file name: {file_name}"),
                format!("Недопустимое имя файла: {file_name}"),
            ));
        }
        let (base, enabled) = strip_disabled(file_name);
        let variant = if enabled {
            format!("{file_name}{DISABLED_SUFFIX}")
        } else {
            base.to_string()
        };

        if let Some(w) = world {
            if w.is_empty() || w.contains("..") || w.contains('/') || w.contains('\\') {
                return Err(tr("Unsafe world name", "Недопустимое имя мира").to_string());
            }
            let wdir = inst_dir.join("saves").join(w).join("datapacks");
            for cand in [file_name, variant.as_str()] {
                if wdir.join(cand).exists() {
                    return Ok(Some(("datapack".to_string(), wdir, cand.to_string())));
                }
            }
            return Ok(None);
        }

        let kinds: Vec<&str> = match only_kind {
            Some(k) => vec![k],
            None => KIND_ORDER.to_vec(),
        };
        for k in kinds {
            let dir = inst_dir.join(kind_dir(k));
            if dir.join(file_name).exists() {
                return Ok(Some((k.to_string(), dir, file_name.to_string())));
            }
            if dir.join(&variant).exists() {
                return Ok(Some((k.to_string(), dir, variant)));
            }
        }
        Ok(None)
    }

    pub async fn toggle(
        &self,
        instance_id: &str,
        file_name: &str,
        kind: Option<&str>,
        world: Option<&str>,
    ) -> Result<Vec<LocalContentItem>, String> {
        let data = self.store.get_data().await;
        let instance = data
            .instances
            .iter()
            .find(|i| i.id == instance_id)
            .cloned()
            .ok_or_else(|| tr("Instance not found", "Инстанция не найдена").to_string())?;
        let inst_dir = PathBuf::from(&instance.directory);
        let file_name_owned = file_name.to_string();
        let kind_owned = kind.map(str::to_string);
        let world_owned = world.map(str::to_string);

        let (found_kind, actual_name, next_name) = tokio::task::spawn_blocking(move || {
            let Some((found_kind, dir, actual_name)) = Self::find_entry(
                &inst_dir,
                &file_name_owned,
                kind_owned.as_deref(),
                world_owned.as_deref(),
            )?
            else {
                return Err(tr_string(
                    format!("File not found: {file_name_owned}"),
                    format!("Файл не найден: {file_name_owned}"),
                ));
            };
            let (base, enabled) = strip_disabled(&actual_name);
            let next_name = if enabled {
                format!("{actual_name}{DISABLED_SUFFIX}")
            } else {
                base.to_string()
            };
            let dest = dir.join(&next_name);
            if dest.exists() {
                return Err(tr_string(
                    format!("Cannot toggle {actual_name}: {next_name} already exists"),
                    format!("Не удалось переключить {actual_name}: {next_name} уже существует"),
                ));
            }
            fs::rename(dir.join(&actual_name), &dest).map_err(|e| e.to_string())?;
            Ok((found_kind, actual_name, next_name))
        })
        .await
        .map_err(|e| e.to_string())??;

        let norm = normalize_name(&actual_name);
        let id_owned = instance_id.to_string();
        let next_clone = next_name.clone();
        let updated = self
            .store
            .update(|d| {
                let target = d
                    .instances
                    .iter_mut()
                    .find(|i| i.id == id_owned)
                    .ok_or_else(|| tr("Instance not found", "Инстанция не найдена").to_string())?;
                if let Some(rec) = target.mods.iter_mut().find(|m| {
                    m.project_type.as_deref().unwrap_or("mod") == found_kind
                        && m.file_name
                            .as_deref()
                            .map(|f| normalize_name(f) == norm)
                            .unwrap_or(false)
                }) {
                    rec.file_name = Some(next_clone);
                }
                target.updated_at = Utc::now().to_rfc3339();
                Ok(target.clone())
            })
            .await?;
        let manifest_inst = updated.clone();
        let list = tokio::task::spawn_blocking(move || {
            write_content_manifest(&PathBuf::from(&manifest_inst.directory), &manifest_inst.mods);
            Self::list_sync(&manifest_inst)
        })
        .await
        .map_err(|e| e.to_string())?;
        Ok(list)
    }

    pub async fn remove(
        &self,
        instance_id: &str,
        file_name: &str,
        kind: Option<&str>,
        world: Option<&str>,
    ) -> Result<Vec<LocalContentItem>, String> {
        let data = self.store.get_data().await;
        let instance = data
            .instances
            .iter()
            .find(|i| i.id == instance_id)
            .cloned()
            .ok_or_else(|| tr("Instance not found", "Инстанция не найдена").to_string())?;
        let inst_dir = PathBuf::from(&instance.directory);
        let file_name_owned = file_name.to_string();
        let kind_owned = kind.map(str::to_string);
        let world_owned = world.map(str::to_string);

        let loc = tokio::task::spawn_blocking(move || -> Result<Option<(String, String)>, String> {
            let loc = Self::find_entry(
                &inst_dir,
                &file_name_owned,
                kind_owned.as_deref(),
                world_owned.as_deref(),
            )?;
            if let Some((found_kind, dir, actual_name)) = loc {
                let full = dir.join(&actual_name);
                let removed = if full.is_dir() {
                    fs::remove_dir_all(&full)
                } else {
                    fs::remove_file(&full)
                };
                if let Err(e) = removed {
                    if e.kind() != std::io::ErrorKind::NotFound {
                        return Err(content_file_error(&actual_name, &e));
                    }
                }
                return Ok(Some((found_kind, actual_name)));
            }
            Ok(None)
        })
        .await
        .map_err(|e| e.to_string())??;

        let id_owned = instance_id.to_string();
        let updated = if let Some((found_kind, actual_name)) = loc {
            let norm = normalize_name(&actual_name);
            self.store
                .update(|d| {
                    let target = d
                        .instances
                        .iter_mut()
                        .find(|i| i.id == id_owned)
                        .ok_or_else(|| tr("Instance not found", "Инстанция не найдена").to_string())?;
                    target.mods.retain(|m| {
                        !(m.project_type.as_deref().unwrap_or("mod") == found_kind
                            && m.file_name
                                .as_deref()
                                .map(|f| normalize_name(f) == norm)
                                .unwrap_or(false))
                    });
                    target.updated_at = Utc::now().to_rfc3339();
                    Ok(target.clone())
                })
                .await?
        } else {
            let norm = normalize_name(file_name);
            let kind_filter = kind.map(str::to_string);
            self.store
                .update(|d| {
                    let target = d
                        .instances
                        .iter_mut()
                        .find(|i| i.id == id_owned)
                        .ok_or_else(|| tr("Instance not found", "Инстанция не найдена").to_string())?;
                    target.mods.retain(|m| {
                        let matches_file = m
                            .file_name
                            .as_deref()
                            .map(|f| normalize_name(f) == norm)
                            .unwrap_or(false);
                        let matches_kind = kind_filter
                            .as_deref()
                            .map(|k| m.project_type.as_deref().unwrap_or("mod") == k)
                            .unwrap_or(true);
                        !(matches_file && matches_kind)
                    });
                    target.updated_at = Utc::now().to_rfc3339();
                    Ok(target.clone())
                })
                .await?
        };

        let manifest_inst = updated.clone();
        let list = tokio::task::spawn_blocking(move || {
            write_content_manifest(&PathBuf::from(&manifest_inst.directory), &manifest_inst.mods);
            Self::list_sync(&manifest_inst)
        })
        .await
        .map_err(|e| e.to_string())?;
        Ok(list)
    }

    pub async fn import_files(
        &self,
        instance_id: &str,
        paths: &[String],
    ) -> Result<ContentImportResult, String> {
        let data = self.store.get_data().await;
        let instance = data
            .instances
            .iter()
            .find(|i| i.id == instance_id)
            .cloned()
            .ok_or_else(|| tr("Instance not found", "Инстанция не найдена").to_string())?;
        let inst_dir = PathBuf::from(&instance.directory);
        let paths_owned = paths.to_vec();

        tokio::task::spawn_blocking(move || {
            let mut added = Vec::new();
            let mut skipped = Vec::new();
            for src_str in paths_owned {
                let src = PathBuf::from(&src_str);
                let name = src
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| src_str.clone());
                let Ok(meta) = fs::metadata(&src) else {
                    skipped.push(ContentImportSkipped {
                        file_name: name,
                        reason: "failed".to_string(),
                    });
                    continue;
                };
                let base_lower = normalize_name(&name);
                let kind = if meta.is_dir() {
                    let entries: Vec<String> = fs::read_dir(&src)
                        .ok()
                        .map(|rd| {
                            rd.flatten()
                                .map(|e| {
                                    let n = e.file_name().to_string_lossy().to_string();
                                    if e.path().is_dir() {
                                        format!("{n}/")
                                    } else {
                                        n
                                    }
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    classify_entries(&entries)
                } else if base_lower.ends_with(".jar") {
                    Some("mod")
                } else if base_lower.ends_with(".zip") {
                    let entries = list_zip_entries(&src).unwrap_or_default();
                    classify_entries(&entries)
                } else {
                    skipped.push(ContentImportSkipped {
                        file_name: name,
                        reason: "unsupported".to_string(),
                    });
                    continue;
                };

                let Some(kind) = kind else {
                    skipped.push(ContentImportSkipped {
                        file_name: name,
                        reason: "unknown".to_string(),
                    });
                    continue;
                };

                let mut destinations = if kind == "datapack" {
                    world_datapack_dirs(&inst_dir)
                        .into_iter()
                        .map(|(_, d)| d)
                        .collect::<Vec<_>>()
                } else {
                    Vec::new()
                };
                if destinations.is_empty() {
                    destinations.push(inst_dir.join(kind_dir(kind)));
                }
                let (base, _) = strip_disabled(&name);
                if destinations.iter().any(|d| {
                    d.join(base).exists() || d.join(format!("{base}{DISABLED_SUFFIX}")).exists()
                }) {
                    skipped.push(ContentImportSkipped {
                        file_name: name,
                        reason: "exists".to_string(),
                    });
                    continue;
                }
                let mut ok = true;
                for d in &destinations {
                    if fs::create_dir_all(d).is_err() {
                        ok = false;
                        break;
                    }
                    let target = d.join(&name);
                    let copy_res = if meta.is_dir() {
                        copy_dir_simple(&src, &target)
                    } else {
                        fs::copy(&src, &target).map(|_| ()).map_err(|e| e.to_string())
                    };
                    if copy_res.is_err() {
                        ok = false;
                        break;
                    }
                }
                if ok {
                    added.push(ContentImportAdded {
                        file_name: name,
                        kind: kind.to_string(),
                    });
                } else {
                    skipped.push(ContentImportSkipped {
                        file_name: name,
                        reason: "failed".to_string(),
                    });
                }
            }
            ContentImportResult { added, skipped }
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn detect_from_modrinth(&self, instance_id: &str) -> Result<LauncherInstance, String> {
        let data = self.store.get_data().await;
        let instance = data
            .instances
            .iter()
            .find(|i| i.id == instance_id)
            .cloned()
            .ok_or_else(|| tr("Instance not found", "Инстанция не найдена").to_string())?;
        let inst_dir = PathBuf::from(&instance.directory);
        let cache_path = inst_dir.join(".launcher").join("hash-cache.json");
        let now_ms = Utc::now().timestamp_millis();
        let can_cf = curseforge_available();

        struct Unlinked {
            kind: String,
            file_name: String,
            full_path: PathBuf,
            cache_key: String,
            sha1: String,
        }

        let scan_inst = instance.clone();
        let scan_dir = inst_dir.clone();
        let scan_cache_path = cache_path.clone();

        let (mut cache, to_lookup) = tokio::task::spawn_blocking(move || {
            let cache: HashMap<String, HashCacheEntry> = fs::read_to_string(&scan_cache_path)
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default();

            let known: HashSet<String> = scan_inst
                .mods
                .iter()
                .filter_map(|m| {
                    Some(format!(
                        "{}:{}",
                        m.project_type.as_deref().unwrap_or("mod"),
                        normalize_name(m.file_name.as_deref()?)
                    ))
                })
                .collect();

            struct PendingHash {
                kind: String,
                file_name: String,
                full_path: PathBuf,
                cache_key: String,
                cached_sha1: Option<String>,
            }

            let mut pending = Vec::new();
            let mut seen_unlinked = HashSet::new();
            let wdirs: Vec<PathBuf> = world_datapack_dirs(&scan_dir)
                .into_iter()
                .map(|(_, d)| d)
                .collect();

            for kind in KIND_ORDER {
                let mut dirs = vec![scan_dir.join(kind_dir(kind))];
                if kind == "datapack" {
                    dirs.extend(wdirs.clone());
                }
                for dir in dirs {
                    let Ok(entries) = fs::read_dir(&dir) else {
                        continue;
                    };
                    for entry in entries.flatten() {
                        let full = entry.path();
                        let Ok(meta) = fs::metadata(&full) else {
                            continue;
                        };
                        if !meta.is_file() {
                            continue;
                        }
                        let fnm = entry.file_name().to_string_lossy().to_string();
                        let lower_base = normalize_name(&fnm);
                        if !lower_base.ends_with(kind_ext(kind)) {
                            continue;
                        }
                        let k = format!("{kind}:{lower_base}");
                        if known.contains(&k) || !seen_unlinked.insert(k) {
                            continue;
                        }
                        let (len, mtime) = file_meta_stamp(&meta);
                        let ckey = format!("{kind}/{lower_base}|{len}|{mtime}");
                        if let Some(c) = cache.get(&ckey) {
                            if c.project_id.is_none()
                                && (!can_cf || c.cf_checked)
                                && now_ms - c.checked_at < 3 * 24 * 60 * 60 * 1000
                            {
                                continue;
                            }
                        }
                        pending.push(PendingHash {
                            kind: kind.to_string(),
                            file_name: fnm,
                            full_path: full,
                            cached_sha1: cache.get(&ckey).map(|c| c.sha1.clone()),
                            cache_key: ckey,
                        });
                    }
                }
            }

            let to_lookup: Vec<Unlinked> = parallel_map(&pending, 12, |p| {
                let sha1 = p
                    .cached_sha1
                    .clone()
                    .or_else(|| sha1_cached(&p.full_path).ok())?;
                Some(Unlinked {
                    kind: p.kind.clone(),
                    file_name: p.file_name.clone(),
                    full_path: p.full_path.clone(),
                    cache_key: p.cache_key.clone(),
                    sha1,
                })
            })
            .into_iter()
            .flatten()
            .collect();

            (cache, to_lookup)
        })
        .await
        .map_err(|e| e.to_string())?;

        if to_lookup.is_empty() {
            return Ok(instance);
        }

        let hashes: Vec<String> = to_lookup
            .iter()
            .map(|u| u.sha1.clone())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();

        let version_futs: Vec<_> = hashes
            .chunks(250)
            .map(|chunk| {
                let client = self.client.clone();
                let batch = chunk.to_vec();
                async move {
                    match client
                        .post("https://api.modrinth.com/v2/version_files")
                        .json(&json!({ "hashes": batch, "algorithm": "sha1" }))
                        .send()
                        .await
                    {
                        Ok(r) if r.status().is_success() => {
                            r.json::<HashMap<String, Value>>().await.ok()
                        }
                        _ => None,
                    }
                }
            })
            .collect();
        let mut versions: HashMap<String, Value> = HashMap::new();
        let mut modrinth_ok = true;
        for part in join_all(version_futs).await {
            match part {
                Some(found) => versions.extend(found),
                None => modrinth_ok = false,
            }
        }

        let proj_ids: Vec<String> = versions
            .values()
            .filter_map(|v| v.get("project_id").and_then(Value::as_str).map(str::to_string))
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        let proj_futs: Vec<_> = proj_ids
            .chunks(60)
            .map(|chunk| {
                let client = self.client.clone();
                let ids_json = serde_json::to_string(chunk).unwrap_or_default();
                async move {
                    if ids_json.is_empty() {
                        return Vec::new();
                    }
                    match client
                        .get("https://api.modrinth.com/v2/projects")
                        .query(&[("ids", &ids_json)])
                        .send()
                        .await
                    {
                        Ok(r) if r.status().is_success() => {
                            r.json::<Vec<Value>>().await.unwrap_or_default()
                        }
                        _ => Vec::new(),
                    }
                }
            })
            .collect();
        let mut projects: HashMap<String, Value> = HashMap::new();
        for list in join_all(proj_futs).await {
            for p in list {
                if let Some(id) = p.get("id").and_then(Value::as_str) {
                    projects.insert(id.to_string(), p);
                }
            }
        }

        struct MatchedItem {
            kind: String,
            file_name: String,
            provider: String,
            project_id: String,
            version_id: String,
            name: String,
            slug: Option<String>,
            icon_url: Option<String>,
        }

        let mut matched = Vec::new();
        let mut unmatched_idx = Vec::new();
        for (idx, u) in to_lookup.iter().enumerate() {
            if let Some(v) = versions.get(&u.sha1) {
                if let (Some(vid), Some(pid)) = (
                    v.get("id").and_then(Value::as_str),
                    v.get("project_id").and_then(Value::as_str),
                ) {
                    let p = projects.get(pid);
                    cache.insert(
                        u.cache_key.clone(),
                        HashCacheEntry {
                            sha1: u.sha1.clone(),
                            project_id: Some(pid.to_string()),
                            checked_at: now_ms,
                            cf_checked: true,
                        },
                    );
                    matched.push(MatchedItem {
                        kind: u.kind.clone(),
                        file_name: u.file_name.clone(),
                        provider: "modrinth".to_string(),
                        project_id: pid.to_string(),
                        version_id: vid.to_string(),
                        name: p
                            .and_then(|x| x.get("title"))
                            .and_then(Value::as_str)
                            .unwrap_or_else(|| strip_disabled(&u.file_name).0)
                            .to_string(),
                        slug: p
                            .and_then(|x| x.get("slug"))
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        icon_url: p
                            .and_then(|x| x.get("icon_url"))
                            .and_then(Value::as_str)
                            .map(str::to_string),
                    });
                    continue;
                }
            }
            unmatched_idx.push(idx);
        }

        if !unmatched_idx.is_empty() && can_cf {
            let paths_for_fp: Vec<(usize, PathBuf)> = unmatched_idx
                .iter()
                .map(|&idx| (idx, to_lookup[idx].full_path.clone()))
                .collect();
            let fps: HashMap<usize, u32> = tokio::task::spawn_blocking(move || {
                parallel_map(&paths_for_fp, 12, |(idx, p)| {
                    cf_fingerprint_cached(p)
                        .ok()
                        .filter(|&fp| fp > 0)
                        .map(|fp| (*idx, fp))
                })
                .into_iter()
                .flatten()
                .collect()
            })
            .await
            .unwrap_or_default();

            let fp_list: Vec<u32> = fps.values().copied().collect();
            let (cf_matches, curseforge_ok) = self.curseforge.match_fingerprints(&fp_list).await;
            let miss_checked_at = if modrinth_ok && curseforge_ok { now_ms } else { 0 };
            let mod_ids: Vec<u64> = cf_matches.values().map(|m| m.id).collect();
            let (cf_mods, _) = self.curseforge.get_mods_by_ids(&mod_ids).await;
            for idx in unmatched_idx {
                let u = &to_lookup[idx];
                let hit = fps.get(&idx).and_then(|fp| cf_matches.get(fp));
                if let Some(m) = hit {
                    let cm = cf_mods.get(&m.id);
                    cache.insert(
                        u.cache_key.clone(),
                        HashCacheEntry {
                            sha1: u.sha1.clone(),
                            project_id: Some(m.id.to_string()),
                            checked_at: now_ms,
                            cf_checked: true,
                        },
                    );
                    matched.push(MatchedItem {
                        kind: project_type_for_class(cm.and_then(|x| x.class_id), &u.kind),
                        file_name: u.file_name.clone(),
                        provider: "curseforge".to_string(),
                        project_id: m.id.to_string(),
                        version_id: m.file.id.to_string(),
                        name: cm
                            .map(|x| x.name.clone())
                            .unwrap_or_else(|| strip_disabled(&u.file_name).0.to_string()),
                        slug: cm.and_then(|x| x.slug.clone()),
                        icon_url: cm
                            .and_then(|x| x.logo.as_ref())
                            .and_then(|l| l.thumbnail_url.clone().or_else(|| l.url.clone())),
                    });
                } else {
                    cache.insert(
                        u.cache_key.clone(),
                        HashCacheEntry {
                            sha1: u.sha1.clone(),
                            project_id: None,
                            checked_at: miss_checked_at,
                            cf_checked: true,
                        },
                    );
                }
            }
        } else {
            for idx in unmatched_idx {
                let u = &to_lookup[idx];
                cache.insert(
                    u.cache_key.clone(),
                    HashCacheEntry {
                        sha1: u.sha1.clone(),
                        project_id: None,
                        checked_at: if modrinth_ok { now_ms } else { 0 },
                        cf_checked: false,
                    },
                );
            }
        }

        let cache_to_save = cache;
        let save_path = cache_path;
        let _ = tokio::task::spawn_blocking(move || {
            if let Some(p) = save_path.parent() {
                let _ = fs::create_dir_all(p);
            }
            if let Ok(text) = serde_json::to_string(&cache_to_save) {
                let _ = fs::write(&save_path, text);
            }
        })
        .await;

        if matched.is_empty() {
            return Ok(instance);
        }

        let id_owned = instance_id.to_string();
        let updated = self
            .store
            .update(|d| {
                let target = d
                    .instances
                    .iter_mut()
                    .find(|i| i.id == id_owned)
                    .ok_or_else(|| tr("Instance not found", "Инстанция не найдена").to_string())?;
                let now = Utc::now().to_rfc3339();
                let inst_root = PathBuf::from(&target.directory);
                for item in matched {
                    let dir = inst_root.join(kind_dir(&item.kind));
                    if let Some(existing) = target.mods.iter_mut().find(|m| {
                        m.provider == item.provider
                            && m.project_id == item.project_id
                            && m.project_type.as_deref().unwrap_or("mod") == item.kind
                            && match m.file_name.as_deref() {
                                None => true,
                                Some(old) => {
                                    normalize_name(old) == normalize_name(&item.file_name)
                                        || !dir.join(old).exists()
                                }
                            }
                    }) {
                        existing.file_name = Some(item.file_name);
                        existing.version_id = Some(item.version_id);
                        continue;
                    }
                    target.mods.push(InstalledMod {
                        id: Uuid::new_v4().to_string(),
                        provider: item.provider,
                        project_id: item.project_id,
                        version_id: Some(item.version_id),
                        name: item.name,
                        slug: item.slug,
                        file_name: Some(item.file_name),
                        icon_url: item.icon_url,
                        installed_at: now.clone(),
                        status: "installed".to_string(),
                        project_type: Some(item.kind),
                    });
                }
                target.updated_at = now;
                Ok(target.clone())
            })
            .await?;
        let manifest_dir = PathBuf::from(&updated.directory);
        let manifest_mods = updated.mods.clone();
        let _ = tokio::task::spawn_blocking(move || {
            write_content_manifest(&manifest_dir, &manifest_mods);
        })
        .await;
        Ok(updated)
    }

    pub async fn list_screenshots(&self, instance_id: &str) -> Result<Vec<ScreenshotInfo>, String> {
        let data = self.store.get_data().await;
        let inst = data
            .instances
            .iter()
            .find(|i| i.id == instance_id)
            .cloned()
            .ok_or_else(|| tr("Instance not found", "Инстанция не найдена").to_string())?;
        let dir = PathBuf::from(&inst.directory).join("screenshots");
        tokio::task::spawn_blocking(move || {
            let Ok(entries) = fs::read_dir(&dir) else {
                return Vec::new();
            };
            let candidates: Vec<(PathBuf, String, &'static str)> = entries
                .flatten()
                .filter_map(|entry| {
                    let p = entry.path();
                    if !p.is_file() {
                        return None;
                    }
                    let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("");
                    let mime = mime_for_ext(ext)?;
                    Some((p, entry.file_name().to_string_lossy().to_string(), mime))
                })
                .collect();
            let mut out: Vec<ScreenshotInfo> = parallel_map(&candidates, 8, |(p, name, mime)| {
                let (Ok(meta), Ok(bytes)) = (fs::metadata(p), fs::read(p)) else {
                    return None;
                };
                let modified = meta
                    .modified()
                    .ok()
                    .map(|t| DateTime::<Utc>::from(t).to_rfc3339())
                    .unwrap_or_else(|| Utc::now().to_rfc3339());
                Some(ScreenshotInfo {
                    file_name: name.clone(),
                    size: meta.len(),
                    modified,
                    data_url: format!("data:{mime};base64,{}", STANDARD.encode(bytes)),
                })
            })
            .into_iter()
            .flatten()
            .collect();
            out.sort_by(|a, b| b.modified.cmp(&a.modified));
            out
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn copy_screenshot(&self, instance_id: &str, file_name: &str) -> Result<bool, String> {
        if file_name.is_empty() || file_name.contains("..") || file_name.contains('/') || file_name.contains('\\') {
            return Ok(false);
        }
        let data = self.store.get_data().await;
        let Some(inst) = data.instances.iter().find(|i| i.id == instance_id).cloned() else {
            return Ok(false);
        };
        let path = PathBuf::from(&inst.directory).join("screenshots").join(file_name);
        tokio::task::spawn_blocking(move || {
            let Ok(img) = image::open(&path) else {
                return false;
            };
            let rgba = img.to_rgba8();
            let (w, h) = rgba.dimensions();
            let Ok(mut cb) = arboard::Clipboard::new() else {
                return false;
            };
            cb.set_image(arboard::ImageData {
                width: w as usize,
                height: h as usize,
                bytes: std::borrow::Cow::Owned(rgba.into_raw()),
            })
            .is_ok()
        })
        .await
        .map_err(|e| e.to_string())
    }

    pub async fn delete_screenshot(
        &self,
        instance_id: &str,
        file_name: &str,
    ) -> Result<Vec<ScreenshotInfo>, String> {
        if file_name.is_empty() || file_name.contains("..") || file_name.contains('/') || file_name.contains('\\') {
            return Err(tr("Invalid file name", "Недопустимое имя файла").to_string());
        }
        let data = self.store.get_data().await;
        let inst = data
            .instances
            .iter()
            .find(|i| i.id == instance_id)
            .cloned()
            .ok_or_else(|| tr("Instance not found", "Инстанция не найдена").to_string())?;
        let path = PathBuf::from(&inst.directory).join("screenshots").join(file_name);
        let _ = tokio::task::spawn_blocking(move || fs::remove_file(&path)).await;
        self.list_screenshots(instance_id).await
    }
}

fn copy_dir_simple(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let ty = entry.file_type().map_err(|e| e.to_string())?;
        if ty.is_symlink() {
            continue;
        }
        if ty.is_dir() {
            copy_dir_simple(&entry.path(), &dst.join(entry.file_name()))?;
        } else {
            fs::copy(entry.path(), dst.join(entry.file_name())).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

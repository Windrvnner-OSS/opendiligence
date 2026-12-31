//! Off-thread server jobs scheduled by Settings pages (`SettingsJob`, `SettingsRequest`,
//! `SettingsReply`) and applied back on the UI thread via [`apply_reply`].

use opencode_i18n::t;
use opencode_kit::client::{PluginEndpoint, Server, WORKBOOK_TIMEOUT};
use opencode_kit::integration::{NorthDisabled, NorthTools};
use opencode_kit::integration::location_query;
use opencode_kit::model::{ConsoleMcp, EnvSecretScope, EnvSecretSummary, PluginInfo, Project, SkillInfo, console_mcps, parse_project, plugin_labels};
use opencode_kit::project::{ProjectSelection, SheetCandidate};
use opencode_kit::servers::ServerKey;
use opencode_kit::wire_error::{WireError, WireKind};
use opencode_search::query::percent_encode;
use serde_json::{Value, json};

use crate::pages::own_files::OwnFiles;
use crate::pages::project::{access, allowed, qa_dialog, workbook};
use crate::pages::project::Field as ProjectField;
use crate::pages::project_extensions::{Lsp, SkillPairs, configured_lsps_entries};
use crate::pages::roles::{Snapshot as AgentModelsSnapshot, parse_global_agent_models_bytes};
use crate::pages::servers::{parse_global_shell_bytes, parse_shells_bytes};
use crate::pages::worktrees::{self, Inspection, Skip, Target};

mod apply;

pub use apply::apply_reply;

/// Background server request dispatched by [`crate::host::SettingsHost::spawn_job`].
#[derive(Clone, Debug)]
pub enum SettingsJob {
    /// Run `request` against the window's active server.
    ActiveServer(SettingsRequest),
    /// Run `request` against a specific server identified by `server`.
    ForServer { server: ServerKey, request: SettingsRequest },
}

/// Off-thread server work executed by [`execute_request`].
#[derive(Clone, Debug)]
pub enum SettingsRequest {
    LoadOwnFiles,
    LoadExtensions {
        server: ServerKey,
        active_dir: Option<String>,
    },
    ReloadPlugins {
        server: ServerKey,
    },
    ReloadSkills {
        server: ServerKey,
    },
    ReloadConsoleSources {
        server: ServerKey,
        active_dir: Option<String>,
    },
    CheckPluginUpdates {
        server: ServerKey,
        attempt: u64,
    },
    UpdatePlugin {
        server: ServerKey,
        id: u64,
        target: String,
    },
    LoadProjectExtensions {
        dir: String,
    },
    CheckProjectLocation {
        dir: String,
        selection: Option<std::sync::Arc<ProjectSelection>>,
    },
    LoadWorkbookSheets { id: String, file: String, attempt: u64 },
    SyncAllowed { dir: String, remove: Option<String> },
    PatchProject {
        id: String,
        field: ProjectField,
        body: Value,
    },
    RenameProject {
        id: String,
        name: String,
    },
    DisconnectProvider {
        server: ServerKey,
        id: String,
        name: String,
    },
    ActivateAccount {
        server: ServerKey,
        credential: String,
        provider: String,
        label: String,
    },
    RemoveAccount {
        server: ServerKey,
        credential: String,
        provider: String,
        label: String,
        last: bool,
    },
    RenameAccount {
        server: ServerKey,
        credential: String,
        label: String,
    },
    NorthTools {
        installation: String,
        disabled: Option<NorthDisabled>,
        attempt: u64,
    },
    NorthIntegrations {
        server: ServerKey,
        installation: String,
        enabled: bool,
    },
    AddModel {
        server: ServerKey,
        provider: String,
        model: String,
        attempt: u64,
    },
    RemoveModel {
        server: ServerKey,
        provider: String,
        model: String,
    },
    LoadServerShells {
        key: ServerKey,
    },
    SetServerShell {
        key: ServerKey,
        value: String,
        previous: String,
    },
    LoadGoUsage {
        key: ServerKey,
        active_dir: Option<String>,
        generation: u64,
    },
    LoadAgentModels {
        key: ServerKey,
    },
    SetAgentModel {
        key: ServerKey,
        agent_id: String,
        value: String,
        previous: String,
    },
    LoadSecrets {
        server: ServerKey,
    },
    SaveSecret {
        server: ServerKey,
        rotate: bool,
        name: String,
        value: String,
        scope: EnvSecretScope,
        project_id: Option<String>,
    },
    RemoveSecret {
        server: ServerKey,
        key: String,
        name: String,
        scope: EnvSecretScope,
        project_id: Option<String>,
    },
    InspectWorktree {
        attempt: u64,
        directory: String,
        project_worktree: String,
        active: Option<String>,
        linked: bool,
    },
    DeleteWorktree {
        attempt: u64,
        target: Target,
        force: bool,
        active: Option<String>,
        linked: bool,
    },
}

/// Outcome of `POST /api/plugin/check`.
#[derive(Clone, Debug)]
pub enum PluginCheckResult {
    Supported(Vec<PluginInfo>),
    Unsupported,
    Failed(String),
}

/// Outcome of `POST /api/plugin/update`.
#[derive(Clone, Debug)]
pub enum PluginUpdateResult {
    Succeeded,
    Unsupported,
    Failed(String),
}

/// Result of a [`SettingsRequest`], applied on the UI thread by [`apply_reply`].
#[derive(Clone, Debug)]
pub enum SettingsReply {
    /// `None` while the service can't answer; what was read before stays.
    OwnFilesLoaded(Option<OwnFiles>),
    ExtensionsLoaded {
        server: ServerKey,
        plugins: Result<Vec<PluginInfo>, ()>,
        skills: Option<Vec<SkillInfo>>,
        sources: Result<Vec<ConsoleMcp>, ()>,
    },
    PluginsReloaded {
        server: ServerKey,
        plugins: Result<Vec<PluginInfo>, ()>,
    },
    SkillsReloaded {
        server: ServerKey,
        skills: Option<Vec<SkillInfo>>,
    },
    ConsoleSourcesReloaded {
        server: ServerKey,
        sources: Result<Vec<ConsoleMcp>, ()>,
    },
    PluginCheckSettled {
        server: ServerKey,
        attempt: u64,
        result: PluginCheckResult,
    },
    PluginUpdateSettled {
        server: ServerKey,
        id: u64,
        result: PluginUpdateResult,
    },
    ProjectExtensionsLoaded {
        dir: String,
        plugins: Result<(Vec<String>, Vec<String>), ()>,
        skills: Option<SkillPairs>,
        sources: Result<Vec<ConsoleMcp>, ()>,
        lsps: Result<(bool, Vec<Lsp>), ()>,
    },
    ProjectLocationChecked {
        issues: workbook::Issues,
        entries: Option<Vec<access::Entry>>,
        dir: String,
        /// `Some(true)` only on server-reported `LocationNotFoundError`; `None` leaves prior state intact.
        missing: Option<bool>,
    },
    WorkbookSheetsLoaded {
        id: String,
        attempt: u64,
        result: Result<Vec<SheetCandidate>, String>,
    },
    AllowedSynced { dir: String, result: Result<Vec<allowed::Rule>, WireError> },
    ProjectPatched {
        id: String,
        field: ProjectField,
        result: Result<Option<Project>, WireError>,
        notice: Option<String>,
    },
    ProjectRenamed {
        result: Result<Option<Project>, WireError>,
    },
    ProviderDisconnected {
        server: ServerKey,
        name: String,
        /// Whether the disconnected provider is the installation's sign-in.
        result: Result<bool, String>,
    },
    AccountWriteSettled {
        server: ServerKey,
        title: String,
        description: String,
        result: Result<(), String>,
    },
    NorthToolsLoaded {
        attempt: u64,
        result: Result<Box<NorthTools>, String>,
    },
    ModelAdded {
        attempt: u64,
        model: String,
        result: Result<(), String>,
    },
    ServerShellsLoaded {
        key: ServerKey,
        list: Option<Vec<(String, String, bool)>>,
        current: Option<String>,
    },
    ServerShellSaved {
        key: ServerKey,
        previous: String,
        failed: Option<WireError>,
    },
    GoUsageLoaded {
        key: ServerKey,
        generation: u64,
        go: Option<opencode_ui::go_meter::GoUsage>,
    },
    AgentModelsLoaded {
        key: ServerKey,
        snapshot: Result<AgentModelsSnapshot, WireError>,
    },
    AgentModelSaved {
        key: ServerKey,
        agent_id: String,
        previous: String,
        failed: Option<WireError>,
    },
    SecretsLoaded {
        server: ServerKey,
        result: Result<Vec<EnvSecretSummary>, String>,
    },
    SecretSaved {
        server: ServerKey,
        rotate: bool,
        name: String,
        result: Result<(), String>,
    },
    SecretRemoved {
        server: ServerKey,
        key: String,
        name: String,
        result: Result<(), String>,
    },
    WorktreeInspected {
        attempt: u64,
        inspection: Option<Inspection>,
    },
    WorktreeDeleted {
        attempt: u64,
        target: Target,
        result: Result<(), Skip>,
    },
}

fn format_wire_error(err: &WireError) -> String {
    match &err.kind {
        WireKind::Status { message: Some(m), .. } if !m.is_empty() => m.clone(),
        _ => err.to_string(),
    }
}

fn ep_ok<T>(res: Result<PluginEndpoint<T>, WireError>) -> Result<Option<T>, ()> {
    res.map(PluginEndpoint::into_option).map_err(|_| ())
}

fn account_write(server: ServerKey, result: Result<(), String>, title: String, description: String) -> SettingsReply {
    SettingsReply::AccountWriteSettled { server, title, description, result }
}

fn load_plugins(srv: &Server, dir: Option<&str>) -> Result<Vec<PluginInfo>, ()> {
    ep_ok(srv.list_plugins(dir)).map(Option::unwrap_or_default)
}

fn load_skills(srv: &Server, dir: Option<&str>) -> Option<Vec<SkillInfo>> {
    srv.list_skills(dir).ok().map(|ep| ep.into_option().unwrap_or_default())
}

/// The saved project, and what the user must know about the change, in the server's words.
type Patched = (Option<Project>, Option<String>);

fn patch_project(srv: &Server, id: &str, body: Value, workbook: bool) -> Result<Patched, WireError> {
    let path = format!("/api/project/{}", percent_encode(id));
    // Choosing a log reads its workbook.
    let saved = if workbook { srv.write_within("PATCH", &path, Some(body), WORKBOOK_TIMEOUT) } else { srv.write("PATCH", &path, Some(body)) };
    saved.map(|v| {
        let v = v.get("data").unwrap_or(&v);
        let notice = v["experimental"]["notice"].as_str().map(str::to_owned);
        (opencode_kit::project::with_project_scope(srv.project_scope(), || parse_project(v)), notice)
    })
}

fn load_console_sources(srv: &Server, active_dir: Option<&str>) -> Result<Vec<ConsoleMcp>, ()> {
    let Some(entries) = ep_ok(srv.config_entries(None))? else { return Ok(Vec::new()) };
    let active = match active_dir.filter(|d| !d.is_empty()) {
        Some(dir) => ep_ok(srv.config_entries(Some(dir)))?,
        None => None,
    };
    Ok(console_mcps(&entries, active.as_deref()))
}

/// Executes a [`SettingsRequest`] off the UI thread against `srv`.
pub fn execute_request(srv: &Server, request: SettingsRequest) -> SettingsReply {
    match request {
        SettingsRequest::LoadOwnFiles => {
            SettingsReply::OwnFilesLoaded(ep_ok(srv.config_entries(None)).ok().flatten().and_then(|entries| OwnFiles::parse(&entries)))
        }
        SettingsRequest::LoadExtensions { server, active_dir } => {
            let plugins = load_plugins(srv, None);
            // 503 until the server's plugins load; a list that still fails keeps the last one.
            let skills = load_skills(srv, None);
            let sources = load_console_sources(srv, active_dir.as_deref());
            SettingsReply::ExtensionsLoaded { server, plugins, skills, sources }
        }
        SettingsRequest::ReloadPlugins { server } => {
            SettingsReply::PluginsReloaded { server, plugins: load_plugins(srv, None) }
        }
        SettingsRequest::ReloadSkills { server } => {
            SettingsReply::SkillsReloaded { server, skills: load_skills(srv, None) }
        }
        SettingsRequest::ReloadConsoleSources { server, active_dir } => {
            let sources = load_console_sources(srv, active_dir.as_deref());
            SettingsReply::ConsoleSourcesReloaded { server, sources }
        }
        SettingsRequest::CheckPluginUpdates { server, attempt } => {
            let result = match srv.check_plugin_updates(None) {
                Ok(PluginEndpoint::Supported(list)) => PluginCheckResult::Supported(list),
                Ok(PluginEndpoint::Unsupported) => PluginCheckResult::Unsupported,
                Err(e) => PluginCheckResult::Failed(format_wire_error(&e)),
            };
            SettingsReply::PluginCheckSettled { server, attempt, result }
        }
        SettingsRequest::UpdatePlugin { server, id, target } => {
            let result = match srv.update_plugins(&[target]) {
                Ok(PluginEndpoint::Supported(())) => PluginUpdateResult::Succeeded,
                Ok(PluginEndpoint::Unsupported) => PluginUpdateResult::Unsupported,
                Err(e) => PluginUpdateResult::Failed(format_wire_error(&e)),
            };
            SettingsReply::PluginUpdateSettled { server, id, result }
        }
        SettingsRequest::LoadProjectExtensions { dir } => {
            let plugins = match (load_plugins(srv, None), load_plugins(srv, Some(&dir))) {
                (Ok(global), Ok(project)) => Ok((plugin_labels(&global), plugin_labels(&project))),
                _ => Err(()),
            };
            let skills = load_skills(srv, None).zip(load_skills(srv, Some(&dir)));
            let (global_cfg, project_cfg) = (ep_ok(srv.config_entries(None)), ep_ok(srv.config_entries(Some(&dir))));
            let lsps = project_cfg.as_ref().map(|e| e.as_deref().map_or_else(|| (false, Vec::new()), configured_lsps_entries)).map_err(|_| ());
            let sources = match (global_cfg, project_cfg) {
                (Ok(None), _) => Ok(Vec::new()),
                (Ok(Some(entries)), Ok(active)) => Ok(console_mcps(&entries, active.as_deref())),
                _ => Err(()),
            };
            SettingsReply::ProjectExtensionsLoaded { dir, plugins, skills, sources, lsps }
        }
        SettingsRequest::CheckProjectLocation { dir, selection } => {
            let path = format!("/api/location{}", location_query(Some(&dir)));
            let missing = match srv.get_json_with(&path, |bytes| {
                opencode_kit::json::from_slice::<opencode_kit::json::lenient::StrictIgnored>(bytes)
                    .map(|_| ())
                    .map_err(|e| e.to_string())
            }) {
                Ok(()) => Some(false),
                Err(WireError { kind: WireKind::Status { tag: Some(tag), .. }, .. }) if tag == "LocationNotFoundError" => Some(true),
                // Generic errors / timeouts / offline do not prove the folder is missing (`location-machine.ts:86`).
                Err(_) => None,
            };
            let entries = access::entries(srv, &dir, selection.as_deref());
            let issues = match (entries.as_ref(), selection.as_deref()) {
                (Some(_), Some(selection)) => workbook::check(&dir, selection),
                _ => workbook::Issues::new(),
            };
            SettingsReply::ProjectLocationChecked { entries, dir, issues, missing }
        }
        SettingsRequest::LoadWorkbookSheets { id, file, attempt } => {
            SettingsReply::WorkbookSheetsLoaded { result: qa_dialog::workbook_sheets(srv, &id, &file), id, attempt }
        }
        SettingsRequest::SyncAllowed { dir, remove } => {
            SettingsReply::AllowedSynced { result: allowed::sync(srv, &dir, remove.as_deref()), dir }
        }
        SettingsRequest::PatchProject { id, field, body } => {
            let (result, notice) = match patch_project(srv, &id, body, matches!(field, ProjectField::Workbook(_))) {
                Ok((project, notice)) => (Ok(project), notice),
                Err(error) => (Err(error), None),
            };
            SettingsReply::ProjectPatched { field, result, notice, id }
        }
        SettingsRequest::RenameProject { id, name } => {
            SettingsReply::ProjectRenamed { result: patch_project(srv, &id, json!({ "name": name }), false).map(|(project, _)| project) }
        }
        SettingsRequest::DisconnectProvider { server, id, name } => {
            let result = srv.integration(&id, None).and_then(|i| {
                let creds: Vec<String> = i.connections.iter().filter(|c| c.credential).map(|c| c.id.clone()).collect();
                if creds.is_empty() {
                    return Err(t!("provider.disconnect.toast.noCredentials.description", provider = name));
                }
                creds.iter().try_for_each(|c| srv.credential_remove(c))?;
                Ok(i.installation.is_some())
            });
            SettingsReply::ProviderDisconnected { server, name, result }
        }
        SettingsRequest::ActivateAccount { server, credential, provider, label } => account_write(
            server,
            srv.credential_activate(&credential),
            t!("settings.providers.account.switched.title", provider = provider),
            t!("settings.providers.account.switched.description", account = label),
        ),
        SettingsRequest::RemoveAccount { server, credential, provider, label, last } => {
            let (title, description) = if last {
                (
                    t!("provider.disconnect.toast.disconnected.title", provider = provider),
                    t!("provider.disconnect.toast.disconnected.description", provider = provider),
                )
            } else {
                (
                    t!("settings.providers.account.removed.title", account = label),
                    t!("settings.providers.account.removed.description", provider = provider),
                )
            };
            account_write(server, srv.credential_remove(&credential), title, description)
        }
        SettingsRequest::RenameAccount { server, credential, label } => {
            account_write(server, srv.credential_rename(&credential, &label), String::new(), String::new())
        }
        SettingsRequest::NorthTools { installation, disabled, attempt } => {
            SettingsReply::NorthToolsLoaded { attempt, result: srv.north_tools(&installation, disabled).map(Box::new) }
        }
        SettingsRequest::NorthIntegrations { server, installation, enabled } => {
            let body = json!({ "input": { "installation": installation, "enabled": enabled } });
            let result = srv.write("POST", "/api/rpc/opendiligence.north/integrations", Some(body))
                .map(|_| ()).map_err(|error| format_wire_error(&error));
            account_write(server, result, String::new(), String::new())
        }
        SettingsRequest::AddModel { provider, model, attempt, .. } => {
            let result = srv.model_add(&provider, None, &model).map_err(|r| r.message);
            SettingsReply::ModelAdded { attempt, model, result }
        }
        SettingsRequest::RemoveModel { server, provider, model } => {
            account_write(server, srv.model_remove(&provider, None, &model), String::new(), String::new())
        }
        SettingsRequest::LoadServerShells { key } => {
            let list = srv.get_json_with("/api/config/shell", parse_shells_bytes).ok().flatten();
            let current = srv.get_json_with("/api/config", parse_global_shell_bytes).ok().flatten();
            SettingsReply::ServerShellsLoaded { key, list, current }
        }
        SettingsRequest::SetServerShell { key, value, previous } => {
            let body = json!({ "shell": if value.is_empty() { Value::Null } else { Value::String(value) } });
            let failed = srv.write("PATCH", "/api/experimental/config", Some(body)).err();
            SettingsReply::ServerShellSaved { key, previous, failed }
        }
        SettingsRequest::LoadGoUsage { key, active_dir, generation } => {
            let path = format!("/api/experimental/usage/limits{}", location_query(active_dir.as_deref()));
            let go = srv
                .get_json_with(&path, opencode_ui::go_meter::parse_go_usage_bytes)
                .ok()
                .flatten();
            SettingsReply::GoUsageLoaded { key, generation, go }
        }
        SettingsRequest::LoadAgentModels { key } => {
            let snapshot = srv.get_json_with("/api/config", parse_global_agent_models_bytes)
                .and_then(|value| value.ok_or_else(|| WireError::from("The service returned unreadable role settings.")));
            SettingsReply::AgentModelsLoaded { key, snapshot }
        }
        SettingsRequest::SetAgentModel { key, agent_id, value, previous } => {
            let model = if value.is_empty() { Value::Null } else { Value::String(value) };
            let mut agents = serde_json::Map::new();
            agents.insert(agent_id.clone(), json!({ "model": model }));
            let body = json!({ "agents": Value::Object(agents) });
            let failed = srv.write("PATCH", "/api/experimental/config", Some(body)).err();
            SettingsReply::AgentModelSaved { key, agent_id, previous, failed }
        }
        SettingsRequest::LoadSecrets { server } => {
            let result = srv
                .get_json_with("/api/experimental/secret", EnvSecretSummary::parse_summaries_bytes)
                .map_err(|e| format_wire_error(&e));
            SettingsReply::SecretsLoaded { server, result }
        }
        SettingsRequest::SaveSecret { server, rotate, name, value, scope, project_id } => {
            let result = srv.set_secret(&name, &value, scope, project_id.as_deref()).map(|_| ()).map_err(|e| format_wire_error(&e));
            SettingsReply::SecretSaved { server, rotate, name, result }
        }
        SettingsRequest::RemoveSecret { server, key, name, scope, project_id } => {
            let result = srv.remove_secret(&name, scope, project_id.as_deref()).map_err(|e| format_wire_error(&e));
            SettingsReply::SecretRemoved { server, key, name, result }
        }
        SettingsRequest::InspectWorktree { attempt, directory, project_worktree, active, linked } => {
            let inspection = worktrees::inspect_on_server(srv, &directory, &project_worktree, active.as_deref(), linked);
            SettingsReply::WorktreeInspected { attempt, inspection }
        }
        SettingsRequest::DeleteWorktree { attempt, target, force, active, linked } => {
            // A bulk delete checks each worktree first; a single one was checked in its
            // confirmation and deletes with force.
            let blocked = if force {
                None
            } else {
                match worktrees::inspect_on_server(srv, &target.directory, &target.project_worktree, active.as_deref(), linked) {
                    Some(i) if i.active || i.linked || i.dirty || i.unchecked => Some(Skip::Blocked(i)),
                    Some(_) => None,
                    None => Some(Skip::Failed(None)),
                }
            };
            let result = match blocked {
                Some(reason) => Err(reason),
                None => srv
                    .remove_worktree_force(&target.project, &target.directory, force)
                    .map_err(|e| Skip::Failed(Some(format_wire_error(&e)))),
            };
            SettingsReply::WorktreeDeleted { attempt, target, result }
        }
    }
}

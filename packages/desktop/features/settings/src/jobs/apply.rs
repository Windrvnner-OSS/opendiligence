//! Applies a [`SettingsReply`] on the UI thread.

use opencode_i18n::t;
use opencode_kit::model::PluginInfo;
use opencode_kit::servers::ServerKey;
use opencode_kit::wire_error::WireKind;
use rune::Tx;

use crate::host::SettingsHost;
use crate::pages::extensions;
use crate::pages::own_files;
use crate::pages::plugin_update;
use crate::pages::project::{access, allowed, qa_dialog};
use crate::pages::project::Field as ProjectField;
use crate::pages::secrets;
use crate::pages::worktrees;

use super::{PluginCheckResult, PluginUpdateResult, SettingsReply};

fn check_extensions_server(host: &dyn SettingsHost, server: &ServerKey, tx: &mut Tx) -> bool {
    tx.instant();
    host.settings_pages().extensions.server == *server
}

fn apply_plugins_list(host: &mut dyn SettingsHost, plugins: Result<Vec<PluginInfo>, ()>, tx: &mut Tx) {
    let flags = plugins.as_ref().ok().map(|list| plugin_update::package_flags(list));
    host.settings_pages_mut().extensions.plugins = Some(plugins);
    if let Some(outdated) = flags {
        extensions::dispatch_update(host, plugin_update::Event::ListLoaded { outdated }, tx);
    }
}

/// Applies a completed [`SettingsReply`] back onto `host` on the UI thread.
pub fn apply_reply(host: &mut dyn SettingsHost, reply: SettingsReply, tx: &mut Tx) {
    match reply {
        SettingsReply::OwnFilesLoaded(own) => own.into_iter().for_each(|own| own_files::loaded(host, own, tx)),
        SettingsReply::ExtensionsLoaded { server, plugins, skills, sources } => {
            if !check_extensions_server(host, &server, tx) {
                return;
            }
            let ext = &mut host.settings_pages_mut().extensions;
            if skills.is_some() {
                ext.skills = skills;
            }
            ext.sources.apply(sources);
            apply_plugins_list(host, plugins, tx);
        }
        SettingsReply::PluginsReloaded { server, plugins } => {
            if check_extensions_server(host, &server, tx) {
                apply_plugins_list(host, plugins, tx);
            }
        }
        SettingsReply::SkillsReloaded { server, skills } => {
            if check_extensions_server(host, &server, tx) && skills.is_some() {
                host.settings_pages_mut().extensions.skills = skills;
            }
        }
        SettingsReply::ConsoleSourcesReloaded { server, sources } => {
            if check_extensions_server(host, &server, tx) {
                host.settings_pages_mut().extensions.sources.apply(sources);
            }
        }
        SettingsReply::PluginCheckSettled { server, attempt, result } => {
            if !check_extensions_server(host, &server, tx) {
                return;
            }
            let event = match result {
                PluginCheckResult::Supported(list) => plugin_update::Event::CheckSucceeded {
                    attempt,
                    outdated: plugin_update::package_flags(&list),
                },
                PluginCheckResult::Unsupported => plugin_update::Event::CheckUnsupported { attempt },
                PluginCheckResult::Failed(message) => plugin_update::Event::CheckFailed { attempt, message },
            };
            extensions::dispatch_update(host, event, tx);
        }
        SettingsReply::PluginUpdateSettled { server, id, result } => {
            if !check_extensions_server(host, &server, tx) {
                return;
            }
            let event = match result {
                PluginUpdateResult::Succeeded => plugin_update::Event::UpdateSucceeded { id },
                PluginUpdateResult::Unsupported => plugin_update::Event::UpdateUnsupported { id },
                PluginUpdateResult::Failed(message) => plugin_update::Event::UpdateFailed { id, message },
            };
            extensions::dispatch_update(host, event, tx);
        }
        SettingsReply::ProjectExtensionsLoaded { dir, plugins, skills, sources, lsps } => {
            tx.instant();
            let st = &mut host.settings_pages_mut().project.extensions;
            if st.dir != dir {
                return;
            }
            st.apply_loaded(plugins, skills, sources, lsps);
        }
        SettingsReply::ProjectLocationChecked { dir, missing, entries } => {
            let st = &host.settings_pages().project;
            if st.server.as_ref() != Some(&host.active_server_key()) || st.dir != dir {
                return;
            }
            host.settings_pages_mut().project.access.step(access::Event::Loaded(entries));
            if let Some(missing) = missing {
                tx.instant();
                host.settings_pages_mut().project.missing = missing;
            }
        }
        SettingsReply::AllowedSynced { dir, result } => allowed::synced(host, &dir, result, tx),
        SettingsReply::WorkbookSheetsLoaded { id, attempt, result } => {
            qa_dialog::sheets_loaded(host, &id, attempt, result, tx);
        }
        SettingsReply::ProjectPatched { field, result, notice, id } => {
            if let Some(notice) = notice {
                host.toast_fail("Not everything was deleted".to_owned(), notice);
            }
            if matches!(field, ProjectField::Access | ProjectField::Web | ProjectField::Workbook(_)) {
                let st = &host.settings_pages().project;
                if st.server.as_ref() == Some(&host.active_server_key()) && host.project_at(&st.dir).is_some_and(|p| p.id == id) {
                    host.settings_pages_mut().project.access.step(access::Event::Saved);
                } else if !matches!(field, ProjectField::Workbook(_)) {
                    return;
                }
            }
            tx.instant();
            match (field, result) {
                (ProjectField::Workbook(attempt), result) => {
                    let fallback = "Check the workbook and choose the sheet again.";
                    let error = match result {
                        Ok(Some(project)) => {
                            host.apply_project(project);
                            None
                        }
                        Ok(None) => Some(fallback.to_owned()),
                        Err(error) => Some(qa_dialog::workbook_error(&error, fallback)),
                    };
                    qa_dialog::save_settled(host, attempt, error);
                }
                (_, Ok(Some(project))) => host.apply_project(project),
                (_, Ok(None) | Err(_)) => {
                    host.settings_pages_mut().project.failed.push(field);
                    host.toast_say(t!("common.requestFailed").into(), t!("rune.settings.project.saveFailed").into());
                }
            }
        }
        SettingsReply::ProjectRenamed { result } => {
            tx.instant();
            match result {
                Ok(Some(updated)) => host.apply_project(updated),
                Ok(None) => {}
                Err(e) => host.toast_failed_wire(t!("rune.settings.project.saveFailed").into(), &e),
            }
        }
        SettingsReply::ProviderDisconnected { server, name, result } => {
            let ok = result.is_ok();
            let installed = host.integrations(None).and_then(|items| items.first()).is_some_and(|i| i.installation.is_some());
            match result {
                Ok(()) if installed => host.toast_succeed(
                    format!("Signed out of {name}"),
                    "Sign in again to reopen your projects and chats.".to_owned(),
                ),
                Ok(()) => host.toast_succeed(
                    t!("provider.disconnect.toast.disconnected.title", provider = name),
                    t!("provider.disconnect.toast.disconnected.description", provider = name),
                ),
                Err(e) => host.toast_fail(t!("common.requestFailed").into(), e),
            }
            if ok {
                crate::pages::go_usage::invalidate(host, &server);
            }
            host.sync_catalogs(None);
        }
        SettingsReply::ModelAdded { attempt, model, result } => {
            tx.instant();
            if result.is_ok() {
                host.toast_succeed("Model added".into(), model);
            }
            crate::pages::model_entry::step(&mut host.settings_pages_mut().model_entry, crate::pages::model_entry::Event::Settled { attempt, result });
            host.sync_catalogs(None);
        }
        SettingsReply::AccountWriteSettled { server, title, description, result } => {
            let ok = result.is_ok();
            match result {
                Ok(()) if !title.is_empty() => host.toast_succeed(title, description),
                Ok(()) => {}
                Err(e) => host.toast_fail(t!("common.requestFailed").into(), e),
            }
            if ok {
                crate::pages::go_usage::invalidate(host, &server);
            }
            host.sync_catalogs(None);
        }
        SettingsReply::ServerShellsLoaded { key, list, current } => {
            tx.instant();
            let st = host.settings_pages_mut().servers.shells.entry(key).or_default();
            if let Some(list) = list {
                st.list = list;
            }
            if let Some(current) = current {
                st.current = current;
            }
        }
        SettingsReply::ServerShellSaved { key, previous, failed } => {
            if let Some(e) = failed {
                tx.instant();
                host.settings_pages_mut().servers.shells.entry(key).or_default().current = previous;
                host.toast_failed_wire(t!("common.requestFailed").into(), &e);
            } else {
                host.on_server_shell_changed(&key);
            }
        }
        SettingsReply::GoUsageLoaded { key, generation, go } => {
            tx.instant();
            crate::pages::go_usage::apply_loaded(host, key, generation, go);
        }
        SettingsReply::AgentModelsLoaded { key, snapshot } => {
            if let Some(snapshot) = snapshot {
                tx.instant();
                host.settings_pages_mut().roles.by_server.insert(key, snapshot);
            }
        }
        SettingsReply::AgentModelSaved { key, agent_id, previous, failed } => {
            tx.instant();
            let roles = &mut host.settings_pages_mut().roles;
            let Some(e) = failed else {
                roles.by_server.entry(key).or_default().damaged = false;
                return;
            };
            roles.set_model(key, &agent_id, previous);
            let title = "Your choice wasn't saved".to_owned();
            match &e.kind {
                // The service says what stopped it: the disk is full, or the file is read-only.
                WireKind::Status { status: 400, message: Some(why), .. } => host.toast_fail(title, why.clone()),
                _ => host.toast_failed_wire(title, &e),
            }
        }
        SettingsReply::SecretsLoaded { server, result } => secrets::apply_loaded(host, server, result, tx),
        SettingsReply::SecretSaved { server, rotate, name, result } => secrets::apply_saved(host, server, rotate, name, result, tx),
        SettingsReply::SecretRemoved { server, key, name, result } => secrets::apply_removed(host, server, key, name, result, tx),
        SettingsReply::WorktreeInspected { attempt, inspection } => {
            tx.instant();
            worktrees::dispatch(
                host,
                match inspection {
                    Some(inspection) => worktrees::Event::InspectSucceeded { attempt, inspection },
                    None => worktrees::Event::InspectFailed { attempt },
                },
            );
        }
        SettingsReply::WorktreeDeleted { attempt, target, result } => {
            tx.instant();
            let key = target.key.clone();
            worktrees::dispatch(
                host,
                match result {
                    Ok(()) => worktrees::Event::DeleteSucceeded { attempt, target },
                    Err(reason) => worktrees::Event::DeleteSkipped { attempt, reason },
                },
            );
            // The deleted row closes up on its own curve (`.settings-workspaces-row-motion`).
            if host.settings_pages().worktrees.delete.row(&key).1 {
                tx.animated();
                tx.motion_curve(worktrees::COLLAPSE);
            }
        }
    }
}

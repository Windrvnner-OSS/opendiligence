// Desktop's built-in BTW plugin (`packages/gui-plugins/src/btw`): `/btw <question>` asks the
// session's model a one-shot side question (`POST /api/session/:id/generate`), without adding
// to the conversation, and shows it in a tab of its own: the question as a prompt, Working while
// it runs, then the answer as a reply, or why it failed with Retry. Each tab's chat is kept in
// the session's store until the tab closes.

const plugin = require("@opencode/plugin");
const machine = require("./machine");

let _panel = null;
function getPanel() {
    return _panel || (_panel = require("./panel"));
}

const INSTRUCTIONS =
    "The user is asking a quick side question about the conversation so far. Answer directly and concisely in markdown from what you already know. Do not call any tools and do not take any actions.";

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Sessions = ctx.GetService("Sessions");
    const Server = ctx.GetService("Server");
    const Composer = ctx.GetService("Composer");
    const Layout = ctx.GetService("Layout");
    const System = ctx.GetService("System");
    const Toast = ctx.GetService("Toast");
    const Store = ctx.GetService("Store");
    const chats = Store.SessionValue("chats", { chats: [] });
    const state = machine.new();
    // Window-half redraw signal: bumps only this plugin half's epoch without invalidating unrelated plugins.
    const changed = ctx.CreateSignal();
    function refresh() {
        changed.Fire();
    }
    // Ids handed out by this window, so two asks in one millisecond differ.
    let counter = 0;

    function saved(session) {
        const v = chats.Get(session);
        return v && typeof v === "object" && Array.isArray(v.chats) ? v.chats : [];
    }

    function update(session, f) {
        const list = [...saved(session)];
        f(list);
        chats.Set(session, { chats: list });
    }

    // Tabs whose answer or failure arrived while they were open but not shown (`model.ts`'s
    // `unread`), by `${session}\n${tab id}`.
    const unread = {};

    // A request's answer or failure. A closed tab or a superseded retry no longer runs
    // this attempt, so only a current attempt marks its tab.
    function settle(session, id, attempt, event) {
        const chat = state.sessions[session] && state.sessions[session][id];
        const current = chat != null && chat.status.attempt === attempt;
        dispatch(session, event);
        if (current && Layout.PanelState(id, session) !== "visible") {
            unread[`${session}\n${id}`] = true;
            refresh();
        }
    }

    // Names an attempt's request, to hear of its retries and to end it.
    function requestID(id, attempt) {
        return `${id}/${attempt}`;
    }

    // Counts down to the retry the tab shows, as the chat does.
    function tick(session, id, attempt, at) {
        task.delay(1, () => {
            const chat = state.sessions[session] && state.sessions[session][id];
            if (chat == null || chat.status.attempt !== attempt || chat.status.at !== at) {
                return;
            }
            refresh();
            if (System.Now() < at) {
                tick(session, id, attempt, at);
            }
        });
    }

    Server.OnEvent("session.generate.retry.scheduled").Connect((event) => {
        const data = event.data;
        const [id, attempt] = data.requestID.split("/");
        dispatch(data.sessionID, {
            type: "retry-scheduled",
            session: data.sessionID,
            id,
            attempt: Number(attempt),
            retry: data.attempt,
            at: data.at,
            message: data.error.message,
        });
    });

    function generate(session, id, attempt, question, model) {
        // No client deadline: the server ends a stalled request with the provider's timeouts and
        // answers it as a failure (`packages/gui-plugins/src/btw/model.ts`, `opencode#67674`).
        task.spawn(async () => {
            const res = await Server.RequestAsync(
                "POST",
                `/api/session/${session}/generate`,
                {
                    prompt: `${INSTRUCTIONS}\n\n${question}`,
                    experimental: { model: model ?? undefined, requestID: requestID(id, attempt) },
                },
                { tag: requestID(id, attempt) }
            );
            if (!res.ok) {
                const message = res.error ? res.error.trim() : null;
                settle(session, id, attempt, {
                    type: "failed",
                    session,
                    id,
                    attempt,
                    failure: { reason: "error", message: message === "" ? null : message },
                });
                return;
            }
            const json = res.json || {};
            const text =
                json.data && typeof json.data === "object" && typeof json.data.text === "string"
                    ? json.data.text
                    : json.text;
            settle(session, id, attempt, {
                type: "succeeded",
                session,
                id,
                attempt,
                text: typeof text === "string" ? text : "",
                now: System.Now(),
            });
        });
    }

    function dispatch(session, event) {
        const before = state.sessions[session] && state.sessions[session][event.id];
        const effects = machine.step(state, event);
        if (before !== (state.sessions[session] && state.sessions[session][event.id])) {
            refresh();
        }
        for (const effect of effects) {
            if (effect.type === "persist-question") {
                const info = effect.info;
                update(session, (list) => {
                    list.push({
                        id: effect.id,
                        question: info.question,
                        agent: info.agent,
                        model: info.model,
                        created: info.created,
                    });
                });
            } else if (effect.type === "open-tab") {
                Layout.OpenPanel("main", { instance: effect.id });
            } else if (effect.type === "persist-answer") {
                update(session, (list) => {
                    for (const c of list) {
                        if (c.id === effect.id) {
                            c.answer = effect.answer;
                            c.duration = effect.duration;
                            if (effect.agent && effect.agent !== "") {
                                c.agent = effect.agent;
                            }
                            if (effect.model) {
                                c.model = effect.model;
                            }
                        }
                    }
                });
            } else if (effect.type === "delete-chat") {
                update(session, (list) => {
                    for (let i = list.length - 1; i >= 0; i--) {
                        if (list[i].id === effect.id) {
                            list.splice(i, 1);
                        }
                    }
                });
            } else if (effect.type === "generate") {
                generate(session, effect.id, effect.attempt, effect.question, effect.model);
            } else if (effect.type === "count-down") {
                tick(session, effect.id, effect.attempt, effect.at);
            } else if (effect.type === "abort") {
                Server.Abort(requestID(effect.id, effect.attempt));
            }
        }
    }

    // The routed session, its agent, and the model that the message box shows (else its own).
    function routed() {
        const s = Sessions.Routed();
        if (s == null || s.id === "") {
            return [null, null, null];
        }
        const m = Composer.Model() ?? s;
        const model =
            m.modelId && m.modelId !== ""
                ? { providerID: m.providerId || "", id: m.modelId, variant: m.variant }
                : null;
        return [s, s.agent, model];
    }

    const env = {
        I18n,
        Models: ctx.GetService("Models"),
        Theme: ctx.GetService("Theme"),
        System,
        state,
        saved,
        copied: {},
        refresh,
        unread: (session, id) => unread[`${session}\n${id}`] === true,
        retry: (session, id) => {
            const [, agent, model] = routed();
            dispatch(session, {
                type: "retried",
                session,
                id,
                now: System.Now(),
                saved: machine.find(saved(session), id),
                agent,
                model,
            });
        },
    };

    ctx.AddCommand({
        id: "ask",
        title: I18n.T("command.title"),
        description: I18n.T("command.description"),
        group: I18n.T("category.session"),
        section: "session",
        slash: { name: "btw", arguments: true },
        hidden: true,
        // Always known, so the chat never gets `/btw …` as a message; `run` says why it can't be used.
        run: (input) => {
            const question = (input || "").trim();
            const [session, agent, model] = routed();
            if (session == null || Layout.Narrow()) {
                Toast.Info(I18n.T(session == null ? "unavailable.newChat" : "unavailable.narrow"));
                Composer.SetText(`/btw ${question}`);
                return null;
            }
            if (question === "") {
                Toast.Info(I18n.T("question.required"));
                return null;
            }
            const now = System.Now();
            counter += 1;
            const id = `${now.toString(16)}${counter.toString(16).padStart(4, "0")}`;
            dispatch(session.id, {
                type: "asked",
                session: session.id,
                id,
                info: { question, created: now, agent, model },
            });
            return null;
        },
    });

    ctx.Disposing.Connect(() => {
        for (const chats of Object.values(state.sessions)) {
            for (const [id, chat] of Object.entries(chats)) {
                if (machine.pending(chat)) {
                    Server.Abort(requestID(id, chat.status.attempt));
                }
            }
        }
    });

    // One tab per question, titled by it.
    ctx.AddPanel({
        id: "main",
        title: I18n.T("tab.title"),
        icon: "comment",
        transient: true,
        list: (session, open) => {
            const stored = saved(session);
            const tabs = [];
            for (const id of open) {
                const question = machine.tab(state, stored, session, id);
                if (question) {
                    tabs.push({ instance: id, title: question });
                }
            }
            return tabs;
        },
        render: (view, props) => {
            // Shown on screen, the tab's answer is read (`renderer.tsx`: `btw.seen` while the panel
            // is visible).
            const id = props.instance ?? "";
            const key = `${props.sessionId}\n${id}`;
            if (unread[key] && Layout.PanelState(id, props.sessionId) === "visible") {
                delete unread[key];
                task.defer(refresh);
            }
            return getPanel().render(env, view, props);
        },
        label: (view, props) => getPanel().label(env, view, props),
        onClose: (props) => {
            if (props.instance) {
                delete env.copied[props.instance];
                delete unread[`${props.sessionId}\n${props.instance}`];
                dispatch(props.sessionId, {
                    type: "removed",
                    session: props.sessionId,
                    id: props.instance,
                });
            }
        },
    });
});

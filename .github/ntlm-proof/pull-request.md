### Issue for this PR

Closes #116

### Type of change

- [ ] Bug fix
- [x] New feature
- [ ] Refactor / code improvement
- [ ] Documentation

### What does this PR do?

On Windows, if this computer's proxy asks for a Windows sign-in, the app now uses it, as browsers do. Before, it stopped at "asks for a Windows sign-in, which OpenDiligence doesn't support". This is the last part of #116.

- **Sign-in:** Windows itself answers the proxy for the user who is signed in. The app doesn't ask for or see a password, and there is nothing to set up.
- **Way:** this sign-in takes several steps on one connection, which Bun's `fetch` can't do. The local relay that already serves SOCKS proxies now also opens these connections.
- **First request:** on Windows, the app asks the proxy once per server which sign-in it wants, before it sends anything. A chat message can't be sent a second time after a refusal.
- **Refused:** a refused Windows sign-in isn't sent again until the app restarts, because repeated tries can lock a company account. If the proxy also takes a name and password, the app asks for them.

**Also fixed**

- A Linux computer without GNOME's proxy settings counted as one whose settings can't be read, so connection errors there blamed them. It now counts as having no proxy.
- If a second proxy refused its login while the app was saving the first one's, that refusal was lost and the login was sent once more (found by Codex in #296). A test covers it.

**Limits**

- The app signs in to any proxy that the computer's settings name, including one found automatically on the network. Browsers do the same.
- If the Windows sign-in stops working while the app is running, requests already on their way can each send it once.
- The app's updater and the North sign-in window don't use this.
- On macOS and Linux, a proxy that accepts only a Windows sign-in still isn't supported.

**Reuse:** the relay and the trial connection from earlier parts of #116. The `socks` package, which we already ship, has no Windows sign-in, and Bun's `fetch` and `node:http` have none either. The app calls Windows through `bun:ffi`, as it already does to read the proxy settings.

**Flag:** none. It only acts where the app couldn't connect before.

### How did you verify your code works?

- New tests with a local proxy: the steps on one connection, a request whose content can be sent only once, a refusal that isn't repeated, and the question for a name and password after it.
WINDOWS
- `bun run check`, `typecheck:tsc` for core, cli and server, all cli and server tests, and the desktop guardrails. Three server tests in `fetch.test.ts` can't run on my machine because it has no IPv6.

**Not tried:** Kerberos, which company domains use and which needs such a domain; a real company network or proxy; and the installed app itself on Windows.

### Screenshots / recordings

No change to the screens.

### Checklist

- [x] I have tested my changes locally
- [x] I have not included unrelated changes in this PR

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01QevqiH5bz4uVBdBoqMBCbz

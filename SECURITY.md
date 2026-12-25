# Security

OpenDiligence is a beta desktop app. This page says what it protects, what it doesn't, and how to report a problem.

## What the app protects

- **One AI provider.** The provider and endpoint you choose during setup are locked for the installation. Prompts and document content go only there, apart from what the assistant puts in a web address if you turn on web access, or sends to an MCP server you add. The app sends no telemetry or crash reports.
- **Selected files.** In each project, the assistant can read only the files and folders you select. A chat can't read another project's chats, or files selected only there.
- **Few tools.** The assistant can read and search the selected files, calculate, and create or update the Q&A log you confirm. It can't run commands or change your other files. It can open web pages, and show web pictures in its replies, only in projects where you turn on **Web access**, which is off by default. It asks before it saves the log, unless you turn on Auto Accept. On North, it can also use the tools set up in your North account. North runs those.
- **Your own instructions and skills only.** The assistant follows standing instructions, settings and skills from your own folders: the one that Settings → Preferences opens, and `.claude` and `.agents` in your home folder. A skill is text the assistant reads, with the files in its folder and any you link there, except unselected deal files. It can't run commands. It ignores such files in a deal folder, because they can come from the other side. Settings → Preferences names the instruction files in use. If your settings name a web address for instructions or skills, the app downloads them from there. Your settings can't change the AI provider.
- **MCP servers from your settings only.** The app connects only the MCP servers in your own settings file. It ignores servers in a deal folder, and starts a local server in your settings folder, not in the deal folder.
- **Local service.** The app's background service accepts connections from your computer only and needs a password that changes at each start.

## What the app doesn't protect

- **Data at your provider.** Your provider's policies and the terms of your account decide how it processes and keeps what you send.
- **Web access.** If you turn it on, pages and pictures load from your computer without asking you first. Pages can include addresses on your own network. Loading a page or picture tells that site its full address, and a misleading document could get the assistant to put deal text in one.
- **MCP servers you add.** The assistant can use their tools without asking you first, and a call can contain details from your documents. A local server is a program that runs with your account's rights, so the limits above don't apply to it. Add only servers you trust.
- **Your computer account.** The limits above apply to the assistant. Anyone who can use your computer account can open its files, including the app's chats and the document text it keeps for searches.
- **Wrong or misleading content.** A document can contain text written to mislead an AI. The limits above still apply, but an answer can be wrong. Check it against the sources.

## Report a security problem

Please report it privately, for example if content reaches an address other than your provider while web access is off and you have added no MCP server, or if the assistant reads a file you didn't select.

1. Open the [Security tab](https://github.com/Windrvnner-OSS/opendiligence/security) and choose **Report a vulnerability**.
2. If you don't see that button, [open an issue](https://github.com/Windrvnner-OSS/opendiligence/issues/new/choose) that says only that you have a security report. Leave out the details until you have a private way to send them.

Include the app version, your operating system, the provider and the steps, using made-up data. Never send deal data, API keys or private logs.

Fixes go into the next release. Older versions don't get separate fixes.

OpenDiligence is built on [OpenCode](https://github.com/anomalyco/opencode). If a problem also affects OpenCode, please [report it there](https://github.com/anomalyco/opencode/security/advisories/new) too.

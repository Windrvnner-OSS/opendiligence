# Security

OpenDiligence is a beta desktop app. This page says what it protects, what it doesn't, and how to report a problem.

## What the app protects

- **One AI provider.** The provider and endpoint you choose during setup are locked for the installation. OpenDiligence sends prompts and relevant document content to that provider. The app sends no telemetry or crash reports. Web access and tools you enable can share information with other services.
- **Selected files.** Chats are separate by project. Built-in local file tools can only read deal files you select for that project or attach to the current chat. Removing access leaves previously read text in the chat.
- **Workbook changes.** Financial model calculations use a private copy. The app can create or update one active Q&A log per project. Every save requires your manual approval of the displayed batch, even with Auto Accept on.
- **Your own instructions and skills only.** The assistant follows standing instructions, settings and skills from your own folders: the one that Settings → Preferences opens, and `.claude` and `.agents` in your home folder. A skill is text the assistant reads, with the files in its folder and any you link there, except unselected deal files. It can't run commands. It ignores such files in a deal folder, because they can come from the other side. Settings → Preferences names the instruction files in use. If your settings name a web address for instructions or skills, the app downloads them from there. Your settings can't change the AI provider.
- **Local service.** The app's background service accepts connections from your computer only and needs a password that changes at each start.

## What the app doesn't protect

- **Data at your provider.** Your provider's policies and the terms of your account decide how it processes and keeps what you send.
- **Cohere North.** When the assistant reads a supported document, OpenDiligence can upload the original to **My Files**. Uploads belong to the North account and may be reused across projects. Removing a local project does not delete those copies. Manage them in North. OpenDiligence may remove older uploads it created to free space. Under **Settings → Providers**, **Additional North integrations** enables connectors and external MCP tools across projects. My Files and Python remain available when offered by North even with this switch off. North web tools require both this switch and project web access.
- **Workbook macros.** Macros are off by default. If you allow macros in Analyze, your choice applies to that workbook version for the conversation. Macros run code on your computer without a sandbox. Only allow macros in a workbook you trust.
- **Other tools.** MCP servers in your own settings are off by default. If enabled, local servers can run programs and remote servers can receive tool inputs.
- **Web access.** This is off by default for each project. If you turn it on, pages and pictures load from your computer without asking you first. Pages can include addresses on your own network. Loading a page or picture tells that site its full address, and a misleading document could get the assistant to put deal text in one.
- **Your computer account.** The limits above apply to the assistant. Anyone who can use your computer account can open its files, including the app's chats and the document text it keeps for searches.
- **Wrong or misleading content.** A document can contain text written to mislead an AI. The limits above still apply, but an answer can be wrong. Check it against the sources.

## Report a security problem

Please report it privately, for example if content reaches an unauthorized destination or the assistant reads a deal file you didn't select or attach.

1. Open the [Security tab](https://github.com/Windrvnner-OSS/opendiligence/security) and choose **Report a vulnerability**.
2. If you don't see that button, [open an issue](https://github.com/Windrvnner-OSS/opendiligence/issues/new/choose) that says only that you have a security report. Leave out the details until you have a private way to send them.

Include the app version, your operating system, the provider and the steps, using made-up data. Never send deal data, API keys or private logs.

Fixes go into the next release. Older versions don't get separate fixes.

OpenDiligence is built on [OpenCode](https://github.com/anomalyco/opencode). If a problem also affects OpenCode, please [report it there](https://github.com/anomalyco/opencode/security/advisories/new) too.

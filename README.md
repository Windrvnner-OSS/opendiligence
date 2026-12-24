# OpenDiligence

OpenDiligence is a desktop app for **investment banking and credit due diligence**. Review a data room, reconcile figures across financial models and deal documents, and draft follow-up questions. Open the sources beside the conversation to check the evidence.

[Download the latest OpenDiligence beta](https://github.com/Windrvnner-OSS/opendiligence/releases) for macOS (Apple silicon), Windows x64 or Linux x64. This beta can update a confirmed Excel Q&A log. Try it on a copy first. The release notes include installation instructions, signing details and checksums.

## Security and deal access

**One AI provider per installation.** During setup, you choose a provider and endpoint. OpenDiligence locks that connection across all deals to prevent accidental disclosure to another provider. If the connection fails, the app never falls back to another provider.

You can switch models on that connection and replace an API key in Settings. Changing the provider or endpoint requires reinstalling OpenDiligence.

**Configurable file access for each deal.** You choose which files and folders the AI can read in each project. You can change that selection at any time in Project Settings.

**Deal isolation.** Each project has its own chat history and file permissions. A chat in Deal A cannot read Deal B’s conversations or access files shared only with Deal B.

**Data privacy and retention.** OpenDiligence sends your prompts and relevant document content to your selected AI provider. The provider’s privacy and data retention policies, together with any terms specific to your account or deployment, govern how that data is processed, stored and retained. The app keeps the text it reads from a deal’s documents on your computer to make searches faster, and deletes it when you remove the deal.

**Removing the app's data.** Chats, saved document text, settings and your login stay on your computer when you uninstall. On Windows, tick the box in the uninstaller to delete them too. On macOS and Linux, delete the `.opendiligence` folder in your home folder. If you install the app again after that, it asks to reset its old record in the system's password store. Your deal folders and the Q&A logs in them are never touched.

**User responsibility.** You assume full responsibility for ensuring that you are authorized to share data with your selected provider and that your use of OpenDiligence complies with all applicable laws, regulations, firm policies, contractual obligations and client confidentiality requirements.

## Review a deal

1. Connect to your provider and choose a model that supports tools.
2. Open a project for the deal. In **Project Settings → Agent file access**, select the files or folders to include.
3. Use **Plan** to outline a review or **Analyze** to investigate a question. You can add sources to the same chat as new documents arrive.

### Investment banking

> Why does EBITDA differ between the management presentation and the financial model? Reconcile the adjustments, cite the relevant pages and cells, and draft a question for the seller about any unexplained difference.

### Credit

> Which EBITDA add-backs does the credit agreement permit for the leverage covenant? Compare them with the borrower’s compliance certificate. Cite the relevant clauses and flag any adjustments that need support.

## Try a sample deal

[Set up the Aurora Eggs data room](https://github.com/Windrvnner-OSS/opendiligence/blob/dev/docs/evaluations/aurora/REPRODUCE.md) using public sample files from Artificial Analysis. Start with 146 files, introduce one new document and see which conclusions change.

[Read the results from three runs](https://github.com/Windrvnner-OSS/opendiligence/blob/dev/docs/evaluations/aurora/README.md) · [Download the two-page report](https://github.com/Windrvnner-OSS/opendiligence/raw/dev/docs/evaluations/aurora/Aurora-Comparison.pdf) · [Report an issue](https://github.com/Windrvnner-OSS/opendiligence/issues/new)

---

Built on [OpenCode](https://github.com/anomalyco/opencode)

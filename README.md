# A2UI Requests for Comments (RFCs)

This repository is the home for architectural design proposals and Requests for Comments (RFCs) for [A2UI](https://a2ui.org).

## When to Write an RFC

- **Small bug fixes or localized refactors**: Use a standard GitHub Issue or Pull Request in `a2ui-project/a2ui`.
- **Major architectural changes, protocol updates, catalog additions, cross-SDK API changes, or governance updates**: Open an RFC Pull Request in this repository.

## RFC Taxonomy (`AAA.NNNN`)

Every RFC uses a 3-digit subsystem prefix (`AAA`) followed by a 4-digit sequential number (`NNNN`), modeled after `flutter/rfc`:

| Prefix | Subsystem | Examples |
| :--- | :--- | :--- |
| `000` | Governance & Process | RFC process, Spec-Driven Development, release policies |
| `100` | Protocol & Core Spec | Wire format, data binding, streaming semantics, versioning |
| `200` | Component Catalogs | Basic catalog, MCP catalog, catalog schema contracts |
| `300` | Client SDKs & Renderers | Web Core, Lit, Angular, React, Flutter/Dart, SwiftUI |
| `400` | Agent SDKs & Inference | Python/TS/Dart agent SDKs, Express/Atom formats, A2A/ADK |
| `500` | Tooling & Evaluations | Eval suites, Composer, conformance harnesses, linters |

## RFC Lifecycle

1. **Draft (`AAA.0000`)**: Copy [rfcs/TEMPLATE.md](rfcs/TEMPLATE.md) to `rfcs/AAA.0000-kebab-case-title.md` and open a Draft Pull Request.
2. **In Review**: Mark the PR ready for review once CI passes. Review happens via the A2UI RFC Web Reviewer (`rfc.a2ui.org`) or directly on the GitHub Pull Request (all inline comments, suggestions, and approvals are native GitHub PR review threads).
3. **Approved**: Required shepherds (`CODEOWNERS`) approve the PR.
4. **Numbered**: Rename `rfcs/AAA.0000-slug.md` to the next unused `rfcs/AAA.NNNN-slug.md` and update `rfc:` in the frontmatter. CI blocks merging any PR that still has `AAA.0000` or duplicates an existing number.
5. **Merged & Archived**: A shepherd merges the PR into `main`. On merge, GitHub Actions archives the PR discussion to `rfcs/AAA.NNNN-slug.comments.json` and updates `rfcs/index.json`.

## Repository Layout

- `docs/`: Operator and administrator documentation, including [Adding a Repository to the RFC Reviewer](docs/adding-a-repository.md).
- `rfcs/`: Proposal Markdown documents (`AAA.NNNN-slug.md`), archived discussions (`AAA.NNNN-slug.comments.json`), and generated directory index (`index.json`).
- `scripts/`: CI frontmatter/link/number linter (`rfc_lint.mjs`) and merge-time comment archival script (`archive_comments.mjs`).
- `web/`: Source for the A2UI RFC Reviewer web application (`shared/`, `proxy/`, `app/`).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Disclaimer

This is not an officially supported Google product. This project is not
eligible for the
[Google Open Source Software Vulnerability Rewards Program](https://bughunters.google.com/open-source-security).

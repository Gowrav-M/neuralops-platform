# Changelog

All notable project changes are documented here. This project uses [Semantic Versioning](https://semver.org/) when releases are created.

## 1.2.0 - 2026-11-30

- Added a JavaScript SDK adapter for Kubernetes Deployment scaling. Authorization binds the requested replica count to the enrolled workload UID and observed resource version. Kubernetes rejects stale writes and same-name replacements.
- Added an offline runtime acceptance check using a real NeuralOps API, scoped service account, Kubernetes API server, and etcd.

## 1.1.0 - 2026-11-29

### Added

- MCP and OpenAI Agents tool guards now identify ambiguous lease consumption and interrupted tool execution with a structured recovery receipt for operator reconciliation.

- Workspace-scoped approval preview privacy policy, defaulting to metadata-only; Owner/Admin can enable bounded redacted previews, and switching back clears stored preview content.
- JavaScript MCP and Python OpenAI Agents SDK adapters that authorize and consume action-bound leases before invoking wrapped tool handlers.
- Side-effect-free MCP demo, SDK compatibility notes, integration guide, and approval preview rendering in Agent Command Center.
## 1.0.0 - 2026-07-23

### Added

- Apache-2.0 licensing and open-source community, security, support, roadmap, and contribution documentation.
- A concise repository guide describing the verifiable agent-control lifecycle, local setup, verification, and self-hosting limits.

### Changed

- Focused the next-release roadmap on real runtime integrations, safe approval resumption, and self-hosted developer feedback.
- Replaced launch copy that depended on historical build context or unsupported operational claims with repository-scoped documentation.

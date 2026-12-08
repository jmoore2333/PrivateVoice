# Documentation Structure

This directory is the canonical home for project documentation beyond the root entry docs:

- `README.md` (root): project overview, install, security & privacy
- `USER_MANUAL_V1.0.md` (root): end-user manual for the current release
- `CHANGELOG.md` (root): release history
- `SECURITY.md` (root): vulnerability reporting and security model

## Active Docs

- `docs/API_REFERENCE.md`: local backend API endpoints and payloads
- `docs/DEVELOPMENT.md`: developer setup and workflow
- `docs/PRODUCTION_TEST_PROCEDURE.md`: manual production validation checklist
- `docs/crossplatform.md`: cross-platform notes (current status at the top; the rest is a February 2026 record)
- `docs/appimage-issues.md`: known AppImage issue (not re-verified for 1.0.5)

## Working Docs

- `docs/plans/`: scoped plan docs (active or recently completed)
- `docs/reports/`: analysis and release reports that support decisions

## Historical Docs

- `docs/legacy/handovers/`: superseded handovers from older architectures (including the February 2026 deferred-installer handover)
- `docs/legacy/superseded/`: replaced manuals/procedures kept for reference
- `docs/legacy/v0.x_archive/`: v0.x-era archived content

## Maintenance Rules

1. Keep only user-facing entry docs at repo root (`README.md`, `USER_MANUAL_V1.0.md`, `CHANGELOG.md`, `SECURITY.md`, plus the legacy `legacyusers.md` cleanup guide).
2. When replacing a doc, move the old version to `docs/legacy/` instead of deleting it.
3. Update paths in `README.md` and this file whenever docs are moved.

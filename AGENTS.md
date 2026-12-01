# AGENTS.md

Repository-specific instructions for AI agents working on EV Charge Log.

## Scope

This repo is a static frontend plus a Google Apps Script backend, Google Sheet storage, and a Raspberry Pi CCTV relay. Read `README.md` before changing behavior. The files under `docs/superpowers/specs/` and `docs/superpowers/plans/` are design history; they are useful context but are not proof of the current deployed state.

## Source of truth

- Architecture, setup, API, billing, CCTV, and known limits: `README.md`.
- Design decisions and historical plans: `docs/superpowers/specs/`, `docs/superpowers/plans/`.
- Current runtime data: the live Apps Script API and the Sheet. Treat both as shared production data.

## Required checks

Run from the repository root:

```bash
npm test
npm run test:relay
```

Use `npm ci` only when `node_modules` is missing. Do not add dependencies or install global tools without approval.

For a local UI preview:

```bash
PORT=8787 node test/dev-server.mjs
```

Open `http://127.0.0.1:8787/?owner=1` and `http://127.0.0.1:8787/?car=model3`.

## Verification expectations

Unit tests and static inspection are not UI proof. If a change is user-visible, verify the actual browser flow and report what was actually exercised.

### Backend and data

For read-only live checks, query the deployed API without printing credentials or private identifiers:

- `?owner=1`
- `?car=<id>`
- `?status=1`
- `?latest=1`
- `?latestImage=1`
- `?recordImage=<recordId>` when the record is inside `snapshotCoverage`

Useful invariants:

- Response envelope is `ok: true`.
- Record IDs and Tesla keys are unique.
- Completed records have positive kWh/duration and peak + off-peak equals kWh.
- Tesla start/end order and duration are consistent.
- `日期` and `時間` match `startAt` in Asia/Hong_Kong.
- Family payloads omit `evidenceUrl`, `suggestionEngine`, and `suggestionSnapshotId`.
- Latest snapshot age, `snapshotCoverage`, and live charger status are plausible for the current time.
- Bill allocation uses only assigned records inside the bill period, and bills stay unpublished when the period has unassigned sessions.

Do not treat the family UI filter as backend scope. Family unassigned payloads exclude archived records, but the server still returns unarchived unassigned rows to family clients and the UI applies the 30-day display window.

Historical unassigned records older than 30 days are expected to be archived, not deleted. Use `archiveOldUnassignedSessions(days)` from the Apps Script editor after explicit approval; it sets `archivedAt`, keeps the Log row and Tesla key, and removes the row from owner/family payloads and pending lists. Archived rows still count in bill-period validation.

### UI

Check the owner and family views with a real browser where possible:

- Page loads without console errors.
- Owner sync/rate/bill actions are disabled or enabled in the expected state.
- Family claim, live card, snapshot panel, and record thumbnails render correctly.
- Network requests share one status/latest/snapshot call where expected and do not loop.
- Mobile layout has no horizontal scroll at the intended viewport.

If the UI could not be exercised, say so explicitly. Do not claim a visual check from tests alone.

## High-risk operations

These mutate shared state and require explicit user approval before running:

- Apps Script deployment or version changes.
- `sync`, `claim`, `liveClaim`, `assign`, `reassign`, `delete`, `ignore`, bill save, bill publish, `archiveOldUnassignedSessions`.
- Any direct Sheet, Drive, or Script Property write.
- Pushing, merging, force-pushing, or changing shared CI/CD configuration.

When authorized, verify the actual result afterward: API response, Sheet row, Drive artifact, and UI state as applicable. Do not use a failed response as evidence that nothing was written; re-read the state first.

## Apps Script deployment

Deployment is separate from saving code and from merging the frontend PR. Saving Apps Script code does not update the deployed web app.

Before deploying:

1. Pull `main` and run the required tests.
2. Compare the live project file list with `apps-script/*.gs`: `Code.gs`, `Logic.gs`, `Rates.gs`, `SheetRepo.gs`, `Tesla.gs`, `Vision.gs`. The live project currently uses `Rate.gs`; do not assume file names, contents, or topology match the repo.
3. Confirm every global called by the changed code exists in the live project. In particular, `plateIdentify_` and `vlmIdentify_` live in `Vision.gs`.
4. If the live project lacks `Vision.gs`, add it before deploying `Code.gs`. Never replace `Code.gs` with the repo copy while the live file contains extra inline functions that are not available in another live file.
5. A live `Code.gs` size or content mismatch is a stop signal. Reconcile the extra code before overwriting.
6. Save, then use Deploy -> Manage deployments -> Edit the active deployment -> Version: New version. Keep the same deployment URL.

Apps Script does not fail deployment when a global function is missing; it fails only when that code path runs. A deploy can therefore look healthy while `liveClaim` or `identify` is broken.

After deploying:

- Verify the new version number and that the deployment URL is unchanged.
- Read `?owner=1`, `?car=<id>`, `?status=1`, `?latest=1` with a cache-buster, and `?latestImage=1`.
- POST `liveClaim` while the charger is charging and inspect the response body. `{ ok: false, ... }` is a failure even when the UI looks connected.
- Run `identify` where authorized.
- Run `archiveOldUnassignedSessions(days)` idempotently where authorized.
- Reload the owner and family UI, then check console errors, live card, snapshot panel, and claim hint.

If any post-deploy path was not exercised, mark it NOT RUN with the reason.

## Adding a reference photo

Official helpers live in `apps-script/Code.gs`:

- `addCarPhotoFromSnapshot_(carId, snapshotId, lighting, view)`
- `addCarPhotoFromFile_(carId, fileId, lighting, view)`

Use the Apps Script editor to run one of these helpers. Both copy the image into the private `EV Charge References` Drive folder, so snapshot retention cannot remove it. Do not point `CarPhotos.fileId` at a file in `EV Charge Snapshots`; that file expires.

`CarPhotos` values:

- `lighting`: `day`, `night`, or `any`
- `view`: `front`, `rear`, `side`, or `any`
- `active`: true
- `createdAt`: ISO timestamp

Always write by header name, not by fixed column position. The live sheet order can differ from the README's prose order, and `appendCarPhoto_` is header-driven.

Verification after adding a reference:

- The file exists in `EV Charge References` with a stable name such as `ref-<car>-<lighting>-<view>-<snapshotId>.jpg`.
- The `CarPhotos` row has the correct car, file ID, lighting, view, and active state.
- `readCarPhotos_()` returns the active row.
- No temporary Apps Script file, helper function, or unsaved edit remains.
- The deployed Apps Script version did not change unless deployment was explicitly approved.

## Secrets and privacy

- Never commit, print, or paste Sheet IDs, Script Property values, Tesla credentials, API keys, HMAC secrets, or private Drive file IDs.
- Keep the owner URL private. The app has capability URLs, not accounts.
- Family links must not receive private Drive metadata or engine internals.
- Snapshot images stay in the private Drive folder and are served through the Apps Script proxy.

## Current known traps

- `?latest=1` must not return `driveUrl` or `driveFileId`; family clients receive only id, capture time, dimensions, and crop.
- The Sheet is link-shared by owner choice; it contains plates, feedback, and private evidence links.
- Saving Apps Script code does not deploy a new version.
- The live Apps Script project can drift from the repo. A missing `Vision.gs` or an inline copy of its functions in `Code.gs` does not fail deployment; it fails at runtime when `liveClaim` or `identify` runs.
- A temporary helper used in the Apps Script editor must be deleted and verified absent before finishing.
- Old unassigned records and camera coverage are separate concepts; a record can be old but still have snapshot coverage, or recent but outside camera history.

## Definition of done

- Relevant tests pass, with output actually inspected.
- The repository has no unintended changes or scratch files.
- Required read-only live checks and UI checks are completed, or explicitly marked NOT RUN with the reason.
- No shared-state mutation was performed without approval.
- The final report separates measured facts from assumptions.

# Family-Triggered Start Claim and Notification Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make an existing family `liveClaim` ensure exactly one start notification for an open live claim, without exposing `heartbeatTick` or adding a new endpoint.

**Architecture:** Extract a shared start-notification helper, call it from `liveClaim` and the heartbeat’s existing-claim path, and rely on the existing `<recordId>:start` eventKey for idempotency. The family page continues to call one `liveClaim` per load.

**Tech Stack:** Google Apps Script, Node.js test harness, existing WhatsApp sender.

**Spec:** `docs/superpowers/specs/2026-12-12-family-liveclaim-start-design.md`

## Global Constraints

- Do not expose `heartbeatTick` or add a public heartbeat action.
- A start row exists only for an open `source=live` claim; no start for completed, assigned, other-car, policy-blocked, not-charging, or no-snapshot outcomes.
- Start eventKey is `<recordId>:start`; it must be unique per record.
- `liveClaim` may ensure the start row; this explicitly revises the old “liveClaim never writes a start notification” rule.
- Keep the family page at one `liveClaim` attempt per load.
- Keep the one-sender rule, HMAC outbox, and 24-hour stale gate unchanged.
- Do not delete a claim merely because the start notification append failed; retry the start row.
- Run `npm test`, `npm run test:relay`, and `npm --prefix tools/wa-bot test` before deployment.
- Deployment and live testing require explicit owner approval.

---

### Task 1: Shared start-notification helper

**Files:**
- Modify: `apps-script/Heartbeat.gs`
- Test: `test/apps-script-liveclaim-start.test.mjs` (create)

**Interfaces:**
- Produces: `ensureStartNotification_(record)` → existing or appended start notification, or `null` when the record is ineligible.
- Consumes: `findNotificationByEventKey_`, `findCar_`, `appendNotification_`.

- [ ] **Step 1: Write failing tests**

Cover:
- An open `source=live` record with no start row appends exactly one `start` row.
- A second call returns the existing row and does not append.
- A record with an `end` row returns `null`/no start.
- Completed or Tesla-key records return no start.
- A start append failure leaves the record intact; a later call retries.

- [ ] **Step 2: Run tests to verify RED**

Run: `node --test test/apps-script-liveclaim-start.test.mjs`
Expected: FAIL because `ensureStartNotification_` is not defined.

- [ ] **Step 3: Implement the helper**

Checks, in order:
1. `record` exists, `source === 'live'`, `car` is not `unassigned`, `kWh` is null/undefined, `teslaKey` is empty.
2. `findNotificationByEventKey_(record.id + ':start')` returns existing.
3. `findNotificationByEventKey_(record.id + ':end')` returns `null` (no start after end).
4. `appendNotification_` with `eventKey`, `type:'start'`, `recordId`, `car`, `carName`, `startAt`, `status:'pending'`.

Return existing or appended row; do not mutate the record.

- [ ] **Step 4: Run tests to verify GREEN**

Run: `node --test test/apps-script-liveclaim-start.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps-script/Heartbeat.gs test/apps-script-liveclaim-start.test.mjs
git commit -m "feat: add shared live-claim start notification helper"
```

---

### Task 2: Ensure start from liveClaim

**Files:**
- Modify: `apps-script/Code.gs` (`liveClaimAction_`)
- Test: `test/apps-script-liveclaim-start.test.mjs`

**Interfaces:**
- Consumes: `ensureStartNotification_`
- Produces: `liveClaim` response remains `status`, `existing`, `claimId`, `snapshotId`, `confidence`, `reason`; no new public action.

- [ ] **Step 1: Write failing tests**

Cover:
- `liveClaimAction_` on a charging, matching snapshot creates one claim and one pending start row.
- A second call with the existing claim returns `existing:true` and does not add a start row.
- An existing open claim with no start row gets one start row on the next call.
- Not charging, no snapshot, other car, and policy-blocked outcomes create no start row.
- The response envelope is unchanged.

- [ ] **Step 2: Run tests to verify RED**

Run: `node --test test/apps-script-liveclaim-start.test.mjs`
Expected: FAIL because `liveClaimAction_` does not ensure the start row.

- [ ] **Step 3: Wire the helper**

In `liveClaimAction_`:
- When a new claim is appended, call `ensureStartNotification_(claim)` while still inside the claim write lock.
- When an existing open claim is returned, call `ensureStartNotification_(existing)` in a short lock before returning.
- Preserve the existing response fields. Do not add `heartbeatTick` or a new action.
- If the start append fails after the claim is written, keep the claim and let the next call/heartbeat retry; do not throw away the claim.

- [ ] **Step 4: Run focused and full tests**

```bash
node --test test/apps-script-liveclaim-start.test.mjs
npm test
npm run test:relay
npm --prefix tools/wa-bot test
```

- [ ] **Step 5: Commit**

```bash
git add apps-script/Code.gs test/apps-script-liveclaim-start.test.mjs
git commit -m "feat: ensure start notification from live claim"
```

---

### Task 3: Heartbeat retry for an existing open claim

**Files:**
- Modify: `apps-script/Heartbeat.gs` (`heartbeatTick` existing-claim path)
- Test: `test/apps-script-liveclaim-start.test.mjs`

**Interfaces:**
- Consumes: the open live claim found by the heartbeat claim path.
- Produces: no duplicate start if one exists; one start if it is missing.

- [ ] **Step 1: Write failing tests**

- `heartbeatTick` after a liveClaim-created claim does not duplicate the start row.
- `heartbeatTick` finds an existing open claim whose start append previously failed and appends one start row.
- `heartbeatTick` does not create a start for a completed claim.

- [ ] **Step 2: Run tests to verify RED**

Run: `node --test test/apps-script-liveclaim-start.test.mjs`
Expected: FAIL because the existing-claim path returns without ensuring a start row.

- [ ] **Step 3: Wire the helper in the existing-claim path**

When `heartbeatClaim_` finds an existing open claim for the matched car, call `ensureStartNotification_(existing)` before returning `existing_claim`. Keep `ATTEMPTED`, `EPISODE`, and the one-attempt-per-episode behavior unchanged. Do not call `heartbeatTick` from the family page.

- [ ] **Step 4: Run focused and full tests**

```bash
node --test test/apps-script-liveclaim-start.test.mjs
npm test
npm run test:relay
```

- [ ] **Step 5: Commit**

```bash
git add apps-script/Heartbeat.gs test/apps-script-liveclaim-start.test.mjs
git commit -m "fix: retry start row from heartbeat existing claim"
```

---

### Task 4: Documentation and invariant update

**Files:**
- Modify: `AGENTS.md` (notification invariants and known traps)
- Modify: `README.md` (live claim/notification behavior)
- Modify: `docs/superpowers/specs/2026-12-12-family-liveclaim-start-design.md` if implementation details differ

- [ ] **Step 1: Replace the old rule**

Change every statement that “`liveClaim` never writes a start notification” to:
> `liveClaim` may ensure the start notification for an open `source=live` claim; the start row is unique by `<recordId>:start`, and `heartbeatTick` remains the background owner.

- [ ] **Step 2: Document the retry and bounds**

Record that a failed start append leaves the claim and is retried by a later live claim/heartbeat; no start is written after an end row or for an ineligible outcome.

- [ ] **Step 3: Run the documentation checks**

Confirm no remaining statement claims the old behavior; run `rg -n "liveClaim.*start|start.*liveClaim" AGENTS.md README.md docs/superpowers/specs/2026-12-12-family-liveclaim-start-design.md`.

- [ ] **Step 4: Commit**

```bash
git add AGENTS.md README.md docs/superpowers/specs/2026-12-12-family-liveclaim-start-design.md
git commit -m "docs: revise live-claim start notification contract"
```

---

### Task 5: Verification

**Files:**
- No code changes.

- [ ] **Step 1: Local integration**

Use the fake Apps Script harness to verify:
- Family page load while charging creates one claim and one pending start row.
- Reload returns the existing claim and adds no start row.
- Heartbeat before/after creates no duplicate.
- Sender poll delivers exactly one start message.
- Owner pending and family data include the claim; family payload has no Notifications.

- [ ] **Step 2: Live verification (requires approval)**

While the charger is charging and no claim exists:
1. Load the family page once.
2. Check one live claim and one `start` Notifications row; owner pending 1.
3. Check the group receives one start message via the sender.
4. Reload the family page and run one heartbeat; confirm no duplicate claim/start/message.
5. Confirm no public heartbeat endpoint was added.

Mark any unexercised path **NOT RUN** with the reason.

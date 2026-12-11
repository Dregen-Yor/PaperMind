# Node 24 Compatible Toolchain Contract Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Allow ordinary local development on patched Node 24 releases with npm 10 or 11 while preserving Node 24.22.1 and npm 10.9.4 as the exact lockfile, CI baseline, and release toolchain.

**Architecture:** Split the current single exact-version check into a supported local range and an exact reproducibility mode. Keep `.nvmrc`, `packageManager`, four-platform build CI, and release jobs pinned to the exact baseline; allow ordinary lifecycle commands to use the supported range, and add one rolling Ubuntu compatibility job that continuously proves the latest Node 24 and its bundled npm can install and test the repository.

**Tech Stack:** Node.js ESM scripts, npm lifecycle and `engines`, npm lockfile v3, Node `node:test`, GitHub Actions, Electron native dependency probes.

**Spec:** In-chat bounded design approved on 2026-11-19; this plan amends the toolchain section of `docs/superpowers/specs/2026-11-16-reproducible-cross-platform-install-design.md` without rewriting that historical design record.

## Global Constraints

- Ordinary local development supports Node `>=24.22.1 <25` only.
- Ordinary local development supports npm `>=10.9.4 <12` only.
- Node 22, Node 25, Node 26, npm below 10.9.4, npm 12, prereleases, and malformed versions remain unsupported.
- The reproducible baseline remains exactly Node `24.22.1` and npm `10.9.4`.
- `.nvmrc` remains `24.22.1`; `packageManager` remains `npm@10.9.4`.
- Four-platform CI and all release jobs continue to install and verify the exact baseline before `npm ci`.
- A rolling Ubuntu compatibility job uses the latest available Node 24 and its bundled npm without replacing npm globally.
- Dependency versions, Electron `44.11.3`, lockfile version 3, registry-neutral lock metadata, optional native targets, and the prebuilt-only native policy do not change.
- Local `preinstall`, `predev`, test, typecheck, preview, and benchmark hooks use the supported-range check.
- Lockfile generation and dependency upgrades remain maintainer operations performed with the exact baseline.
- No script silently installs or switches Node/npm; unsupported environments fail with the accepted range and actual version in the error.

## Review Focus

- Lower and upper boundaries: accept Node 24.22.1 and later Node 24 releases, but reject 24.22.0 and 25.0.0.
- npm compatibility: accept 10.9.4 through npm 11.x, but reject 10.9.3 and 12.0.0.
- Non-release versions: reject `24.22.1-rc.1`, partial versions, and nonnumeric input in both supported and exact modes.
- Mode separation: a later Node 24/npm 11 pair must pass local mode and fail exact mode with baseline-specific diagnostics.
- Workflow ordering: exact CI/release verification must run after pinned npm bootstrap and before `npm ci`, while the rolling compatibility job must not install pinned npm.

---

## File Map

- `scripts/lib/install-contract.mjs`: owns baseline constants, supported-range constants, strict version parsing, supported/exact toolchain validation, and manifest contract validation.
- `scripts/verify-toolchain.mjs`: selects supported or exact mode from `--exact` and prints the active contract.
- `package.json`: declares supported `engines` ranges and exposes the exact verification command while preserving local lifecycle behavior.
- `package-lock.json`: mirrors only the root `engines` range change; dependency graph entries remain unchanged.
- `.nvmrc`: remains the exact baseline and is verified, not modified.
- `.github/workflows/ci.yml`: keeps exact four-platform jobs and adds one rolling Node 24 compatibility job.
- `.github/workflows/release.yml`: switches its pre-install verification call to exact mode.
- `scripts/tests/install-contract.test.mjs`: tests range boundaries, exact mode, malformed versions, and manifest/lock metadata.
- `scripts/tests/repository-install-contract.test.mjs`: tests repository scripts and exact-versus-supported contract wiring.
- `scripts/tests/ci-workflow.test.mjs`: tests baseline ordering and the rolling compatibility lane.
- `scripts/tests/release-workflow.test.mjs`: tests exact release gating.
- `scripts/tests/install-docs.test.mjs`: tests the supported range and baseline wording in current documentation.
- `README.md`, `AGENTS.md`, `CLAUDE.md`: distinguish ordinary supported development from the exact reproducible baseline.

### Task 1: Define Supported and Exact Toolchain Semantics

**Files:**
- Modify: `scripts/tests/install-contract.test.mjs:1-45`
- Modify: `scripts/lib/install-contract.mjs:1-72`
- Modify: `scripts/lib/install-contract.mjs:137-155`

**Interfaces:**
- Consumes: actual toolchain objects shaped as `{ node, npm, platform, arch, release, glibc }`.
- Produces: `BASELINE_NODE`, `BASELINE_NPM`, `SUPPORTED_NODE_RANGE`, `SUPPORTED_NPM_RANGE`, and `toolchainErrors(actual, { exact?: boolean })`.
- Produces: `manifestErrors()` that requires supported ranges in both `package.json` and the lockfile root, but exact baseline values in `.nvmrc` and `packageManager`.

- [ ] **Step 1: Replace the exact-only tests with supported/exact boundary tests**

Add these cases near the start of `scripts/tests/install-contract.test.mjs`:

```js
test('accepts the baseline in supported and exact modes', () => {
  assert.deepEqual(toolchainErrors(supported), [])
  assert.deepEqual(toolchainErrors(supported, { exact: true }), [])
})

test('accepts later Node 24 and npm 11 only in supported mode', () => {
  const compatible = { ...supported, node: '24.23.0', npm: '11.19.1' }
  assert.deepEqual(toolchainErrors(compatible), [])
  const errors = toolchainErrors(compatible, { exact: true })
  assert.ok(errors.some(error => error.includes('expected=24.22.1') && error.includes('actual=24.23.0')))
  assert.ok(errors.some(error => error.includes('expected=10.9.4') && error.includes('actual=11.19.1')))
})

test('rejects versions outside the supported local range', () => {
  for (const node of ['24.22.0', '25.0.0', '24.22.1-rc.1', '24.22', 'garbage']) {
    assert.ok(toolchainErrors({ ...supported, node }).some(error => error.includes('Node.js')))
  }
  for (const npm of ['10.9.3', '12.0.0', '10.9.4-rc.1', '11', 'garbage']) {
    assert.ok(toolchainErrors({ ...supported, npm }).some(error => error.includes('npm')))
  }
})
```

Change `validManifest.engines` to:

```js
engines: { node: '>=24.22.1 <25', npm: '>=10.9.4 <12' },
```

Add matching `engines` to `validLock.packages['']`, then add assertions that `manifestErrors()` rejects a changed manifest range or a lock-root range that differs from the manifest.

- [ ] **Step 2: Run the focused contract test and verify red state**

Run:

```bash
node --test scripts/tests/install-contract.test.mjs
```

Expected: FAIL because `toolchainErrors()` still rejects Node 24.23.0/npm 11.19.1 and `manifestErrors()` still expects exact engine strings.

- [ ] **Step 3: Introduce explicit baseline and supported-range constants**

At the top of `scripts/lib/install-contract.mjs`, replace the ambiguous expected-version constants with:

```js
export const BASELINE_NODE = '24.22.1'
export const BASELINE_NPM = '10.9.4'
export const SUPPORTED_NODE_RANGE = '>=24.22.1 <25'
export const SUPPORTED_NPM_RANGE = '>=10.9.4 <12'
const MAX_NODE_EXCLUSIVE = '25.0.0'
const MAX_NPM_EXCLUSIVE = '12.0.0'
const EXACT_VERSION = /^(\d+)\.(\d+)\.(\d+)$/
```

Keep `EXPECTED_ELECTRON`, `DOCX_DEPENDENCIES`, and `PREBUILT_ONLY_NODE_OPTIONS` unchanged.

- [ ] **Step 4: Add strict release-version parsing and range comparison**

Add a parser that rejects prereleases and malformed versions rather than coercing them:

```js
function versionParts(value) {
  const match = EXACT_VERSION.exec(String(value))
  return match ? match.slice(1).map(Number) : null
}

function compareVersionParts(left, right) {
  for (let index = 0; index < 3; index += 1) {
    const difference = left[index] - right[index]
    if (difference !== 0) return Math.sign(difference)
  }
  return 0
}

function inSupportedRange(actual, minimum, maximumExclusive) {
  const value = versionParts(actual)
  const lower = versionParts(minimum)
  const upper = versionParts(maximumExclusive)
  return !!value && compareVersionParts(value, lower) >= 0 && compareVersionParts(value, upper) < 0
}
```

Keep the existing two-component-tolerant comparison used for Linux glibc separate; glibc `2.34` is not a Node/npm semantic version.

- [ ] **Step 5: Make `toolchainErrors` mode-aware**

Change its signature and version checks to this behavior:

```js
export function toolchainErrors(actual, { exact = false } = {}) {
  const errors = []
  const nodeAccepted = exact
    ? actual.node === BASELINE_NODE
    : inSupportedRange(actual.node, BASELINE_NODE, MAX_NODE_EXCLUSIVE)
  const npmAccepted = exact
    ? actual.npm === BASELINE_NPM
    : inSupportedRange(actual.npm, BASELINE_NPM, MAX_NPM_EXCLUSIVE)

  if (!nodeAccepted) {
    const expected = exact ? BASELINE_NODE : SUPPORTED_NODE_RANGE
    errors.push(`Node.js version mismatch: expected=${expected} actual=${actual.node ?? 'unknown'}`)
  }
  if (!npmAccepted) {
    const expected = exact ? BASELINE_NPM : SUPPORTED_NPM_RANGE
    errors.push(`npm version mismatch: expected=${expected} actual=${actual.npm ?? 'unknown'}`)
  }

  // Preserve the existing platform, architecture, release, and glibc checks.
  return errors
}
```

Do not weaken macOS, Windows, Linux architecture, or glibc validation.

- [ ] **Step 6: Split manifest range metadata from baseline metadata**

Update `manifestErrors()` so that:

```js
manifest.packageManager === `npm@${BASELINE_NPM}`
manifest.engines.node === SUPPORTED_NODE_RANGE
manifest.engines.npm === SUPPORTED_NPM_RANGE
String(nvmrc).trim() === BASELINE_NODE
lock.packages[''].engines.node === SUPPORTED_NODE_RANGE
lock.packages[''].engines.npm === SUPPORTED_NPM_RANGE
```

Use distinct diagnostics for manifest and lock-root mismatches. Do not alter direct dependency exact-version enforcement.

- [ ] **Step 7: Run focused tests and verify green state**

Run:

```bash
node --test scripts/tests/install-contract.test.mjs
```

Expected: all tests pass, including supported/exact mode separation and invalid-version boundaries.

- [ ] **Step 8: Commit the contract semantics when commit authorization exists**

```bash
git add scripts/lib/install-contract.mjs scripts/tests/install-contract.test.mjs
git diff --cached --check
git commit -m 'fix(install): 区分Node 24兼容范围与精确基线'
```

### Task 2: Wire Local and Exact Verification Commands

**Files:**
- Modify: `scripts/verify-toolchain.mjs:1-19`
- Modify: `package.json:7-48`
- Modify: `package-lock.json:42-51`
- Modify: `scripts/tests/repository-install-contract.test.mjs:16-54`

**Interfaces:**
- Consumes: `toolchainErrors(actual, { exact })` from Task 1.
- Produces: `npm run verify:toolchain` for supported local mode.
- Produces: `npm run verify:toolchain:exact` for baseline CI/release mode.

- [ ] **Step 1: Add repository-wiring assertions before changing scripts**

Extend `scripts/tests/repository-install-contract.test.mjs`:

```js
test('repository separates supported and exact toolchain gates', () => {
  const { manifest, lock } = readRepositoryContract()
  assert.equal(manifest.engines.node, '>=24.22.1 <25')
  assert.equal(manifest.engines.npm, '>=10.9.4 <12')
  assert.equal(lock.packages[''].engines.node, manifest.engines.node)
  assert.equal(lock.packages[''].engines.npm, manifest.engines.npm)
  assert.equal(manifest.packageManager, 'npm@10.9.4')
  assert.equal(manifest.scripts['verify:toolchain'], 'node scripts/verify-toolchain.mjs')
  assert.equal(manifest.scripts['verify:toolchain:exact'], 'node scripts/verify-toolchain.mjs --exact')
  assert.match(manifest.scripts.preinstall, /verify-toolchain\.mjs$/)
  assert.doesNotMatch(manifest.scripts.preinstall, /--exact/)
})
```

- [ ] **Step 2: Run repository contract tests and verify red state**

Run:

```bash
node --test scripts/tests/repository-install-contract.test.mjs
```

Expected: FAIL because the range metadata and exact script do not yet exist.

- [ ] **Step 3: Add `--exact` handling to the CLI**

In `scripts/verify-toolchain.mjs`, accept no arguments for supported mode and one `--exact` argument for exact mode:

```js
const args = process.argv.slice(2)
if (args.some(argument => argument !== '--exact') || args.length > 1) {
  console.error('Usage: node scripts/verify-toolchain.mjs [--exact]')
  process.exitCode = 2
} else {
  const exact = args[0] === '--exact'
  const actual = readActualToolchain()
  const errors = toolchainErrors(actual, { exact })
  console.log(JSON.stringify({ ...actual, mode: exact ? 'exact' : 'supported' }))
  if (errors.length) {
    for (const error of errors) console.error(error)
    process.exitCode = 1
  } else {
    console.log(`Toolchain verification passed (${exact ? 'exact' : 'supported'})`)
  }
}
```

Keep the Windows 10 best-effort warning inside the valid-argument path.

- [ ] **Step 4: Update manifest and lock-root ranges without changing dependencies**

Set:

```json
"engines": {
  "node": ">=24.22.1 <25",
  "npm": ">=10.9.4 <12"
}
```

in both `package.json` and `package-lock.json#packages[""]`. Keep:

```json
"packageManager": "npm@10.9.4"
```

and `.nvmrc` unchanged. Add:

```json
"verify:toolchain:exact": "node scripts/verify-toolchain.mjs --exact"
```

Do not change `preinstall`, `predev`, `verify:install`, test, typecheck, preview, or benchmark hooks to exact mode; they intentionally use the supported local gate.

- [ ] **Step 5: Verify lockfile scope**

Run:

```bash
git diff -- package.json package-lock.json
```

Expected: `package.json` changes only engine strings and the new script; `package-lock.json` changes only the two root engine strings. No dependency version, integrity, optional package, or resolved metadata changes.

- [ ] **Step 6: Run local and exact gates on the baseline environment**

Run:

```bash
npm run verify:toolchain
npm run verify:toolchain:exact
npm run verify:manifest
node --test scripts/tests/install-contract.test.mjs scripts/tests/repository-install-contract.test.mjs
```

Expected: all commands pass on Node 24.22.1/npm 10.9.4; outputs identify supported versus exact mode.

- [ ] **Step 7: Commit repository wiring when commit authorization exists**

```bash
git add package.json package-lock.json scripts/verify-toolchain.mjs scripts/tests/repository-install-contract.test.mjs
git diff --cached --check
git commit -m 'fix(install): 接入本地兼容与发布精确校验'
```

### Task 3: Preserve Exact Release Builds and Add Rolling Node 24 CI

**Files:**
- Modify: `.github/workflows/ci.yml:27-48`
- Modify: `.github/workflows/release.yml:41-61`
- Modify: `scripts/tests/ci-workflow.test.mjs:7-35`
- Modify: `scripts/tests/release-workflow.test.mjs:20-30`

**Interfaces:**
- Consumes: `npm run verify:toolchain:exact` from Task 2.
- Produces: exact four-platform build/release evidence and rolling latest-Node-24 compatibility evidence.

- [ ] **Step 1: Tighten workflow tests before editing YAML**

Update `scripts/tests/ci-workflow.test.mjs` to require:

```js
assert.match(workflow, /name: Verify exact toolchain[\s\S]{0,180}npm run verify:toolchain:exact/)
assert.match(workflow, /toolchain-compat:[\s\S]*node-version: '24'/)
assert.match(workflow, /toolchain-compat:[\s\S]*npm run verify:toolchain(?:\s|$)/)
assert.doesNotMatch(
  workflow.match(/toolchain-compat:[\s\S]*?(?=\n  [a-zA-Z_-]+:|$)/)?.[0] ?? '',
  /npm install --global npm@10\.9\.4/,
)
```

Also require the compatibility job to run `npm ci`, `npm run verify:install`, `npm run typecheck`, and `npm test`.

Update `scripts/tests/release-workflow.test.mjs` so its exact-contract command list includes:

```js
'npm run verify:toolchain:exact'
```

- [ ] **Step 2: Run workflow tests and verify red state**

Run:

```bash
node --test scripts/tests/ci-workflow.test.mjs scripts/tests/release-workflow.test.mjs
```

Expected: FAIL because workflows still call the supported-mode command and no compatibility job exists.

- [ ] **Step 3: Switch baseline CI and release verification to exact mode**

In the existing four-platform CI matrix and release matrix, replace:

```yaml
npm run verify:toolchain
```

with:

```yaml
npm run verify:toolchain:exact
```

Keep `actions/setup-node` on `.nvmrc`, the global npm 10.9.4 bootstrap, command ordering, native verification, contract-file diff, builds, and packaging unchanged.

- [ ] **Step 4: Add a rolling Node 24 compatibility job**

Add one non-release job to `.github/workflows/ci.yml`:

```yaml
  toolchain-compat:
    name: Latest Node 24 compatibility
    runs-on: ubuntu-22.04
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: '24'
          check-latest: true
          cache: npm

      - name: Show supported toolchain
        run: |
          node --version
          npm --version
          npm run verify:toolchain

      - name: Install dependencies with bundled npm
        run: npm ci

      - name: Verify native dependencies
        run: npm run verify:install

      - name: Type-check supported toolchain
        run: npm run typecheck

      - name: Test supported toolchain
        run: npm test
```

Do not install npm 10.9.4 in this job. If a future Node 24 release bundles npm 12, the job must fail at the declared npm upper bound and force an explicit policy review.

- [ ] **Step 5: Run workflow tests and verify green state**

Run:

```bash
node --test scripts/tests/ci-workflow.test.mjs scripts/tests/release-workflow.test.mjs
```

Expected: all workflow contract tests pass.

- [ ] **Step 6: Commit CI policy when commit authorization exists**

```bash
git add .github/workflows/ci.yml .github/workflows/release.yml scripts/tests/ci-workflow.test.mjs scripts/tests/release-workflow.test.mjs
git diff --cached --check
git commit -m 'ci: 验证Node 24兼容范围与精确发布基线'
```

### Task 4: Document Existing-Toolchain and Maintainer Paths

**Files:**
- Modify: `README.md:40-56`
- Modify: `README.md` maintainer dependency-upgrade section
- Modify: `AGENTS.md:67-82`
- Modify: `CLAUDE.md:105-112`
- Modify: `scripts/tests/install-docs.test.mjs:17-43`

**Interfaces:**
- Consumes: supported and exact contracts from Tasks 1-3.
- Produces: one unambiguous onboarding path for ordinary developers and one exact-baseline path for maintainers/CI/release.

- [ ] **Step 1: Update documentation assertions first**

Change `scripts/tests/install-docs.test.mjs` so the quick-start test requires all of:

```js
for (const text of [
  'Node.js `>=24.22.1 <25`',
  'npm `>=10.9.4 <12`',
  'Node.js `24.22.1`',
  'npm `10.9.4`',
  'npm run verify:toolchain',
  'npm ci',
]) assert.match(quickStart, new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
```

Keep the rule that ordinary instructions do not use `npm install`. Change the agent-document test to require both supported ranges and the exact baseline wording.

- [ ] **Step 2: Run documentation tests and verify red state**

Run:

```bash
node --test scripts/tests/install-docs.test.mjs
```

Expected: FAIL because current documents describe exact-only local development.

- [ ] **Step 3: Rewrite the README quick start around two contracts**

State explicitly:

```text
Ordinary local development supports Node.js >=24.22.1 <25 and npm >=10.9.4 <12.
The reproducible baseline is Node.js 24.22.1 and npm 10.9.4; .nvmrc, CI,
release builds, and lockfile maintenance use that exact pair.
```

Use this command flow:

```bash
node --version
npm --version
npm run verify:toolchain
npm ci
npm run dev
```

Explain that users with a supported existing Node 24/npm 10 or 11 do not need to replace them. Users outside the range should use a version manager that honors `.nvmrc`; the repository does not silently install or switch system runtimes.

- [ ] **Step 4: Clarify maintainer-only exact-baseline operations**

In the dependency-upgrade section, require `npm run verify:toolchain:exact` before changing dependencies or regenerating `package-lock.json`. Preserve the existing single documented `npm install --save-exact <package>@<explicit-version>` maintainer command and do not introduce ordinary-user `npm install` examples.

- [ ] **Step 5: Align AGENTS and CLAUDE current guidance**

Replace exact-only wording with:

```text
Ordinary development supports Node >=24.22.1 <25 and npm >=10.9.4 <12.
The reproducible baseline for .nvmrc, lockfile maintenance, CI, and release is
Node 24.22.1 with npm 10.9.4.
```

Keep `npm ci` as the only ordinary dependency installation command and retain the prohibition on bypassing runtime checks.

- [ ] **Step 6: Run documentation and architecture tests**

Run:

```bash
node --test scripts/tests/install-docs.test.mjs scripts/tests/document-architecture.test.mjs
git diff --check
```

Expected: documentation tests pass, architecture paths remain valid, and no whitespace errors are introduced.

- [ ] **Step 7: Commit documentation when commit authorization exists**

```bash
git add README.md AGENTS.md CLAUDE.md scripts/tests/install-docs.test.mjs
git diff --cached --check
git commit -m 'docs(install): 区分Node 24兼容范围与复现基线'
```

### Task 5: End-to-End Verification and Delivery Review

**Files:**
- Verify: all files modified in Tasks 1-4
- Do not modify: dependency versions, `.nvmrc`, Electron version, native platform packages, generated bundles, or user data

**Interfaces:**
- Consumes: the completed supported/exact contract and workflow wiring.
- Produces: evidence that baseline installs remain reproducible and the repository advertises only behavior covered by tests.

- [ ] **Step 1: Inspect the complete task diff**

Run:

```bash
git status --short --branch
git diff --stat main...HEAD
git diff main...HEAD
git diff --check main...HEAD
```

Expected: only the contract, CLI, root engine metadata, workflows, current docs, and their tests changed. No dependency version or integrity drift appears.

- [ ] **Step 2: Reinstall from the exact baseline**

Run under Node 24.22.1/npm 10.9.4:

```bash
npm run verify:toolchain:exact
npm ci
npm run verify:install
git diff --exit-code -- package.json package-lock.json .npmrc .nvmrc
```

Expected: exact gate passes; clean installation and native verification pass; contract files do not change.

- [ ] **Step 3: Run the complete repository validation**

Run:

```bash
npm test
npm run typecheck
npm run build:source
```

Expected: all Vitest, script-level, type, icon, renderer, preload, and main-process source builds pass. Record any environment-based skip exactly as reported.

- [ ] **Step 4: Review the rolling compatibility evidence boundary**

Confirm the CI compatibility job:

- resolves the latest Node 24 rather than `.nvmrc`;
- uses that Node release's bundled npm rather than installing 10.9.4;
- runs the supported gate, real `npm ci`, native verification, typecheck, and full tests;
- does not publish installers or alter release artifacts;
- fails rather than silently widening the policy if bundled npm reaches 12.

- [ ] **Step 5: Inspect staged content before any authorized final commit**

```bash
git diff --cached --name-status
git diff --cached --check
git ls-files --unmerged
git diff --cached
git status --short
```

Expected: no unmerged entries, credentials, generated bundles, user data, or unrelated changes.

- [ ] **Step 6: Prepare delivery notes**

Report:

- supported local ranges and exact baseline;
- baseline and rolling CI coverage;
- exact release behavior;
- validation commands and outcomes;
- the fact that Node 22/25/26 and npm 12 remain unsupported;
- any skipped platform-only check;
- no dependency version changes.

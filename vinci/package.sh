#!/usr/bin/env bash
# Package Vinci Code into a self-contained tarball for the prebuilt install flow (curl … | sh → extract
# → `vinci`). The artifact is a PRUNED monorepo: the built dist of the forked packages + the vinci/
# layer + a runtime node_modules (with the @earendil-works → packages/* workspace symlinks preserved, so
# the PATCHED packages resolve). Dev-only tooling and source maps are excluded to keep it lean.
#
# Usage:  bash vinci/package.sh [out-dir]        (default: ./release)
# Set VINCI_UPDATE_SIGNING_KEY + VINCI_UPDATE_SEQUENCE to also produce the signed beta manifest.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${1:-${ROOT}/release}"
VERSION="$(node -e 'const i=require(process.argv[1]); if(typeof i.version!=="string") process.exit(1); process.stdout.write(i.version)' "${ROOT}/vinci/identity.json")"
TGZ="${OUT}/vinci-code-${VERSION}.tgz"
CURRENT_TGZ="${OUT}/vinci-code.tgz"
EXCLUDES="$(mktemp "${TMPDIR:-/tmp}/vinci-package-excludes.XXXXXX")"
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/vinci-package-runtime.XXXXXX")"
trap 'rm -f "${EXCLUDES}"; find "${STAGE}" -mindepth 1 -delete && rmdir "${STAGE}"' EXIT
mkdir -p "${OUT}"

bash "${ROOT}/vinci/scripts/check-no-contracts-at-runtime.sh"

echo "── Building (network-free) ─────────────────────────"
if [ "${VINCI_PACKAGE_REUSE_BUILD:-0}" = "1" ]; then
  for built in packages/{agent,ai,coding-agent,orchestrator,tui}/dist/index.js packages/coding-agent/dist/vinci-mask.js packages/coding-agent/dist/core/vinci-mask-secrets.js vinci/dist/extensions/vinci-header.js; do
    [ -f "${ROOT}/${built}" ] || { echo "Reusable build file \"${built}\" is absent. Run vinci/build.sh before reusing its payload." >&2; exit 1; }
  done
else
  bash "${ROOT}/vinci/build.sh" >/dev/null
fi
node "${ROOT}/vinci/scripts/build-source-identity.mjs" check "${ROOT}" "${ROOT}/vinci/dist/source-identity.json"
echo "  ✓ built"

echo "── Packaging → ${TGZ} ─────────────────────────────"
# A shared development checkout can contain unrelated top-level packages left by local experiments.
# Exclude anything npm identifies as extraneous so the release follows the reviewed dependency graph.
# Reused development dependencies can be absolute symlinks into another checkout. Stage the exact
# locked runtime closure as files and relative workspace links before creating an installed payload.
node "${ROOT}/vinci/scripts/stage-runtime-dependencies.mjs" "${ROOT}" "${STAGE}"
node "${ROOT}/vinci/scripts/package-excludes.mjs" "${ROOT}" --runtime-staged > "${EXCLUDES}"

# Tar straight from the repo root so paths extract as packages/… + vinci/ + node_modules (the launcher
# resolves ROOT from its own location, so this layout runs as-is). Package only Vinci runtime assets;
# tests, docs, infrastructure state, and release tooling must never enter the public archive.
COPYFILE_DISABLE=1 tar -czf "${TGZ}" -C "${ROOT}" \
  --exclude-from="${EXCLUDES}" \
  --exclude='node_modules/typescript' \
  --exclude='node_modules/@typescript' \
  --exclude='node_modules/@biomejs' \
  --exclude='node_modules/@getsimpledirect' \
  --exclude='node_modules/@types' \
  --exclude='node_modules/esbuild' \
  --exclude='node_modules/@esbuild' \
  --exclude='node_modules/ssh2/test' \
  --exclude='node_modules/.cache' \
  --exclude='node_modules/.bin' \
  --exclude='*.map' \
  --exclude='*.ts.map' \
  --exclude='*/graphify-out' \
  --exclude='vinci/worker/README.md' \
  packages/agent/dist packages/agent/package.json \
  packages/ai/dist packages/ai/package.json \
  packages/coding-agent/dist packages/coding-agent/package.json \
  packages/orchestrator/dist packages/orchestrator/package.json \
  packages/tui/dist packages/tui/package.json \
  vinci/bin vinci/extensions vinci/dist vinci/themes vinci/assets vinci/updater vinci/worker \
  vinci/scripts/report-wrong.mjs vinci/scripts/runtime.mjs vinci/scripts/runtime.d.mts vinci/identity.json vinci/NOTICE \
  package.json LICENSE \
  -C "${STAGE}" node_modules packages

node "${ROOT}/vinci/scripts/build-source-identity.mjs" check "${ROOT}" "${ROOT}/vinci/dist/source-identity.json"
PACKAGE_FILES="$(tar -tvzf "${TGZ}" | awk 'substr($0, 1, 1) != "d" { count++ } END { print count + 0 }')"
if [ "${PACKAGE_FILES}" -gt 10000 ]; then
  echo "Vinci artifact has ${PACKAGE_FILES} file or link entries, exceeding the 10,000-entry churn ceiling. Report this estimate before unpacking the payload." >&2
  exit 1
fi
echo "  packaged ${PACKAGE_FILES} file and link entries (directories excluded)"
# Release staged dependency files before the artifact guard extracts the payload, keeping live
# generated file counts within one bounded tree instead of retaining both copies simultaneously.
find "${STAGE}" -mindepth 1 -delete
bash "${ROOT}/vinci/scripts/check-no-contracts-at-runtime.sh" "${TGZ}"

cp "${TGZ}" "${CURRENT_TGZ}"
# Record the checksum against the BASENAME so `shasum -c` works from the release dir on any machine
# (an absolute build path is unverifiable elsewhere and leaks the builder's filesystem layout).
( cd "${OUT}" && shasum -a 256 "vinci-code-${VERSION}.tgz" > "vinci-code-${VERSION}.tgz.sha256" )

# Ship the installer next to the tarball.
cp "${ROOT}/vinci/install.sh" "${OUT}/install.sh"

if [ -n "${VINCI_UPDATE_SIGNING_KEY:-}" ]; then
  [ -n "${VINCI_UPDATE_SEQUENCE:-}" ] || {
    echo "VINCI_UPDATE_SEQUENCE is required when signing an update manifest" >&2
    exit 1
  }
  node "${ROOT}/vinci/scripts/create-update-manifest.mjs" \
    --artifact "${TGZ}" \
    --artifact-url "${VINCI_UPDATE_ARTIFACT_URL:-https://vinci-assets.s3.ca-central-1.amazonaws.com/vinci-code/vinci-code-${VERSION}.tgz}" \
    --version "${VERSION}" \
    --minimum-version "${VINCI_UPDATE_MINIMUM_VERSION:-${VERSION}}" \
    --sequence "${VINCI_UPDATE_SEQUENCE}" \
    --channel "${VINCI_UPDATE_CHANNEL:-beta}" \
    --mandatory "${VINCI_UPDATE_MANDATORY:-false}" \
    --private-key "${VINCI_UPDATE_SIGNING_KEY}" \
    --public-key "${ROOT}/vinci/updater/public-key.pem" \
    --output "${OUT}/manifest-${VINCI_UPDATE_CHANNEL:-beta}.json"
elif [ "${VINCI_PACKAGE_REQUIRE_SIGNING:-0}" = "1" ]; then
  echo "VINCI_UPDATE_SIGNING_KEY is required for a publishable Vinci package" >&2
  exit 1
else
  echo "  ! unsigned development package (set VINCI_UPDATE_SIGNING_KEY for release)"
fi

echo "  ✓ ${TGZ}  ($(du -h "${TGZ}" | cut -f1))"
echo "  ✓ ${CURRENT_TGZ}  (compatibility copy)"
echo "  ✓ ${TGZ}.sha256"
echo "  ✓ ${OUT}/install.sh"
echo
echo "Next: publish the immutable archive, signed manifest, and installer; then run:"
echo "  curl -fsSL https://vinci.getsimpledirect.com/install | sh"

#!/usr/bin/env bash
# Builds a self-contained, relocatable Kerberos native addon bundle for Sequel's Impala driver.
#
# macOS: builds MIT krb5 from source (or packages an existing --krb5-prefix such as /opt/homebrew/opt/krb5),
# compiles mongodb's kerberos@2.2.2 N-API addon against it for the host arch only, rewrites all Mach-O
# install names to @loader_path, ad-hoc codesigns every binary, and verifies zero external non-system links.
#
# Linux: compiles kerberos@2.2.2 with KERBEROS_USE_RTLD=1 so it dlopens the system MIT libgssapi_krb5.so.2.
#
# Usage:
#   scripts/build-krb5-bundle.sh [--krb5-prefix <dir>] [--out-dir <dir>] [--install]

set -euo pipefail

KRB5_VERSION="1.22.4"
KRB5_URL="https://kerberos.org/dist/krb5/1.22/krb5-${KRB5_VERSION}.tar.gz"
KRB5_SHA256="f5e132ab96875c4baeadaa14073ee90c10af30da69c1be931a19410fd47cd06d"
KERBEROS_PKG_VERSION="2.2.2"
BUNDLE_VERSION="krb5-1.22-kerberos-${KERBEROS_PKG_VERSION}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

KRB5_PREFIX=""
OUT_DIR="${REPO_ROOT}/dist/krb5-bundles"
INSTALL_LOCAL="0"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --krb5-prefix)
      KRB5_PREFIX="$2"
      shift 2
      ;;
    --out-dir)
      OUT_DIR="$2"
      shift 2
      ;;
    --install)
      INSTALL_LOCAL="1"
      shift
      ;;
    -h|--help)
      sed -n '2,12p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

OS="$(uname -s)"
ARCH_RAW="$(uname -m)"
case "$OS" in
  Darwin) PLATFORM="darwin" ;;
  Linux)  PLATFORM="linux" ;;
  *)
    echo "Unsupported OS: $OS" >&2
    exit 1
    ;;
esac

case "$ARCH_RAW" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64)  ARCH="x64" ;;
  *)
    echo "Unsupported architecture: $ARCH_RAW" >&2
    exit 1
    ;;
esac

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/sequel-krb5-build.XXXXXX")"
trap 'rm -rf "${WORK_DIR}"' EXIT

STAGE_DIR="${WORK_DIR}/stage"
mkdir -p "${STAGE_DIR}" "${OUT_DIR}"

sha256_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    sha256sum "$1" | awk '{print $1}'
  fi
}

build_mit_krb5_macos() {
  local src_tar="${WORK_DIR}/krb5-${KRB5_VERSION}.tar.gz"
  local build_prefix="${WORK_DIR}/krb5-prefix"
  echo "==> Downloading MIT krb5 ${KRB5_VERSION}..."
  curl -fsSL --retry 3 -o "${src_tar}" "${KRB5_URL}"
  local actual_sha
  actual_sha="$(sha256_file "${src_tar}")"
  if [[ "${actual_sha}" != "${KRB5_SHA256}" ]]; then
    echo "SHA-256 mismatch for krb5-${KRB5_VERSION}.tar.gz: expected ${KRB5_SHA256}, got ${actual_sha}" >&2
    exit 1
  fi

  tar -xzf "${src_tar}" -C "${WORK_DIR}"
  local src_dir="${WORK_DIR}/krb5-${KRB5_VERSION}/src"
  local jobs
  jobs="$(sysctl -n hw.ncpu 2>/dev/null || echo 4)"

  echo "==> Configuring and building MIT krb5 ${KRB5_VERSION} (${ARCH})..."
  (
    cd "${src_dir}"
    ./configure \
      --prefix="${build_prefix}" \
      --sysconfdir=/etc \
      --localstatedir=/var \
      --disable-nls \
      --disable-pkinit \
      --without-system-verto \
      --without-libedit \
      --without-readline \
      --without-keyutils
    make -j"${jobs}"
    make install
  )
  cp "${WORK_DIR}/krb5-${KRB5_VERSION}/NOTICE" "${STAGE_DIR}/NOTICE"
  KRB5_PREFIX="${build_prefix}"
}

if [[ "${PLATFORM}" == "darwin" ]]; then
  if [[ -n "${KRB5_PREFIX}" ]]; then
    echo "==> Using existing MIT krb5 prefix: ${KRB5_PREFIX}"
    if [[ -x "${KRB5_PREFIX}/bin/krb5-config" ]]; then
      DETECTED_KRB5_VER="$("${KRB5_PREFIX}/bin/krb5-config" --version 2>/dev/null | awk '{print $NF}' || true)"
      if [[ -n "${DETECTED_KRB5_VER}" ]]; then
        KRB5_VERSION="${DETECTED_KRB5_VER}"
      fi
    fi
    for candidate in \
      "${KRB5_PREFIX}/NOTICE" \
      "$(cd "${KRB5_PREFIX}" && pwd -P)/NOTICE" \
      "${KRB5_PREFIX}/share/doc/krb5/NOTICE"; do
      if [[ -f "${candidate}" ]]; then
        cp "${candidate}" "${STAGE_DIR}/NOTICE"
        break
      fi
    done
    if [[ ! -f "${STAGE_DIR}/NOTICE" ]]; then
      echo "Could not find MIT krb5 NOTICE file under ${KRB5_PREFIX}" >&2
      exit 1
    fi
  else
    build_mit_krb5_macos
  fi
fi

echo "==> Installing kerberos@${KERBEROS_PKG_VERSION} sources (without scripts)..."
ADDON_WORK="${WORK_DIR}/addon"
mkdir -p "${ADDON_WORK}"
cat > "${ADDON_WORK}/package.json" <<EOF
{
  "name": "sequel-krb5-addon-build",
  "private": true,
  "dependencies": {
    "kerberos": "${KERBEROS_PKG_VERSION}"
  }
}
EOF
(cd "${ADDON_WORK}" && bun install --ignore-scripts >/dev/null)

KERBEROS_DIR="${ADDON_WORK}/node_modules/kerberos"
cp "${KERBEROS_DIR}/LICENSE" "${STAGE_DIR}/LICENSE-kerberos"

echo "==> Compiling kerberos.node (${PLATFORM}-${ARCH})..."
if [[ "${PLATFORM}" == "darwin" ]]; then
  (
    cd "${KERBEROS_DIR}"
    # binding.gyp hardcodes a universal arm64+x86_64 build on arm64 hosts; restrict to the host arch
    # so kerberos.node links cleanly against our single-arch MIT krb5 dylibs.
    bun -e '
      const fs = require("node:fs");
      const gyp = fs.readFileSync("binding.gyp", "utf8").replace(/\x27ARCH\x27:\s*\x27<\(host_arch\)\x27/, "\x27ARCH%\x27: \x27<(host_arch)\x27");
      fs.writeFileSync("binding.gyp", gyp);
    '
    CPPFLAGS="-I${KRB5_PREFIX}/include" \
    CXXFLAGS="-I${KRB5_PREFIX}/include" \
    LDFLAGS="-L${KRB5_PREFIX}/lib" \
    npx -y node-gyp@10 rebuild -- -DARCH=single
  )
else
  (
    cd "${KERBEROS_DIR}"
    npx -y node-gyp@10 rebuild -- -Dkerberos_use_rtld=true
  )
fi

cp "${KERBEROS_DIR}/build/Release/kerberos.node" "${STAGE_DIR}/kerberos.node"

if [[ "${PLATFORM}" == "darwin" ]]; then
  echo "==> Packaging MIT krb5 dylibs and rewriting install names to @loader_path..."
  DYLIBS=(
    "libgssapi_krb5.2.2.dylib"
    "libkrb5.3.3.dylib"
    "libk5crypto.3.1.dylib"
    "libkrb5support.1.1.dylib"
    "libcom_err.3.0.dylib"
  )

  for lib in "${DYLIBS[@]}"; do
    src="${KRB5_PREFIX}/lib/${lib}"
    if [[ ! -f "${src}" ]]; then
      echo "Expected MIT krb5 library not found: ${src}" >&2
      exit 1
    fi
    cp -L "${src}" "${STAGE_DIR}/${lib}"
    chmod 755 "${STAGE_DIR}/${lib}"
  done
  chmod 755 "${STAGE_DIR}/kerberos.node"

  rewrite_macho() {
    local target="$1"
    local base
    base="$(basename "${target}")"
    if [[ "${base}" == *.dylib ]]; then
      install_name_tool -id "@loader_path/${base}" "${target}"
    fi
    while IFS= read -r dep; do
      [[ -z "${dep}" ]] && continue
      local dep_base
      dep_base="$(basename "${dep}")"
      for bundled in "${DYLIBS[@]}"; do
        if [[ "${dep_base}" == "${bundled}" || "${dep_base}" == "${bundled%.*.dylib}.dylib" || "${dep_base}" == "${bundled%.*.*.dylib}.dylib" ]]; then
          install_name_tool -change "${dep}" "@loader_path/${bundled}" "${target}"
          break
        fi
      done
    done < <(otool -L "${target}" | tail -n +2 | awk '{print $1}')

    # Strip any absolute build-time rpaths (such as Homebrew or temp directories).
    while IFS= read -r rpath; do
      [[ -z "${rpath}" ]] && continue
      install_name_tool -delete_rpath "${rpath}" "${target}" 2>/dev/null || true
    done < <(otool -l "${target}" | awk '/cmd LC_RPATH/{flag=1;next} flag && /path /{print $2; flag=0}')
  }

  for lib in "${DYLIBS[@]}"; do
    rewrite_macho "${STAGE_DIR}/${lib}"
  done
  rewrite_macho "${STAGE_DIR}/kerberos.node"

  echo "==> Ad-hoc signing Mach-O binaries..."
  for lib in "${DYLIBS[@]}"; do
    codesign --force --sign - "${STAGE_DIR}/${lib}" >/dev/null
  done
  codesign --force --sign - "${STAGE_DIR}/kerberos.node" >/dev/null

  echo "==> Verifying self-contained linkage (no Homebrew or temp paths)..."
  for bin in "${STAGE_DIR}/kerberos.node" "${STAGE_DIR}"/*.dylib; do
    bad="$(otool -L "${bin}" | tail -n +2 | grep -v ':$' | awk '{print $1}' | grep -vE '^(@loader_path/|/usr/lib/|/System/Library/Frameworks/)' || true)"
    if [[ -n "${bad}" ]]; then
      echo "Non-relocatable linkage remains in $(basename "${bin}"):" >&2
      echo "${bad}" >&2
      exit 1
    fi
  done
fi

cat > "${STAGE_DIR}/manifest.json" <<EOF
{
  "bundleVersion": "${BUNDLE_VERSION}",
  "krb5Version": "${KRB5_VERSION}",
  "kerberosAddonVersion": "${KERBEROS_PKG_VERSION}",
  "platform": "${PLATFORM}",
  "arch": "${ARCH}"
}
EOF

echo "==> Smoke-loading kerberos.node in a clean Bun process..."
env -u DYLD_LIBRARY_PATH -u DYLD_FALLBACK_LIBRARY_PATH bun -e '
  const mod = require(process.argv[1]);
  if (typeof mod.initializeClient !== "function") {
    throw new Error("kerberos.node missing initializeClient");
  }
  console.log("Loaded kerberos.node ok:", Object.keys(mod).join(", "));
' "${STAGE_DIR}/kerberos.node"

ARCHIVE_NAME="sequel-${BUNDLE_VERSION}-${PLATFORM}-${ARCH}.tar.gz"
ARCHIVE_PATH="${OUT_DIR}/${ARCHIVE_NAME}"
(cd "${STAGE_DIR}" && COPYFILE_DISABLE=1 tar -czf "${ARCHIVE_PATH}" .)

SHA="$(sha256_file "${ARCHIVE_PATH}")"
printf '%s  %s\n' "${SHA}" "${ARCHIVE_NAME}" > "${ARCHIVE_PATH}.sha256"

echo "==> Built ${ARCHIVE_PATH}"
echo "    SHA-256: ${SHA}"

if [[ "${INSTALL_LOCAL}" == "1" ]]; then
  CACHE_ROOT="${SEQUEL_KRB5_CACHE_DIR:-${HOME}/.mirador/sequel/krb5}"
  TARGET_DIR="${CACHE_ROOT}/${BUNDLE_VERSION}-${PLATFORM}-${ARCH}"
  rm -rf "${TARGET_DIR}"
  mkdir -p "${TARGET_DIR}"
  tar -xzf "${ARCHIVE_PATH}" -C "${TARGET_DIR}"
  echo "==> Installed into ${TARGET_DIR}"
fi

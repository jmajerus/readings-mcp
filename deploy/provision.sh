#!/bin/bash
# One-time setup of the readings-mcp LXC. Runs as root (tools/deploy.mjs --provision).
# Idempotent: rerunning it changes nothing that is already in place.
set -euo pipefail

export DEBIAN_FRONTEND=noninteractive
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  apt-get update -q
  apt-get install -y -q ca-certificates curl gnupg
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
  apt-get update -q
  apt-get install -y -q nodejs
fi

# better-sqlite3 compiles native bindings; pandoc >= 3.1 extracts DOCX & EPUB (--sandbox); ocrmypdf OCRs image-only PDFs; wamerican provides /usr/share/dict/words for OCR quality checks.
apt-get update -q
apt-get install -y -q curl build-essential python3 pandoc ocrmypdf tesseract-ocr-eng wamerican

# Ensure pandoc >= 3.1 (Debian 12 ships 2.17; Ubuntu 24.04 ships 3.1.3).
pandoc_ok() {
  command -v pandoc >/dev/null || return 1
  local v
  v=$(pandoc --version | head -n1 | awk '{print $2}')
  dpkg --compare-versions "$v" ge 3.1
}
if ! pandoc_ok; then
  arch=$(dpkg --print-architecture)
  url="https://github.com/jgm/pandoc/releases/download/3.6.4/pandoc-3.6.4-1-${arch}.deb"
  tmp=$(mktemp --suffix=.deb)
  curl -fsSL "$url" -o "$tmp"
  dpkg -i "$tmp"
  rm -f "$tmp"
fi

id readings >/dev/null 2>&1 || useradd --system --home-dir /var/lib/readings-mcp --shell /usr/sbin/nologin readings
install -d -o readings -g readings -m 0750 /var/lib/readings-mcp /var/lib/readings-mcp/files /var/lib/readings-mcp/backups
install -d -m 0755 /opt/readings-mcp /opt/readings-mcp/releases /etc/readings-mcp
if [ ! -f /etc/readings-mcp/env ]; then
  install -m 0640 -g readings /dev/null /etc/readings-mcp/env
  cat > /etc/readings-mcp/env <<'ENV'
READINGS_DB=/var/lib/readings-mcp/index.db
READINGS_DATA_DB=/var/lib/readings-mcp/data.db
READINGS_FILES=/var/lib/readings-mcp/files
READINGS_HOST=0.0.0.0
READINGS_PORT=8000
READINGS_REFRESH_SECONDS=600
READINGS_ZOTERO_API=http://holdings-mcp.localdomain:8000/zotero
READINGS_ZOTERO_LIBRARY=users/827407
READINGS_HOLDINGS_URL=http://holdings-mcp.localdomain:8000
READINGS_QUOTE_MCP_URL=http://quote-mcp.localdomain:8000
READINGS_ZOTERO_MCP_URL=http://zotero-mcp.localdomain:8000/mcp
READINGS_UPLOAD_DIR=off
READINGS_STAGING_COLLECTION='Readings MCP/Staging'
READINGS_PANDOC_PATH=pandoc
ENV
fi

echo "node=$(node --version)"
echo "pandoc=$(pandoc --version | head -n1)"
echo "ocrmypdf=$(ocrmypdf --version 2>/dev/null | head -n1 || echo none)"
echo "provisioned=$(hostname)"

#!/usr/bin/env bash
set -euo pipefail
SOURCE_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ST_DIR="${1:-$HOME/SillyTavern}"
ST_DIR="${ST_DIR/#\~/$HOME}"
if [[ ! -f "$ST_DIR/config.yaml" || ! -d "$ST_DIR/public/scripts/extensions" ]]; then
  printf '실리태번 폴더를 찾을 수 없습니다: %s\n' "$ST_DIR" >&2
  printf '사용법: bash install.sh "$HOME/SillyTavern"\n' >&2
  exit 1
fi
PLUGIN_SOURCE="$SOURCE_DIR/plugins/cardcaptor-silly-inbox"
for file in index.mjs mobile.mjs card-format.mjs lore-backup.mjs; do
  if [[ ! -f "$PLUGIN_SOURCE/$file" ]]; then
    printf '필요한 플러그인 파일이 없습니다: %s\n저장소 전체를 내려받은 뒤 다시 실행하세요.\n' "$file" >&2
    exit 1
  fi
done
PLUGIN_DIR="$ST_DIR/plugins/cardcaptor-silly-inbox"
mkdir -p "$PLUGIN_DIR"
cp "$PLUGIN_SOURCE/index.mjs" "$PLUGIN_SOURCE/mobile.mjs" "$PLUGIN_SOURCE/card-format.mjs" "$PLUGIN_SOURCE/lore-backup.mjs" "$PLUGIN_DIR/"
printf '\n서버 플러그인 설치가 완료되었습니다: %s\n' "$PLUGIN_DIR"
printf 'config.yaml의 enableServerPlugins: true를 확인하고 SillyTavern을 재시작해 주세요.\n'
printf '화면 확장은 SillyTavern의 확장 설치 메뉴에서 별도로 설치하세요.\n'

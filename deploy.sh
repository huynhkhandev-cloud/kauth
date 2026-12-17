#!/usr/bin/env bash
# ==============================================================================
# K-SSO A-to-Z Production VM Deployment Tool
# ------------------------------------------------------------------------------
# Supports:
#   ./deploy.sh setup-ssh          Setup passwordless Ed25519 SSH key on VM
#   ./deploy.sh all [flags]        Full deploy: test -> build -> backup -> swap -> health -> auto-rollback
#   ./deploy.sh web [flags]        Frontend-only zero-downtime hotfix deploy (app/dist)
#   ./deploy.sh api [flags]        Backend-only deploy (api/dist + optional deps/migrate + restart)
#   ./deploy.sh status             Check VM services, resources, DB migrations & live health
#   ./deploy.sh logs [target] [n]  Stream live journalctl logs (api | mail | all)
#   ./deploy.sh migrate            Inspect db:status and apply MongoDB migrations safely
#   ./deploy.sh rollback [id]      Roll back instantly to a previous release backup
#   ./deploy.sh ssh                Open interactive SSH session on VM in project directory
#
# Config: copy .deploy.env.example -> .deploy.env (gitignored). Never commit secrets!
# ==============================================================================
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${DEPLOY_ENV_FILE:-$ROOT_DIR/.deploy.env}"

# Load local config if present (explicit environment variables still take precedence)
load_deploy_env() {
  if [ -f "$ENV_FILE" ]; then
    while IFS= read -r raw_line || [ -n "$raw_line" ]; do
      local line="${raw_line#"${raw_line%%[![:space:]]*}"}"
      [ -z "$line" ] && continue
      [[ "$line" == \#* ]] && continue
      if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
        local key="${BASH_REMATCH[1]}"
        local val="${BASH_REMATCH[2]}"
        # Strip inline comment when unquoted and trim outer matching quotes
        val="${val%"${val##*[![:space:]]}"}"
        if [[ "$val" =~ ^\"(.*)\"$ ]]; then
          val="${BASH_REMATCH[1]}"
        elif [[ "$val" =~ ^\'(.*)\'$ ]]; then
          val="${BASH_REMATCH[1]}"
        fi
        if [ -z "${!key+x}" ]; then
          export "$key=$val"
        fi
      fi
    done < "$ENV_FILE"
  fi
}

load_deploy_env

# Defaults (override via .deploy.env or env vars)
DEPLOY_HOST="${DEPLOY_HOST:-221.121.5.96}"
DEPLOY_PORT="${DEPLOY_PORT:-22}"
DEPLOY_USER="${DEPLOY_USER:-root}"
DEPLOY_APP_USER="${DEPLOY_APP_USER:-ksso}"
DEPLOY_REMOTE_DIR="${DEPLOY_REMOTE_DIR:-/opt/apps/k-sso}"
DEPLOY_PUBLIC_URL="${DEPLOY_PUBLIC_URL:-https://auth.kwork.io.vn}"
DEPLOY_SERVICES="${DEPLOY_SERVICES:-ksso-api.service ksso-mail-worker.service}"
DEPLOY_KEEP_RELEASES="${DEPLOY_KEEP_RELEASES:-5}"
DEPLOY_HEALTH_TIMEOUT="${DEPLOY_HEALTH_TIMEOUT:-45}"
DEPLOY_SSH_KEY="${DEPLOY_SSH_KEY:-$HOME/.ssh/ksso_deploy_ed25519}"
DEPLOY_SSH_KEY="${DEPLOY_SSH_KEY/#\~/$HOME}"

# Flags
DRY_RUN=0
SKIP_TESTS=0
SKIP_LINT=0
FORCE_INSTALL_DEPS=0
RUN_MIGRATE=0
AUTO_YES=0

# Colors (all log helpers write to stderr so command substitutions capture clean stdout)
if [ -t 2 ]; then
  C_RESET=$'\033[0m'
  C_BOLD=$'\033[1m'
  C_BLUE=$'\033[34m'
  C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'
  C_RED=$'\033[31m'
  C_CYAN=$'\033[36m'
else
  C_RESET='' C_BOLD='' C_BLUE='' C_GREEN='' C_YELLOW='' C_RED='' C_CYAN=''
fi

info()  { printf '%s[INFO]%s %s\n' "$C_BLUE" "$C_RESET" "$*" >&2; }
step()  { printf '\n%s==> %s%s\n' "${C_BOLD}${C_CYAN}" "$*" "$C_RESET" >&2; }
ok()    { printf '%s[OK]%s   %s\n' "$C_GREEN" "$C_RESET" "$*" >&2; }
warn()  { printf '%s[WARN]%s %s\n' "$C_YELLOW" "$C_RESET" "$*" >&2; }
err()   { printf '%s[ERR]%s  %s\n' "$C_RED" "$C_RESET" "$*" >&2; }
die()   { err "$*"; exit 1; }

WORK_TMP=""
cleanup() {
  if [ -n "$WORK_TMP" ] && [ -d "$WORK_TMP" ]; then
    rm -rf "$WORK_TMP"
  fi
}
trap cleanup EXIT

usage() {
  cat <<EOF
${C_BOLD}K-SSO Production VM Deploy Tool${C_RESET}

${C_BOLD}CÁCH DÙNG:${C_RESET}
  ./deploy.sh <lệnh> [tùy chọn]

${C_BOLD}CÁC LỆNH CHÍNH:${C_RESET}
  setup-ssh            Tạo SSH key Ed25519 và cài lên VM (chỉ cần chạy 1 lần, không cần nhập mật khẩu nữa)
  all                  Deploy trọn bộ Backend (API) + Frontend (Web) từ A-Z (mặc định)
  web | app | frontend Deploy nhanh riêng Frontend (zero-downtime, không đụng API)
  api | backend        Deploy riêng Backend (API + Worker + tùy chọn cài deps & migrate)
  status               Xem trạng thái dịch vụ, RAM/Disk, DB migration, health và danh sách bản backup
  logs [api|mail|all] [số_dòng]
                       Xem log trực tiếp từ systemd trên VM (mặc định: api, 80 dòng)
  migrate              Kiểm tra db:status và chạy db:migrate an toàn trên VM
  rollback [id|latest] Khôi phục tức thì về bản backup trước đó trên VM
  ssh                  Mở phiên SSH trực tiếp vào thư mục ứng dụng trên VM

${C_BOLD}TÙY CHỌN (FLAGS):${C_RESET}
  --dry-run            Chạy thử quy trình kiểm tra & in kế hoạch, KHÔNG tải lên hay sửa VM
  --skip-tests         Bỏ qua chạy Vitest unit test trước khi deploy API
  --skip-lint          Bỏ qua chạy oxlint trước khi build
  --install-deps       Ép chạy \`npm ci --omit=dev\` trên VM (mặc định tự phát hiện khi lockfile đổi)
  --migrate            Tự động chạy \`db:migrate\` sau khi swap api/dist và trước khi restart service
  -y, --yes            Bỏ qua bước hỏi xác nhận (dùng cho automation/CI)
  -h, --help           Hiển thị hướng dẫn này

${C_BOLD}VÍ DỤ NHANH:${C_RESET}
  ./deploy.sh setup-ssh
  ./deploy.sh web                      # Hotfix UI cực nhanh, không restart API
  ./deploy.sh all --migrate            # Deploy cả API + Web kèm chạy DB migration
  ./deploy.sh all --dry-run            # Xem trước toàn bộ kế hoạch deploy
  ./deploy.sh status                   # Kiểm tra sức khỏe production
  ./deploy.sh rollback latest          # Hoàn tác về bản ngay trước đó

${C_BOLD}CẤU HÌNH HIỆN TẠI:${C_RESET}
  VM Target:    ${DEPLOY_USER}@${DEPLOY_HOST}:${DEPLOY_PORT}
  Remote Dir:   ${DEPLOY_REMOTE_DIR}
  Public URL:   ${DEPLOY_PUBLIC_URL}
  SSH Key:      ${DEPLOY_SSH_KEY}
  Config File:  ${ENV_FILE}
EOF
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "Thiếu công cụ '$1'. Vui lòng cài đặt trước khi tiếp tục."
}

confirm_action() {
  local prompt="$1"
  if [ "$AUTO_YES" -eq 1 ] || [ "$DRY_RUN" -eq 1 ]; then
    return 0
  fi
  printf '%s%s [y/N]: %s' "$C_YELLOW" "$prompt" "$C_RESET"
  local reply=""
  read -r reply
  case "$reply" in
    y|Y|yes|YES) return 0 ;;
    *) die "Đã hủy thao tác theo yêu cầu." ;;
  esac
}

# Resolve authentication mode:
#   1) SSH key (preferred, zero password)
#   2) Interactive hidden password via sshpass or expect fallback
AUTH_MODE=""
RESOLVED_SSH_PASS=""

ssh_base_opts() {
  local opts=(
    -o StrictHostKeyChecking=accept-new
    -o ServerAliveInterval=15
    -o ServerAliveCountMax=3
    -o ConnectTimeout=15
  )
  printf '%s\n' "${opts[@]}"
}

detect_auth_mode() {
  if [ -n "$AUTH_MODE" ]; then
    return 0
  fi
  local key_opts=()
  if [ -f "$DEPLOY_SSH_KEY" ]; then
    key_opts=(-i "$DEPLOY_SSH_KEY" -o IdentitiesOnly=yes)
  fi
  if ssh -p "$DEPLOY_PORT" ${key_opts[@]+"${key_opts[@]}"} -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=8 \
      "${DEPLOY_USER}@${DEPLOY_HOST}" "true" >/dev/null 2>&1; then
    AUTH_MODE="key"
    ok "Xác thực SSH bằng khóa thành công (${DEPLOY_SSH_KEY})."
    return 0
  fi

  if [ -n "${DEPLOY_SSH_PASSWORD:-}" ]; then
    RESOLVED_SSH_PASS="$DEPLOY_SSH_PASSWORD"
  else
    warn "Chưa kết nối được bằng SSH key (gợi ý: chạy './deploy.sh setup-ssh' 1 lần để không cần mật khẩu)."
    printf 'Nhập mật khẩu SSH cho %s@%s: ' "$DEPLOY_USER" "$DEPLOY_HOST" >&2
    read -r -s RESOLVED_SSH_PASS
    printf '\n' >&2
    [ -n "$RESOLVED_SSH_PASS" ] || die "Mật khẩu SSH không được để trống."
  fi

  if command -v sshpass >/dev/null 2>&1; then
    AUTH_MODE="sshpass"
  elif command -v expect >/dev/null 2>&1; then
    AUTH_MODE="expect"
  else
    die "Cần cài 'sshpass' hoặc 'expect' để dùng mật khẩu, hoặc chạy './deploy.sh setup-ssh' để dùng SSH key."
  fi
}

run_ssh() {
  local remote_cmd="$1"
  detect_auth_mode
  local key_opts=()
  if [ -f "$DEPLOY_SSH_KEY" ]; then
    key_opts=(-i "$DEPLOY_SSH_KEY" -o IdentitiesOnly=yes)
  fi

  if [ "$AUTH_MODE" = "key" ]; then
    ssh -p "$DEPLOY_PORT" ${key_opts[@]+"${key_opts[@]}"} -o BatchMode=yes -o StrictHostKeyChecking=accept-new \
      -o ServerAliveInterval=15 "${DEPLOY_USER}@${DEPLOY_HOST}" "$remote_cmd"
  elif [ "$AUTH_MODE" = "sshpass" ]; then
    SSHPASS="$RESOLVED_SSH_PASS" sshpass -e ssh -p "$DEPLOY_PORT" -o StrictHostKeyChecking=accept-new \
      -o PubkeyAuthentication=no -o ServerAliveInterval=15 "${DEPLOY_USER}@${DEPLOY_HOST}" "$remote_cmd"
  else
    # Pass remote script over stdin to bash -s so Tcl never mangles quotes/braces!
    printf '%s\n' "$remote_cmd" | SSH_PASS="$RESOLVED_SSH_PASS" \
      DEPLOY_PORT="$DEPLOY_PORT" DEPLOY_TARGET="${DEPLOY_USER}@${DEPLOY_HOST}" \
      expect -c '
        log_user 1
        set timeout 300
        set script [read stdin]
        spawn ssh -p $env(DEPLOY_PORT) -o StrictHostKeyChecking=accept-new -o PubkeyAuthentication=no -o ServerAliveInterval=15 $env(DEPLOY_TARGET) "bash -s"
        expect {
          -re "(?i)(yes/no)" { send "yes\r"; exp_continue }
          -re "(?i)password:" { send "$env(SSH_PASS)\r" }
        }
        send -- $script
        send "\004"
        expect eof
        catch wait result
        exit [lindex $result 3]
      '
  fi
}

run_ssh_script_file() {
  local script_file="$1"
  detect_auth_mode
  local key_opts=()
  if [ -f "$DEPLOY_SSH_KEY" ]; then
    key_opts=(-i "$DEPLOY_SSH_KEY" -o IdentitiesOnly=yes)
  fi

  if [ "$AUTH_MODE" = "key" ]; then
    ssh -p "$DEPLOY_PORT" ${key_opts[@]+"${key_opts[@]}"} -o BatchMode=yes -o StrictHostKeyChecking=accept-new \
      -o ServerAliveInterval=15 "${DEPLOY_USER}@${DEPLOY_HOST}" "bash -s" < "$script_file"
  elif [ "$AUTH_MODE" = "sshpass" ]; then
    SSHPASS="$RESOLVED_SSH_PASS" sshpass -e ssh -p "$DEPLOY_PORT" -o StrictHostKeyChecking=accept-new \
      -o PubkeyAuthentication=no -o ServerAliveInterval=15 "${DEPLOY_USER}@${DEPLOY_HOST}" "bash -s" < "$script_file"
  else
    # Upload script to /tmp and execute cleanly via expect without stdin EOF race
    local remote_script="/tmp/ksso-deploy-run-$$.sh"
    run_scp "$script_file" "$remote_script"
    SSH_PASS="$RESOLVED_SSH_PASS" DEPLOY_PORT="$DEPLOY_PORT" \
      DEPLOY_TARGET="${DEPLOY_USER}@${DEPLOY_HOST}" REMOTE_SCRIPT="$remote_script" \
      expect -c '
        set timeout 300
        spawn ssh -p $env(DEPLOY_PORT) -o StrictHostKeyChecking=accept-new -o PubkeyAuthentication=no -o ServerAliveInterval=15 $env(DEPLOY_TARGET) "bash $env(REMOTE_SCRIPT); rc=\$?; rm -f $env(REMOTE_SCRIPT); exit \$rc"
        expect {
          -re "(?i)(yes/no)" { send "yes\r"; exp_continue }
          -re "(?i)password:" { send "$env(SSH_PASS)\r"; exp_continue }
          eof
        }
        catch wait result
        exit [lindex $result 3]
      '
  fi
}

run_scp() {
  local src="$1"
  local dst="$2"
  detect_auth_mode
  local key_opts=()
  if [ -f "$DEPLOY_SSH_KEY" ]; then
    key_opts=(-i "$DEPLOY_SSH_KEY" -o IdentitiesOnly=yes)
  fi

  if [ "$AUTH_MODE" = "key" ]; then
    scp -P "$DEPLOY_PORT" ${key_opts[@]+"${key_opts[@]}"} -o BatchMode=yes -o StrictHostKeyChecking=accept-new \
      "$src" "${DEPLOY_USER}@${DEPLOY_HOST}:${dst}"
  elif [ "$AUTH_MODE" = "sshpass" ]; then
    SSHPASS="$RESOLVED_SSH_PASS" sshpass -e scp -P "$DEPLOY_PORT" -o StrictHostKeyChecking=accept-new \
      -o PubkeyAuthentication=no "$src" "${DEPLOY_USER}@${DEPLOY_HOST}:${dst}"
  else
    SSH_PASS="$RESOLVED_SSH_PASS" DEPLOY_PORT="$DEPLOY_PORT" \
      SCP_SRC="$src" SCP_DST="${DEPLOY_USER}@${DEPLOY_HOST}:${dst}" \
      expect -c '
        set timeout 300
        spawn scp -P $env(DEPLOY_PORT) -o StrictHostKeyChecking=accept-new -o PubkeyAuthentication=no $env(SCP_SRC) $env(SCP_DST)
        expect {
          -re "(?i)(yes/no)" { send "yes\r"; exp_continue }
          -re "(?i)password:" { send "$env(SSH_PASS)\r"; exp_continue }
          eof
        }
        catch wait result
        exit [lindex $result 3]
      '
  fi
}

# Portable tar helper: avoids macOS AppleDouble / provenance xattr warnings on Ubuntu
create_clean_tar() {
  local archive_path="$1"
  local source_dir="$2"
  shift 2
  if tar --help 2>&1 | grep -q -- '--no-xattrs'; then
    COPYFILE_DISABLE=1 tar --no-xattrs -czf "$archive_path" -C "$source_dir" "$@"
  else
    COPYFILE_DISABLE=1 tar -czf "$archive_path" -C "$source_dir" "$@"
  fi
}

sha256_file() {
  local file="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    sha256sum "$file" | awk '{print $1}'
  fi
}

# ==============================================================================
# SUBCOMMAND: setup-ssh
# ==============================================================================
cmd_setup_ssh() {
  require_cmd ssh-keygen
  require_cmd ssh
  step "Cài đặt SSH Key (Ed25519) không cần mật khẩu cho ${DEPLOY_USER}@${DEPLOY_HOST}"
  if [ "$DRY_RUN" -eq 1 ]; then
    info "[DRY-RUN] Sẽ kiểm tra hoặc tạo SSH key Ed25519 cục bộ tại: ${DEPLOY_SSH_KEY}"
    info "[DRY-RUN] Sẽ thêm public key vào authorized_keys trên ${DEPLOY_USER}@${DEPLOY_HOST}:${DEPLOY_PORT} và xác minh kết nối."
    ok "[DRY-RUN] Dừng trước mọi thao tác tạo khóa cục bộ hoặc kết nối VM."
    return 0
  fi

  mkdir -p "$(dirname "$DEPLOY_SSH_KEY")"
  chmod 700 "$(dirname "$DEPLOY_SSH_KEY")"

  if [ ! -f "$DEPLOY_SSH_KEY" ]; then
    info "Đang tạo khóa mới tại $DEPLOY_SSH_KEY ..."
    ssh-keygen -t ed25519 -N "" -C "ksso-deploy-$(hostname -s)" -f "$DEPLOY_SSH_KEY"
    chmod 600 "$DEPLOY_SSH_KEY"
    ok "Đã tạo khóa Ed25519."
  else
    ok "Đã có sẵn khóa tại $DEPLOY_SSH_KEY."
  fi

  local pub_key
  pub_key="$(cat "${DEPLOY_SSH_KEY}.pub")"

  if ssh -p "$DEPLOY_PORT" -i "$DEPLOY_SSH_KEY" -o IdentitiesOnly=yes -o BatchMode=yes \
      -o StrictHostKeyChecking=accept-new -o ConnectTimeout=8 \
      "${DEPLOY_USER}@${DEPLOY_HOST}" "true" >/dev/null 2>&1; then
    ok "Khóa SSH đã hoạt động sẵn trên VM — không cần cài lại!"
    return 0
  fi

  info "Đang thêm public key vào authorized_keys trên VM (chỉ hỏi mật khẩu 1 lần duy nhất)..."
  if command -v ssh-copy-id >/dev/null 2>&1; then
    ssh-copy-id -i "${DEPLOY_SSH_KEY}.pub" -p "$DEPLOY_PORT" -o StrictHostKeyChecking=accept-new "${DEPLOY_USER}@${DEPLOY_HOST}"
  else
    ssh -p "$DEPLOY_PORT" -o StrictHostKeyChecking=accept-new "${DEPLOY_USER}@${DEPLOY_HOST}" \
      "mkdir -p ~/.ssh && chmod 700 ~/.ssh && grep -qxF '$pub_key' ~/.ssh/authorized_keys 2>/dev/null || echo '$pub_key' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
  fi

  if ssh -p "$DEPLOY_PORT" -i "$DEPLOY_SSH_KEY" -o IdentitiesOnly=yes -o BatchMode=yes \
      -o StrictHostKeyChecking=accept-new -o ConnectTimeout=8 \
      "${DEPLOY_USER}@${DEPLOY_HOST}" "echo SSH_KEY_VERIFIED" | grep -q "SSH_KEY_VERIFIED"; then
    ok "Hoàn tất! Từ giờ mọi lệnh ./deploy.sh sẽ kết nối trực tiếp không cần mật khẩu."
  else
    die "Không xác minh được SSH key sau khi cài. Kiểm tra lại cấu hình sshd trên VM."
  fi
}

# ==============================================================================
# SUBCOMMAND: status
# ==============================================================================
cmd_status() {
  step "Kiểm tra trạng thái Production (${DEPLOY_PUBLIC_URL} | ${DEPLOY_HOST})"
  WORK_TMP="$(mktemp -d)"
  cat > "$WORK_TMP/status.sh" <<EOF
set -euo pipefail
$(declare -f completed_releases wait_for_ready)
echo "=== SYSTEMD SERVICES ==="
for svc in ${DEPLOY_SERVICES}; do
  state=\$(systemctl is-active "\$svc" 2>/dev/null || true)
  printf "  %-28s %s\n" "\$svc" "\$state"
done

echo ""
echo "=== RESOURCES ==="
free -h | sed 's/^/  /'
df -h "${DEPLOY_REMOTE_DIR}" | tail -n 1 | awk '{printf "  Disk (%s): %s / %s used (%s)\n", \$6, \$3, \$2, \$5}'

echo ""
echo "=== LIVE HEALTH ==="
printf "  /api/v1/health/live:   "; curl -fsS "${DEPLOY_PUBLIC_URL}/api/v1/health/live" || echo "FAILED"
echo ""
printf "  /api/v1/health/ready:  "
if wait_for_ready "${DEPLOY_PUBLIC_URL}/api/v1/health/ready" 5; then echo "ready"; else echo "FAILED"; fi
echo ""
printf "  Frontend JS asset:     "; curl -fsS -H 'Cache-Control: no-cache' "${DEPLOY_PUBLIC_URL}/" | grep -oE 'index-[A-Za-z0-9_-]+\.js' | head -n 1 || echo "(unknown)"
printf "  Frontend CSS asset:    "; curl -fsS -H 'Cache-Control: no-cache' "${DEPLOY_PUBLIC_URL}/" | grep -oE 'index-[A-Za-z0-9_-]+\.css' | head -n 1 || echo "(unknown)"

echo ""
echo "=== DATABASE & PORTAL STATUS ==="
if [ -f "${DEPLOY_REMOTE_DIR}/api/dist/operator/main.js" ]; then
  (cd "${DEPLOY_REMOTE_DIR}/api" && sudo -u "${DEPLOY_APP_USER}" node dist/operator/main.js db:status) | sed 's/^/  /' || true
  (cd "${DEPLOY_REMOTE_DIR}/api" && sudo -u "${DEPLOY_APP_USER}" node dist/operator/main.js portal:status) | sed 's/^/  /' || true
fi

echo ""
echo "=== AVAILABLE ROLLBACK RELEASES ==="
if [ -d "${DEPLOY_REMOTE_DIR}/.releases" ]; then
  completed_releases "${DEPLOY_REMOTE_DIR}/.releases" | sed 's/^/  /'
else
  echo "  (Chưa có bản backup nào)"
fi
EOF
  run_ssh_script_file "$WORK_TMP/status.sh"
}

# ==============================================================================
# SUBCOMMAND: logs
# ==============================================================================
cmd_logs() {
  local target="${1:-api}"
  local lines="${2:-80}"
  local units=()
  case "$target" in
    api)  units=(-u ksso-api.service) ;;
    mail) units=(-u ksso-mail-worker.service) ;;
    all)  units=(-u ksso-api.service -u ksso-mail-worker.service) ;;
    *)    die "Target log không hợp lệ: '$target' (chọn: api | mail | all)" ;;
  esac
  step "Đang mở log trực tiếp trên VM (${target}, ${lines} dòng gần nhất — Ctrl+C để thoát)"
  detect_auth_mode
  local key_opts=()
  [ -f "$DEPLOY_SSH_KEY" ] && key_opts=(-i "$DEPLOY_SSH_KEY" -o IdentitiesOnly=yes)
  if [ "$AUTH_MODE" = "key" ]; then
    ssh -t -p "$DEPLOY_PORT" ${key_opts[@]+"${key_opts[@]}"} -o StrictHostKeyChecking=accept-new \
      "${DEPLOY_USER}@${DEPLOY_HOST}" "journalctl ${units[*]} -n ${lines} -f --no-pager"
  else
    run_ssh "journalctl ${units[*]} -n ${lines} --no-pager"
  fi
}

# ==============================================================================
# SUBCOMMAND: ssh
# ==============================================================================
cmd_ssh() {
  local key_opts=()
  [ -f "$DEPLOY_SSH_KEY" ] && key_opts=(-i "$DEPLOY_SSH_KEY" -o IdentitiesOnly=yes)
  exec ssh -t -p "$DEPLOY_PORT" ${key_opts[@]+"${key_opts[@]}"} -o StrictHostKeyChecking=accept-new \
    "${DEPLOY_USER}@${DEPLOY_HOST}" "cd ${DEPLOY_REMOTE_DIR} && exec \$SHELL -l"
}

# ==============================================================================
# SUBCOMMAND: migrate
# ==============================================================================
cmd_migrate() {
  step "Kiểm tra trạng thái Database Migration trên Production"
  WORK_TMP="$(mktemp -d)"
  cat > "$WORK_TMP/check_mig.sh" <<EOF
set -euo pipefail
cd "${DEPLOY_REMOTE_DIR}/api"
sudo -u "${DEPLOY_APP_USER}" node dist/operator/main.js db:status
EOF
  run_ssh_script_file "$WORK_TMP/check_mig.sh"

  confirm_action "Bạn có chắc muốn chạy db:migrate trên database production hiện tại?"

  if [ "$DRY_RUN" -eq 1 ]; then
    info "[DRY-RUN] Sẽ chạy db:migrate --confirm-database <MONGODB_NAME> trên VM."
    return 0
  fi

  cat > "$WORK_TMP/run_mig.sh" <<EOF
set -euo pipefail
cd "${DEPLOY_REMOTE_DIR}/api"
DB_NAME=\$(grep -E '^[[:space:]]*MONGODB_NAME=' .env | tail -n 1 | cut -d'=' -f2- | tr -d '"\r\n[:space:]')
test -n "\$DB_NAME" || { echo "Không đọc được MONGODB_NAME từ .env" >&2; exit 1; }
echo "==> Applying migrations on database: \$DB_NAME"
sudo -u "${DEPLOY_APP_USER}" node dist/operator/main.js db:migrate --confirm-database "\$DB_NAME"
sudo -u "${DEPLOY_APP_USER}" node dist/operator/main.js db:status
EOF
  run_ssh_script_file "$WORK_TMP/run_mig.sh"
  ok "Migration hoàn tất!"
}

# These functions are embedded in the scripts sent to Bash on the VM.
# New markers contain a sequence assigned under flock. Legacy empty markers use VM publication time.
completed_releases() {
  local releases="$1" dir marker sequence modified
  for dir in "$releases"/*; do
    marker="$dir/.complete"
    [ -f "$marker" ] || continue
    sequence=$(cat "$marker") || return 1
    sequence=${sequence:-0}
    [[ $sequence =~ ^[0-9]+$ ]] || return 1
    modified=$(stat -c '%y' "$marker") || return 1
    printf '%s\t%s\t%s\n' "$sequence" "$modified" "${dir##*/}"
  done | LC_ALL=C sort -t $'\t' -k1,1nr -k2,2r -k3,3r | cut -f3
}

wait_for_ready() {
  local url="$1" deadline=$((SECONDS + $2)) remaining probe response
  while (( SECONDS < deadline )); do
    remaining=$((deadline - SECONDS))
    (( remaining > 0 )) || break
    probe=$remaining
    if (( probe > 5 )); then probe=5; fi
    if response=$(curl -sS -H 'Accept: application/json' -H 'Cache-Control: no-cache' \
        --connect-timeout "$probe" --max-time "$probe" --max-filesize 16384 \
        -w '\n%{http_code}' "$url" 2>/dev/null) &&
      [[ ${response##*$'\n'} == 200 ]] &&
      node -e 'try { process.exitCode = JSON.parse(require("fs").readFileSync(0, "utf8"))?.status === "ready" ? 0 : 1 } catch { process.exitCode = 1 }' <<< "${response%$'\n'*}" &&
      (( SECONDS <= deadline )); then
      return 0
    fi
    if (( SECONDS < deadline )); then sleep 1; fi
  done
  return 1
}

restore_web_snapshot() {
  local snapshot="$1" app_dir="$2" releases="$3" keep="$4" owner="$5"
  local staged="$app_dir/dist.rb" recent release asset name
  local sources=("$app_dir/dist/assets" "$app_dir/dist.old/assets")
  rm -rf "$staged"
  cp -a "$snapshot" "$staged"

  recent=$(completed_releases "$releases" | awk -v keep="$keep" 'NR <= keep')
  while IFS= read -r release; do
    if [ -n "$release" ]; then sources+=("$releases/$release/app_dist/assets"); fi
  done <<< "$recent"
  local source
  for source in "${sources[@]}"; do
    for asset in "$source"/*-*.*; do
      [ -f "$asset" ] || continue
      name=${asset##*/}
      if [ ! -e "$staged/assets/$name" ]; then
        mkdir -p "$staged/assets"
        cp -a "$asset" "$staged/assets/$name"
      fi
    done
  done
  chown -R "$owner:$owner" "$staged"
  rm -rf "$app_dir/dist"
  mv "$staged" "$app_dir/dist"
}

# ==============================================================================
# SUBCOMMAND: rollback
# ==============================================================================
cmd_rollback() {
  local target_release="${1:-}"
  WORK_TMP="$(mktemp -d)"

  if [ -z "$target_release" ]; then
    step "Danh sách bản backup hoàn chỉnh có thể khôi phục trên VM"
    cat > "$WORK_TMP/list.sh" <<EOF
set -euo pipefail
$(declare -f completed_releases)
completed_releases "${DEPLOY_REMOTE_DIR}/.releases"
EOF
    run_ssh_script_file "$WORK_TMP/list.sh"
    echo ""
    info "Chạy: ./deploy.sh rollback latest   hoặc   ./deploy.sh rollback <release_id>"
    return 0
  fi

  [[ "$target_release" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || die "Tên bản backup không hợp lệ."
  confirm_action "Xác nhận ROLLBACK production (${DEPLOY_PUBLIC_URL}) về bản '${target_release}'?"

  if [ "$DRY_RUN" -eq 1 ]; then
    info "[DRY-RUN] Sẽ khôi phục bản '${target_release}' từ ${DEPLOY_REMOTE_DIR}/.releases trên VM."
    return 0
  fi

  step "Đang thực hiện Rollback về bản '${target_release}'"
  cat > "$WORK_TMP/rollback.sh" <<EOF
set -euo pipefail
$(declare -f completed_releases wait_for_ready restore_web_snapshot)
LOCK_FILE="${DEPLOY_REMOTE_DIR}/.deploy.lock"
mkdir -p "${DEPLOY_REMOTE_DIR}"
exec 9>"\$LOCK_FILE"
if ! flock -n 9; then
  echo "ERROR: Đang có tiến trình deploy hoặc rollback khác chạy trên VM (\$LOCK_FILE). Vui lòng đợi hoàn tất rồi thử lại." >&2
  exit 1
fi

RELEASES_DIR="${DEPLOY_REMOTE_DIR}/.releases"
DEPS_CACHE_DIR="\${RELEASES_DIR}/.deps-cache"
TARGET="${target_release}"
if [ "\$TARGET" = "latest" ]; then
  TARGET=\$(completed_releases "\$RELEASES_DIR" | awk 'NR == 1')
fi
case "\$TARGET" in
  ''|.*|*/*)
    echo "Tên bản backup không hợp lệ: \$TARGET" >&2
    exit 1
    ;;
esac
if [ ! -d "\$RELEASES_DIR/\$TARGET" ] || [ ! -f "\$RELEASES_DIR/\$TARGET/.complete" ]; then
  echo "Không tìm thấy bản backup hoàn chỉnh (.complete): \$TARGET" >&2
  exit 1
fi
echo "==> Restoring release snapshot: \$TARGET"
RESTART_API=0

# Pre-validate API dependency compatibility BEFORE mutating any live files!
if [ -d "\$RELEASES_DIR/\$TARGET/api_dist" ]; then
  TARGET_DEPS_HASH=""
  if [ -f "\$RELEASES_DIR/\$TARGET/api_deps_hash" ]; then
    TARGET_DEPS_HASH=\$(tr -d '\r\n[:space:]' < "\$RELEASES_DIR/\$TARGET/api_deps_hash" || true)
  elif [ -f "\$RELEASES_DIR/\$TARGET/api_manifests/package-lock.json" ]; then
    TARGET_DEPS_HASH=\$(sha256sum "\$RELEASES_DIR/\$TARGET/api_manifests/package-lock.json" | awk '{print \$1}')
  fi
  CURRENT_DEPS_HASH=\$(sha256sum "${DEPLOY_REMOTE_DIR}/api/package-lock.json" 2>/dev/null | awk '{print \$1}' || true)

  DEPS_SRC_NM=""
  if [ -n "\$TARGET_DEPS_HASH" ] && [ -d "\$DEPS_CACHE_DIR/\$TARGET_DEPS_HASH/node_modules" ]; then
    DEPS_SRC_NM="\$DEPS_CACHE_DIR/\$TARGET_DEPS_HASH/node_modules"
  elif [ -d "\$RELEASES_DIR/\$TARGET/api_node_modules" ]; then
    DEPS_SRC_NM="\$RELEASES_DIR/\$TARGET/api_node_modules"
  fi
  DEPS_SRC_MANIFESTS=""
  if [ -d "\$RELEASES_DIR/\$TARGET/api_manifests" ]; then
    DEPS_SRC_MANIFESTS="\$RELEASES_DIR/\$TARGET/api_manifests"
  elif [ -n "\$TARGET_DEPS_HASH" ] && [ -d "\$DEPS_CACHE_DIR/\$TARGET_DEPS_HASH" ]; then
    DEPS_SRC_MANIFESTS="\$DEPS_CACHE_DIR/\$TARGET_DEPS_HASH"
  fi

  if [ -z "\$TARGET_DEPS_HASH" ] && [ -z "\$DEPS_SRC_NM" ]; then
    echo "ERROR: Bản backup '\$TARGET' thiếu thông tin phiên bản dependencies (api_deps_hash / api_node_modules); từ chối rollback để tránh chạy api/dist lệch node_modules." >&2
    exit 1
  fi
  if [ -n "\$TARGET_DEPS_HASH" ] && [ "\$TARGET_DEPS_HASH" != "\$CURRENT_DEPS_HASH" ] && [ -z "\$DEPS_SRC_NM" ]; then
    echo "ERROR: Không tìm thấy node_modules tương ứng (SHA-256: \$TARGET_DEPS_HASH) cho bản backup '\$TARGET'; từ chối rollback để tránh lệch dependencies." >&2
    exit 1
  fi

  if [ -n "\$DEPS_SRC_NM" ] && ( [ -z "\$TARGET_DEPS_HASH" ] || [ "\$TARGET_DEPS_HASH" != "\$CURRENT_DEPS_HASH" ] ); then
    rm -rf "${DEPLOY_REMOTE_DIR}/api/node_modules.rb"
    cp -a "\$DEPS_SRC_NM" "${DEPLOY_REMOTE_DIR}/api/node_modules.rb"
    chown -R "${DEPLOY_APP_USER}:${DEPLOY_APP_USER}" "${DEPLOY_REMOTE_DIR}/api/node_modules.rb"
    rm -rf "${DEPLOY_REMOTE_DIR}/api/node_modules"
    mv "${DEPLOY_REMOTE_DIR}/api/node_modules.rb" "${DEPLOY_REMOTE_DIR}/api/node_modules"
    echo "  - Restored matching api/node_modules (\${TARGET_DEPS_HASH:-snapshot})"
  fi
  if [ -n "\$DEPS_SRC_MANIFESTS" ]; then
    if [ -f "\$DEPS_SRC_MANIFESTS/package.json" ]; then
      cp -a "\$DEPS_SRC_MANIFESTS/package.json" "${DEPLOY_REMOTE_DIR}/api/package.json"
      chown "${DEPLOY_APP_USER}:${DEPLOY_APP_USER}" "${DEPLOY_REMOTE_DIR}/api/package.json"
    fi
    if [ -f "\$DEPS_SRC_MANIFESTS/package-lock.json" ]; then
      cp -a "\$DEPS_SRC_MANIFESTS/package-lock.json" "${DEPLOY_REMOTE_DIR}/api/package-lock.json"
      chown "${DEPLOY_APP_USER}:${DEPLOY_APP_USER}" "${DEPLOY_REMOTE_DIR}/api/package-lock.json"
    fi
    echo "  - Restored api/package.json & package-lock.json"
  fi
  rm -rf "${DEPLOY_REMOTE_DIR}/api/dist.rb"
  cp -a "\$RELEASES_DIR/\$TARGET/api_dist" "${DEPLOY_REMOTE_DIR}/api/dist.rb"
  chown -R "${DEPLOY_APP_USER}:${DEPLOY_APP_USER}" "${DEPLOY_REMOTE_DIR}/api/dist.rb"
  rm -rf "${DEPLOY_REMOTE_DIR}/api/dist"
  mv "${DEPLOY_REMOTE_DIR}/api/dist.rb" "${DEPLOY_REMOTE_DIR}/api/dist"
  RESTART_API=1
  echo "  - Restored api/dist"
fi
if [ -d "\$RELEASES_DIR/\$TARGET/app_dist" ]; then
  restore_web_snapshot "\$RELEASES_DIR/\$TARGET/app_dist" "${DEPLOY_REMOTE_DIR}/app" "\$RELEASES_DIR" "${DEPLOY_KEEP_RELEASES}" "${DEPLOY_APP_USER}"
  echo "  - Restored app/dist (with retained hashed assets)"
fi
if [ "\$RESTART_API" -eq 1 ]; then
  systemctl restart ${DEPLOY_SERVICES}
  if ! wait_for_ready "${DEPLOY_PUBLIC_URL}/api/v1/health/ready" "${DEPLOY_HEALTH_TIMEOUT}"; then
    echo "API không ready sau rollback (${DEPLOY_HEALTH_TIMEOUT}s)!" >&2
    journalctl -u ksso-api.service -n 40 --no-pager >&2 || true
    exit 1
  fi
fi
echo "ROLLBACK_OK (\$TARGET)"
EOF
  run_ssh_script_file "$WORK_TMP/rollback.sh"
  ok "Rollback thành công!"
}

# ==============================================================================
# SUBCOMMAND: deploy (all | web | api)
# ==============================================================================
cmd_deploy() {
  local mode="$1" # all | web | api
  local deploy_api=0
  local deploy_web=0
  case "$mode" in
    all) deploy_api=1; deploy_web=1 ;;
    web) deploy_web=1 ;;
    api) deploy_api=1 ;;
    *)   die "Chế độ deploy không hợp lệ: $mode" ;;
  esac

  require_cmd node
  require_cmd npm
  require_cmd tar
  require_cmd ssh
  require_cmd scp
  require_cmd curl

  local release_id
  WORK_TMP="$(mktemp -d)"
  require_cmd openssl
  local run_nonce
  run_nonce="$(openssl rand -hex 16)"
  release_id="$(date -u +%Y%m%d-%H%M%S)-${run_nonce}"

  step "Kế hoạch Deploy K-SSO (Release: ${release_id})"
  info "Chế độ:        ${mode} (API=${deploy_api}, Web=${deploy_web})"
  info "VM đích:       ${DEPLOY_USER}@${DEPLOY_HOST}:${DEPLOY_PORT} (${DEPLOY_REMOTE_DIR})"
  info "Public URL:    ${DEPLOY_PUBLIC_URL}"
  info "Tùy chọn:      dry-run=${DRY_RUN}, skip-tests=${SKIP_TESTS}, skip-lint=${SKIP_LINT}, install-deps=${FORCE_INSTALL_DEPS}, migrate=${RUN_MIGRATE}"

  confirm_action "Bắt đầu quy trình build và deploy '${mode}' lên production (${DEPLOY_PUBLIC_URL})?"

  # ---- 1. Local Quality Gate & Build ----
  if [ "$deploy_api" -eq 1 ]; then
    step "[1/5] Kiểm tra & Build Backend (api/)"
    (cd "$ROOT_DIR/api" && npm run build && npx tsc --noEmit)
    ok "Backend build & TypeScript check: 0 lỗi."

    if [ "$SKIP_LINT" -eq 0 ]; then
      info "Đang chạy oxlint cho Backend..."
      (cd "$ROOT_DIR/api" && npx oxlint --type-aware src/settings/ src/seo/ src/notifications/ src/organizations/ src/billing/ src/portal/sessions.service.ts src/clients/clients.service.ts src/interactions/ src/oidc/provider.service.ts src/security/http.ts src/database/ src/audit/audit-query.ts)
      ok "Backend oxlint: 0 lỗi."
    else
      warn "Đã bỏ qua lint theo cờ --skip-lint."
    fi

    if [ "$SKIP_TESTS" -eq 0 ]; then
      info "Đang chạy toàn bộ unit test Backend (TZ=UTC)..."
      local canon_tmp="/tmp"
      [ -d /private/tmp ] && canon_tmp="/private/tmp"
      (cd "$ROOT_DIR/api" && TZ=UTC TMPDIR="$canon_tmp" npx vitest run)
      ok "Backend unit tests: 100% đạt."
    else
      warn "Đã bỏ qua unit tests theo cờ --skip-tests."
    fi
  fi

  local expected_web_css=""
  local expected_web_js=""
  if [ "$deploy_web" -eq 1 ]; then
    step "[2/5] Kiểm tra & Build Frontend (app/)"
    if [ "$SKIP_LINT" -eq 0 ]; then
      (cd "$ROOT_DIR/app" && npm run lint)
      ok "Frontend oxlint: 0 lỗi."
    else
      warn "Đã bỏ qua lint Frontend theo cờ --skip-lint."
    fi
    (cd "$ROOT_DIR/app" && npm run build)
    expected_web_css="$(grep -oE 'index-[A-Za-z0-9_-]+\.css' "$ROOT_DIR/app/dist/index.html" | head -n 1 || true)"
    expected_web_js="$(grep -oE 'index-[A-Za-z0-9_-]+\.js' "$ROOT_DIR/app/dist/index.html" | head -n 1 || true)"
    ok "Frontend build hoàn tất (JS: ${expected_web_js:-n/a}, CSS: ${expected_web_css:-n/a})."
  fi

  # ---- 2. Package Clean Artifacts ----
  step "[3/5] Đóng gói artifact sạch (không kèm .env local / secrets / macOS xattrs)"
  local local_lock_hash=""
  local need_deps_bundle="$FORCE_INSTALL_DEPS"

  if [ "$deploy_api" -eq 1 ]; then
    create_clean_tar "$WORK_TMP/ksso-api-dist.tgz" "$ROOT_DIR/api/dist" .
    ok "API bundle: $(du -h "$WORK_TMP/ksso-api-dist.tgz" | awk '{print $1}')"
    local_lock_hash="$(sha256_file "$ROOT_DIR/api/package-lock.json")"
    [[ "$local_lock_hash" =~ ^[0-9a-fA-F]{64}$ ]] || die "Không đọc được SHA-256 của api/package-lock.json."
  fi

  if [ "$deploy_web" -eq 1 ]; then
    create_clean_tar "$WORK_TMP/ksso-app-dist.tgz" "$ROOT_DIR/app/dist" .
    ok "Web bundle: $(du -h "$WORK_TMP/ksso-app-dist.tgz" | awk '{print $1}')"
  fi

  if [ "$DRY_RUN" -eq 1 ]; then
    step "[DRY-RUN] Dừng trước bước kết nối và thay đổi VM."
    ok "Build & đóng gói hợp lệ hoàn toàn! Chạy lại không có --dry-run để deploy thật."
    return 0
  fi

  # ---- 3. Check VM Lockfile Diff & Upload ----
  step "[4/5] Kết nối VM & tải artifact lên /tmp/ksso-release-${release_id}"
  if [ "$deploy_api" -eq 1 ] && [ "$need_deps_bundle" -eq 0 ] && [ -n "$local_lock_hash" ]; then
    local remote_lock_raw=""
    local remote_lock_hash=""
    remote_lock_raw="$(run_ssh "sha256sum '${DEPLOY_REMOTE_DIR}/api/package-lock.json' 2>/dev/null | awk '{print \$1}'" || true)"
    remote_lock_hash="$(printf '%s\n' "$remote_lock_raw" | tr -d '\r' | grep -oE '^[0-9a-fA-F]{64}$' | tail -n 1 || true)"
    if [ -z "$remote_lock_hash" ]; then
      warn "Không đọc được SHA-256 package-lock.json trên VM -> sẽ đồng bộ dependencies."
      need_deps_bundle=1
    elif [ "$remote_lock_hash" != "$local_lock_hash" ]; then
      info "Phát hiện api/package-lock.json thay đổi so với VM -> sẽ tự động cập nhật dependencies."
      need_deps_bundle=1
    else
      ok "api/package-lock.json trên VM khớp với bản local (bỏ qua npm ci)."
    fi
  fi

  if [ "$deploy_api" -eq 1 ] && [ "$need_deps_bundle" -eq 1 ]; then
    create_clean_tar "$WORK_TMP/ksso-api-deps.tgz" "$ROOT_DIR/api" package.json package-lock.json
    ok "API deps manifest bundle sẵn sàng."
  fi

  local remote_stage="/tmp/ksso-release-${release_id}"
  run_ssh "mkdir -m 700 '${remote_stage}'"

  if [ "$deploy_api" -eq 1 ]; then
    run_scp "$WORK_TMP/ksso-api-dist.tgz" "${remote_stage}/ksso-api-dist.tgz"
    if [ "$need_deps_bundle" -eq 1 ]; then
      run_scp "$WORK_TMP/ksso-api-deps.tgz" "${remote_stage}/ksso-api-deps.tgz"
    fi
  fi
  if [ "$deploy_web" -eq 1 ]; then
    run_scp "$WORK_TMP/ksso-app-dist.tgz" "${remote_stage}/ksso-app-dist.tgz"
  fi
  ok "Đã tải toàn bộ gói lên VM."

  # ---- 4. Atomic Swap, Optional Deps/Migration, Health Check & Auto-Rollback ----
  step "[5/5] Backup bản cũ, Swap nguyên tử, Khởi động lại & Kiểm tra sức khỏe"
  cat > "$WORK_TMP/apply_release.sh" <<EOF
set -euo pipefail
$(declare -f completed_releases wait_for_ready restore_web_snapshot)

RELEASE_ID="${release_id}"
STAGE="${remote_stage}"
REMOTE_DIR="${DEPLOY_REMOTE_DIR}"
APP_USER="${DEPLOY_APP_USER}"
PUBLIC_URL="${DEPLOY_PUBLIC_URL}"
DEPLOY_API="${deploy_api}"
DEPLOY_WEB="${deploy_web}"
NEED_DEPS="${need_deps_bundle}"
RUN_MIGRATE="${RUN_MIGRATE}"
EXPECTED_LOCK_HASH="${local_lock_hash}"
EXPECTED_WEB_CSS="${expected_web_css}"
EXPECTED_WEB_JS="${expected_web_js}"
RELEASES_DIR="\${REMOTE_DIR}/.releases"
DEPS_CACHE_DIR="\${RELEASES_DIR}/.deps-cache"
BACKUP_DIR="\${RELEASES_DIR}/\${RELEASE_ID}"
BACKUP_TMP="\${RELEASES_DIR}/.\${RELEASE_ID}.backup.tmp"
DEPS_STAGE="\${REMOTE_DIR}/api/.deps.new.\${RELEASE_ID}"
API_DIST_NEW="\${REMOTE_DIR}/api/dist.new.\${RELEASE_ID}"
APP_DIST_NEW="\${REMOTE_DIR}/app/dist.new.\${RELEASE_ID}"
LOCK_FILE="\${REMOTE_DIR}/.deploy.lock"
PREV_LOCK_HASH=""
SWAPPED_API=0
SWAPPED_DEPS=0
SWAPPED_WEB=0

# Acquire exclusive VM-wide deploy/rollback lock across backup -> stage -> swap -> verify -> rollback
mkdir -p "\${REMOTE_DIR}"
exec 9>"\$LOCK_FILE"
if ! flock -n 9; then
  echo "ERROR: Đang có tiến trình deploy hoặc rollback khác chạy trên VM (\$LOCK_FILE). Vui lòng đợi hoàn tất rồi thử lại." >&2
  rm -rf "\${STAGE}"
  exit 1
fi

# Re-verify package-lock.json hash UNDER THE DEPLOY LOCK when npm ci was skipped pre-upload!
if [ "\$DEPLOY_API" -eq 1 ] && [ "\$NEED_DEPS" -eq 0 ] && [ -n "\$EXPECTED_LOCK_HASH" ]; then
  LOCKED_REMOTE_HASH=\$(sha256sum "\${REMOTE_DIR}/api/package-lock.json" 2>/dev/null | awk '{print \$1}' || true)
  if [ "\$LOCKED_REMOTE_HASH" != "\$EXPECTED_LOCK_HASH" ]; then
    echo "ERROR: package-lock.json trên VM đã thay đổi sau khi so sánh trước upload (VM=\${LOCKED_REMOTE_HASH:-missing}, local=\${EXPECTED_LOCK_HASH}). Dừng trước khi sửa runtime; hãy chạy lại deploy (hoặc thêm --install-deps)." >&2
    rm -rf "\${STAGE}"
    exit 1
  fi
fi

rollback_release() {
  echo "" >&2
  echo "!!! PHÁT HIỆN LỖI — ĐANG TỰ ĐỘNG ROLLBACK VỀ BẢN TRƯỚC ĐÓ !!!" >&2
  rm -rf "\${BACKUP_TMP}" "\${DEPS_STAGE}" "\${API_DIST_NEW}" "\${APP_DIST_NEW}" "\${REMOTE_DIR}/api/node_modules.old" "\${REMOTE_DIR}/api/dist.old" "\${DEPS_CACHE_DIR}"/.*.tmp."\${RELEASE_ID}" || true
  NEED_RESTART=0
  if [ "\$SWAPPED_DEPS" -eq 1 ]; then
    RB_NM_SRC=""
    if [ -n "\$PREV_LOCK_HASH" ] && [ -d "\${DEPS_CACHE_DIR}/\${PREV_LOCK_HASH}/node_modules" ]; then
      RB_NM_SRC="\${DEPS_CACHE_DIR}/\${PREV_LOCK_HASH}/node_modules"
    elif [ -d "\${BACKUP_DIR}/api_node_modules" ]; then
      RB_NM_SRC="\${BACKUP_DIR}/api_node_modules"
    fi
    if [ -n "\$RB_NM_SRC" ]; then
      rm -rf "\${REMOTE_DIR}/api/node_modules.rb"
      cp -a "\$RB_NM_SRC" "\${REMOTE_DIR}/api/node_modules.rb"
      chown -R "\${APP_USER}:\${APP_USER}" "\${REMOTE_DIR}/api/node_modules.rb"
      rm -rf "\${REMOTE_DIR}/api/node_modules"
      mv "\${REMOTE_DIR}/api/node_modules.rb" "\${REMOTE_DIR}/api/node_modules"
    fi
    if [ -d "\${BACKUP_DIR}/api_manifests" ]; then
      if [ -f "\${BACKUP_DIR}/api_manifests/package.json" ]; then
        cp -a "\${BACKUP_DIR}/api_manifests/package.json" "\${REMOTE_DIR}/api/package.json"
        chown "\${APP_USER}:\${APP_USER}" "\${REMOTE_DIR}/api/package.json"
      fi
      if [ -f "\${BACKUP_DIR}/api_manifests/package-lock.json" ]; then
        cp -a "\${BACKUP_DIR}/api_manifests/package-lock.json" "\${REMOTE_DIR}/api/package-lock.json"
        chown "\${APP_USER}:\${APP_USER}" "\${REMOTE_DIR}/api/package-lock.json"
      fi
    fi
    NEED_RESTART=1
  fi
  if [ "\$SWAPPED_API" -eq 1 ] && [ -d "\${BACKUP_DIR}/api_dist" ]; then
    rm -rf "\${REMOTE_DIR}/api/dist.rb"
    cp -a "\${BACKUP_DIR}/api_dist" "\${REMOTE_DIR}/api/dist.rb"
    chown -R "\${APP_USER}:\${APP_USER}" "\${REMOTE_DIR}/api/dist.rb"
    rm -rf "\${REMOTE_DIR}/api/dist"
    mv "\${REMOTE_DIR}/api/dist.rb" "\${REMOTE_DIR}/api/dist"
    NEED_RESTART=1
  fi
  if [ "\$SWAPPED_WEB" -eq 1 ] && [ -d "\${BACKUP_DIR}/app_dist" ]; then
    restore_web_snapshot "\${BACKUP_DIR}/app_dist" "\${REMOTE_DIR}/app" "\${RELEASES_DIR}" "${DEPLOY_KEEP_RELEASES}" "\${APP_USER}"
    rm -rf "\${REMOTE_DIR}/app/dist.old"
  fi
  if [ "\$NEED_RESTART" -eq 1 ]; then
    if ! systemctl restart ${DEPLOY_SERVICES} || ! wait_for_ready "\${PUBLIC_URL}/api/v1/health/ready" "${DEPLOY_HEALTH_TIMEOUT}"; then
      echo "ERROR: API chưa sẵn sàng sau khi tự động rollback." >&2
    fi
  fi
  journalctl -u ksso-api.service -n 40 --no-pager >&2 || true
  rm -rf "\${STAGE}"
  exit 1
}

trap rollback_release ERR

mkdir -p "\${RELEASES_DIR}" "\${DEPS_CACHE_DIR}"
rm -rf "\${BACKUP_TMP}"
mkdir -p "\${BACKUP_TMP}"

# 1. Stage complete pre-deploy backup in hidden BACKUP_TMP and publish atomically via mv + .complete!
if [ "\$DEPLOY_API" -eq 1 ]; then
  if [ -d "\${REMOTE_DIR}/api/dist" ]; then
    cp -a "\${REMOTE_DIR}/api/dist" "\${BACKUP_TMP}/api_dist"
  fi
  mkdir -p "\${BACKUP_TMP}/api_manifests"
  if [ -f "\${REMOTE_DIR}/api/package.json" ]; then
    cp -a "\${REMOTE_DIR}/api/package.json" "\${BACKUP_TMP}/api_manifests/package.json"
  fi
  if [ -f "\${REMOTE_DIR}/api/package-lock.json" ]; then
    cp -a "\${REMOTE_DIR}/api/package-lock.json" "\${BACKUP_TMP}/api_manifests/package-lock.json"
    PREV_LOCK_HASH=\$(sha256sum "\${REMOTE_DIR}/api/package-lock.json" | awk '{print \$1}')
    printf '%s\n' "\$PREV_LOCK_HASH" > "\${BACKUP_TMP}/api_deps_hash"
  fi
  if [ -d "\${REMOTE_DIR}/api/node_modules" ]; then
    if [ -n "\$PREV_LOCK_HASH" ]; then
      if [ ! -d "\${DEPS_CACHE_DIR}/\${PREV_LOCK_HASH}/node_modules" ]; then
        echo "==> Caching api/node_modules snapshot (SHA-256: \${PREV_LOCK_HASH:0:12}) for atomic rollback..."
        CACHE_TMP="\${DEPS_CACHE_DIR}/.\${PREV_LOCK_HASH}.tmp.\${RELEASE_ID}"
        rm -rf "\$CACHE_TMP"
        mkdir -p "\$CACHE_TMP"
        cp -a "\${REMOTE_DIR}/api/node_modules" "\$CACHE_TMP/node_modules"
        [ -f "\${REMOTE_DIR}/api/package.json" ] && cp -a "\${REMOTE_DIR}/api/package.json" "\$CACHE_TMP/package.json"
        [ -f "\${REMOTE_DIR}/api/package-lock.json" ] && cp -a "\${REMOTE_DIR}/api/package-lock.json" "\$CACHE_TMP/package-lock.json"
        mv "\$CACHE_TMP" "\${DEPS_CACHE_DIR}/\${PREV_LOCK_HASH}"
      fi
    elif [ "\$NEED_DEPS" -eq 1 ]; then
      echo "==> Backing up api/node_modules for atomic rollback..."
      cp -a "\${REMOTE_DIR}/api/node_modules" "\${BACKUP_TMP}/api_node_modules"
    fi
  fi
fi
if [ "\$DEPLOY_WEB" -eq 1 ] && [ -d "\${REMOTE_DIR}/app/dist" ]; then
  cp -a "\${REMOTE_DIR}/app/dist" "\${BACKUP_TMP}/app_dist"
  # Keep each release backup scoped to ONLY its own assets so retained chunks never snowball unboundedly
  if [ -f "\${BACKUP_TMP}/app_dist/.own-assets.txt" ] && [ -d "\${BACKUP_TMP}/app_dist/assets" ]; then
    for existing_asset in "\${BACKUP_TMP}/app_dist/assets"/*; do
      [ -f "\$existing_asset" ] || continue
      aname=\$(basename "\$existing_asset")
      if ! grep -qxF "\$aname" "\${BACKUP_TMP}/app_dist/.own-assets.txt"; then
        rm -f "\$existing_asset"
      fi
    done
  fi
fi
# 2. Stage production dependencies in an isolated directory (live node_modules untouched until install succeeds)
if [ "\$DEPLOY_API" -eq 1 ] && [ "\$NEED_DEPS" -eq 1 ] && [ -f "\${STAGE}/ksso-api-deps.tgz" ]; then
  echo "==> Staging production API dependencies (npm ci --omit=dev)..."
  rm -rf "\${DEPS_STAGE}"
  mkdir -p "\${DEPS_STAGE}"
  tar -xzf "\${STAGE}/ksso-api-deps.tgz" -C "\${DEPS_STAGE}"
  chown -R "\${APP_USER}:\${APP_USER}" "\${DEPS_STAGE}"
  (cd "\${DEPS_STAGE}" && sudo -u "\${APP_USER}" npm ci --omit=dev --no-audit --no-fund)
fi

# Prepare both requested artifacts before this release can become a rollback target.
if [ "\$DEPLOY_API" -eq 1 ]; then
  rm -rf "\${API_DIST_NEW}"
  mkdir -p "\${API_DIST_NEW}"
  tar -xzf "\${STAGE}/ksso-api-dist.tgz" -C "\${API_DIST_NEW}"
  chown -R "\${APP_USER}:\${APP_USER}" "\${API_DIST_NEW}"
fi
if [ "\$DEPLOY_WEB" -eq 1 ]; then
  rm -rf "\${APP_DIST_NEW}"
  mkdir -p "\${APP_DIST_NEW}"
  tar -xzf "\${STAGE}/ksso-app-dist.tgz" -C "\${APP_DIST_NEW}"
  if [ -d "\${APP_DIST_NEW}/assets" ]; then
    (cd "\${APP_DIST_NEW}/assets" && ls -1 > "\${APP_DIST_NEW}/.own-assets.txt")
    # Keep the live release plus the most recent older releases, ordered under the VM lock.
    asset_dirs=("\${BACKUP_TMP}/app_dist/assets")
    prior_releases=\$(completed_releases "\$RELEASES_DIR" | awk -v keep="${DEPLOY_KEEP_RELEASES}" 'NR < keep')
    while IFS= read -r prev_rel; do
      if [ -n "\$prev_rel" ]; then asset_dirs+=("\$RELEASES_DIR/\$prev_rel/app_dist/assets"); fi
    done <<< "\$prior_releases"
    for asset_dir in "\${asset_dirs[@]}"; do
      for asset_file in "\$asset_dir"/*; do
        [ -f "\$asset_file" ] || continue
        base_name=\$(basename "\$asset_file")
        case "\$base_name" in
          *-*.*)
            if [ ! -e "\${APP_DIST_NEW}/assets/\${base_name}" ]; then
              cp -a "\$asset_file" "\${APP_DIST_NEW}/assets/\${base_name}"
            fi
            ;;
        esac
      done
    done
  fi
  chown -R "\${APP_USER}:\${APP_USER}" "\${APP_DIST_NEW}"
fi

latest_snapshot=\$(completed_releases "\$RELEASES_DIR" | awk 'NR == 1')
previous_sequence=0
if [ -n "\$latest_snapshot" ] && [ -s "\$RELEASES_DIR/\$latest_snapshot/.complete" ]; then
  read -r previous_sequence < "\$RELEASES_DIR/\$latest_snapshot/.complete"
fi
printf '%d\n' "\$((previous_sequence + 1))" > "\${BACKUP_TMP}/.complete"
mv -T "\${BACKUP_TMP}" "\${BACKUP_DIR}"

# 3. Atomic swap API runtime (mark rollback dirty flags BEFORE first live mutation!)
if [ "\$DEPLOY_API" -eq 1 ]; then
  if [ "\$NEED_DEPS" -eq 1 ] && [ -d "\${DEPS_STAGE}/node_modules" ]; then
    SWAPPED_DEPS=1
    rm -rf "\${REMOTE_DIR}/api/node_modules.old"
    if [ -d "\${REMOTE_DIR}/api/node_modules" ]; then mv "\${REMOTE_DIR}/api/node_modules" "\${REMOTE_DIR}/api/node_modules.old"; fi
    mv "\${DEPS_STAGE}/node_modules" "\${REMOTE_DIR}/api/node_modules"
    cp -a "\${DEPS_STAGE}/package.json" "\${REMOTE_DIR}/api/package.json"
    cp -a "\${DEPS_STAGE}/package-lock.json" "\${REMOTE_DIR}/api/package-lock.json"
    chown "\${APP_USER}:\${APP_USER}" "\${REMOTE_DIR}/api/package.json" "\${REMOTE_DIR}/api/package-lock.json"
    rm -rf "\${REMOTE_DIR}/api/node_modules.old" "\${DEPS_STAGE}"
    echo "==> Swapped api/node_modules & package manifests"
  fi

  SWAPPED_API=1
  rm -rf "\${REMOTE_DIR}/api/dist.old"
  if [ -d "\${REMOTE_DIR}/api/dist" ]; then mv "\${REMOTE_DIR}/api/dist" "\${REMOTE_DIR}/api/dist.old"; fi
  mv "\${API_DIST_NEW}" "\${REMOTE_DIR}/api/dist"
  rm -rf "\${REMOTE_DIR}/api/dist.old"
  echo "==> Swapped api/dist"

  # Check DB migration state BEFORE restarting API!
  cd "\${REMOTE_DIR}/api"
  DB_STATUS_JSON=\$(sudo -u "\${APP_USER}" node dist/operator/main.js db:status)
  if echo "\$DB_STATUS_JSON" | grep -q '"state": "checksum_mismatch"'; then
    echo "ERROR: Phát hiện migration checksum_mismatch trên DB production!" >&2
    echo "\$DB_STATUS_JSON" >&2
    false
  fi
  if echo "\$DB_STATUS_JSON" | grep -q '"state": "pending"'; then
    if [ "\$RUN_MIGRATE" -eq 1 ]; then
      DB_NAME=\$(grep -E '^[[:space:]]*MONGODB_NAME=' .env | tail -n 1 | cut -d'=' -f2- | tr -d '"\r\n[:space:]')
      echo "==> Running pending migrations on database: \${DB_NAME}"
      sudo -u "\${APP_USER}" node dist/operator/main.js db:migrate --confirm-database "\${DB_NAME}"
    else
      echo "ERROR: Có migration đang ở trạng thái 'pending'. Hãy chạy lại với cờ --migrate (hoặc chạy ./deploy.sh migrate)." >&2
      false
    fi
  fi
fi

# 4. Atomic swap Web dist (retain hashed assets from recent completed releases so 300s-cached HTML & open tabs never 404!)
if [ "\$DEPLOY_WEB" -eq 1 ]; then
  SWAPPED_WEB=1
  rm -rf "\${REMOTE_DIR}/app/dist.old"
  if [ -d "\${REMOTE_DIR}/app/dist" ]; then mv "\${REMOTE_DIR}/app/dist" "\${REMOTE_DIR}/app/dist.old"; fi
  mv "\${APP_DIST_NEW}" "\${REMOTE_DIR}/app/dist"
  echo "==> Swapped app/dist (with retained hashed assets from recent releases)"
fi

# 5. Restart backend services only when API was deployed (strict wall-clock deadline + per-request --max-time!)
if [ "\$DEPLOY_API" -eq 1 ]; then
  echo "==> Restarting services: ${DEPLOY_SERVICES}"
  systemctl restart ${DEPLOY_SERVICES}
  if ! wait_for_ready "\${PUBLIC_URL}/api/v1/health/ready" "${DEPLOY_HEALTH_TIMEOUT}"; then
    echo "ERROR: API không phản hồi healthy sau ${DEPLOY_HEALTH_TIMEOUT}s!" >&2
    false
  fi
  for svc in ${DEPLOY_SERVICES}; do
    systemctl is-active --quiet "\$svc"
  done
  echo "==> API health ready"
fi

# 6. Verify live frontend assets (entry JS + CSS) with strict curl timeouts if Web was deployed
if [ "\$DEPLOY_WEB" -eq 1 ]; then
  LIVE_HTML=\$(curl -fsS --connect-timeout 10 --max-time 15 -H 'Cache-Control: no-cache' "\${PUBLIC_URL}/")
  if [ -n "\$EXPECTED_WEB_JS" ]; then
    echo "\$LIVE_HTML" | grep -q "\$EXPECTED_WEB_JS"
    curl -fsS --connect-timeout 10 --max-time 15 -o /dev/null "\${PUBLIC_URL}/assets/\${EXPECTED_WEB_JS}"
    echo "==> Frontend live JS asset verified: \${EXPECTED_WEB_JS}"
  fi
  if [ -n "\$EXPECTED_WEB_CSS" ]; then
    echo "\$LIVE_HTML" | grep -q "\$EXPECTED_WEB_CSS"
    curl -fsS --connect-timeout 10 --max-time 15 -o /dev/null "\${PUBLIC_URL}/assets/\${EXPECTED_WEB_CSS}"
    echo "==> Frontend live CSS asset verified: \${EXPECTED_WEB_CSS}"
  fi
  if [ -z "\$EXPECTED_WEB_JS" ] && [ -z "\$EXPECTED_WEB_CSS" ]; then
    echo "==> Frontend live HTTP 200 verified"
  fi
fi

# 7. Cleanup stage, prune old completed release backups (keep newest ${DEPLOY_KEEP_RELEASES}), and GC unreferenced deps cache entries
if [ "\$SWAPPED_WEB" -eq 1 ]; then rm -rf "\${REMOTE_DIR}/app/dist.old"; fi
rm -rf "\${STAGE}"
completed_releases "\$RELEASES_DIR" | tail -n +$((DEPLOY_KEEP_RELEASES + 1)) | while IFS= read -r old_rel; do
  [ -n "\$old_rel" ] && rm -rf "\${RELEASES_DIR}/\${old_rel}"
done
LIVE_LOCK_HASH=\$(sha256sum "\${REMOTE_DIR}/api/package-lock.json" 2>/dev/null | awk '{print \$1}' || true)
for cached_dir in "\${DEPS_CACHE_DIR}"/*; do
  [ -d "\$cached_dir" ] || continue
  cached_hash=\$(basename "\$cached_dir")
  if [ "\$cached_hash" = "\$LIVE_LOCK_HASH" ]; then
    continue
  fi
  if ! grep -qxF "\$cached_hash" "\${RELEASES_DIR}"/*/api_deps_hash 2>/dev/null; then
    rm -rf "\$cached_dir"
  fi
done

trap - ERR
echo "DEPLOY_SUCCESS (\${RELEASE_ID})"
EOF

  run_ssh_script_file "$WORK_TMP/apply_release.sh"
  ok "Deploy '${mode}' hoàn tất thành công! (Release backup ID: ${release_id})"
  info "Kiểm tra trang tại: ${DEPLOY_PUBLIC_URL}"
}

# ==============================================================================
# ARGUMENT PARSING
# ==============================================================================
COMMAND="all"
POSITIONAL=()

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help)         usage; exit 0 ;;
    --dry-run)         DRY_RUN=1; shift ;;
    --skip-tests)      SKIP_TESTS=1; shift ;;
    --skip-lint)       SKIP_LINT=1; shift ;;
    --install-deps)    FORCE_INSTALL_DEPS=1; shift ;;
    --migrate)         RUN_MIGRATE=1; shift ;;
    -y|--yes)          AUTO_YES=1; shift ;;
    -*)                die "Không nhận diện được tùy chọn: '$1'. Chạy './deploy.sh --help' để xem hướng dẫn." ;;
    *)                 POSITIONAL+=("$1"); shift ;;
  esac
done

if [ "${#POSITIONAL[@]}" -gt 0 ]; then
  COMMAND="${POSITIONAL[0]}"
fi

case "$COMMAND" in
  all|full)               cmd_deploy all ;;
  web|app|frontend)       cmd_deploy web ;;
  api|backend)            cmd_deploy api ;;
  setup-ssh|ssh-setup)    cmd_setup_ssh ;;
  status|health)          cmd_status ;;
  logs|log)               cmd_logs "${POSITIONAL[1]:-api}" "${POSITIONAL[2]:-80}" ;;
  migrate)                cmd_migrate ;;
  rollback)               cmd_rollback "${POSITIONAL[1]:-}" ;;
  ssh)                    cmd_ssh ;;
  help)                   usage ;;
  *)                      die "Lệnh không hợp lệ: '$COMMAND'. Chạy './deploy.sh --help' để xem các lệnh hỗ trợ." ;;
esac

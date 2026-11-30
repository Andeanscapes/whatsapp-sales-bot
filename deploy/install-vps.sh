#!/usr/bin/env bash
# One-time setup of a fresh Ubuntu 24.04 VPS (Vultr) for the Docker deploy.
# Run as root: bash deploy/install-vps.sh <username>
#
# Installs: system updates + unattended security upgrades, an admin user with the
# root SSH keys, SSH hardening (keys only, no root login), ufw (SSH in only: the
# Cloudflare tunnel is outbound), 2 GB swap (1 GB RAM cannot build better-sqlite3),
# Docker Engine + compose plugin, Tailscale, and the backup directory.
# Idempotent: safe to re-run.
set -euo pipefail

USERNAME="${1:-}"
if [ -z "$USERNAME" ]; then
  echo "Usage: bash deploy/install-vps.sh <username>"
  exit 1
fi
if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root"
  exit 1
fi

BACKUP_DIR=/var/backups/andean-whatsapp-bot
APP_ROOT=/opt/andean-whatsapp-bot

echo "=== System updates ==="
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get -y upgrade
apt-get install -y --no-install-recommends ca-certificates curl git gnupg ufw unattended-upgrades sqlite3
dpkg-reconfigure -f noninteractive unattended-upgrades

echo "=== Admin user: $USERNAME ==="
if ! id "$USERNAME" >/dev/null 2>&1; then
  adduser --disabled-password --gecos "" "$USERNAME"
fi
usermod -aG sudo "$USERNAME"
# Keys only, so sudo needs no password (there is none to type).
echo "$USERNAME ALL=(ALL) NOPASSWD:ALL" > "/etc/sudoers.d/90-$USERNAME"
chmod 440 "/etc/sudoers.d/90-$USERNAME"
install -d -m 700 -o "$USERNAME" -g "$USERNAME" "/home/$USERNAME/.ssh"
if [ -s /root/.ssh/authorized_keys ]; then
  install -m 600 -o "$USERNAME" -g "$USERNAME" /root/.ssh/authorized_keys "/home/$USERNAME/.ssh/authorized_keys"
else
  echo "No /root/.ssh/authorized_keys: add your key to the VPS before hardening SSH"
  exit 1
fi

echo "=== SSH hardening (keys only, no root) ==="
cat > /etc/ssh/sshd_config.d/90-hardening.conf <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
EOF
sshd -t
systemctl reload ssh

echo "=== Firewall ==="
ufw default deny incoming
ufw default allow outgoing
ufw allow OpenSSH
ufw --force enable

echo "=== Swap (2 GB) ==="
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
sysctl -w vm.swappiness=10 >/dev/null
echo 'vm.swappiness=10' > /etc/sysctl.d/90-swappiness.conf

echo "=== Docker ==="
if ! command -v docker >/dev/null 2>&1; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  . /etc/os-release
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
systemctl enable --now docker
usermod -aG docker "$USERNAME"

echo "=== Tailscale ==="
if ! command -v tailscale >/dev/null 2>&1; then
  curl -fsSL https://tailscale.com/install.sh | sh
fi
systemctl enable --now tailscaled

echo "=== Directories ==="
install -d -m 755 -o "$USERNAME" -g "$USERNAME" "$APP_ROOT"
if [ -d "$APP_ROOT/whatsapp-sales-bot" ]; then
  chown -R "$USERNAME:$USERNAME" "$APP_ROOT/whatsapp-sales-bot"
fi
install -d -m 700 -o "$USERNAME" -g "$USERNAME" "$BACKUP_DIR"

echo ""
echo "=== Done ==="
echo "Next:"
echo "  1. tailscale up --ssh=false --hostname=andean-bot   (open the printed link to authorize)"
echo "  2. exit, then reconnect as: ssh $USERNAME@<ip or andean-bot>"

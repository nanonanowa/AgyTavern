#!/usr/bin/env bash
set -euo pipefail

# 1. Persist SSH host keys across container rebuilds so client known_hosts stays stable
mkdir -p /etc/ssh/host_keys
if [[ ! -f /etc/ssh/host_keys/ssh_host_ed25519_key ]]; then
  ssh-keygen -t ed25519 -f /etc/ssh/host_keys/ssh_host_ed25519_key -N "" >/dev/null
fi
if [[ ! -f /etc/ssh/host_keys/ssh_host_rsa_key ]]; then
  ssh-keygen -t rsa -b 4096 -f /etc/ssh/host_keys/ssh_host_rsa_key -N "" >/dev/null
fi
chmod 600 /etc/ssh/host_keys/ssh_host_*_key

# 2. Initialize /home/rp (works cleanly on fresh persistent volume mount)
mkdir -p /home/rp/.ssh /home/rp/.gemini/config
if [[ ! -f /home/rp/.bashrc ]]; then
  cp /etc/skel/.bashrc /home/rp/.bashrc || true
fi
if [[ ! -f /home/rp/.profile ]]; then
  cp /etc/skel/.profile /home/rp/.profile || true
fi

# Auto-build plugin bundle on first boot if user skipped host-side `npm run build`
if [[ ! -f /workspace/AgyTavern/.plugin-dist/agy-tavern/plugin.json ]] && [[ -f /workspace/AgyTavern/package.json ]]; then
  (cd /workspace/AgyTavern && npm install && npm run build) || true
fi

# Register AgyTavern globally inside the isolated container home (/home/rp/.gemini/config/plugins/)
# so Antigravity discovers the native UI Sidecar, MCP server, hooks, and companion themes immediately
# upon SSH connect (with zero impact on host ~/.gemini/config/).
if [[ -f /workspace/AgyTavern/scripts/setup.mjs ]] && [[ -f /workspace/AgyTavern/.plugin-dist/agy-tavern/plugin.json ]]; then
  (cd /workspace/AgyTavern && HOME=/home/rp ANTIGRAVITY_GEMINI_DIR=/home/rp/.gemini node scripts/setup.mjs install) || true
fi

# 3. Copy authorized_keys from host read-only mount with strict 0600 permissions
if [[ -f /etc/rp-ssh/authorized_keys ]]; then
  cp /etc/rp-ssh/authorized_keys /home/rp/.ssh/authorized_keys
  chmod 700 /home/rp/.ssh
  chmod 600 /home/rp/.ssh/authorized_keys
fi

# 4. Write proxy & workspace env into /etc/profile.d and .bashrc so Antigravity's
#    `$SHELL -l -i` login shell inherits outbound proxy cleanly
cat > /etc/profile.d/99-rp-env.sh <<EOF
export AGY_TAVERN_WORKSPACE="/workspace/AgyTavern"
export AGY_TAVERN_ST_DATA="/mnt/st-data"
export LANG="en_US.UTF-8"
export TZ="Asia/Shanghai"
EOF

if [[ -n "${RP_PROXY_URL:-}" ]]; then
  cat >> /etc/profile.d/99-rp-env.sh <<EOF
export http_proxy="${RP_PROXY_URL}"
export https_proxy="${RP_PROXY_URL}"
export all_proxy="${RP_PROXY_URL}"
export HTTP_PROXY="${RP_PROXY_URL}"
export HTTPS_PROXY="${RP_PROXY_URL}"
export ALL_PROXY="${RP_PROXY_URL}"
export no_proxy="127.0.0.1,localhost,::1,host.docker.internal"
export NO_PROXY="127.0.0.1,localhost,::1,host.docker.internal"
EOF
fi
chmod 644 /etc/profile.d/99-rp-env.sh

if ! grep -q "99-rp-env.sh" /home/rp/.bashrc 2>/dev/null; then
  printf '\n# Load AgyTavern container environment\n[ -f /etc/profile.d/99-rp-env.sh ] && source /etc/profile.d/99-rp-env.sh\n' >> /home/rp/.bashrc
fi

chown -R rp:rp /home/rp

exec /usr/sbin/sshd -D -e

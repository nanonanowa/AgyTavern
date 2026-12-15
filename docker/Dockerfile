FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive

# Install base tools, glibc-compatible runtime, OpenSSH server, and Node.js 22 LTS
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    gnupg \
    git \
    jq \
    openssh-server \
    python3 \
    ripgrep \
    tzdata \
    locales \
    unzip \
    xz-utils \
    && locale-gen en_US.UTF-8 zh_CN.UTF-8 \
    && mkdir -p /etc/apt/keyrings \
    && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
    && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" > /etc/apt/sources.list.d/nodesource.list \
    && apt-get update && apt-get install -y --no-install-recommends nodejs \
    && apt-get clean && rm -rf /var/lib/apt/lists/*

# Rename default ubuntu (uid/gid 1000) to `rp` so bind-mounted workspace files match host uid 1000:1000
RUN usermod -l rp -d /home/rp -m -s /bin/bash ubuntu \
    && groupmod -n rp ubuntu \
    && passwd -d rp \
    && usermod -p '*' rp

# Configure OpenSSH for Antigravity Connect over SSH (key-only, AllowTcpForwarding yes)
COPY sshd_config /etc/ssh/sshd_config
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh \
    && mkdir -p /run/sshd /workspace /mnt/st-data

ENV LANG=en_US.UTF-8 \
    LC_ALL=en_US.UTF-8 \
    TZ=Asia/Shanghai

EXPOSE 22

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]

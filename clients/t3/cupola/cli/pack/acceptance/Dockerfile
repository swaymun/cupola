# A clean Ubuntu box with systemd as init and a signed-in user (uid 1000, lingering), for clean-box.sh.
# Nothing of Cupola: no Node, no repository. python3 is there only for the Rust release's installer (the upgrade fixture).
ARG BASE=ubuntu:22.04
FROM ${BASE}
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq && apt-get install -y --no-install-recommends systemd systemd-sysv dbus dbus-user-session libpam-systemd ca-certificates curl python3 procps xz-utils \
    && rm -rf /var/lib/apt/lists/* \
    && (id -u ubuntu >/dev/null 2>&1 && userdel -r ubuntu || true) \
    && useradd -m -u 1000 -s /bin/bash user \
    && mkdir -p /var/lib/systemd/linger && touch /var/lib/systemd/linger/user \
    && systemctl mask systemd-resolved.service getty.target console-getty.service 2>/dev/null || true
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]

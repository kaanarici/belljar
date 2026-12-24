# SPDX-License-Identifier: Apache-2.0
# A server of rooms. Google Chrome is installed when you build this, under Google's terms: do not publish the image.
FROM debian:trixie-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends bubblewrap ca-certificates curl fonts-liberation fonts-noto-cjk fonts-noto-color-emoji python3 unzip \
  && curl -fsSL -o /tmp/chrome.deb "https://dl.google.com/linux/direct/google-chrome-stable_current_$(dpkg --print-architecture).deb" \
  && apt-get install -y --no-install-recommends /tmp/chrome.deb \
  && rm -rf /tmp/chrome.deb /var/lib/apt/lists/* \
  && install /usr/bin/bwrap /usr/local/bin/belljar-box
COPY --from=oven/bun:1.4.4-slim /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /opt/belljar
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --backend=copyfile
COPY bin ./bin
COPY src ./src
COPY page ./page
RUN ln -s /opt/belljar/bin/belljar /usr/local/bin/belljar && useradd --create-home belljar && install -d -o belljar /data
USER belljar
ENV BELLJAR_HOME=/data
VOLUME /data
EXPOSE 8790
HEALTHCHECK CMD curl -fsS http://127.0.0.1:8790 || exit 1
# Rooms cannot outlive their container, so they are closed first, which saves their logins.
ENTRYPOINT ["belljar", "serve", "--host", "0.0.0.0", "--close-rooms"]

FROM mcr.microsoft.com/playwright:v1.50.0-noble
WORKDIR /app
ENV NODE_ENV=production DISPLAY=:99 GERENCIA_PROFILE_DIR=/data/gerencia-profile
RUN apt-get update && apt-get install -y --no-install-recommends xvfb && rm -rf /var/lib/apt/lists/*
COPY package.json ./
RUN npm install --omit=dev && npx patchright install chrome
COPY gerencia-token-renewer.mjs ./
RUN mkdir -p /data/gerencia-profile && chmod 700 /data/gerencia-profile
CMD ["sh", "-c", "rm -f /tmp/.X99-lock; Xvfb :99 -screen 0 1366x768x24 -ac -nolisten tcp >/tmp/xvfb.log 2>&1 & until test -S /tmp/.X11-unix/X99; do sleep 1; done; exec node gerencia-token-renewer.mjs"]

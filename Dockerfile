FROM node:22-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    ca-certificates \
    tar \
    gzip \
    && pip3 install --no-cache-dir --break-system-packages telethon \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY server.mjs tg_bridge.py ./

ENV PORT=3000
ENV DATA_DIR=/data
EXPOSE 3000

CMD ["node", "server.mjs"]

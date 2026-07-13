FROM hyperledger/besu:26.6.1 AS besu

FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends openjdk-21-jre-headless ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=besu /opt/besu /opt/besu

WORKDIR /app
COPY app.js qbftConfigFile.json ./

ENV PORT=10000
ENV DATA_ROOT=/var/data
ENV BESU_BIN=/opt/besu/bin/besu

EXPOSE 10000

CMD ["node", "app.js"]

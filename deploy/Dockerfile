# The deploy page offers the creation code of the two issuance contracts. Only their artifacts leave this stage.
FROM ghcr.io/foundry-rs/foundry:v1.8.5 AS contracts
USER root
WORKDIR /contracts
COPY contracts/foundry.toml ./
COPY contracts/src src
RUN forge build src/RwaixToken.sol src/RwaixDcnft.sol

FROM node:22-bookworm-slim

# Not in root's home, so that the user below can run pnpm too. It has no way to download it.
ENV COREPACK_HOME=/opt/corepack
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 python3-cryptography ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable \
  && corepack prepare pnpm@10.33.3 --activate

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json VERSION ./
COPY packages packages
COPY verifiers verifiers
COPY scripts scripts
COPY --from=contracts /contracts/out/RwaixToken.sol contracts/out/RwaixToken.sol
COPY --from=contracts /contracts/out/RwaixDcnft.sol contracts/out/RwaixDcnft.sol
# Everything belongs to root. Files keep the modes of the checkout, so make sure that the user below can read them.
# It can write to /tmp and to data, where the database is when DATABASE_URL is not set.
RUN pnpm install --frozen-lockfile \
  && chmod -R a+rX . \
  && install -d -o node -g node data

ENV BIND_HOST=0.0.0.0
ENV PORT=8787
ENV PAPER_TEST_ONLY=1
EXPOSE 8787
USER node
# Run node directly, without pnpm in between, so that SIGTERM reaches the server's shutdown handler.
CMD ["node", "--import", "tsx", "packages/server/src/main.ts"]

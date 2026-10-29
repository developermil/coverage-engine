# coverage-engine runtime image (D97): Node 24 LTS, pnpm from the root packageManager pin, runs `ce`.
# No secrets in the image: .env reaches the container through compose env_file only.
FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/engine/package.json apps/engine/
COPY packages/db/package.json packages/db/
COPY packages/db/prisma packages/db/prisma
COPY packages/db/prisma.config.ts packages/db/
COPY packages/db/src packages/db/src
COPY .env.example ./
# full install: the db postinstall runs `prisma generate` (a dev dependency) into packages/db/generated
RUN pnpm install --frozen-lockfile
COPY . .

# `docker compose --profile tools run --rm migrate`: prisma migrate deploy (needs the dev dependency prisma)
FROM build AS tools
CMD ["pnpm", "db:migrate"]

# PC only: the real OCR tests with the image's poppler + tesseract (docker build --target ocrtest -f deploy/Dockerfile .)
FROM build AS ocrtest
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils tesseract-ocr tesseract-ocr-eng && rm -rf /var/lib/apt/lists/*
CMD ["pnpm", "exec", "vitest", "run", "--project", "unit", "apps/engine/test/ocr.test.ts"]

FROM build AS prune
# drop dev dependencies; the generated Prisma client lives outside node_modules and stays
RUN CI=true pnpm install --frozen-lockfile --prod --ignore-scripts

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
# D111: headless Chromium prints the digest PDF (puppeteer-core drives the system browser; no browser download)
# D112: poppler (pdftoppm) + tesseract (eng) for local OCR of scanned filings
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-dejavu-core fonts-liberation \
    poppler-utils tesseract-ocr tesseract-ocr-eng \
  && rm -rf /var/lib/apt/lists/*
ENV CHROMIUM_PATH=/usr/bin/chromium
WORKDIR /app
COPY --from=prune --chown=node:node /app /app
# data/ (blobs, NSE session, digests) is a named volume; created here so the volume inherits node's ownership
RUN mkdir -p /app/data && chown node:node /app/data
USER node
ENTRYPOINT ["node", "apps/engine/src/cli.ts"]
# no arguments = the usage text (the CLI has no --help flag)
CMD []

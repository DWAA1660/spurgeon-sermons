FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.mjs library-search.mjs epub.mjs narration-queue.mjs ./
COPY colab/worker.py colab/spurgeon-worker.ipynb ./colab/
COPY scripts/narrate.py scripts/review-narration.mjs ./scripts/
COPY scripts/import.mjs scripts/catalog-audit.mjs scripts/chronology.mjs scripts/editorial.mjs scripts/editorial-corrections.json ./scripts/
COPY scripts/export-library.mjs scripts/validate-library.mjs ./scripts/
COPY public ./public
RUN mkdir -p data public/library public/audio public/exports && chown -R node:node data public/library public/audio public/exports
USER node
ENV HOST=0.0.0.0 PORT=4175
EXPOSE 4175
CMD ["node", "server.mjs"]

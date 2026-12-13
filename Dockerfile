FROM node:22-bookworm-slim

ARG GIT_COMMIT_SHA=unknown
ENV GOVERNANCE_GIT_SHA=${GIT_COMMIT_SHA}

WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./

RUN npm ci

COPY src ./src
COPY README.md ./

CMD ["npm", "run", "governance:event", "--", "worker"]

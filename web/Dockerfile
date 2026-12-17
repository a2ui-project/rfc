# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#      https://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

# Multi-stage Cloud Run container for Dash RFC Reviewer (SPA + same-origin proxy).
# Build context: web/   (docker build -f web/Dockerfile web/)
ARG NODE_BUILDER_IMAGE=node:22-slim
ARG NODE_RUNTIME_IMAGE=gcr.io/distroless/nodejs22-debian13:nonroot

FROM ${NODE_BUILDER_IMAGE} AS prod-deps
WORKDIR /workspace
COPY package.json package-lock.json ./
COPY shared/package.json shared/package.json
COPY app/package.json app/package.json
COPY proxy/package.json proxy/package.json
RUN npm ci --omit=dev --workspace=@a2ui/rfc-proxy --workspace=@a2ui/rfc-shared

FROM ${NODE_BUILDER_IMAGE} AS builder
WORKDIR /workspace
COPY package.json package-lock.json tsconfig.json ./
COPY shared/package.json shared/package.json
COPY app/package.json app/package.json
COPY proxy/package.json proxy/package.json
RUN npm ci
COPY shared/ shared/
COPY app/ app/
COPY proxy/ proxy/
RUN npm --workspace @a2ui/rfc-app run build && npm --workspace @a2ui/rfc-proxy run build

FROM ${NODE_RUNTIME_IMAGE} AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080
COPY --from=prod-deps /workspace/package.json ./
COPY --from=prod-deps /workspace/node_modules ./node_modules
COPY --from=builder /workspace/shared ./shared
COPY --from=builder /workspace/proxy ./proxy
COPY --from=builder /workspace/app/dist ./app/dist
USER nonroot
EXPOSE 8080
CMD ["proxy/dist/proxy/src/index.js"]

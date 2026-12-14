# syntax=docker/dockerfile:1

ARG app_dir="/home/node/app"


# * Base Node.js image
FROM node:24-alpine AS base
ARG app_dir
WORKDIR ${app_dir}

# * Installing production dependencies
FROM base AS dependencies

RUN --mount=type=bind,source=package.json,target=package.json \
	--mount=type=bind,source=package-lock.json,target=package-lock.json \
	--mount=type=cache,target=/root/.npm \
	npm ci --omit=dev


# * Running the final application
FROM base AS final
ARG app_dir

ENV NODE_ENV=production
# Directories for the raw CDN content and the SQLite database (mount volumes here)
ENV SOAP_TITLES_DIR=${app_dir}/titles
ENV SOAP_DATA_DIR=${app_dir}/data

RUN mkdir -p ${app_dir}/titles ${app_dir}/data ${app_dir}/src/logs \
	&& chown -R node:node ${app_dir}

USER node

COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node --from=dependencies ${app_dir}/node_modules ${app_dir}/node_modules
COPY --chown=node:node src ./src

VOLUME ["/home/node/app/titles", "/home/node/app/data"]

# Everything (SOAP services, CDNs, IDBE and the web UI at /admin) is served on this port.
# Map it to another host port with "docker run -p 8080:80" if needed.
EXPOSE 80

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
	CMD wget -q -O /dev/null "http://127.0.0.1:${SOAP_PORT:-80}/healthz" || exit 1

CMD ["node", "./src/server"]

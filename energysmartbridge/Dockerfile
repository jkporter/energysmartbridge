FROM ghcr.io/home-assistant/base:3.24

RUN apk add --no-cache nodejs openssl

# Lower the protocol floor so the controller's TLS 1.0 handshake is accepted.
# The security level and cipher list are set per server in index.js, node
# only reads its own section of openssl.cnf so editing the system defaults
# there has no effect on it.
ENV NODE_OPTIONS="--tls-min-v1.0"

# Generated on first start so each install gets its own key, see run.sh
ENV KEY_PATH=/data/energysmartwaterheater.com.key
ENV CERT_PATH=/data/energysmartwaterheater.com.crt

WORKDIR /app

COPY package.json package-lock.json ./
RUN apk add --no-cache --virtual .npm npm && \
    npm ci --omit=dev && \
    apk del .npm

COPY index.js ./
COPY src ./src
COPY run.sh ./

EXPOSE 443/tcp

CMD [ "sh", "run.sh" ]

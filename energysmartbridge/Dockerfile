FROM ghcr.io/home-assistant/base:3.24

RUN apk add --no-cache nodejs openssl

# Lower the protocol floor so the controller's TLS 1.0 handshake is accepted.
# Node sets minVersion/ciphers per server as well, this covers the OpenSSL
# defaults the Alpine build of node links against.
RUN sed -i 's/MinProtocol = TLSv1.2/MinProtocol = TLSv1/' /etc/ssl/openssl.cnf && \
    sed -i 's/CipherString = DEFAULT@SECLEVEL=2/CipherString = DEFAULT@SECLEVEL=0/g' \
      /etc/ssl/openssl.cnf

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

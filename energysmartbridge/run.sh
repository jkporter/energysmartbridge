set -e
set -o pipefail

echo Setting ENV Variables
export CONFIG_PATH="/data/options.json"
export KEY_PATH="${KEY_PATH:-/data/energysmartwaterheater.com.key}"
export CERT_PATH="${CERT_PATH:-/data/energysmartwaterheater.com.crt}"
echo Env Set

if [ ! -f "$KEY_PATH" ] || [ ! -f "$CERT_PATH" ]; then
    echo Generating Self Signed Certificate
    mkdir -p "$(dirname "$KEY_PATH")" "$(dirname "$CERT_PATH")"
    openssl req -nodes -new -x509 -sha1 -subj '/CN=energysmartwaterheater.com' \
      -keyout "$KEY_PATH" -out "$CERT_PATH" -days 3650
    chmod 600 "$KEY_PATH"
fi

echo Listing Versions!
echo "Node Version: $(node -v)"

node index.js | node ./node_modules/.bin/pino-pretty --colorize --translateTime SYS:standard

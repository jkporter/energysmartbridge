
import { createServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { CONFIG } from './src/config.js';
import { LOGGER } from './src/logger.js';
import { WaterHeater } from './src/waterheater.js';
import { MQTT } from './src/mqtt.js';
import { applyMQTTService } from './src/supervisor.js';

await applyMQTTService();

LOGGER.debug({message: 'Loaded Config', config: CONFIG()});

const PORT = 443;

// The controller posts a small form encoded payload; anything larger is not ours
const MAX_BODY_BYTES = 64 * 1024;

const KEY_PATH = process.env.KEY_PATH || '/data/energysmartwaterheater.com.key';
const CERT_PATH = process.env.CERT_PATH || '/data/energysmartwaterheater.com.crt';

const WATER_HEATERS = {};
const MQTT_BROKER = new MQTT(WATER_HEATERS);

const getCreateWaterHeater = async (queryParams) => {
    const deviceId = queryParams.DeviceText;

    if (deviceId in WATER_HEATERS) {
        await WATER_HEATERS[deviceId].convertQueryParams(queryParams);
        return WATER_HEATERS[deviceId]
    } else {
        const waterHeater = new WaterHeater(MQTT_BROKER);
        await waterHeater.bootstrap(queryParams);
        WATER_HEATERS[deviceId] = waterHeater;

       return waterHeater;
    }
}

const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on('data', (chunk) => {
        size += chunk.length;

        if (size > MAX_BODY_BYTES) {
            req.destroy();
            reject(new Error(`Request body exceeded ${MAX_BODY_BYTES} bytes`));
            return;
        }

        chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
});

const parseBody = (contentType, body) => {
    if ((contentType || '').includes('application/json')) {
        return JSON.parse(body);
    }

    // The controller posts application/x-www-form-urlencoded
    return Object.fromEntries(new URLSearchParams(body));
}

const sendJSON = (res, statusCode, payload) => {
    const body = JSON.stringify(payload);

    res.writeHead(statusCode, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
}

const onRequest = async (req, res) => {
    try {
        const body = parseBody(req.headers['content-type'], await readBody(req));

        // ignore empty payloads
        if (Object.keys(body || {}).length === 0) {
            LOGGER.debug({message: "Got Empty Request", path: req.url});
            sendJSON(res, 400, {Success: "1"});
            return;
        }

        if (!body.DeviceText) {
            LOGGER.warn({message: "Got Request Without A Device Id", path: req.url});
            sendJSON(res, 400, {Success: "1"});
            return;
        }

        LOGGER.debug({message: "Got Request", body, path: req.url});
        const waterHeater = await getCreateWaterHeater(body);
        sendJSON(res, 200, waterHeater.toResponse());
    } catch (error) {
        LOGGER.error({message: "Failed To Handle Request", path: req.url, error});

        if (!res.headersSent) {
            sendJSON(res, 500, {Success: "1"});
        } else {
            res.end();
        }
    }
}

const [key, cert] = await Promise.all([readFile(KEY_PATH), readFile(CERT_PATH)]);

const server = createServer({
    key,
    cert,
    // The controller only speaks TLS 1.0 with legacy ciphers, which OpenSSL
    // refuses at its default security level
    minVersion: 'TLSv1',
    ciphers: 'DEFAULT@SECLEVEL=0',
    honorCipherOrder: true,
}, onRequest);

server.on('tlsClientError', (error) => {
    LOGGER.debug({message: "TLS Handshake Failed", error});
});

server.on('error', (error) => {
    LOGGER.error({message: "Server Error Occured", error});
});

server.listen(PORT, () => {
    LOGGER.info({message: `Server listening on ${PORT}`});
});

let shuttingDown = false;

const shutdown = async (signal) => {
    if (shuttingDown) {
        return;
    }

    shuttingDown = true;
    LOGGER.info({message: "Shutting Down", signal});

    server.close();

    for (const waterHeater of Object.values(WATER_HEATERS)) {
        waterHeater.stop();
    }

    try {
        await MQTT_BROKER.disconnect();
    } catch (error) {
        LOGGER.error({message: "Failed To Disconnect From MQTT Broker", error});
    }

    process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

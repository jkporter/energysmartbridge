import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

process.env.CONFIG_PATH = fileURLToPath(new URL('./fixtures/options.json', import.meta.url));
process.env.SUPERVISOR_API = 'http://supervisor.test';
process.env.SUPERVISOR_TOKEN = 'test-token';

const originalFetch = globalThis.fetch;

globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
        data: {
            host: 'mqtt.internal',
            port: '8883',
            username: 'user',
            password: 'secret',
            ssl: true,
        },
    }),
});

after(() => {
    globalThis.fetch = originalFetch;
});

const { CONFIG } = await import('../src/config.js');
const { applyMQTTService } = await import('../src/supervisor.js');

test('Supervisor TLS settings are applied to MQTT configuration', async () => {
    const config = await applyMQTTService();

    assert.equal(config.mqtt_host, 'mqtt.internal');
    assert.equal(config.mqtt_port, '8883');
    assert.equal(config.mqtt_ssl, true);
});

test('a configured broker is not mixed with Supervisor credentials', async () => {
    const config = CONFIG();
    config.mqtt_host = 'custom-broker';
    config.mqtt_username = undefined;

    const result = await applyMQTTService();

    assert.equal(result.mqtt_host, 'custom-broker');
    assert.equal(result.mqtt_username, undefined);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

process.env.CONFIG_PATH = fileURLToPath(new URL('./fixtures/options.json', import.meta.url));

const { MQTT } = await import('../src/mqtt.js');

const createClient = (connected = false) => {
    const calls = [];
    const client = Object.create(MQTT.prototype);

    client.pendingPublishes = new Map();
    client.subscriptions = new Set();
    client.restoring = false;
    client.connection = {
        connected,
        publishAsync: async (...args) => calls.push(['publish', ...args]),
        subscribeAsync: async (...args) => calls.push(['subscribe', ...args]),
    };

    return { client, calls };
};

test('offline publishes retain only the latest value for each topic', async () => {
    const { client, calls } = createClient();

    await client.publish('heater/temperature', '120');
    await client.publish('heater/temperature', '125');
    await client.publish('heater/mode', 'Electric');

    assert.equal(calls.length, 0);
    assert.equal(client.pendingPublishes.size, 2);
    assert.equal(client.pendingPublishes.get('heater/temperature').payload, '125');
});

test('connect restores subscriptions and flushes buffered state', async () => {
    const { client, calls } = createClient();

    await client.subscribe('heater/commands/mode');
    await client.publish('heater/temperature', '125');
    client.connection.connected = true;

    await client.onConnect();

    assert.equal(client.pendingPublishes.size, 0);
    assert.ok(calls.some(([operation, topic]) => operation === 'subscribe' && topic === 'heater/commands/mode'));
    assert.ok(calls.some(([operation, topic, payload]) => operation === 'publish' && topic === 'heater/temperature' && payload === '125'));
});

test('a report arriving during restoration wins over older buffered state', async () => {
    const { client, calls } = createClient();

    await client.publish('heater/temperature', '120');
    client.connection.connected = true;
    client.connection.publishAsync = async (...args) => {
        calls.push(['publish', ...args]);

        if (args[0] === 'heater/temperature' && args[1] === '120') {
            await client.publish('heater/temperature', '130');
        }
    };

    await client.onConnect();

    const temperatures = calls
        .filter(([operation, topic]) => operation === 'publish' && topic === 'heater/temperature')
        .map(([, , payload]) => payload);

    assert.deepEqual(temperatures, ['120', '130']);
    assert.equal(client.pendingPublishes.size, 0);
});

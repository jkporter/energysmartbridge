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

const publishedPayloads = (calls, topic) => calls
    .filter(([operation, called]) => operation === 'publish' && called === topic)
    .map(([, , payload]) => payload);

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

    assert.deepEqual(publishedPayloads(calls, 'heater/temperature'), ['120', '130']);
    assert.equal(client.pendingPublishes.size, 0);
});

test('a report arriving while subscriptions are restored is not overwritten by the flush', async () => {
    const { client, calls } = createClient();

    await client.subscribe('heater/commands/mode');
    await client.publish('heater/temperature', '120');
    client.connection.connected = true;
    client.connection.subscribeAsync = async (...args) => {
        calls.push(['subscribe', ...args]);
        await client.publish('heater/temperature', '130');
    };

    await client.onConnect();

    assert.deepEqual(publishedPayloads(calls, 'heater/temperature'), ['130']);
    assert.equal(client.pendingPublishes.size, 0);
});

test('a failed availability publish does not stop subscriptions from being restored', async () => {
    const { client, calls } = createClient();

    await client.subscribe('heater/commands/mode');
    client.connection.connected = true;
    client.connection.publishAsync = async (topic, ...args) => {
        if (topic === 'energysmartbridge/availability') {
            throw new Error('broker rejected');
        }

        calls.push(['publish', topic, ...args]);
    };

    await client.onConnect();

    assert.ok(calls.some(([operation, topic]) => operation === 'subscribe' && topic === 'heater/commands/mode'));
    assert.equal(client.pendingPublishes.get('energysmartbridge/availability')?.payload, 'online');
});

test('a live publish supersedes a stale buffered value for the same topic', async () => {
    const { client, calls } = createClient(true);

    client.pendingPublishes.set('heater/temperature', { payload: '110', options: {} });

    await client.publish('heater/temperature', '125');

    assert.equal(client.pendingPublishes.size, 0);
    assert.deepEqual(publishedPayloads(calls, 'heater/temperature'), ['125']);
});

test('a failed publish re-buffers its value unless something newer is buffered', async () => {
    const { client } = createClient(true);

    client.connection.publishAsync = async () => {
        client.connection.connected = false;
        await client.publish('heater/temperature', '130');
        throw new Error('connection lost');
    };

    await client.publish('heater/temperature', '120');

    assert.equal(client.pendingPublishes.get('heater/temperature').payload, '130');
});

test('missing values are never published and non strings are stringified', async () => {
    const { client, calls } = createClient(true);

    assert.equal(await client.publish('heater/mode', undefined), false);
    assert.equal(await client.publish('heater/mode', null), false);
    await client.publish('heater/set_point', 120);

    assert.deepEqual(calls, [['publish', 'heater/set_point', '120', { retain: true }]]);
});

test('commands are routed by stripping the configured prefix', () => {
    const { client } = createClient(true);
    const commands = [];
    const heaters = new Map([['AABB', { updatePendingCommands: (...args) => commands.push(args) }]]);

    client.onMessage(heaters, 'energysmartbridge/AABB/commands/mode', Buffer.from('Electric'));
    client.onMessage(heaters, 'energysmartbridge/AABB/mode', Buffer.from('ignored'));
    client.onMessage(heaters, 'other/AABB/commands/mode', Buffer.from('ignored'));
    client.onMessage(heaters, 'energysmartbridge/CCDD/commands/mode', Buffer.from('ignored'));

    assert.deepEqual(commands, [['mode', 'Electric']]);
});

import mqtt from 'mqtt';
import { CONFIG } from './config.js';
import { LOGGER } from './logger.js';
import { AVAILABLE, UNAVAILABLE, bridgeAvailabilityTopic } from './topics.js';

// Waiting on MQTT would stall the controller's request until the broker returns.
const OPERATION_TIMEOUT = 5000;

// The port is optional in the add-on options, Home Assistant only supplies one
// when the broker is registered as a service
const DEFAULT_PORT = 1883;
const DEFAULT_TLS_PORT = 8883;

const withTimeout = (operation, onTimeout) => {
    let timer;

    return Promise.race([
        operation.finally(() => clearTimeout(timer)),
        new Promise((resolve) => {
            timer = setTimeout(() => {
                onTimeout();
                resolve(false);
            }, OPERATION_TIMEOUT);
            timer.unref();
        }),
    ]);
}

export class MQTT {
    connection;
    optimistic;
    pendingPublishes = new Map();
    subscriptions = new Set();
    restoring = false;

    constructor (WATER_HEATERS) {
        const { mqtt_host, mqtt_port, mqtt_username, mqtt_password, mqtt_optimistic, mqtt_ssl } = CONFIG();
        const protocol = mqtt_ssl ? 'mqtts' : 'mqtt';
        const port = mqtt_port || (mqtt_ssl ? DEFAULT_TLS_PORT : DEFAULT_PORT);

        this.connection = mqtt.connect(`${protocol}://${mqtt_host}:${port}`, {
            username: mqtt_username,
            password: mqtt_password,
            reconnectPeriod: 60000,
            resubscribe: false,
            // Retained state is buffered by topic below, rather than allowing
            // MQTT.js to append every offline report to an unbounded queue.
            queueQoSZero: false,
            will: {
                topic: bridgeAvailabilityTopic(),
                payload: UNAVAILABLE,
                retain: true,
            }
        });
        this.connection.on('connect', () => {
            this.onConnect().catch(error => LOGGER.error({message: "Failed To Restore MQTT State", error}));
        });
        this.connection.on('reconnect', () => LOGGER.info({message: "Reconnecting To MQTT Broker"}));
        this.connection.on('close', () => LOGGER.warn({message: "MQTT Connection Closed"}));
        this.connection.on('offline', () => LOGGER.warn({message: "MQTT Client Is Offline"}));
        this.connection.on('message', (topic, message) => this.onMessage(WATER_HEATERS, topic, message));
        this.connection.on('error', this.onError);

        this.optimistic = mqtt_optimistic;
    }

    async onConnect () {
        LOGGER.info({message: "Connected To MQTT Broker"});
        if (!await this.publish(bridgeAvailabilityTopic(), AVAILABLE)) {
            return;
        }

        for (const topic of this.subscriptions) {
            await this.subscribe(topic);
        }

        this.restoring = true;

        try {
            // Reports arriving during restoration are coalesced into the map
            // and drained in a subsequent pass, so older buffered state cannot
            // overwrite a newer live report.
            while (this.connection.connected && this.pendingPublishes.size > 0) {
                const pending = [...this.pendingPublishes.entries()];
                this.pendingPublishes.clear();

                for (const [topic, { payload, options }] of pending) {
                    if (!await this.publish(topic, payload, options, true)) {
                        return;
                    }
                }
            }
        } finally {
            this.restoring = false;
        }
    }

    onError (error) {
        LOGGER.error({message: "MQTT Error Occured", error});
    }

    onMessage (WATER_HEATERS, topic, message) {
        LOGGER.trace({message: "Got MQTT Message", topic, message});

        const [prefix, deviceId, commands, commandType] = topic.split('/');

        // Make sure we are on the commands topic
        if (commands !== 'commands') {
            return;
        }

        if (deviceId in WATER_HEATERS) {
            WATER_HEATERS[deviceId].updatePendingCommands(commandType, message.toString());
        }
    }

    // Never block the caller on the broker, a report from the controller has to
    // be answered whether or not MQTT is reachable
    async settle (operation, topic, description, onFailure) {
        const guarded = operation.then(() => true).catch(error => {
            onFailure?.();
            LOGGER.error({message: "MQTT Operation Failed", topic, error});
            return false;
        });

        return await withTimeout(guarded, () => {
            onFailure?.();
            LOGGER.warn({message: description, topic});
        });
    }

    async publish (topic, payload, options = {}, restoring = false) {
        if (!this.connection.connected || (this.restoring && !restoring)) {
            this.pendingPublishes.set(topic, { payload, options });
            LOGGER.debug({message: "Latest MQTT Value Is Buffered", topic});
            return false;
        }

        return await this.settle(
            this.connection.publishAsync(topic, payload, {retain: true, ...options}),
            topic,
            "Timed Out Publishing To MQTT",
            () => this.pendingPublishes.set(topic, { payload, options }));
    }

    async subscribe (topic) {
        this.subscriptions.add(topic);

        if (!this.connection.connected) {
            LOGGER.debug({message: "MQTT Broker Is Unreachable, Subscription Is Deferred", topic});
            return;
        }

        return await this.settle(
            this.connection.subscribeAsync(topic),
            topic,
            "Timed Out Subscribing To MQTT Topic");
    }

    async disconnect () {
        await this.publish(bridgeAvailabilityTopic(), UNAVAILABLE);
        await this.connection.endAsync();
    }
}

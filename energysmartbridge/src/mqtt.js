import mqtt from 'mqtt';
import { CONFIG } from './config.js';
import { LOGGER } from './logger.js';
import { AVAILABLE, UNAVAILABLE, bridgeAvailabilityTopic } from './topics.js';

// Messages published while the broker is unreachable stay queued in memory,
// waiting on them would stall the controller's request until the broker returns
const OPERATION_TIMEOUT = 5000;

// The port is optional in the add-on options, Home Assistant only supplies one
// when the broker is registered as a service
const DEFAULT_PORT = 1883;

const withTimeout = (operation, onTimeout) => {
    let timer;

    return Promise.race([
        operation.finally(() => clearTimeout(timer)),
        new Promise((resolve) => {
            timer = setTimeout(() => {
                onTimeout();
                resolve();
            }, OPERATION_TIMEOUT);
            timer.unref();
        }),
    ]);
}

export class MQTT {
    connection;
    optimistic;

    constructor (WATER_HEATERS) {
        const { mqtt_host, mqtt_port, mqtt_username, mqtt_password, mqtt_optimistic } = CONFIG();

        this.connection = mqtt.connect(`mqtt://${mqtt_host}:${mqtt_port || DEFAULT_PORT}`, {
            username: mqtt_username,
            password: mqtt_password,
            reconnectPeriod: 60000,
            will: {
                topic: bridgeAvailabilityTopic(),
                payload: UNAVAILABLE,
                retain: true,
            }
        });
        this.connection.on('connect', () => this.onConnect());
        this.connection.on('reconnect', () => LOGGER.info({message: "Reconnecting To MQTT Broker"}));
        this.connection.on('close', () => LOGGER.warn({message: "MQTT Connection Closed"}));
        this.connection.on('offline', () => LOGGER.warn({message: "MQTT Client Is Offline"}));
        this.connection.on('message', (topic, message) => this.onMessage(WATER_HEATERS, topic, message));
        this.connection.on('error', this.onError);

        this.optimistic = mqtt_optimistic;
    }

    async onConnect () {
        LOGGER.info({message: "Connected To MQTT Broker"});
        await this.publish(bridgeAvailabilityTopic(), AVAILABLE);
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
    async settle (operation, topic, description) {
        const guarded = operation.catch(error => LOGGER.error({message: "MQTT Operation Failed", topic, error}));

        if (!this.connection.connected) {
            LOGGER.debug({message: "MQTT Broker Is Unreachable, Message Is Queued", topic});
            return;
        }

        return await withTimeout(guarded, () => LOGGER.warn({message: description, topic}));
    }

    async publish (topic, payload, options = {}) {
        return await this.settle(
            this.connection.publishAsync(topic, payload, {retain: true, ...options}),
            topic,
            "Timed Out Publishing To MQTT");
    }

    async subscribe (topic) {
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

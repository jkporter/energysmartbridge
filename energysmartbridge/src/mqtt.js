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

        // Everything reported while the broker state is being restored goes
        // through the buffer, so a live report can never be overwritten by
        // older buffered state flushed after it.
        this.restoring = true;

        try {
            // A failed availability publish is re-buffered and retried in the
            // flush below, the subscriptions have to be restored regardless.
            await this.publish(bridgeAvailabilityTopic(), AVAILABLE, {}, true);

            for (const topic of this.subscriptions) {
                await this.subscribe(topic);
            }

            // Reports arriving during restoration are coalesced into the map
            // and drained in a subsequent pass. Entries are removed one at a
            // time so a failure leaves the rest buffered for the next connect.
            while (this.connection.connected && this.pendingPublishes.size > 0) {
                for (const topic of [...this.pendingPublishes.keys()]) {
                    const entry = this.pendingPublishes.get(topic);

                    if (!entry) {
                        continue;
                    }

                    this.pendingPublishes.delete(topic);

                    if (!await this.publish(topic, entry.payload, entry.options, true)) {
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

        // The prefix is free text and may itself contain slashes, so strip it
        // rather than splitting the topic positionally
        const prefix = `${CONFIG().mqtt_prefix}/`;

        if (!topic.startsWith(prefix)) {
            return;
        }

        const [deviceId, commands, commandType, ...rest] = topic.slice(prefix.length).split('/');

        // Make sure we are on the commands topic
        if (commands !== 'commands' || !commandType || rest.length > 0) {
            return;
        }

        WATER_HEATERS.get(deviceId)?.updatePendingCommands(commandType, message.toString());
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
        // An empty retained publish clears the topic on the broker, which is
        // never what a missing value means
        if (payload == null) {
            LOGGER.debug({message: "Skipping MQTT Publish Without A Value", topic});
            return false;
        }

        const message = Buffer.isBuffer(payload) ? payload : String(payload);

        if (!this.connection.connected || (this.restoring && !restoring)) {
            this.pendingPublishes.set(topic, { payload: message, options });
            LOGGER.debug({message: "Latest MQTT Value Is Buffered", topic});
            return false;
        }

        // A value going out live supersedes anything buffered for the topic,
        // otherwise a stale buffered value would be flushed on the next connect
        this.pendingPublishes.delete(topic);

        return await this.settle(
            this.connection.publishAsync(topic, message, {retain: true, ...options}),
            topic,
            "Timed Out Publishing To MQTT",
            () => {
                // Anything buffered while this was in flight is newer
                if (!this.pendingPublishes.has(topic)) {
                    this.pendingPublishes.set(topic, { payload: message, options });
                }
            });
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

        // The broker may have gone away mid-shutdown, do not let that hold the
        // process open
        await withTimeout(
            this.connection.endAsync().catch(error => LOGGER.error({message: "Failed To Close MQTT Connection", error})),
            () => LOGGER.warn({message: "Timed Out Closing MQTT Connection"}));
    }
}

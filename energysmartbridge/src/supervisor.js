import { CONFIG } from './config.js';
import { LOGGER } from './logger.js';

const SUPERVISOR_API = process.env.SUPERVISOR_API || 'http://supervisor';
const REQUEST_TIMEOUT = 5000;

const MQTT_SERVICE_MAPPING = {
    mqtt_host: 'host',
    mqtt_port: 'port',
    mqtt_username: 'username',
    mqtt_password: 'password',
    mqtt_ssl: 'ssl',
};

const fetchMQTTService = async () => {
    const response = await fetch(`${SUPERVISOR_API}/services/mqtt`, {
        headers: { Authorization: `Bearer ${process.env.SUPERVISOR_TOKEN}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    });

    if (!response.ok) {
        LOGGER.warn({message: "Supervisor Has No MQTT Service To Share", status: response.status});
        return undefined;
    }

    const { data } = await response.json();

    return data;
}

// Home Assistant hands out the broker details for the services an add-on wants,
// anything set in the add-on options takes priority over them
export const applyMQTTService = async () => {
    const config = CONFIG();

    // A host in the add-on options identifies a user-managed broker. Do not
    // combine that host with credentials or TLS settings from HA's broker.
    if (config.mqtt_host) {
        LOGGER.debug({message: "MQTT Broker Configured, Not Asking Supervisor"});
        return config;
    }

    const missing = Object.keys(MQTT_SERVICE_MAPPING).filter(option => !config[option]);

    if (missing.length === 0) {
        LOGGER.debug({message: "MQTT Broker Fully Configured, Not Asking Supervisor"});
        return config;
    }

    if (!process.env.SUPERVISOR_TOKEN) {
        LOGGER.debug({message: "No Supervisor Token, Using The Configured MQTT Settings Only"});
        return config;
    }

    let service;
    try {
        service = await fetchMQTTService();
    } catch (error) {
        LOGGER.error({message: "Failed To Load The MQTT Service From Supervisor", error});
        return config;
    }

    if (!service) {
        return config;
    }

    const applied = missing.filter(option => service[MQTT_SERVICE_MAPPING[option]] != null);

    for (const option of applied) {
        config[option] = service[MQTT_SERVICE_MAPPING[option]];
    }

    LOGGER.info({message: "Took MQTT Settings From Home Assistant", options: applied});

    return config;
}

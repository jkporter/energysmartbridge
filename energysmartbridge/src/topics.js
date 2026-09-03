import { CONFIG } from './config.js';

export const AVAILABLE = 'online';
export const UNAVAILABLE = 'offline';

export const bridgeAvailabilityTopic = () => `${CONFIG().mqtt_prefix}/availability`;

export const deviceTopic = (deviceId, suffix) => `${CONFIG().mqtt_prefix}/${deviceId}/${suffix}`;

export const deviceAvailabilityTopic = (deviceId) => deviceTopic(deviceId, 'availability');

export const commandTopic = (deviceId, name) => deviceTopic(deviceId, `commands/${name}`);

export const discoveryTopic = (component, deviceId, name) => {
    const { mqtt_homeassistant_prefix } = CONFIG();

    return `${mqtt_homeassistant_prefix}/${component}/${deviceId}${name ? `/${name}` : ''}/config`;
}

// The bridge is only as useful as the controller talking to it, so entities
// require both the bridge and the device itself to be reporting
export const availabilityConfig = (deviceId) => ([
    { topic: bridgeAvailabilityTopic() },
    { topic: deviceAvailabilityTopic(deviceId) },
]);

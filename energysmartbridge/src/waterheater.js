import { BinarySensor } from "./binarySensor.js";
import { LOGGER } from "./logger.js";
import { Sensor } from "./sensor.js";
import { MAPPING, MODE_MAPPING } from './mappings.js';
import { Number as NumberEntity } from "./number.js";
import { AVAILABLE, UNAVAILABLE, availabilityConfig, commandTopic, deviceAvailabilityTopic, deviceTopic, discoveryTopic } from './topics.js';

export const COMMAND_MAPPING = {
    mode: 'Mode',
    updateRate: 'UpdateRate',
    temperature: 'SetPoint',
}

// The controller reports every UpdateRate seconds, so allow a couple of missed
// reports plus some slack before calling the device unavailable
const MISSED_REPORTS = 2;
const AVAILABILITY_GRACE = 60;
const DEFAULT_UPDATE_RATE = 600;

export class WaterHeater {
    mqtt;
    pendingCommands;
    sensors = {};

    availabilityTimer;
    configPublished = false;

    moduleAPI;
    moduleFirmwareVersion;
    masterFirmwareVersion;
    masterModelId;
    displayFirmwareVersion;
    wifiFirmwareVersion;
    updateRate;
    mode;
    setPoint;
    units;
    leakDetected;
    maxSetPoint;
    grid;
    airFilterStatus;
    condensePumpFail;
    availableModes = [];
    heating;
    hotWaterVolume;
    leak;
    dryFire;
    elementFail;
    tankSensorFail;
    ecoError;
    masterDisplayFail;
    systemSensorFail;
    systemFail;
    upperTemperature;
    lowerTemperature;
    faultCodes;
    unConnectNumber;
    addressData;
    signalStrength;

    constructor(mqtt) {
        this.mqtt = mqtt;
    }

    async bootstrap(queryParams) {
        await this.convertQueryParams(queryParams);
        await this.createHomeAssistantConfig();
        await this.listenForCommands();
    }

    async createUpdateSensor(queryParams, key, type, config = {}, ...args) {
        LOGGER.trace({ message: "Converting key to sensor", key });

        if (MAPPING[key] in this.sensors) {
            await this.sensors[MAPPING[key]].updateValue(queryParams[key]);
        } else {
            this.sensors[MAPPING[key]] = new type(MAPPING[key], this, queryParams[key], this.mqtt, config, ...args);
            await this.sensors[MAPPING[key]].bootstrap();
        }
    }

    async convertQueryParams(queryParams) {
        const keys = Object.keys(queryParams);

        // Do device id first since we need it to create all the other sensors
        if (keys.includes('DeviceText')) {
            LOGGER.trace({ message: 'Setting device id', deviceId: queryParams['DeviceText'] });
            this[MAPPING['DeviceText']] = queryParams['DeviceText'];
        }

        // Process Units before the main loop so the unit symbol is available
        // for temperature sensor creation (LowerTemp, UpperTemp, MaxSetPoint)
        let unitsChanged = false;

        if ('Units' in queryParams) {
            LOGGER.trace({ message: 'Got Unit', unit: queryParams['Units'] });
            unitsChanged = this.units !== queryParams['Units'];
            this.units = queryParams['Units'];
        } else if (this.units == null) {
            LOGGER.warn({ message: 'No Unit provided, defaulting to System' });
        }

        // These become sensors further down, but the discovery payloads and the
        // availability timer are built from the water heater itself
        if ('MaxSetPoint' in queryParams) {
            this.maxSetPoint = parseInt(queryParams['MaxSetPoint']);
        }
        if ('MasterModelId' in queryParams) {
            this.masterModelId = queryParams['MasterModelId'];
        }
        if ('MasterFwVer' in queryParams) {
            this.masterFirmwareVersion = queryParams['MasterFwVer'];
        }
        if ('UpdateRate' in queryParams) {
            this.updateRate = parseInt(queryParams['UpdateRate']);
        }

        const unit = this.units ? `°${this.units}` : undefined;

        for (const key of keys) {
            LOGGER.trace({ message: "Converting key", key });

            if (key in MAPPING) {
                switch (key) {
                    case 'DeviceText':
                    case 'Units':
                        // Already handled before this loop; skip.
                        break;
                    case 'AvailableModes':
                        this[MAPPING[key]] = queryParams[key].split(',');
                        break;
                    case 'SetPoint':
                        this[MAPPING[key]] = parseInt(queryParams[key]);
                        break;
                    case 'Mode':
                        this[MAPPING[key]] = queryParams[key];
                        break;
                    case 'Grid':
                    case 'SystemInHeating':
                    case 'Leak':
                    case 'LeakDetect':
                    case 'DryFire':
                    case 'ElementFail':
                    case 'TankSensorFail':
                    case 'EcoError':
                    case 'MasterDispFail':
                    case 'CompSensorFail':
                    case 'SysSensorFail':
                    case 'SystemFail':
                    case 'CondensePumpFail':
                        await this.createUpdateSensor(queryParams, key, BinarySensor, { entity_category: 'diagnostic' });
                        break;
                    case 'AirFilterStatus':
                        await this.createUpdateSensor(queryParams, key, BinarySensor, { entity_category: 'diagnostic' }, true);
                        break;
                    case 'FaultCodes':
                    case 'HotWaterVol':
                        await this.createUpdateSensor(queryParams, key, Sensor, { entity_category: 'diagnostic' });
                        break;
                    case 'LowerTemp':
                    case 'UpperTemp':
                    // case 'MaxSetPoint':
                        await this.createUpdateSensor(queryParams, key, Sensor, { unit_of_measurement: unit, state_class: 'measurement', entity_category: 'diagnostic' });
                        break;
                    case 'ModuleApi':
                    case 'ModFwVer':
                    case 'MasterFwVer':
                    case 'MasterModelId':
                    case 'DisplayFwVer':
                    case 'WifiFwVer':
                    case 'UnConnectNumber':
                    case 'AddrData':
                        await this.createUpdateSensor(queryParams, key, Sensor, { entity_category: 'diagnostic' });
                        break;
                    case 'SignalStrength':
                        await this.createUpdateSensor(queryParams, key, Sensor, { entity_category: 'diagnostic', unit_of_measurement: 'dBm', state_class: 'measurement' });
                        break;
                    case 'UpdateRate':
                        await this.createUpdateSensor(queryParams, key, NumberEntity, { entity_category: 'config', unit_of_measurement: 's', optimistic: this.mqtt.optimistic }, 30, 600);
                        break;
                    default:
                    //convertedParams[MAPPING[key]] = queryParams[key];
                }
            }
        }

        // Regenerate the HA configs to pick up the new unit symbols, but only
        // once a config has been published, otherwise the first report would
        // retain a config built from a half parsed device state
        if (unitsChanged && this.configPublished) {
            await this.createHomeAssistantConfig();
            await this.refreshTemperatureSensors(unit);
        }

        await this.updateMQTTData();
        await this.markAvailable();
    }


    updatePendingCommands(key, value) {
        if (!(key in COMMAND_MAPPING)) {
            return;
        }

        let command = value;

        if (key === 'temperature') {
            // Home Assistant sends a float, the controller wants a whole number
            // that it will refuse above its own maximum
            const temperature = Math.round(Number.parseFloat(value));

            if (!Number.isFinite(temperature)) {
                LOGGER.warn({ message: "Ignoring Invalid Temperature Command", deviceId: this.deviceId, value });
                return;
            }

            command = String(Number.isInteger(this.maxSetPoint) ? Math.min(temperature, this.maxSetPoint) : temperature);
        }

        if (!this.pendingCommands) {
            this.pendingCommands = {};
        }

        this.pendingCommands[COMMAND_MAPPING[key]] = command;

        LOGGER.trace({ message: "Updated Pending Commands", pendingCommands: this.pendingCommands });
    }

    toResponse() {
        const response = {
            Success: "0",
            ...this.pendingCommands,
        }

        delete this.pendingCommands;

        return response;
    }

    // Missed reports are the only signal we get that the controller has
    // stopped talking to us, so the reporting interval drives availability
    async markAvailable() {
        await this.mqtt.publish(deviceAvailabilityTopic(this.deviceId), AVAILABLE);
        this.scheduleUnavailable();
    }

    scheduleUnavailable() {
        clearTimeout(this.availabilityTimer);

        const updateRate = Number.isInteger(this.updateRate) ? this.updateRate : DEFAULT_UPDATE_RATE;
        const timeout = (updateRate * MISSED_REPORTS + AVAILABILITY_GRACE) * 1000;

        this.availabilityTimer = setTimeout(() => {
            LOGGER.warn({ message: "Water Heater Stopped Reporting", deviceId: this.deviceId, updateRate });

            this.mqtt.publish(deviceAvailabilityTopic(this.deviceId), UNAVAILABLE)
                .catch(error => LOGGER.error({ message: "Failed To Publish Unavailable", deviceId: this.deviceId, error }));
        }, timeout);
        this.availabilityTimer.unref();
    }

    stop() {
        clearTimeout(this.availabilityTimer);
    }

    generateDeviceConfig() {
        return {
            device: {
                "identifiers": [this.deviceId],
                "connections": [["mac", this.deviceId]],
                "name": `Hot Water Heater ${this.deviceId}`,
                "model_id": this.masterModelId,
                "sw_version": this.masterFirmwareVersion,
            }
        }
    }

    generateModeMappingTemplate(inverse) {
        const mapping = {};

        for (const mode of this.availableModes) {
            if (mode in MODE_MAPPING) {
                if (inverse) {
                    mapping[MODE_MAPPING[mode]] = mode;
                } else {
                    mapping[mode] = MODE_MAPPING[mode];
                }
            }
        }

        return `{% set lookup = ${JSON.stringify(mapping)} %}{{- lookup[value] -}}`;
    }

    // The temperature sensors capture the unit in their discovery config, so a
    // unit change has to be pushed into them as well as the water heater
    async refreshTemperatureSensors(unit) {
        for (const name of ['lowerTemperature', 'upperTemperature']) {
            const sensor = this.sensors[name];

            if (!sensor) {
                continue;
            }

            sensor.config.unit_of_measurement = unit;
            await sensor.publishConfig();
        }
    }

    async listenForCommands() {
        await this.mqtt.subscribe(commandTopic(this.deviceId, 'temperature'));
        await this.mqtt.subscribe(commandTopic(this.deviceId, 'mode'));
    }

    async createHomeAssistantConfig() {
        await this.mqtt.publish(discoveryTopic('water_heater', this.deviceId), JSON.stringify({
            // Mode Config
            mode_state_topic: deviceTopic(this.deviceId, 'mode'),
            mode_state_template: this.generateModeMappingTemplate(false),
            modes: this.availableModes.filter(mode => mode in MODE_MAPPING).map(mode => MODE_MAPPING[mode]), // dynamically built list of supported modes

            mode_command_topic: commandTopic(this.deviceId, 'mode'),
            mode_command_template: this.generateModeMappingTemplate(true),

            optimistic: this.mqtt.optimistic,

            // Temperature
            temperature_state_topic: deviceTopic(this.deviceId, 'set_point'),
            temperature_command_topic: commandTopic(this.deviceId, 'temperature'),
            current_temperature_topic: deviceTopic(this.deviceId, 'current_temperature'),
            max_temp: Number.isInteger(this.maxSetPoint) ? this.maxSetPoint : undefined,
            temperature_unit: this.units,

            availability: availabilityConfig(this.deviceId),
            availability_mode: 'all',

            unique_id: `${this.deviceId}_water_heater`,
            ...this.generateDeviceConfig(),
        }), { retain: true });

        this.configPublished = true;
    }

    async updateMQTTData() {
        if (this.sensors.lowerTemperature && this.sensors.upperTemperature) {
            await this.mqtt.publish(deviceTopic(this.deviceId, 'current_temperature'), ((parseInt(this.sensors.lowerTemperature.value) + parseInt(this.sensors.upperTemperature.value)) / 2).toFixed(0));
        }

        if (this.mode != null && (!this.mqtt.optimistic || !this.pendingCommands || this.pendingCommands[COMMAND_MAPPING['mode']] == null))
            await this.mqtt.publish(deviceTopic(this.deviceId, 'mode'), this.mode);
        if (this.setPoint != null && (!this.mqtt.optimistic || !this.pendingCommands || this.pendingCommands[COMMAND_MAPPING['temperature']] == null))
            await this.mqtt.publish(deviceTopic(this.deviceId, 'set_point'), this.setPoint.toString());
    }
}
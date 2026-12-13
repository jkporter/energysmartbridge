import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

process.env.CONFIG_PATH = fileURLToPath(new URL('./fixtures/options.json', import.meta.url));

const { WaterHeater } = await import('../src/waterheater.js');

const REPORT = {
    DeviceText: 'AABBCCDDEEFF',
    Password: 'secret',
    MasterModelId: 'HPWH',
    MasterFwVer: '1.2',
    UpdateRate: '300',
    Mode: 'Hybrid',
    SetPoint: '120',
    Units: 'F',
    MaxSetPoint: '140',
    AvailableModes: 'Electric,Hybrid,Vacation',
    SystemInHeating: 'True',
    UpperTemp: '122',
    LowerTemp: '118',
    HotWaterVol: 'High',
};

const createMQTT = () => {
    const published = new Map();
    const subscribed = [];

    return {
        optimistic: true,
        published,
        subscribed,
        async publish (topic, payload) {
            published.set(topic, payload);
            return true;
        },
        async subscribe (topic) {
            subscribed.push(topic);
            return true;
        },
    };
};

const createWaterHeater = async (report = REPORT) => {
    const mqtt = createMQTT();
    const waterHeater = new WaterHeater(mqtt);

    await waterHeater.bootstrap(report);
    waterHeater.stop();

    return { mqtt, waterHeater };
};

test('discovery payloads carry a domain prefixed, lowercase default entity id', async () => {
    const { mqtt } = await createWaterHeater();

    const config = JSON.parse(mqtt.published.get('homeassistant/sensor/AABBCCDDEEFF/upperTemperature/config'));

    assert.equal(config.default_entity_id, 'sensor.aabbccddeeff_upper_temperature');
    assert.equal(config.unit_of_measurement, '°F');
    assert.equal(config.device.model_id, 'HPWH');

    const heating = JSON.parse(mqtt.published.get('homeassistant/binary_sensor/AABBCCDDEEFF/heating/config'));

    assert.equal(heating.default_entity_id, 'binary_sensor.aabbccddeeff_is_heating');
});

test('the water heater discovery payload reflects the report', async () => {
    const { mqtt } = await createWaterHeater();

    const config = JSON.parse(mqtt.published.get('homeassistant/water_heater/AABBCCDDEEFF/config'));

    assert.deepEqual(config.modes, ['electric', 'eco', 'off']);
    assert.equal(config.max_temp, 140);
    assert.equal(config.temperature_unit, 'F');
    assert.equal(mqtt.published.get('energysmartbridge/AABBCCDDEEFF/current_temperature'), '120');
    assert.equal(mqtt.published.get('energysmartbridge/AABBCCDDEEFF/set_point'), '120');
    assert.equal(mqtt.published.get('energysmartbridge/AABBCCDDEEFF/mode'), 'Hybrid');
    assert.equal(mqtt.published.get('energysmartbridge/AABBCCDDEEFF/availability'), 'online');
    assert.deepEqual(mqtt.subscribed.sort(), [
        'energysmartbridge/AABBCCDDEEFF/commands/mode',
        'energysmartbridge/AABBCCDDEEFF/commands/temperature',
        'energysmartbridge/AABBCCDDEEFF/commands/updateRate',
    ]);
});

test('a report without units keeps the previous unit', async () => {
    const { mqtt, waterHeater } = await createWaterHeater();
    const { Units, ...report } = REPORT;

    mqtt.published.clear();
    await waterHeater.convertQueryParams(report);
    waterHeater.stop();

    assert.equal(waterHeater.units, 'F');
    assert.equal(mqtt.published.has('homeassistant/water_heater/AABBCCDDEEFF/config'), false);
});

test('a unit change republishes the water heater and the temperature sensors', async () => {
    const { mqtt, waterHeater } = await createWaterHeater();

    mqtt.published.clear();
    await waterHeater.convertQueryParams({ ...REPORT, Units: 'C' });
    waterHeater.stop();

    const config = JSON.parse(mqtt.published.get('homeassistant/water_heater/AABBCCDDEEFF/config'));
    const sensor = JSON.parse(mqtt.published.get('homeassistant/sensor/AABBCCDDEEFF/lowerTemperature/config'));

    assert.equal(config.temperature_unit, 'C');
    assert.equal(sensor.unit_of_measurement, '°C');
});

test('temperature commands are rounded, clamped, and validated', async () => {
    const { waterHeater } = await createWaterHeater();

    waterHeater.updatePendingCommands('temperature', '122.6');
    assert.deepEqual(waterHeater.toResponse(), { Success: '0', SetPoint: '123' });

    waterHeater.updatePendingCommands('temperature', '150');
    assert.deepEqual(waterHeater.toResponse(), { Success: '0', SetPoint: '140' });

    waterHeater.updatePendingCommands('temperature', 'warm');
    assert.deepEqual(waterHeater.toResponse(), { Success: '0' });

    waterHeater.updatePendingCommands('mode', 'Electric');
    waterHeater.updatePendingCommands('unknown', 'ignored');
    assert.deepEqual(waterHeater.toResponse(), { Success: '0', Mode: 'Electric' });
});

test('pending optimistic commands are not overwritten by the next report', async () => {
    const { mqtt, waterHeater } = await createWaterHeater();

    waterHeater.updatePendingCommands('mode', 'Electric');
    mqtt.published.clear();
    await waterHeater.convertQueryParams(REPORT);
    waterHeater.stop();

    assert.equal(mqtt.published.has('energysmartbridge/AABBCCDDEEFF/mode'), false);
    assert.equal(mqtt.published.get('energysmartbridge/AABBCCDDEEFF/set_point'), '120');
});

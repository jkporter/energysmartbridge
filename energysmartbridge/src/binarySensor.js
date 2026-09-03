import { BaseEntity } from './baseEntity.js';
import { LOGGER } from './logger.js';

export class BinarySensor extends BaseEntity {
    sensorType = "binary_sensor";

    inverse;
    
    constructor (name, waterHeater, value, mqtt, config = {}, inverse = false) {
        super(name, waterHeater, value, mqtt, config);
        this.inverse = inverse || false;
        this.value = this.convertValue(this.value);
    }

    convertValue (value) {
        if (value == null) {
            LOGGER.warn({message: "Got Binary Sensor Without A Value", name: this.name});
            return value;
        }

        switch (String(value).toUpperCase()) {
            case 'DISABLED':
            case 'FALSE':
            case 'NONE':
            case 'NOTDETECTED':
                return (this.inverse ? 'ON' : 'OFF');
            case 'ENABLED':
            case 'TRUE':
            case 'OK':
            case 'DETECTED':
                return (this.inverse ? 'OFF' : 'ON');
            default:
                LOGGER.warn({message: "Got Unknown Binary Sensor Value", name: this.name, value});
                return value;
        }
    }

    async updateValue (value) {
        await super.updateValue(this.convertValue(value));
    }
}

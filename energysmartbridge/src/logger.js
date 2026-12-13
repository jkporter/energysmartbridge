import pino from 'pino';
import { CONFIG } from './config.js';

// Pretty printing runs in a worker thread rather than a piped process, so node
// stays the process the supervisor signals and can shut down cleanly
const transport = process.env.PRETTY_LOGS === 'true'
    ? { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:standard' } }
    : undefined;

export const LOGGER = pino({
    level: CONFIG().log_level,
    redact: {
        paths: ['config.mqtt_password', 'body.Password', 'body.password'],
        censor: '[REDACTED]',
    },
    transport,
});

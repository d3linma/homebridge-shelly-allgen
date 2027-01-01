import type { CoIoTValues } from '../discovery/coiot.js';
import { num } from './parse.js';
import type { ShellyComponent } from './types.js';

/**
 * Battery models that are awake for only a few seconds per report, so they can
 * be neither discovered on demand nor polled. They are driven entirely by the
 * CoIoT status packet they send each time they wake.
 * Names have no ampersand because HomeKit rejects it.
 */
const SLEEPING_MODELS: Readonly<Record<string, string>> = { 'SHHT-1': 'Shelly HT' };

/** An H&T reports at least every 12 hours; two missed reports mean it is gone (flat battery, out of range). */
export const REPORT_TIMEOUT_MS = 25 * 60 * 60 * 1000;

export function sleepingModelName(model: string): string | undefined {
  return Object.hasOwn(SLEEPING_MODELS, model) ? SLEEPING_MODELS[model] : undefined;
}

// CoIoT sensor ids: the first is CoIoT v2 (firmware 1.8+), the second the legacy v1 id.
const TEMPERATURE = [3101, 33];
const HUMIDITY = [3103, 44];
const BATTERY = [3111, 77];
const SENSOR_ERROR = 3115;

/**
 * Turn an H&T status packet into components. A reading the device marks as
 * invalid (null, out of range, or sensorError) keeps the last good value from
 * `previous` and is flagged as a fault rather than shown as a real reading.
 */
export function reportComponents(values: CoIoTValues, previous: readonly ShellyComponent[] = []): ShellyComponent[] {
  const error = Number(values.get(SENSOR_ERROR) ?? 0) !== 0;
  const out: ShellyComponent[] = [];
  const add = (ids: number[], key: string, id: number, sensorKind: string, unit: string, min: number, max: number) => {
    const reported = ids.find(i => values.has(i));
    if (reported === undefined) return;
    const reading = num(values.get(reported));
    const valid = reading !== undefined && reading >= min && reading <= max && !(error && sensorKind !== 'battery');
    const last = previous.find(c => c.key === key)?.state as { value?: unknown } | undefined;
    const value = valid ? reading : typeof last?.value === 'number' ? last.value : undefined;
    // No good value has ever been seen: leave the component out instead of inventing 0.
    if (value === undefined) return;
    out.push({ key, type: 'sensor', id, sensorKind, state: { value, unit, ...(valid ? {} : { fault: true }) } });
  };
  add(TEMPERATURE, 'sensor:temperature', 0, 'temperature', 'celsius', -100, 100);
  add(HUMIDITY, 'sensor:humidity', 1, 'humidity', 'percent', 0, 100);
  add(BATTERY, 'sensor:battery', 5, 'battery', 'percent', 0, 100);
  return out;
}

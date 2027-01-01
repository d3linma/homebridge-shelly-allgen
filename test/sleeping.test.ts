import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { API, Logging, PlatformConfig } from 'homebridge';
import { ShellyAllGenPlatform } from '../src/platform.js';
import type { ShellyComponent } from '../src/shelly/types.js';
import { statusPacket } from './helpers/coap.js';
import { device, FakePlatformAccessory, hap } from './helpers/accessory.js';

const { Characteristic: C, Service: S } = hap;
const HOUR = 60 * 60 * 1000;

interface Internals {
  coiotActive: boolean;
  accessories: Map<string, FakePlatformAccessory>;
  handlers: Map<string, { close(): void }>;
  removeExcludedGenerations(): void;
  restoreSleeping(): void;
  registerEndpoint(endpoint: { host: string; generation?: string }): Promise<void>;
}

const open: Internals[] = [];

function setup(config: Record<string, unknown> = {}, cached: FakePlatformAccessory[] = []) {
  const api = {
    hap, version: 2.7, serverVersion: '2.0.0', hapLibraryVersion: () => '1.0.0',
    platformAccessory: FakePlatformAccessory, on: vi.fn(),
    registerPlatformAccessories: vi.fn(), updatePlatformAccessories: vi.fn(), unregisterPlatformAccessories: vi.fn(),
  };
  const log = Object.assign(vi.fn(), { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() });
  const platform = new ShellyAllGenPlatform(log as unknown as Logging, { platform: 'ShellyAllGen', name: 'Test', ...config } as PlatformConfig, api as unknown as API);
  const internals = platform as unknown as Internals;
  // Stands in for a bound UDP socket; packets are handed straight to the listener.
  internals.coiotActive = true;
  for (const a of cached) platform.configureAccessory(a as never);
  internals.removeExcludedGenerations();
  internals.restoreSleeping();
  open.push(internals);
  const send = (packet: Buffer, address = '192.0.2.50') =>
    (platform.coiot as unknown as { handleMessage(b: Buffer, r: { address: string }): void }).handleMessage(packet, { address });
  return { api, log, internals, send, accessories: () => [...internals.accessories.values()] };
}

const report = (readings: Record<number, unknown> = {}, id = 'AABBCC') =>
  statusPacket('SHHT-1', id, { 3101: 21.5, 3103: 45, 3111: 90, 3115: 0, ...readings });
const read = (a: FakePlatformAccessory, service: typeof hap.Service, characteristic: unknown) =>
  a.getService(service)!.getCharacteristic(characteristic as never)!.handleGetRequest();

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  for (const p of open.splice(0)) for (const h of p.handlers.values()) h.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Shelly H&T', () => {
  it('is added from its first report and never polled', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { api, send, accessories } = setup();
    send(report());
    expect(api.registerPlatformAccessories).toHaveBeenCalledTimes(1);
    const [a] = accessories();
    expect(await read(a, S.TemperatureSensor, C.CurrentTemperature)).toBe(21.5);
    expect(await read(a, S.HumiditySensor, C.CurrentRelativeHumidity)).toBe(45);
    expect(await read(a, S.Battery, C.BatteryLevel)).toBe(90);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('updates the same accessory, including below zero and low battery', async () => {
    const { api, send, accessories } = setup();
    send(report());
    send(report({ 3101: -12.3, 3111: 15 }), '192.0.2.51');
    expect(api.registerPlatformAccessories).toHaveBeenCalledTimes(1);
    expect(accessories()).toHaveLength(1);
    expect(await read(accessories()[0], S.TemperatureSensor, C.CurrentTemperature)).toBeCloseTo(-12.3);
    expect(await read(accessories()[0], S.Battery, C.StatusLowBattery)).toBe(C.StatusLowBattery.BATTERY_LEVEL_LOW);
  });

  it('keeps the last good value and flags a fault on invalid readings', async () => {
    const { send, accessories } = setup();
    send(report());
    send(report({ 3101: 999, 3103: null }));
    const [a] = accessories();
    expect(await read(a, S.TemperatureSensor, C.CurrentTemperature)).toBe(21.5);
    expect(await read(a, S.TemperatureSensor, C.StatusFault)).toBe(C.StatusFault.GENERAL_FAULT);
    send(report());
    expect(await read(a, S.TemperatureSensor, C.StatusFault)).toBe(C.StatusFault.NO_FAULT);
  });

  it('goes offline after 25 hours of silence and recovers on the next report', async () => {
    const { send, accessories } = setup();
    send(report());
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    const [a] = accessories();
    expect(await read(a, S.TemperatureSensor, C.CurrentTemperature)).toBe(21.5);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    await expect(read(a, S.TemperatureSensor, C.CurrentTemperature)).rejects.toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    send(report({ 3101: 19 }));
    expect(await read(a, S.TemperatureSensor, C.CurrentTemperature)).toBe(19);
  });

  it('comes back after a restart with its last values, matched by a full or short MAC', async () => {
    const first = setup();
    first.send(report());
    const cached = first.accessories()[0];
    const { api, send, accessories } = setup({}, [cached]);
    expect(await read(cached, S.TemperatureSensor, C.CurrentTemperature)).toBe(21.5);
    send(report({ 3101: 18 }, '112233AABBCC'));
    expect(accessories()).toHaveLength(1);
    expect(api.registerPlatformAccessories).not.toHaveBeenCalled();
    expect(await read(cached, S.TemperatureSensor, C.CurrentTemperature)).toBe(18);
  });

  it('uses the configured name and filters', () => {
    const { send, accessories } = setup({ devices: [{ host: 'shellyht-aabbcc.local', name: 'Källare', exclude: ['battery'] }] });
    send(report());
    expect(accessories()[0].displayName).toBe('Källare');
    expect(accessories()[0].getService(S.Battery)).toBeUndefined();
  });

  it('keeps several sensors apart with their own names', () => {
    const { send, accessories } = setup();
    for (const id of ['AABBCC', 'AABBDD', 'AABBEE', 'AABBCC']) send(report({}, id));
    expect(accessories().map(a => a.displayName)).toEqual(['Shelly HT BBCC', 'Shelly HT BBDD', 'Shelly HT BBEE']);
  });

  it('ignores packets from other models and when Gen1 is excluded', () => {
    const all = setup();
    all.send(statusPacket('SHSW-1', 'AABBCC', { 3101: 20 }));
    expect(all.accessories()).toHaveLength(0);
    const gen2 = setup({ generations: 'gen2' });
    gen2.send(report());
    expect(gen2.accessories()).toHaveLength(0);
  });
});

describe('generations filter', () => {
  const relay: ShellyComponent = { key: 'switch:0', type: 'switch', id: 0, state: { on: false } };
  const cachedOf = (generation: 1 | 3) => {
    const a = new FakePlatformAccessory(`Gen${generation}`);
    a.context.device = device([relay], { generation });
    return a;
  };

  it('removes only cached accessories of excluded generations', () => {
    const [gen1, gen3] = [cachedOf(1), cachedOf(3)];
    const { api, accessories } = setup({ generations: 'gen1' }, [gen1, gen3]);
    expect(accessories()).toEqual([gen1]);
    expect(api.unregisterPlatformAccessories.mock.calls.map(c => c[2])).toEqual([[gen3]]);
    expect(setup({}, [cachedOf(3)]).accessories()).toHaveLength(1);
  });

  it('does not contact a device known to be Gen2+, nor add one found to be', async () => {
    const fetch = vi.fn(async (url: URL | string) => new Response(JSON.stringify(
      String(url).includes('/shelly') ? { id: 'x', mac: '112233445566', model: 'S3SW-001P8EU', gen: 3 } : { 'switch:0': { id: 0, output: false } })));
    vi.stubGlobal('fetch', fetch);
    const { internals, accessories } = setup({ generations: 'gen1' });
    await internals.registerEndpoint({ host: '192.0.2.9', generation: 'gen2' });
    expect(fetch).not.toHaveBeenCalled();
    await internals.registerEndpoint({ host: '192.0.2.9' });
    expect(fetch).toHaveBeenCalled();
    expect(accessories()).toHaveLength(0);
  });
});

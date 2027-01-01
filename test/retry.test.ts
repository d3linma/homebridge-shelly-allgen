import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { API, Logging, PlatformConfig } from 'homebridge';
import { ShellyAllGenPlatform } from '../src/platform.js';
import type { ShellyComponent } from '../src/shelly/types.js';
import { statusPacket } from './helpers/coap.js';
import { createAccessory, device, FakePlatformAccessory, hap } from './helpers/accessory.js';

const mdns = vi.hoisted(() => ({ found: [] as { host: string; mac?: string; name?: string }[] }));
vi.mock('../src/discovery/mdns.js', () => ({ discoverMdns: async () => mdns.found }));

const { Characteristic: C, Service: S } = hap;
const HOST = '192.0.2.10';
const MAC = 'AABBCCDDEEFF';
const light: ShellyComponent = { key: 'light:0', type: 'light', id: 0, state: { on: true, brightness: 40 } };

interface Internals {
  coiotActive: boolean;
  accessories: Map<string, FakePlatformAccessory>;
  handlers: Map<string, { close(): void }>;
  pending: Map<string, unknown>;
  discoverDevices(): Promise<void>;
}

let shutdown: (() => void)[] = [];

/** A Dimmer 2 whose HTTP server can be switched off, as when its Wi-Fi stalls. */
function fakeDimmer(mac = MAC) {
  const dimmer = { up: true };
  const fetch = vi.fn(async (url: URL | string) => {
    if (!dimmer.up) throw new TypeError('fetch failed');
    const path = new URL(String(url)).pathname;
    return new Response(JSON.stringify(path === '/shelly' ? { type: 'SHDM-2', mac, fw: '1.14.0' } : path === '/status' ? { lights: [{ ison: true, brightness: 40 }] } : {}));
  });
  vi.stubGlobal('fetch', fetch);
  return Object.assign(dimmer, { fetch });
}

function setup(config: Record<string, unknown> = {}, cached: FakePlatformAccessory[] = []) {
  const api = {
    hap, version: 2.7, serverVersion: '2.0.0', hapLibraryVersion: () => '1.0.0',
    platformAccessory: FakePlatformAccessory,
    on: vi.fn((event: string, fn: () => void) => { if (event === 'shutdown') shutdown.push(fn); }),
    registerPlatformAccessories: vi.fn(), updatePlatformAccessories: vi.fn(), unregisterPlatformAccessories: vi.fn(),
  };
  const log = Object.assign(vi.fn(), { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() });
  const platform = new ShellyAllGenPlatform(log as unknown as Logging, { platform: 'ShellyAllGen', name: 'Test', ...config } as PlatformConfig, api as unknown as API);
  const internals = platform as unknown as Internals;
  internals.coiotActive = true;
  for (const a of cached) platform.configureAccessory(a as never);
  const send = (packet: Buffer, address = HOST) =>
    (platform.coiot as unknown as { handleMessage(b: Buffer, r: { address: string }): void }).handleMessage(packet, { address });
  return { api, log, internals, send };
}

function cachedDimmer() {
  const a = new FakePlatformAccessory('Dimmer', hap.uuid.generate(`shelly:${MAC}`));
  a.context.device = device([light], { model: 'SHDM-2' });
  a.addService(hap.Service.Lightbulb, 'Dimmer', 'light:0').getCharacteristic(C.On).updateValue(true);
  return a;
}
const readOn = (a: FakePlatformAccessory) => a.getService(S.Lightbulb)!.getCharacteristic(C.On).handleGetRequest();

beforeEach(() => { vi.useFakeTimers(); mdns.found = []; });
afterEach(() => {
  for (const stop of shutdown) stop();
  shutdown = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('devices that do not answer at startup', () => {
  it('shows a cached device mDNS missed as unresponsive, then restores it once it answers', async () => {
    const dimmer = fakeDimmer();
    dimmer.up = false;
    const cached = cachedDimmer();
    const { api, internals, log } = setup({}, [cached]);
    await internals.discoverDevices();
    await expect(readOn(cached)).rejects.toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(internals.handlers.size).toBe(0);
    dimmer.up = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(internals.handlers.size).toBe(1);
    expect(internals.pending.size).toBe(0);
    expect(await readOn(cached)).toBe(true);
    expect(api.registerPlatformAccessories).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  it('backs off to five minutes and stops at shutdown', async () => {
    const dimmer = fakeDimmer();
    dimmer.up = false;
    const { internals } = setup({ discovery: false, devices: [{ host: HOST }] });
    await internals.discoverDevices();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    const calls = dimmer.fetch.mock.calls.length;
    expect(calls).toBeGreaterThan(10);
    expect(calls).toBeLessThan(20);
    shutdown.forEach(stop => stop());
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(dimmer.fetch).toHaveBeenCalledTimes(calls);
  });

  it('retries at once when the device sends a CoIoT packet, and adds one discovery never saw', async () => {
    const dimmer = fakeDimmer();
    dimmer.up = false;
    const waiting = setup({ discovery: false, devices: [{ host: HOST }] });
    await waiting.internals.discoverDevices();
    dimmer.up = true;
    waiting.send(statusPacket('SHDM-2', 'DDEEFF', {}));
    await vi.advanceTimersByTimeAsync(10);
    expect(waiting.internals.handlers.size).toBe(1);

    const unseen = setup();
    await unseen.internals.discoverDevices();
    unseen.send(statusPacket('SHDM-2', 'DDEEFF', {}));
    await vi.advanceTimersByTimeAsync(10);
    expect(unseen.internals.handlers.size).toBe(1);
  });

  it('does not add an unseen device when discovery is off, or ask a filtered one again', async () => {
    const dimmer = fakeDimmer();
    const off = setup({ discovery: false });
    await off.internals.discoverDevices();
    off.send(statusPacket('SHDM-2', 'DDEEFF', {}));
    await vi.advanceTimersByTimeAsync(10);
    expect(dimmer.fetch).not.toHaveBeenCalled();

    const filtered = setup({ exclude: ['SHDM-2'] });
    await filtered.internals.discoverDevices();
    for (let i = 0; i < 3; i++) {
      filtered.send(statusPacket('SHDM-2', 'DDEEFF', {}));
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(filtered.internals.handlers.size).toBe(0);
    expect(dimmer.fetch.mock.calls.filter(([url]) => String(url).endsWith('/status'))).toHaveLength(1);
  });

  it('does not take over an address that now belongs to another device', async () => {
    fakeDimmer('112233445566');
    const { internals } = setup({}, [cachedDimmer()]);
    await internals.discoverDevices();
    expect(internals.handlers.size).toBe(0);
  });
});

describe('a device that answers slowly', () => {
  it('never has overlapping polls', async () => {
    const { client, handler } = createAccessory({ components: [light] });
    client.discoverComponents.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve([light]), 12_000)));
    await vi.advanceTimersByTimeAsync(16_000);
    expect(client.discoverComponents).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(client.discoverComponents).toHaveBeenCalledTimes(2);
    handler.close();
  });

  it('stays online while its CoIoT packets arrive, even if polls fail', async () => {
    const dimmer = fakeDimmer();
    mdns.found = [{ host: HOST, mac: MAC }];
    const { internals, send } = setup();
    await internals.discoverDevices();
    const [accessory] = internals.accessories.values();
    dimmer.up = false;
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(9_000);
      send(statusPacket('SHDM-2', 'DDEEFF', {}));
    }
    expect(await readOn(accessory)).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(readOn(accessory)).rejects.toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  });
});

import type { API, Characteristic, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service } from 'homebridge';
import { parseConfig, type DeviceConfig, type ShellyAllGenConfig } from './config.js';
import { discoverMdns, type DiscoveredEndpoint } from './discovery/mdns.js';
import { CoIoTListener, type CoIoTNotification } from './discovery/coiot.js';
import { ShellyDeviceAccessory, type AccessoryOptions } from './accessories/device-accessory.js';
import { createEveTypes, type EveTypes } from './accessories/eve.js';
import { matchesDeviceFilters, matchesGlobalFilters, type FilterTerms } from './filters.js';
import { readNormalizedDevice } from './shelly/client.js';
import { REPORT_TIMEOUT_MS, reportComponents, sleepingModelName } from './shelly/sleeping.js';
import type { NormalizedShellyDevice, ShellyClient, ShellyComponent } from './shelly/types.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

/** A sleeping device is never polled and has nothing to control. */
const asleep = () => Promise.reject(new Error('Device is asleep'));
const SLEEPING_CLIENT: ShellyClient = {
  getDeviceInfo: asleep,
  getStatus: asleep,
  getConfig: asleep,
  discoverComponents: asleep,
  setSwitch: asleep,
  setLight: asleep,
  setCover: asleep,
};

function cachedDevice(accessory: PlatformAccessory): NormalizedShellyDevice | undefined {
  return accessory.context.device as NormalizedShellyDevice | undefined;
}

function sameMac(a: string, b: string): boolean {
  const [x, y] = [a.toUpperCase(), b.toUpperCase()];
  return x.endsWith(y) || y.endsWith(x);
}

export class ShellyAllGenPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;
  public readonly eve: EveTypes;
  public readonly configValues: ShellyAllGenConfig;
  private readonly accessories = new Map<string, PlatformAccessory>();
  private readonly handlers = new Map<string, ShellyDeviceAccessory>();
  private readonly discovered = new Set<string>();
  private readonly discoveryAbort = new AbortController();
  private readonly filters: FilterTerms;
  public readonly coiot?: CoIoTListener;
  /** True once the CoIoT socket is bound; sleeping devices need it, others fall back to polling. */
  private coiotActive = false;

  constructor(public readonly log: Logging, config: PlatformConfig, public readonly api: API) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.eve = createEveTypes(api);
    this.configValues = parseConfig(config);
    this.filters = { include: this.configValues.include, exclude: this.configValues.exclude };
    if (this.configValues.realtime && this.configValues.coiot) {
      this.coiot = new CoIoTListener((level, message) => this.log[level](message), n => this.handleSleepingReport(n));
    }
    this.api.on('didFinishLaunching', () => {
      void this.start().catch(error => this.log.error('Shelly AllGen startup failed:', String(error)));
    });
    this.api.on('shutdown', () => {
      this.discoveryAbort.abort();
      for (const h of this.handlers.values()) h.close();
      this.coiot?.stop();
    });
  }

  private async start(): Promise<void> {
    if (this.coiot) {
      const started = await this.coiot.start();
      this.coiotActive = started;
      if (started) this.log.info('CoIoT listener active on UDP 5683 for Gen1 push updates.');
    }
    this.removeExcludedGenerations();
    this.restoreSleeping();
    await this.discoverDevices();
  }

  private handlesGeneration(generation: number): boolean {
    const { generations } = this.configValues;
    return generations === 'all' || (generations === 'gen1') === (generation === 1);
  }

  /** Cached accessories of a generation that is now left to another plugin would linger in Home as duplicates. */
  private removeExcludedGenerations() {
    for (const [uuid, accessory] of this.accessories) {
      const device = cachedDevice(accessory);
      if (!device || this.handlesGeneration(device.generation)) continue;
      this.log.info(`Removing ${accessory.displayName}: Gen${device.generation} devices are excluded by the generations setting.`);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.accessories.delete(uuid);
    }
  }

  /** Bring sleeping devices back with their last values; the next report may be hours away. */
  private restoreSleeping() {
    if (!this.coiotActive) return;
    for (const accessory of [...this.accessories.values()]) {
      const device = cachedDevice(accessory);
      if (device && sleepingModelName(device.model)) this.registerSleeping(device, Number(accessory.context.lastReport ?? Date.now()));
    }
  }

  /** A device without its own CoIoT handler sent a packet; sleeping models are added and updated from it. */
  private handleSleepingReport({ mac, model, address, values }: CoIoTNotification) {
    const modelName = sleepingModelName(model);
    if (!modelName || !this.handlesGeneration(1)) return;
    const id = mac.toUpperCase();
    const known = this.findSleeping(id);
    const previous = known && cachedDevice(known);
    const components = reportComponents(values, previous?.components);
    if (components.length === 0) {
      this.log.debug(`${modelName} at ${address} sent a packet without readings.`);
      return;
    }
    this.registerSleeping({
      id: previous?.id ?? id,
      mac: previous?.mac ?? id,
      host: address,
      generation: 1,
      model,
      name: previous?.name,
      firmware: previous?.firmware,
      authEnabled: previous?.authEnabled ?? false,
      components,
    }, Date.now());
  }

  /** CoIoT may carry only the last six digits of the MAC that HTTP reports in full, so match on the shared suffix. */
  private findSleeping(mac: string): PlatformAccessory | undefined {
    return [...this.accessories.values()].find(accessory => {
      const device = cachedDevice(accessory);
      return !!device?.mac && !!sleepingModelName(device.model) && sameMac(device.mac, mac);
    });
  }

  /** Add, restore, or update a sleeping device. Always one accessory per device, even with `splitChannels`. */
  private registerSleeping(device: NormalizedShellyDevice, lastReport: number): void {
    const endpoint = this.configValues.devices.find(d => d.host === device.host || (device.mac.length >= 6 && d.host.toUpperCase().includes(device.mac.slice(-6).toUpperCase())))
      ?? { host: device.host };
    if (!this.handlesGeneration(1) || !matchesGlobalFilters(this.filters, device, endpoint)) return;
    const components = device.components.filter(c =>
      matchesGlobalFilters(this.filters, device, endpoint, c) && matchesDeviceFilters(endpoint, c));
    if (components.length === 0) return;
    const known = this.findSleeping(device.mac);
    const uuid = known?.UUID ?? this.api.hap.uuid.generate(`shelly:${device.mac}`);
    const handler = this.handlers.get(uuid);
    if (known && handler) {
      // Keep readings this packet left out, so the cache always holds the full last state.
      const kept = (cachedDevice(known)?.components ?? []).filter(c => !components.some(n => n.key === c.key));
      known.context.device = { ...device, name: cachedDevice(known)?.name, components: [...components, ...kept] };
      known.context.lastReport = lastReport;
      handler.applyReport(components);
      this.api.updatePlatformAccessories([known]);
      return;
    }
    // The ID suffix tells several sensors of one model apart.
    const name = endpoint.name ?? device.name ?? `${sleepingModelName(device.model)} ${device.mac.slice(-4)}`;
    const accessory = known ?? new this.api.platformAccessory(name, uuid);
    const current = { ...device, name, components };
    accessory.context.device = current;
    accessory.context.lastReport = lastReport;
    this.accessories.set(uuid, accessory);
    this.discovered.add(uuid);
    const options = { ...this.accessoryOptions(endpoint), sleeping: { timeoutMs: REPORT_TIMEOUT_MS, lastReport } };
    this.handlers.set(uuid, new ShellyDeviceAccessory(this, accessory, SLEEPING_CLIENT, current, options));
    if (known) {
      this.api.updatePlatformAccessories([accessory]);
      this.log.info('Restored sleeping Shelly accessory:', name);
    } else {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.log.info('Added sleeping Shelly accessory:', name, `(${device.host})`);
    }
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.log.info('Loading accessory from cache:', accessory.displayName);
    this.accessories.set(accessory.UUID, accessory);
  }

  private async discoverDevices(): Promise<void> {
    const endpoints = new Map<string, DeviceConfig>();
    const macIndex = new Map<string, string>();
    for (const device of this.configValues.devices) {
      const key = device.host.toLowerCase();
      endpoints.set(key, { ...device });
    }

    if (this.configValues.discovery) {
      try {
        const discovered = await discoverMdns(4000, { signal: this.discoveryAbort.signal });
        for (const d of discovered) this.mergeDiscovered(endpoints, macIndex, d);
      } catch (error) {
        this.log.warn('mDNS discovery failed:', String(error));
      }
    }

    await Promise.allSettled([...endpoints.values()].map(endpoint =>
      this.registerEndpoint(endpoint).catch(error => this.log.warn(`Failed to load Shelly at ${endpoint.host}:`, String(error))),
    ));

    if (this.configValues.removeStaleAccessories) {
      for (const [uuid, accessory] of this.accessories) {
        if (!this.discovered.has(uuid)) {
          this.handlers.get(uuid)?.close();
          this.handlers.delete(uuid);
          this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
          this.accessories.delete(uuid);
        }
      }
    }
  }

  private mergeDiscovered(endpoints: Map<string, DeviceConfig>, macIndex: Map<string, string>, discovered: DiscoveredEndpoint) {
    const hostKey = discovered.host.toLowerCase();
    const existingHostKey = (discovered.mac && macIndex.get(discovered.mac)) ?? (endpoints.has(hostKey) ? hostKey : undefined);
    if (existingHostKey) {
      const existing = endpoints.get(existingHostKey)!;
      // Manual config wins on every field; only fill gaps from discovery.
      endpoints.set(existingHostKey, {
        ...existing,
        name: existing.name ?? discovered.name,
        generation: existing.generation ?? discovered.generation,
      });
      if (discovered.mac) macIndex.set(discovered.mac, existingHostKey);
      return;
    }
    endpoints.set(hostKey, { host: discovered.host, name: discovered.name, generation: discovered.generation });
    if (discovered.mac) macIndex.set(discovered.mac, hostKey);
  }

  private async registerEndpoint(endpoint: DeviceConfig): Promise<void> {
    // mDNS and manual entries can name the generation, which saves contacting the device at all.
    if (endpoint.generation === 'gen2' && !this.handlesGeneration(2)) return;
    const { client, device } = await readNormalizedDevice(endpoint, this.configValues.requestTimeout * 1000, (level, message) => this.log[level](message));
    if (!this.handlesGeneration(device.generation)) {
      this.log.debug(`Skipping Gen${device.generation} device at ${endpoint.host}: excluded by the generations setting.`);
      return;
    }
    if (this.coiotActive && sleepingModelName(device.model)) {
      this.registerSleeping(device, Date.now());
      return;
    }
    if (!matchesGlobalFilters(this.filters, device, endpoint)) return;
    device.components = device.components.filter(component =>
      matchesGlobalFilters(this.filters, device, endpoint, component) && matchesDeviceFilters(endpoint, component));
    if (this.configValues.splitChannels && device.components.length > 0) {
      for (const component of device.components) {
        // Inputs don't currently map to a HomeKit service, so a per-input
        // accessory would be empty. Skip until inputs gain a service mapping.
        if (component.type === 'input') continue;
        this.registerDeviceAccessory(client, device, endpoint, component);
      }
      return;
    }
    this.registerDeviceAccessory(client, device, endpoint);
  }

  private accessoryOptions(endpoint: DeviceConfig): AccessoryOptions {
    return {
      offlineAfterFailures: endpoint.offlineAfterFailures ?? this.configValues.offlineAfterFailures,
      gasSensorType: this.configValues.gasSensorType,
      outletInUseWatts: this.configValues.outletInUseWatts,
      serviceType: endpoint.serviceType === 'auto' ? undefined : endpoint.serviceType,
      names: endpoint.names,
    };
  }

  private registerDeviceAccessory(client: ShellyClient, device: NormalizedShellyDevice, endpoint: DeviceConfig, component?: ShellyComponent): void {
    const baseId = device.mac || device.id;
    const uuid = this.api.hap.uuid.generate(component ? `shelly:${baseId}:${component.key}` : `shelly:${baseId}`);
    if (this.discovered.has(uuid)) {
      this.log.debug(`Duplicate Shelly endpoint ignored: ${endpoint.host} (${baseId})`);
      return;
    }
    this.discovered.add(uuid);
    const displayName = component?.name ?? endpoint.name ?? device.name ?? device.model;
    let accessory = this.accessories.get(uuid);
    const restored = accessory !== undefined;
    if (!accessory) {
      accessory = new this.api.platformAccessory(displayName, uuid);
      this.accessories.set(uuid, accessory);
    }
    accessory.context.device = component ? { ...device, components: [component] } : device;
    this.handlers.get(uuid)?.close();
    this.handlers.set(uuid, new ShellyDeviceAccessory(this, accessory, client, device, this.accessoryOptions(endpoint), component ? new Set([component.key]) : undefined));
    // Register or persist only after the handler has configured (and, for a
    // cached accessory, pruned) its services. Registering first wrote new
    // accessories to cachedAccessories with only AccessoryInformation.
    if (restored) {
      this.api.updatePlatformAccessories([accessory]);
      this.log.info('Restored Shelly accessory:', displayName, `(${device.host})`);
    } else {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.log.info('Added Shelly accessory:', displayName, `(${device.host})`);
    }
  }
}

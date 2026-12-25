import { StorageEnum } from '../base/enums';
import { createStorage } from '../base/base';
import type { BaseStorage } from '../base/types';

// Interface for firewall settings configuration
export interface FirewallConfig {
  allowList: string[]; // URLs that are explicitly allowed
  denyList: string[]; // URLs that are explicitly denied
  enabled: boolean; // Whether the firewall is enabled
}

/**
 * The rule for what a user typed or pasted, in the form the agent compares against (isUrlAllowed in the background): a
 * bare site name, which covers the site and its subdomains, or one exact page address without its protocol. Null when it
 * is neither. An address copied from the address bar ends in "/": kept, the rule matched the home page and nothing else.
 */
export function parseSiteRule(input: string): string | null {
  const rule = toRule(input);
  // "www." goes too: someone who blocks www.example.com means the site, not that one name.
  return rule && !rule.includes('/') ? rule.replace(/^www\.(?=[^.]+\.)/, '') : rule;
}

function toRule(input: string): string | null {
  const address = input.trim().replace(/^https?:\/\//i, '').replace(/^\*\./, '');
  if (!address || address.includes('://') || /\s/.test(address)) return null;
  let url: URL;
  try {
    url = new URL(`https://${address}`);
  } catch {
    return null;
  }
  const site = url.hostname.replace(/\.+$/, '');
  if (!site) return null;
  // The agent compares site names without a port, so a rule that kept one would never match.
  if (url.pathname === '/' && !url.search && !url.hash) return site;
  return `${url.host}${url.pathname}${url.search}${url.hash}`.toLowerCase();
}

/** Saved settings with every field present, and rules saved by older versions in a form that matches. */
function withDefaults(saved?: Partial<FirewallConfig>): FirewallConfig {
  const rules = (list?: string[]) => [...new Set((list ?? []).map(rule => toRule(rule) ?? rule))];
  return { ...DEFAULT_FIREWALL_SETTINGS, ...saved, allowList: rules(saved?.allowList), denyList: rules(saved?.denyList) };
}

export type FirewallStorage = BaseStorage<FirewallConfig> & {
  updateFirewall: (settings: Partial<FirewallConfig>) => Promise<void>;
  getFirewall: () => Promise<FirewallConfig>;
  resetToDefaults: () => Promise<void>;
  addToAllowList: (url: string) => Promise<void>;
  removeFromAllowList: (url: string) => Promise<void>;
  addToDenyList: (url: string) => Promise<void>;
  removeFromDenyList: (url: string) => Promise<void>;
};

// Default settings
export const DEFAULT_FIREWALL_SETTINGS: FirewallConfig = {
  allowList: [],
  denyList: [],
  enabled: true,
};

const storage = createStorage<FirewallConfig>('firewall-settings', DEFAULT_FIREWALL_SETTINGS, {
  storageEnum: StorageEnum.Local,
  liveUpdate: true,
});

const add = (to: 'allowList' | 'denyList', from: 'allowList' | 'denyList', input: string) => {
  const rule = parseSiteRule(input);
  if (!rule) throw new Error(`Not a site or page address: ${input}`);
  // A site is on one list at a time: the last choice wins.
  return storage.set(saved => {
    const current = withDefaults(saved);
    return { ...current, [to]: [...current[to].filter(item => item !== rule), rule], [from]: current[from].filter(item => item !== rule) };
  });
};

const remove = (list: 'allowList' | 'denyList', rule: string) =>
  storage.set(saved => {
    const current = withDefaults(saved);
    return { ...current, [list]: current[list].filter(item => item !== rule) };
  });

export const firewallStore: FirewallStorage = {
  ...storage,
  async updateFirewall(settings: Partial<FirewallConfig>) {
    await storage.set(saved => ({ ...withDefaults(saved), ...settings }));
  },
  async getFirewall() {
    return withDefaults(await storage.get());
  },
  async resetToDefaults() {
    await storage.set(DEFAULT_FIREWALL_SETTINGS);
  },
  addToAllowList: async url => add('allowList', 'denyList', url),
  removeFromAllowList: rule => remove('allowList', rule),
  addToDenyList: async url => add('denyList', 'allowList', url),
  removeFromDenyList: rule => remove('denyList', rule),
};

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('webextension-polyfill', () => ({}));

import { stubChrome } from '../../../__tests__/fakes';
import { PersonalMemory, RouteMemory, SiteSkills, clearAll } from '../index';

beforeEach(() => {
  const { storage } = stubChrome();
  // Chrome hands out copies; the stub hands out the stored object, which hides a lost write.
  const get = storage.local.get;
  storage.local.get = async keys => structuredClone(await get(keys));
});
afterEach(() => vi.unstubAllGlobals());

const step = (host: string) => ({ host, path: '/', action: 'click_element' });

describe('memory stores written at the same time', () => {
  it('keeps what every Parallel worker learned, not only the last to finish', async () => {
    const sites = ['a.com', 'b.com', 'c.com'];
    await Promise.all(
      sites.flatMap(host => [
        RouteMemory.save(`https://${host}/`, [step(host)]),
        SiteSkills.record(`https://${host}/`, { steps: [step(host)], urls: [], ledger: [] }),
      ]),
    );
    for (const host of sites) expect(await RouteMemory.steps(`https://${host}/`)).toHaveLength(1);
    const { 'wg_mem:site_skills': skills } = await chrome.storage.local.get('wg_mem:site_skills');
    expect(skills.map((skill: { domain: string }) => skill.domain).sort()).toEqual(sites);
  });

  it('does not bring back a fact the user deletes while another is being learned', async () => {
    await PersonalMemory.addFromSettings('Lives in Pune');
    const [fact] = await PersonalMemory.list();
    await Promise.all([PersonalMemory.remove(fact.id), PersonalMemory.addFromSettings('Prefers window seats')]);
    expect((await PersonalMemory.list()).map(item => item.text)).toEqual(['Prefers window seats']);
  });

  it('keeps what the user said about themselves when site memory is forgotten', async () => {
    await PersonalMemory.addFromSettings('Lives in Pune');
    await RouteMemory.save('https://a.com/', [step('a.com')]);
    expect(await clearAll()).toBe(1);
    expect((await PersonalMemory.list()).map(fact => fact.text)).toEqual(['Lives in Pune']);
  });

  it('forgets every route even while a task is saving one', async () => {
    await Promise.all([RouteMemory.save('https://a.com/', [step('a.com')]), clearAll()]);
    expect(await RouteMemory.steps('https://a.com/')).toEqual([]);
  });
});

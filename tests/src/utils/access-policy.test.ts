import { describe, it, expect, afterEach } from 'vitest';
import { buildTestSpacePayload } from '../../helpers/general.js';
import {
  publicKeyIsAllowedToRead,
  publicKeyIsAllowedToBroadcast,
  setAccessPolicy,
  getAccessPolicy,
} from '@/utils/policy.js';
import type { AccessPolicy, SpaceVerb } from '@/utils/policy.js';
import { getSpaceTopicHash } from '@/utils/space.js';

// The AccessPolicy seam (identity plan v3.3, permissions integration r4, §2.2): an app's policy is asked before
// PearCore's own rules; `undefined` leaves a space to PearCore, so v0 spaces behave exactly as before.
describe('AccessPolicy seam', () => {
  afterEach(() => setAccessPolicy(null));

  const stranger = 'b'.repeat(64);

  it('changes nothing when no policy is installed', async () => {
    const space = await buildTestSpacePayload({ permissionRead: false, readWhitelist: [] });
    expect(getAccessPolicy()).toBe(null);
    expect(publicKeyIsAllowedToRead(space.publicKey, space)).toBe(true);
    expect(publicKeyIsAllowedToRead(stranger, space)).toBe(false);
  });

  it('is asked with the space topic, the key and the verb', async () => {
    const space = await buildTestSpacePayload({ permissionRead: false, permissionBroadcast: false, readWhitelist: [] });
    const asked: [string, string, SpaceVerb][] = [];
    setAccessPolicy({ allows: (pk, topic, need) => { asked.push([pk, topic, need]); return true; } });

    expect(publicKeyIsAllowedToRead(stranger, space)).toBe(true);
    expect(publicKeyIsAllowedToBroadcast(stranger, space)).toBe(true);
    const topic = getSpaceTopicHash(space);
    expect(asked).toEqual([[stranger, topic, 'read'], [stranger, topic, 'contribute']]);
  });

  it('can refuse what PearCore would allow, including the creator key', async () => {
    const space = await buildTestSpacePayload({ permissionRead: true, permissionBroadcast: true });
    const policy: AccessPolicy = { allows: () => false };
    setAccessPolicy(policy);
    expect(publicKeyIsAllowedToRead(stranger, space)).toBe(false);
    expect(publicKeyIsAllowedToBroadcast(space.publicKey, space)).toBe(false);
  });

  it('leaves a space it does not cover to PearCore (undefined)', async () => {
    const space = await buildTestSpacePayload({ permissionRead: false, readWhitelist: [] });
    setAccessPolicy({ allows: () => undefined });
    expect(publicKeyIsAllowedToRead(space.publicKey, space)).toBe(true);
    expect(publicKeyIsAllowedToRead(stranger, space)).toBe(false);
  });

  it('leaves a row that cannot name its topic to PearCore', () => {
    setAccessPolicy({ allows: () => true });
    const partial = { publicKey: 'a'.repeat(64), permissionRead: 0, readWhitelist: [] };
    expect(publicKeyIsAllowedToRead(stranger, partial)).toBe(false);
  });
});

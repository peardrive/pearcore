import { EventEmitter } from 'node:events';
import { AccountService } from '@/services/accounts.js';
import { SpaceService } from '@/services/space.js';
import { ProfileService } from '@/services/profile.js';
import { MessageService } from '@/services/message.js';
import { SpaceDriveService } from '@/services/drive/drive.js';

import { DEFAULT_ACCOUNT_DIR } from '@/constants/global.js';
import { initializeManagers } from '@/managers/initialization.js';
import type { PeerNetworkFactory } from '@/types/network.js';
import type { Emitter, EmitterEvents } from '@/types/emitter.js';
import { setAccessPolicy } from '@/utils/policy.js';
import type { AccessPolicy } from '@/utils/policy.js';

export type { AccessPolicy, AccessResource, SpaceVerb } from '@/utils/policy.js';
export { setAccessPolicy, getAccessPolicy } from '@/utils/policy.js';

export interface CreateCoreOptions {
  rootPath?: string;
  bootstrap?: string | null;
  user?: {
    username: string;
    password: string;
  } | null;
  /**
   * Optional peer network used for discovery and connections.
   * Defaults to HyperDHT/Hyperswarm. Intended for custom deployments and tests.
   */
  peerNetworkFactory?: PeerNetworkFactory;
  /**
   * Who may do what in a space, asked before PearCore's own rules (experimental, branch `rkey`). A policy that
   * answers `undefined` for a space leaves that space to PearCore's rules.
   */
  accessPolicy?: AccessPolicy;
}

export interface CoreServices {
  emitter: Emitter;
  managers: ReturnType<typeof initializeManagers>;
  space: SpaceService;
  drives: SpaceDriveService;
  messages: MessageService;
  profile: ProfileService;
  accounts: AccountService;
  getPublicKey: () => string | undefined;
}

/**
 * Initializes and wires together the core service layer of the application.
 *
 * Composes the domain services, configures runtime options, and optionally
 * authenticates a user.
 *
 * @example
 * const core = await createCore({
 *   rootPath: './data',
 *   user: { username: 'alice', password: 'secret' }
 * })
 *
 */
export async function createCore({
  rootPath = DEFAULT_ACCOUNT_DIR,
  bootstrap = null,
  user = null,
  peerNetworkFactory = undefined,
  accessPolicy = undefined,
}: CreateCoreOptions = {}): Promise<CoreServices> {
  if (accessPolicy) setAccessPolicy(accessPolicy);
  const emitter = new EventEmitter<EmitterEvents>();
  const managers = initializeManagers(emitter, { peerNetworkFactory });
  const space = new SpaceService(emitter, { managers });
  const drives = new SpaceDriveService(emitter, { managers });
  const messages = new MessageService(emitter, { managers });
  const profile = new ProfileService(emitter, { managers });
  const accounts = new AccountService(emitter, {
    managers: managers,
    root: rootPath,
  });

  if (bootstrap) managers.session.setBootstrapperEndpoint(bootstrap);

  if (user && user.username && user.password) {
    await accounts.authenticate(user.username, user.password);
  }

  const getPublicKey = () => {
    const { publicKey } = managers.session.getCredentials();
    return publicKey || undefined;
  };

  return {
    emitter,
    managers,
    space,
    drives,
    messages,
    profile,
    accounts,
    getPublicKey,
  };
}

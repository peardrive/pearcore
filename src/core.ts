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
import type { KeptRoots } from '@/utils/files/kept-path.js';

export interface CreateCoreOptions {
  rootPath?: string;
  /**
   * Folders the application owns, by name: `{ data: '/where/it/is/now' }`.
   *
   * A local file path inside one of them is stored as `@data/the/way` instead
   * of an absolute path, and resolved against the folder as it is in each run.
   * Records then survive the folder being moved (iOS relocates the application
   * container on every install). Names are lowercase letters, digits and `-`.
   * Defaults to `{ core: rootPath }`.
   */
  roots?: KeptRoots;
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
  roots = undefined,
  bootstrap = null,
  user = null,
  peerNetworkFactory = undefined,
}: CreateCoreOptions = {}): Promise<CoreServices> {
  const emitter = new EventEmitter<EmitterEvents>();
  const managers = initializeManagers(emitter, { peerNetworkFactory });
  const space = new SpaceService(emitter, { managers });
  const drives = new SpaceDriveService(emitter, { managers });
  const messages = new MessageService(emitter, { managers });
  const profile = new ProfileService(emitter, { managers });
  const accounts = new AccountService(emitter, {
    managers: managers,
    root: rootPath,
    roots,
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

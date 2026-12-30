import path from 'path';
import { createChild } from '@/logger.js';
import { isDefined, isString } from '@/utils/general.js';
import { loadAccountDatabase } from '@/database/database.js';
import {
  listAccountsWithMeta,
  createAccount,
  authenticateAccount,
  deleteAccount,
  createAccountFromMnemonic,
} from '@/utils/accounts.js';
import { keepRegistryPaths } from '@/utils/files/registry.js';
import { setKeptRoots } from '@/utils/files/kept-path.js';

const logger = createChild('AccountService');

export class AccountService {
  [key: string]: any;

  constructor(emitter: any, { managers, root, roots }: any) {
    this.managers = managers;
    this.root = root;
    // Folders the application names; a file path inside one is stored by that
    // name (see utils/files/kept-path.ts). Normalized the way `path.join`
    // builds the paths under it, so a relative root matches too.
    this.roots = roots ?? { core: path.normalize(root) };
  }

  static STATES = {
    AUTHENTICATED: 'authenticated',
    LOGIN_REQUIRED: 'login required',
  };

  /**
   * Lists all accounts under the given root directory.
   * @returns Array of accounts with metadata
   */
  async list() {
    return await listAccountsWithMeta(this.root);
  }

  /**
   * Creates a new account with the given username and password.
   * Additionally initializes the user's Spacebook database.
   * @param username - Username for the new account
   * @param password - Password for the new account
   * @returns Account metadata
   */
  async create(username: string, password: string) {
    if (!isString(username)) {
      throw new Error('Invalid username parameter');
    }

    if (!isString(password)) {
      throw new Error('Invalid password parameter');
    }

    const account = await createAccount(username, password, this.root);
    const { sqlite } = await loadAccountDatabase(username, this.root);

    // close connection afte creation
    await sqlite.close();

    return account;
  }

  async delete(username: string) {
    if (!isString(username)) {
      throw new Error('Invalid username parameter');
    }

    await deleteAccount(username, this.root);
  }

  /**
   * Recover credentials using mnemonic recovery phrases
   * @param username - local account's username
   * @param password - local account's password
   * @param mnemonic - 12 or 24-word BIP39 mnemonic phrases
   * @returns Account path and public key.
   */
  async recover(username: string, password: string, mnemonic: string) {
    const account = await createAccountFromMnemonic(
      username,
      password,
      mnemonic,
      this.root,
    );

    return {
      path: account.path,
      publicKey: account.publicKey,
    };
  }

  /**
   * Authenticates a user with username and password.
   * Loads the Spacebook database and initiates the user's discovery node.
   * @param username - Username to authenticate
   * @param password - Password to authenticate
   * @returns Object containing username, publicKey, and secretKey
   */
  async authenticate(username: string, password: string) {
    if (!isString(username)) {
      throw new Error('Invalid username parameter');
    }

    if (!isString(password)) {
      throw new Error('Invalid password parameter');
    }

    const creds = await authenticateAccount(username, password, this.root);
    const { sqlite, db } = await loadAccountDatabase(username, this.root);

    // Before anything looks for a file: name the folders for this database and
    // bring records stored with absolute paths to the kept form. A record whose
    // folder moved since it was stored is pointed at where its file is now.
    // This never stops a sign-in.
    setKeptRoots(db, this.roots);
    try {
      const { kept, found } = await keepRegistryPaths(db);
      if (kept > 0) {
        logger.info(
          `${kept} file record(s) now stored without an absolute path, ${found} found again under a moved folder`,
        );
      }
    } catch (err) {
      logger.warn({ err }, 'file records keep the paths they had');
    }

    // install the authenticated session and start peer discovery, file
    // management and message-history reconciliation
    await this.managers.start({
      credentials: {
        publicKey: creds.publicKey,
        secretKey: creds.secretKey,
      },
      account: {
        username: creds.username,
        directory: this.root,
      },
      database: { db, sqlite },
    });

    return {
      username: creds.username,
      publicKey: creds.publicKey,
      secretKey: creds.secretKey,
    };
  }

  /**
   * Logs out the current user, stopping the manager stack and releasing
   * account-scoped resources.
   * @returns True if logout succeeds
   */
  async logout() {
    await this.managers.stop();
  }

  /**
   * Indicates whether the user is logged in and credentials are valid.
   * @returns State object with username, publicKey and authentication state.
   */
  getCurrentState() {
    const { db, sqlite } = this.managers.session.getDatabase();
    const { publicKey, secretKey } = this.managers.session.getCredentials();
    const { username } = this.managers.session.getAccount();

    if (
      isDefined(db) &&
      isDefined(sqlite) &&
      isDefined(publicKey) &&
      isDefined(secretKey)
    ) {
      return {
        publicKey: publicKey,
        username: username,
        state: AccountService.STATES.AUTHENTICATED,
      };
    } else {
      return {
        state: AccountService.STATES.LOGIN_REQUIRED,
      };
    }
  }

  loginRequired() {
    const current = this.getCurrentState();
    if (current.state === AccountService.STATES.LOGIN_REQUIRED) {
      throw new Error('Login is required.');
    }
  }
}

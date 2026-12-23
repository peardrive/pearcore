import { SpaceInstance } from '@/services/space.js';
import { SpaceDriveBrowser } from '@/services/drive/components/browsers.js';

export class SpaceDriveService {
  [key: string]: any;

  constructor(emitter: any, { managers }: any) {
    this.sessionManager = managers.session;
    this.spaceFileManager = managers.spaceFiles;
  }

  /**
   * Get file browser for a given space.
   * @param space - the space record.
   * @returns */
  get(space: SpaceInstance) {
    const browser = new SpaceDriveBrowser({
      path: '/',
      spaceInstance: space,
      spaceFileManager: this.spaceFileManager,
      sessionManager: this.sessionManager,
    });

    return browser;
  }
}

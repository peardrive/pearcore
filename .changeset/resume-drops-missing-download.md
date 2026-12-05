---
'pearcore': patch
---

A saved download whose temporary file is gone no longer stops the account from opening. `SpaceFileManager.init` drops that download and its registry row and resumes the others; the file is requested again when it is wanted. Before, `setRecord` threw "Temporary file missing for download resume" and `AccountService.authenticate` failed at every start (seen on iOS after an app reinstall cut a download off).

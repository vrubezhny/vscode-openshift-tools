/*-----------------------------------------------------------------------------------------------
 *  Copyright (c) Red Hat, Inc. All rights reserved.
 *  Licensed under the MIT License. See LICENSE file in the project root for license information.
 *-----------------------------------------------------------------------------------------------*/

import * as chai from 'chai';
import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import sinonChai from 'sinon-chai';
import * as vscode from 'vscode';
import { setupWorkspaceDevfileContext } from '../../../src/util/workspace';

const { expect } = chai;
chai.use(sinonChai);

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) {
            throw new Error('Timed out waiting for condition');
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
}

suite('Util/Workspace devfile context', () => {
    let sandbox: sinon.SinonSandbox;
    let tmpDir: string;

    setup(async () => {
        sandbox = sinon.createSandbox();
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'osct-wsctx-'));
    });

    teardown(async () => {
        sandbox.restore();
        await fs.remove(tmpDir);
    });

    test('recognizes devfile variants, not only devfile.yaml', async () => {
        await fs.writeFile(path.join(tmpDir, '.devfile.yaml'), 'schemaVersion: 2.2.0\n');
        sandbox.stub(vscode.workspace, 'workspaceFolders').value([{
            uri: vscode.Uri.file(tmpDir), index: 0, name: 'mycomp',
        }]);
        const execStub = sandbox.stub(vscode.commands, 'executeCommand').resolves();

        const disposable = setupWorkspaceDevfileContext();
        try {
            await waitFor(() => execStub.getCalls().some((call) => call.args[0] === 'setContext'));
            expect(execStub).calledWith('setContext', 'ext.folderContainsDevfile', ['mycomp']);
        } finally {
            disposable.dispose();
        }
    });

    test('registers create/change/delete watchers and a workspace folder listener, all disposed together', async () => {
        const watcher = {
            onDidCreate: sandbox.stub().returns({ dispose: sandbox.stub() }),
            onDidChange: sandbox.stub().returns({ dispose: sandbox.stub() }),
            onDidDelete: sandbox.stub().returns({ dispose: sandbox.stub() }),
            dispose: sandbox.stub(),
        };
        sandbox.stub(vscode.workspace, 'createFileSystemWatcher')
            .returns(watcher as unknown as vscode.FileSystemWatcher);
        const folderListener = { dispose: sandbox.stub() };
        sandbox.stub(vscode.workspace, 'onDidChangeWorkspaceFolders').returns(folderListener);

        const disposable = setupWorkspaceDevfileContext();

        expect(watcher.onDidCreate).calledOnce;
        expect(watcher.onDidChange).calledOnce;
        expect(watcher.onDidDelete).calledOnce;

        disposable.dispose();
        expect(watcher.dispose).calledOnce;
        expect(folderListener.dispose).calledOnce;
    });
});

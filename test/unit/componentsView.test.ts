/*-----------------------------------------------------------------------------------------------
 *  Copyright (c) Red Hat, Inc. All rights reserved.
 *  Licensed under the MIT License. See LICENSE file in the project root for license information.
 *-----------------------------------------------------------------------------------------------*/

import * as chai from 'chai';
import * as fs from 'fs-extra';
import * as os from 'os';
import * as path from 'path';
import pq from 'proxyquire';
import * as sinon from 'sinon';
import sinonChai from 'sinon-chai';
import * as vscode from 'vscode';
import { ComponentsTreeDataProvider } from '../../src/componentsView';
import { ComponentDescription } from '../../src/devfile/componentTypeDescription';
import { ComponentWorkspaceFolder } from '../../src/devfile/workspace';
import { clearComponentStates, ComponentContextState, componentStates } from '../../src/openshift/componentStateFile';
import { TokenStore } from '../../src/util/credentialManager';
import { Platform } from '../../src/util/platform';

const { expect } = chai;
chai.use(sinonChai);

const describeComponentStub = sinon.stub();
const componentsAddExisting = pq('../../src/componentsAddExisting', {
    './devfile/describe': {
        describeComponent: describeComponentStub,
    },
});
const {
    browseForScanRoot,
    discoverComponents,
    partitionComponentsToAdd,
    resolveFolderInput,
    resolveStartFolder,
    validateScanFolder,
} = componentsAddExisting;

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > timeoutMs) {
            throw new Error('Timed out waiting for condition');
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
}

type FakeHandler = () => void | Promise<void>;

/** In-memory stand-in for the VS Code QuickPick, driven directly by the tests. */
class FakeQuickPick<T> {
    public items: T[] = [];
    public buttons: vscode.QuickInputButton[] = [];
    public title: string | undefined;
    public placeholder: string | undefined;
    public value = '';
    public canSelectMany = false;
    public selectedItems: T[] = [];
    public shown = false;
    private readonly acceptHandlers: FakeHandler[] = [];
    private readonly hideHandlers: FakeHandler[] = [];
    private readonly buttonHandlers: Array<(button: vscode.QuickInputButton) => void | Promise<void>> = [];

    public onDidAccept(handler: FakeHandler): vscode.Disposable {
        this.acceptHandlers.push(handler);
        return new vscode.Disposable(() => undefined);
    }

    public onDidHide(handler: FakeHandler): vscode.Disposable {
        this.hideHandlers.push(handler);
        return new vscode.Disposable(() => undefined);
    }

    public onDidTriggerButton(handler: (button: vscode.QuickInputButton) => void | Promise<void>): vscode.Disposable {
        this.buttonHandlers.push(handler);
        return new vscode.Disposable(() => undefined);
    }

    public show(): void {
        this.shown = true;
    }

    public hide(): void {
        for (const handler of this.hideHandlers) void handler();
    }

    /** Test driver: mimics the user accepting the current input/selection. */
    public async accept(): Promise<void> {
        for (const handler of this.acceptHandlers) await handler();
    }

    /** Test driver: mimics a title-bar button click. */
    public async triggerButton(button: vscode.QuickInputButton): Promise<void> {
        for (const handler of this.buttonHandlers) await handler(button);
    }

    /** The quickBtn registered under the given tooltip. */
    public button(tooltip: string): vscode.QuickInputButton {
        const found = this.buttons.find((candidate) => (candidate as { tooltip?: string }).tooltip === tooltip);
        if (!found) throw new Error(`No button with tooltip "${tooltip}"`);
        return found;
    }
}

type ComponentsChangeEvent = { added: unknown[]; removed: { contextPath: string }[] };

/** Fires the provider's component-workspace event as a real workspace folder removal would. */
function fireComponentsChange(provider: ComponentsTreeDataProvider, contextPath: string): void {
    const workspace = provider.componentWorkspace as unknown as {
        componentsChange: vscode.EventEmitter<ComponentsChangeEvent>;
    };
    workspace.componentsChange.fire({ added: [], removed: [{ contextPath }] });
}

suite('ComponentsView', () => {
    let sandbox: sinon.SinonSandbox;

    setup(() => {
        sandbox = sinon.createSandbox();
        describeComponentStub.reset();
    });

    teardown(() => {
        sandbox.restore();
    });

    suite('tree provider fixes', () => {

        test('revealInExplorer passes a file Uri to the VS Code revealInExplorer command', async () => {
            const commandStub = sandbox.stub(vscode.commands, 'executeCommand').resolves();
            const contextPath = path.join('some', 'folder');
            await ComponentsTreeDataProvider.revealInExplorer({
                contextPath,
                component: undefined,
            } as unknown as ComponentWorkspaceFolder);

            const revealCall = commandStub.getCalls().find((call) => call.args[0] === 'revealInExplorer');
            expect(revealCall, 'revealInExplorer command was invoked').to.not.be.undefined;
            const uri = revealCall.args[1] as vscode.Uri;
            expect(uri.scheme).equals('file');
            expect(uri.fsPath).equals(vscode.Uri.file(contextPath).fsPath);
        });

        test('getChildren reports an empty explorer when the workspace has no components', async () => {
            ComponentsTreeDataProvider.refresh(); // drop children cached by other suites
            const commandStub = sandbox.stub(vscode.commands, 'executeCommand').resolves();
            sandbox.stub(ComponentsTreeDataProvider.instance.componentWorkspace, 'getComponents').resolves([]);

            const children = await ComponentsTreeDataProvider.instance.getChildren();

            expect(children).to.deep.equal([]);
            expect(commandStub).calledWith('setContext', 'openshift.component.explorer.init', true);
            ComponentsTreeDataProvider.refresh(); // leave no empty cache behind
        });

        test('createTreeView keeps a single view instance for the provider', () => {
            const provider = ComponentsTreeDataProvider.instance;
            const createStub = sandbox.stub(vscode.window, 'createTreeView');

            const view = provider.createTreeView('openshiftComponentsView');
            expect(provider.createTreeView('openshiftComponentsView')).equals(view);
            // the view was already created during activation - a second consumer must not create another one
            expect(createStub).not.called;
        });

        test('clearComponentStates drops state entries for removed folders only', () => {
            const keep = `${path.sep}ws${path.sep}keep`;
            const gone = `${path.sep}ws${path.sep}gone`;
            componentStates.set(keep, { devStatus: ComponentContextState.DEV });
            componentStates.set(gone, { devStatus: ComponentContextState.DEV });

            clearComponentStates([{ contextPath: gone }]);

            expect(componentStates.has(gone)).false;
            expect(componentStates.has(keep)).true;
            componentStates.delete(keep);
        });

        test('workspace folder removals clear the cached component state', () => {
            const gone = `${path.sep}ws${path.sep}event-gone`;
            componentStates.set(gone, { devStatus: ComponentContextState.DEV });

            fireComponentsChange(ComponentsTreeDataProvider.instance, gone);

            expect(componentStates.has(gone)).false;
        });

        test('dispose releases the provider event subscriptions', () => {
            const Provider = ComponentsTreeDataProvider as unknown as { new(): ComponentsTreeDataProvider };
            const other = new Provider();
            const gone = `${path.sep}ws${path.sep}disposed-gone`;

            componentStates.set(gone, { devStatus: ComponentContextState.DEV });
            fireComponentsChange(other, gone);
            expect(componentStates.has(gone)).false; // subscription is active

            componentStates.set(gone, { devStatus: ComponentContextState.DEV });
            other.dispose();
            fireComponentsChange(other, gone);
            expect(componentStates.has(gone)).true; // subscription was released
            componentStates.delete(gone);
        });
    });

    suite('add existing component - start folder', () => {
        let tmpDir: string;

        suiteSetup(async () => {
            tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'osct-start-'));
        });

        suiteTeardown(async () => {
            await fs.remove(tmpDir);
        });

        function stubGlobalState(saved: string | undefined): void {
            sandbox.stub(TokenStore, 'extensionContext').value({
                globalState: {
                    get: (key: string) => (key === 'openshift.componentsView.lastScanFolder' ? saved : undefined),
                    update: () => Promise.resolve(),
                },
            } as unknown as vscode.ExtensionContext);
        }

        test('returns the saved scan folder when it still exists', async () => {
            stubGlobalState(tmpDir);
            expect(await resolveStartFolder()).equals(tmpDir);
        });

        test('falls back to the active editor workspace folder parent when the saved folder is gone', async () => {
            stubGlobalState(path.join(tmpDir, 'deleted'));
            const wsFolderPath = path.join(tmpDir, 'proj', 'comp-a');
            await fs.ensureDir(path.join(wsFolderPath, 'src'));
            sandbox.stub(vscode.window, 'activeTextEditor').value({
                document: { uri: vscode.Uri.file(path.join(wsFolderPath, 'src', 'index.js')) },
            } as vscode.TextEditor);
            sandbox.stub(vscode.workspace, 'getWorkspaceFolder').returns({
                uri: vscode.Uri.file(wsFolderPath), index: 0, name: 'comp-a',
            } as vscode.WorkspaceFolder);

            // Uri.fsPath lowercases the drive letter on Windows - compare like with like
            expect(await resolveStartFolder()).equals(vscode.Uri.file(path.join(tmpDir, 'proj')).fsPath);
        });

        test('falls back to the first workspace folder parent when there is no active editor', async () => {
            stubGlobalState(undefined);
            sandbox.stub(vscode.window, 'activeTextEditor').value(undefined);
            const wsFolderPath = path.join(tmpDir, 'ws1', 'comp');
            await fs.ensureDir(wsFolderPath);
            sandbox.stub(vscode.workspace, 'workspaceFolders').value([{
                uri: vscode.Uri.file(wsFolderPath), index: 0, name: 'comp',
            }]);

            // Uri.fsPath lowercases the drive letter on Windows - compare like with like
            expect(await resolveStartFolder()).equals(vscode.Uri.file(path.join(tmpDir, 'ws1')).fsPath);
        });

        test('falls back to the home directory when nothing else is available', async () => {
            stubGlobalState(undefined);
            sandbox.stub(vscode.window, 'activeTextEditor').value(undefined);
            sandbox.stub(vscode.workspace, 'workspaceFolders').value(undefined);

            expect(await resolveStartFolder()).equals(Platform.getUserHomePath());
        });
    });

    suite('add existing component - path input', () => {
        let tmpDir: string;

        suiteSetup(async () => {
            tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'osct-path-'));
        });

        suiteTeardown(async () => {
            await fs.remove(tmpDir);
        });

        test('expands ~ to the home directory', () => {
            expect(resolveFolderInput(path.join('~', 'x'), '/any')).equals(path.join(Platform.getUserHomePath(), 'x'));
        });

        test('resolves relative paths against the browsed folder', () => {
            // path.resolve() of a root-relative path needs the current drive on Windows
            const current = path.resolve(path.sep, 'browse', 'here');
            expect(resolveFolderInput(path.join('sub', 'comp'), current)).equals(path.join(current, 'sub', 'comp'));
        });

        test('keeps absolute paths', () => {
            const absolute = path.resolve(`${path.sep}abs${path.sep}path`);
            expect(resolveFolderInput(absolute, path.join(path.sep, 'browse'))).equals(absolute);
        });

        test('rejects a path that does not exist', async () => {
            const error = await validateScanFolder(path.join(tmpDir, 'no-such-folder'));
            expect(error).contains('does not exist');
        });

        test('rejects a path that is not a folder', async () => {
            const filePath = path.join(tmpDir, 'a-file.txt');
            await fs.writeFile(filePath, '');
            const error = await validateScanFolder(filePath);
            expect(error).contains('not a folder');
        });

        test('accepts a writable folder', async () => {
            expect(await validateScanFolder(tmpDir)).to.be.undefined;
        });

        test('rejects a folder that is not writable', async function () {
            if (process.platform === 'win32') {
                this.skip(); // write permissions are not enforced the same way on Windows
            }
            if (process.getuid?.() === 0) {
                this.skip(); // root ignores directory permission bits (CI runs as root)
            }
            const readOnlyDir = path.join(tmpDir, 'read-only');
            await fs.ensureDir(readOnlyDir);
            await fs.chmod(readOnlyDir, 0o555);
            try {
                const error = await validateScanFolder(readOnlyDir);
                expect(error).contains('not writable');
            } finally {
                await fs.chmod(readOnlyDir, 0o755);
            }
        });
    });

    suite('add existing component - discovery', () => {
        let root: string;

        suiteSetup(async () => {
            root = await fs.mkdtemp(path.join(os.tmpdir(), 'osct-scan-'));
            const componentDirs = [
                'comp-root',
                'comp-root/inner',
                'plain/comp-shallow',
                'plain/deep/comp-at-max', // depth 3 - the deepest folder that may be scanned
                'plain/deep/lvl1/comp-toodeep', // depth 4 - one level past the limit
                '.hidden/comp-hidden',
                'node_modules/comp-nm',
                'broken',
            ];
            for (const dir of componentDirs) {
                await fs.ensureDir(path.join(root, dir));
                await fs.writeFile(path.join(root, dir, 'devfile.yaml'), 'schemaVersion: 2.2.0\n');
            }
        });

        // runs after the parent suite's setup() (which resets the stub), so the fake
        // is in place for every test in this suite
        setup(() => {
            describeComponentStub.callsFake(async (dir: string): Promise<ComponentDescription | undefined> => {
                if (path.basename(dir) === 'broken') return undefined;
                return {
                    devfileData: { devfile: { metadata: { name: path.basename(dir) } } },
                } as unknown as ComponentDescription;
            });
        });

        suiteTeardown(async () => {
            await fs.remove(root);
        });

        test('finds components within the depth limit and skips everything else', async () => {
            const found = await discoverComponents(root);

            expect(found.map((component) => component.name)).to.deep.equal([
                'comp-root',
                'comp-shallow',
                'comp-at-max',
            ]);
        });

        test('never describes folders that must not be scanned', async () => {
            await discoverComponents(root);

            const describedPaths = describeComponentStub.getCalls().map((call) => call.args[0] as string);
            // the four devfile folders inside the scan range: broken, comp-root,
            // comp-shallow and comp-at-max - nothing else may be described
            expect(describedPaths.length, 'each in-range component folder is described once').equals(4);
            expect(describedPaths.every((dir) => !dir.includes(`${path.sep}.hidden`))).true;
            expect(describedPaths.every((dir) => !dir.includes('node_modules'))).true;
            expect(describedPaths.every((dir) => !dir.includes(`${path.sep}inner`))).true;
            expect(describedPaths.every((dir) => !dir.includes('comp-toodeep'))).true;
        });

        test('skips a folder that cannot be read', async function () {
            if (process.platform === 'win32') {
                this.skip(); // permission bits do not block readdir on Windows
            }
            if (process.getuid?.() === 0) {
                this.skip(); // root can read anything (act CI runs as root)
            }
            const lockedRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'osct-locked-'));
            const locked = path.join(lockedRoot, 'unreadable');
            await fs.ensureDir(locked);
            try {
                await fs.chmod(locked, 0o000);
                const found = await discoverComponents(lockedRoot);
                expect(found).to.deep.equal([]);
            } finally {
                await fs.chmod(locked, 0o755);
                await fs.remove(lockedRoot);
            }
        });
    });

    suite('add existing component - workspace partitioning', () => {
        let tmpDir: string;
        let wsRoot: string;
        let freshComponent: string;

        suiteSetup(async () => {
            tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'osct-part-'));
            wsRoot = path.join(tmpDir, 'workspace');
            freshComponent = path.join(tmpDir, 'fresh', 'comp-new');
            await fs.ensureDir(path.join(wsRoot, 'comp-inside'));
            await fs.ensureDir(freshComponent);
        });

        suiteTeardown(async () => {
            await fs.remove(tmpDir);
        });

        test('skips a component that is already a workspace folder', async () => {
            const { toAdd, skipped } = await partitionComponentsToAdd(
                [{ dir: wsRoot, name: 'ws-root' }],
                [wsRoot],
            );
            expect(toAdd).to.deep.equal([]);
            expect(skipped).equals(1);
        });

        test('skips a component nested inside an existing workspace folder', async () => {
            const { toAdd, skipped } = await partitionComponentsToAdd(
                [{ dir: path.join(wsRoot, 'comp-inside'), name: 'inside' }],
                [wsRoot],
            );
            expect(toAdd).to.deep.equal([]);
            expect(skipped).equals(1);
        });

        test('adds a component that is not in the workspace yet', async () => {
            const { toAdd, skipped } = await partitionComponentsToAdd(
                [{ dir: freshComponent, name: 'comp-new' }],
                [wsRoot],
            );
            expect(toAdd).to.deep.equal([freshComponent]);
            expect(skipped).equals(0);
        });

        test('partitions a mixed selection', async () => {
            const { toAdd, skipped } = await partitionComponentsToAdd(
                [
                    { dir: freshComponent, name: 'comp-new' },
                    { dir: path.join(wsRoot, 'comp-inside'), name: 'inside' },
                ],
                [wsRoot],
            );
            expect(toAdd).to.deep.equal([freshComponent]);
            expect(skipped).equals(1);
        });

        test('falls back to the literal paths when realpath fails', async () => {
            const ghostComponent = path.join(tmpDir, 'ghost-component');
            const ghostWorkspace = path.join(tmpDir, 'ghost-workspace');
            const { toAdd, skipped } = await partitionComponentsToAdd(
                [{ dir: ghostComponent, name: 'ghost' }],
                [ghostWorkspace],
            );
            expect(toAdd).to.deep.equal([ghostComponent]);
            expect(skipped).equals(0);
        });
    });

    suite('add existing component - folder browser', () => {
        let browseRoot: string;
        let plainSub: string;
        let devfileSub: string;
        let fakes: FakeQuickPick<unknown>[];

        suiteSetup(async () => {
            browseRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'osct-browse-'));
            devfileSub = path.join(browseRoot, 'with-devfile');
            plainSub = path.join(browseRoot, 'plain-sub');
            await fs.ensureDir(devfileSub);
            await fs.writeFile(path.join(devfileSub, 'devfile.yaml'), 'schemaVersion: 2.2.0\n');
            await fs.ensureDir(plainSub);
        });

        suiteTeardown(async () => {
            await fs.remove(browseRoot);
        });

        setup(() => {
            fakes = [];
            const createStub = sandbox.stub(vscode.window, 'createQuickPick') as unknown as sinon.SinonStub;
            createStub.callsFake(() => {
                const fake = new FakeQuickPick<unknown>();
                fakes.push(fake);
                return fake;
            });
        });

        async function openBrowser(startDir: string): Promise<{ browse: Promise<string | undefined>; browser: FakeQuickPick<unknown> }> {
            const browse = browseForScanRoot(startDir);
            await waitFor(() => fakes.length > 0);
            const browser = fakes[0];
            await waitFor(() => browser.items.length > 0);
            return { browse, browser };
        }

        test('scan button resolves the folder being browsed', async () => {
            const { browse, browser } = await openBrowser(browseRoot);
            expect(browser.shown).true;
            await browser.triggerButton(browser.button('Scan this folder'));
            expect(await browse).equals(browseRoot);
        });

        test('scan button with a valid typed path scans that path', async () => {
            const { browse, browser } = await openBrowser(browseRoot);
            browser.value = devfileSub;
            await browser.triggerButton(browser.button('Scan this folder'));
            expect(await browse).equals(devfileSub);
        });

        test('scan button with an invalid typed path shows an error in the title', async () => {
            const { browse, browser } = await openBrowser(browseRoot);
            browser.value = path.join(browseRoot, 'no-such-folder');
            await browser.triggerButton(browser.button('Scan this folder'));
            expect(browser.title).contains('⚠');
            expect(browser.title).contains('no-such-folder');
            await browser.triggerButton(browser.button('Cancel'));
            expect(await browse).is.undefined;
        });

        test('cancel button resolves undefined', async () => {
            const { browse, browser } = await openBrowser(browseRoot);
            await browser.triggerButton(browser.button('Cancel'));
            expect(await browse).is.undefined;
        });

        test('hiding the picker resolves undefined', async () => {
            const { browse, browser } = await openBrowser(browseRoot);
            browser.hide();
            expect(await browse).is.undefined;
        });

        test('back button moves the browse to the parent folder', async () => {
            const { browse, browser } = await openBrowser(plainSub);
            expect(browser.title).contains(plainSub);
            await browser.triggerButton(vscode.QuickInputButtons.Back);
            await waitFor(() => browser.items.some((item) => (item as { label?: string }).label?.includes('plain-sub')));
            expect(browser.title).contains(browseRoot);
            await browser.triggerButton(browser.button('Cancel'));
            expect(await browse).is.undefined;
        });

        test('back at the filesystem root does nothing', async () => {
            const { browse, browser } = await openBrowser(path.parse(browseRoot).root);
            browser.title = 'unchanged';
            await browser.triggerButton(vscode.QuickInputButtons.Back);
            expect(browser.title).equals('unchanged');
            await browser.triggerButton(browser.button('Cancel'));
            expect(await browse).is.undefined;
        });

        test('accept with a valid typed path scans it directly', async () => {
            const { browse, browser } = await openBrowser(browseRoot);
            browser.value = devfileSub;
            await browser.accept();
            expect(await browse).equals(devfileSub);
        });

        test('accept with an invalid typed path and no selection shows an error', async () => {
            const { browse, browser } = await openBrowser(browseRoot);
            browser.value = path.join(browseRoot, 'no-such-folder');
            browser.selectedItems = [];
            await browser.accept();
            expect(browser.title).contains('⚠');
            await browser.triggerButton(browser.button('Cancel'));
            expect(await browse).is.undefined;
        });

        test('accept with an invalid typed path and a selected folder navigates to it', async () => {
            const { browse, browser } = await openBrowser(browseRoot);
            browser.value = 'partial-match';
            const folderItem = browser.items.find((item) => (item as { dir?: string }).dir === devfileSub);
            expect(folderItem, 'devfile subfolder is listed').not.undefined;
            browser.selectedItems = [folderItem];
            await browser.accept();
            await waitFor(() => browser.title?.includes(devfileSub) ?? false);
            await browser.triggerButton(browser.button('Cancel'));
            expect(await browse).is.undefined;
        });

        test('accept without typed text descends into the selected folder', async () => {
            const { browse, browser } = await openBrowser(browseRoot);
            const folderItem = browser.items.find((item) => (item as { dir?: string }).dir === devfileSub);
            browser.selectedItems = [folderItem];
            await browser.accept();
            expect(browser.title).contains(devfileSub);
            await browser.triggerButton(browser.button('Cancel'));
            expect(await browse).is.undefined;
        });

        test('accept without typed text or selection scans the current folder', async () => {
            const { browse, browser } = await openBrowser(browseRoot);
            browser.selectedItems = [];
            await browser.accept();
            expect(await browse).equals(browseRoot);
        });

        test('browser lists the parent, subfolders with devfile hints and the scan action', async () => {
            const { browse, browser } = await openBrowser(browseRoot);
            const labels = browser.items.map((item) => (item as { label: string }).label);
            expect(labels[0]).contains('..');
            const devfileItem = browser.items.find((item) => (item as { dir?: string }).dir === devfileSub) as { description?: string };
            const plainItem = browser.items.find((item) => (item as { dir?: string }).dir === plainSub) as { description?: string };
            expect(devfileItem.description).equals('devfile found');
            expect(plainItem.description).is.undefined;
            const last = browser.items[browser.items.length - 1] as { label: string };
            expect(last.label).contains('Scan this folder');
            await browser.triggerButton(browser.button('Cancel'));
            expect(await browse).is.undefined;
        });
    });

    suite('add existing component - prompt flow', () => {
        let scanRoot: string;
        let compDir: string;
        let fakes: FakeQuickPick<unknown>[];
        let updateStateStub: sinon.SinonStub;
        let updateWsStub: sinon.SinonStub;
        let execStub: sinon.SinonStub;
        let infoStub: sinon.SinonStub;
        let warnStub: sinon.SinonStub;

        suiteSetup(async () => {
            scanRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'osct-prompt-'));
            compDir = path.join(scanRoot, 'found-comp');
            await fs.ensureDir(compDir); // no devfile: real discovery finds nothing here
        });

        suiteTeardown(async () => {
            await fs.remove(scanRoot);
        });

        setup(() => {
            fakes = [];
            const createStub = sandbox.stub(vscode.window, 'createQuickPick') as unknown as sinon.SinonStub;
            createStub.callsFake(() => {
                const fake = new FakeQuickPick<unknown>();
                fakes.push(fake);
                return fake;
            });
            updateStateStub = sandbox.stub().resolves();
            sandbox.stub(TokenStore, 'extensionContext').value({
                globalState: {
                    get: (key: string) => (key === 'openshift.componentsView.lastScanFolder' ? scanRoot : undefined),
                    update: updateStateStub,
                },
            } as unknown as vscode.ExtensionContext);
            updateWsStub = sandbox.stub(vscode.workspace, 'updateWorkspaceFolders').returns(true);
            execStub = sandbox.stub(vscode.commands, 'executeCommand').resolves();
            infoStub = sandbox.stub(vscode.window, 'showInformationMessage');
            warnStub = sandbox.stub(vscode.window, 'showWarningMessage');
        });

        function stubProgressWith(found: unknown[]): void {
            const progressStub = sandbox.stub(vscode.window, 'withProgress') as unknown as sinon.SinonStub;
            progressStub.callsFake(() => Promise.resolve(found));
        }

        async function scanCurrentFolder(): Promise<void> {
            await waitFor(() => fakes.length > 0);
            const browser = fakes[0];
            await waitFor(() => browser.items.length > 0);
            await browser.triggerButton(browser.button('Scan this folder'));
        }

        async function pickFirstComponent(): Promise<void> {
            await waitFor(() => fakes.length > 1);
            const picker = fakes[1];
            picker.selectedItems = [picker.items[0]];
        }

        test('cancelling the folder browser does nothing', async () => {
            const prompt = ComponentsTreeDataProvider.addExistingComponent();
            await waitFor(() => fakes.length > 0);
            await fakes[0].triggerButton(fakes[0].button('Cancel'));
            await prompt;
            expect(updateStateStub).not.called;
            expect(updateWsStub).not.called;
            expect(fakes.length).equals(1); // no component picker was created
        });

        test('reports when no components are found under the scanned folder', async () => {
            const prompt = ComponentsTreeDataProvider.addExistingComponent();
            await scanCurrentFolder(); // real discovery runs against the devfile-less scan root
            await prompt;
            expect(infoStub).calledWith(sinon.match(/No components found/));
            expect(fakes.length).equals(1);
            expect(updateWsStub).not.called;
        });

        test('adds the selected component to the workspace', async () => {
            sandbox.stub(vscode.workspace, 'workspaceFolders').value(undefined);
            stubProgressWith([{ dir: compDir, name: 'found-comp' }]);
            const prompt = ComponentsTreeDataProvider.addExistingComponent();
            await scanCurrentFolder();
            await pickFirstComponent();
            const picker = fakes[1];
            expect(picker.canSelectMany).true;
            await picker.triggerButton(picker.button('Add selected to workspace'));
            await prompt;

            expect(updateStateStub).calledWith('openshift.componentsView.lastScanFolder', scanRoot);
            expect(updateWsStub).calledOnce;
            const call = updateWsStub.getCalls()[0];
            expect(call.args[0]).equals(0); // appended after the (absent) workspace folders
            expect(call.args[1]).is.null;
            const added = call.args[2] as { uri: vscode.Uri };
            expect(added.uri.fsPath).equals(vscode.Uri.file(compDir).fsPath);
            expect(execStub).calledWith('openshift.componentsView.refresh');
            expect(infoStub).not.called;
            expect(warnStub).not.called;
        });

        test('cancelling the component picker adds nothing', async () => {
            stubProgressWith([{ dir: compDir, name: 'found-comp' }]);
            const prompt = ComponentsTreeDataProvider.addExistingComponent();
            await scanCurrentFolder();
            await waitFor(() => fakes.length > 1);
            await fakes[1].triggerButton(fakes[1].button('Cancel'));
            await prompt;
            expect(updateWsStub).not.called;
            expect(execStub).not.called;
        });

        test('skips components that are already in the workspace', async () => {
            sandbox.stub(vscode.workspace, 'workspaceFolders').value([{
                uri: vscode.Uri.file(compDir), index: 0, name: 'found-comp',
            } as vscode.WorkspaceFolder]);
            stubProgressWith([{ dir: compDir, name: 'found-comp' }]);
            const prompt = ComponentsTreeDataProvider.addExistingComponent();
            await scanCurrentFolder();
            await pickFirstComponent();
            await fakes[1].accept();
            await prompt;
            expect(infoStub).calledWith(sinon.match(/already in the workspace/));
            expect(updateWsStub).not.called;
            expect(execStub).not.called;
        });

        test('warns when the workspace rejects the new folders', async () => {
            sandbox.stub(vscode.workspace, 'workspaceFolders').value(undefined);
            updateWsStub.returns(false);
            stubProgressWith([{ dir: compDir, name: 'found-comp' }]);
            const prompt = ComponentsTreeDataProvider.addExistingComponent();
            await scanCurrentFolder();
            await pickFirstComponent();
            await fakes[1].accept();
            await prompt;
            expect(warnStub).calledWith(sinon.match(/could not be added/));
            expect(execStub).calledWith('openshift.componentsView.refresh');
        });
    });
});

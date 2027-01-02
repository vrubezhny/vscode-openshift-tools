/*-----------------------------------------------------------------------------------------------
 *  Copyright (c) Red Hat, Inc. All rights reserved.
 *  Licensed under the MIT License. See LICENSE file in the project root for license information.
 *-----------------------------------------------------------------------------------------------*/

import * as fs from 'fs-extra';
import * as path from 'path';
import { ProgressLocation, QuickInputButtons, QuickPickItem, ThemeIcon, Uri, commands, window, workspace } from 'vscode';
import { describeComponent } from './devfile/describe';
import { DevfileResolver } from './devfile/devfileResolver';
import { TokenStore } from './util/credentialManager';
import { quickBtn } from './util/inputValue';
import { Platform } from './util/platform';

const LAST_SCAN_FOLDER_KEY = 'openshift.componentsView.lastScanFolder';
const MAX_SCAN_DEPTH = 3;
const SKIPPED_DIR_NAMES = new Set(['node_modules']);

export interface DiscoveredComponent {
    readonly dir: string;
    readonly name: string;
}

interface ScanItem extends QuickPickItem {
    readonly type: 'up' | 'dir' | 'scan';
    readonly dir?: string;
}

async function existingDirectory(candidate?: string): Promise<string | undefined> {
    if (!candidate) return undefined;
    try {
        return (await fs.stat(candidate)).isDirectory() ? candidate : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Folder the scan starts from: last used (if it still exists) → parent of the active
 * editor's workspace folder → parent of the first workspace folder → home directory.
 */
export async function resolveStartFolder(): Promise<string> {
    const saved = TokenStore.extensionContext?.globalState.get<string>(LAST_SCAN_FOLDER_KEY);
    const activeFolder = window.activeTextEditor
        ? workspace.getWorkspaceFolder(window.activeTextEditor.document.uri)?.uri.fsPath
        : undefined;
    const firstFolder = workspace.workspaceFolders?.[0]?.uri.fsPath;
    for (const candidate of [saved, activeFolder && path.dirname(activeFolder), firstFolder && path.dirname(firstFolder)]) {
        const dir = await existingDirectory(candidate);
        if (dir) return dir;
    }
    return Platform.getUserHomePath();
}

/** Resolves `~` and relative input against the currently browsed folder. */
export function resolveFolderInput(value: string, currentDir: string): string {
    const expanded = value === '~' || value.startsWith('~/') || value.startsWith('~\\')
        ? path.join(Platform.getUserHomePath(), value.slice(1))
        : value;
    return path.resolve(currentDir, expanded);
}

/** @returns an error message, or undefined when the folder can be scanned. */
export async function validateScanFolder(dir: string): Promise<string | undefined> {
    try {
        const stats = await fs.stat(dir);
        if (!stats.isDirectory()) return `${dir} is not a folder`;
    } catch {
        return `Folder ${dir} does not exist`;
    }
    try {
        await fs.access(dir, fs.constants.W_OK);
    } catch {
        return `Folder ${dir} is not writable`;
    }
    return undefined;
}

async function listSubdirectories(dir: string): Promise<string[]> {
    try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        return entries
            .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !SKIPPED_DIR_NAMES.has(entry.name))
            .map((entry) => path.join(dir, entry.name))
            .sort();
    } catch {
        return [];
    }
}

/**
 * Walks `root` at most {@link MAX_SCAN_DEPTH} levels deep (never descending into a
 * folder that is itself a component, skipping dot-folders, `node_modules` and symlink
 * loops) and describes every folder containing a devfile. Folders whose devfile cannot
 * be described are not components and are skipped.
 */
export async function discoverComponents(root: string): Promise<DiscoveredComponent[]> {
    const candidates: string[] = [];
    const visited = new Set<string>();
    const queue: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
    while (queue.length > 0) {
        const next = queue.shift();
        if (!next) break;
        const { dir, depth } = next;
        let real = dir;
        try {
            real = await fs.realpath(dir);
        } catch {
            // folder vanished mid-scan - keep the original path
        }
        if (visited.has(real)) continue;
        visited.add(real);
        if (await DevfileResolver.resolveDevfilePath(dir)) {
            candidates.push(dir);
            continue; // a component folder is not descended into
        }
        if (depth >= MAX_SCAN_DEPTH) continue;
        for (const child of await listSubdirectories(dir)) {
            queue.push({ dir: child, depth: depth + 1 });
        }
    }
    const described = await Promise.all(candidates.map(async (dir) => {
        const component = await describeComponent(dir);
        return component ? { dir, name: component.devfileData.devfile.metadata.name } : undefined;
    }));
    return described.filter((entry): entry is DiscoveredComponent => !!entry);
}

/**
 * QuickPick folder browser (house `quickBtn` pattern): ← goes to the parent folder,
 * ✓ scans the folder shown in the title (or the path typed into the input), subfolder
 * items descend, typed/pasted paths are validated (exists → folder → writable) before
 * being scanned. Resolves undefined on cancel/ESC.
 */
export async function browseForScanRoot(startDir: string): Promise<string | undefined> {
    return new Promise((resolve) => {
        const quickPick = window.createQuickPick<ScanItem>();
        let currentDir = startDir;
        let finished = false;
        const okButton = new quickBtn(new ThemeIcon('check'), 'Scan this folder');
        const cancelButton = new quickBtn(new ThemeIcon('close'), 'Cancel');
        quickPick.buttons = [QuickInputButtons.Back, okButton, cancelButton];
        quickPick.placeholder = 'Type or paste a folder path, or select a folder to browse';

        const finish = (result?: string): void => {
            if (finished) return;
            finished = true;
            quickPick.hide();
            resolve(result);
        };

        const populate = async (dir: string): Promise<void> => {
            currentDir = dir;
            quickPick.title = `Add existing component — scan from: ${dir}`;
            quickPick.value = '';
            const items: ScanItem[] = [];
            const parent = path.dirname(dir);
            if (parent !== dir) {
                items.push({ label: '$(arrow-up) ..', description: parent, type: 'up', dir: parent, alwaysShow: true });
            }
            for (const child of await listSubdirectories(dir)) {
                const hasDevfile = !!(await DevfileResolver.resolveDevfilePath(child));
                items.push({
                    label: `$(folder) ${path.basename(child)}`,
                    description: hasDevfile ? 'devfile found' : undefined,
                    type: 'dir',
                    dir: child,
                });
            }
            items.push({ label: '$(search) Scan this folder', description: dir, type: 'scan', alwaysShow: true });
            quickPick.items = items;
        };

        const scanTyped = async (): Promise<void> => {
            const target = resolveFolderInput(quickPick.value.trim(), currentDir);
            const error = await validateScanFolder(target);
            if (error) {
                // QuickPick has no validationMessage - surface the error in the title
                quickPick.title = `⚠ ${error}`;
                return;
            }
            finish(target);
        };

        quickPick.onDidHide(() => finish(undefined));
        quickPick.onDidTriggerButton(async (button) => {
            if (button === okButton) {
                if (quickPick.value.trim()) await scanTyped();
                else finish(currentDir);
            } else if (button === cancelButton) {
                finish(undefined);
            } else if (button === QuickInputButtons.Back) {
                const parent = path.dirname(currentDir);
                if (parent !== currentDir) await populate(parent);
            }
        });
        quickPick.onDidAccept(async () => {
            const typed = quickPick.value.trim();
            const [selected] = quickPick.selectedItems;
            if (typed) {
                const target = resolveFolderInput(typed, currentDir);
                const error = await validateScanFolder(target);
                if (!error) {
                    finish(target); // a valid typed/pasted path is scanned directly
                } else if (selected?.dir) {
                    await populate(selected.dir); // partial text matched a folder → navigate
                } else {
                    quickPick.title = `⚠ ${error}`;
                }
                return;
            }
            if (selected?.dir) await populate(selected.dir);
            else finish(currentDir); // the always-visible "Scan this folder" item
        });

        quickPick.show();
        void populate(startDir);
    });
}

/** Multi-select QuickPick over the discovered components; resolves `[]` on cancel. */
async function pickComponents(root: string, found: DiscoveredComponent[]): Promise<DiscoveredComponent[]> {
    return new Promise((resolve) => {
        const quickPick = window.createQuickPick<QuickPickItem & { component: DiscoveredComponent }>();
        let finished = false;
        const finish = (result: DiscoveredComponent[]): void => {
            if (finished) return;
            finished = true;
            quickPick.hide();
            resolve(result);
        };
        quickPick.canSelectMany = true;
        quickPick.title = `Components found under ${root}`;
        quickPick.placeholder = `${found.length} component(s) found — select the ones to add to the workspace`;
        quickPick.items = found.map((component) => ({
            label: `$(file-directory) ${component.name}`,
            description: path.relative(root, component.dir) || path.basename(component.dir),
            detail: component.dir,
            component,
        }));
        const okButton = new quickBtn(new ThemeIcon('check'), 'Add selected to workspace');
        const cancelButton = new quickBtn(new ThemeIcon('close'), 'Cancel');
        quickPick.buttons = [okButton, cancelButton];
        quickPick.onDidTriggerButton((button) => {
            if (button === okButton) finish(quickPick.selectedItems.map((item) => item.component));
            else if (button === cancelButton) finish([]);
        });
        quickPick.onDidAccept(() => finish(quickPick.selectedItems.map((item) => item.component)));
        quickPick.onDidHide(() => finish([]));
        quickPick.show();
    });
}

/**
 * Resolves a path to its real form for comparison. Windows paths arriving from
 * Uri.fsPath carry a lower-case drive letter while file system APIs keep the
 * upper-case one, so on Windows the result is also folded to lower case with
 * backslash separators before comparing.
 */
async function canonicalPath(filePath: string): Promise<string> {
    const real = await fs.realpath(filePath).catch(() => filePath);
    return process.platform === 'win32' ? real.replace(/\//g, '\\').toLowerCase() : real;
}

/**
 * Splits the selected components into the ones that can be added to the workspace and
 * the count of those already in it (same folder, or nested inside an existing one).
 */
export async function partitionComponentsToAdd(
    selected: DiscoveredComponent[],
    workspaceFolderPaths: string[],
): Promise<{ toAdd: string[]; skipped: number }> {
    const wsPaths = await Promise.all(workspaceFolderPaths.map(canonicalPath));
    const toAdd: string[] = [];
    let skipped = 0;
    for (const component of selected) {
        const real = await canonicalPath(component.dir);
        if (wsPaths.some((wsPath) => wsPath === real || real.startsWith(wsPath + path.sep))) {
            skipped += 1;
            continue;
        }
        toAdd.push(component.dir);
    }
    return { toAdd, skipped };
}

/** Entry point invoked by the Components view toolbar button. */
export async function promptAddExistingComponent(): Promise<void> {
    const startDir = await resolveStartFolder();
    const root = await browseForScanRoot(startDir);
    if (!root) return;
    void TokenStore.extensionContext.globalState.update(LAST_SCAN_FOLDER_KEY, root);

    const found = await window.withProgress(
        { location: ProgressLocation.Notification, title: `Scanning for components in ${root}…` },
        () => discoverComponents(root),
    );
    if (found.length === 0) {
        void window.showInformationMessage(`No components found under ${root}`);
        return;
    }

    const selected = await pickComponents(root, found);
    if (selected.length === 0) return;

    const { toAdd, skipped } = await partitionComponentsToAdd(
        selected,
        (workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath),
    );
    if (toAdd.length > 0) {
        const added = workspace.updateWorkspaceFolders(
            workspace.workspaceFolders?.length ?? 0,
            null,
            ...toAdd.map((dir) => ({ uri: Uri.file(dir) })),
        );
        if (!added) {
            void window.showWarningMessage('The selected components could not be added to the workspace');
        }
        void commands.executeCommand('openshift.componentsView.refresh');
    }
    if (skipped > 0) {
        void window.showInformationMessage(
            `${skipped} of the selected components are already in the workspace and were skipped`,
        );
    }
}

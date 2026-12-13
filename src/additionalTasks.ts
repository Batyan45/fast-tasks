import * as vscode from 'vscode';
import * as JSONC from 'jsonc-parser';

const SETTING = 'fast-tasks.includeAdditionalTasksFiles';

export interface AdditionalTaskInfo {
    uri: vscode.Uri;
    line: number;
    id: string;
    definition: {
        type: 'shell' | 'process';
        icon?: { id: string; color?: string };
        hide: boolean;
        view?: unknown;
    };
}

function isObject(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every(item => typeof item === 'string');
}

/** Only translate command forms that can run directly through the public Task API. */
function createTask(
    folder: vscode.WorkspaceFolder, uri: vscode.Uri, line: number, label: string,
    definition: Record<string, unknown>, options: vscode.ProcessExecutionOptions
): [vscode.Task, AdditionalTaskInfo] {
    const { type, command, args, problemMatcher = [], icon, view, hide } = definition;
    if (definition.dependsOn !== undefined || definition.dependsOrder !== undefined) {
        throw new Error('Use the standard tasks.json for task dependencies.');
    }
    if (type !== 'shell' && type !== 'process') {
        throw new Error('Additional files support only explicit shell and process tasks.');
    }
    if (typeof command !== 'string' || !command.trim() || (args !== undefined && !isStringArray(args))) {
        throw new Error('Expected a command string and optional array of string arguments.');
    }
    if (typeof problemMatcher !== 'string' && !isStringArray(problemMatcher)) {
        throw new Error('Use named problem matchers in additional files.');
    }

    const execution = type === 'process'
        ? new vscode.ProcessExecution(command, args ?? [], options)
        : args?.length ? new vscode.ShellExecution(command, args, options)
            : new vscode.ShellExecution(command, options);
    // VS Code can copy a task when reporting execution events. Never key by object or array position.
    const id = JSON.stringify(['fast-tasks', uri.toString(), label]);
    const task = new vscode.Task({ type: 'fast-tasks', id }, folder, label, 'Fast Tasks', execution, problemMatcher);
    task.isBackground = definition.isBackground === true;
    if (typeof definition.detail === 'string') {
        task.detail = definition.detail;
    }
    const group = isObject(definition.group) ? definition.group.kind : definition.group;
    if (group === 'build' || group === 'test') {
        task.group = group === 'build' ? vscode.TaskGroup.Build : vscode.TaskGroup.Test;
    }
    const presentation = definition.presentation;
    if (isObject(presentation)) {
        const { reveal, panel } = presentation;
        const settings: vscode.TaskPresentationOptions = {};
        if (reveal === 'always' || reveal === 'silent' || reveal === 'never') {
            settings.reveal = { always: vscode.TaskRevealKind.Always, silent: vscode.TaskRevealKind.Silent, never: vscode.TaskRevealKind.Never }[reveal];
        }
        if (panel === 'shared' || panel === 'dedicated' || panel === 'new') {
            settings.panel = { shared: vscode.TaskPanelKind.Shared, dedicated: vscode.TaskPanelKind.Dedicated, new: vscode.TaskPanelKind.New }[panel];
        }
        for (const key of ['focus', 'clear', 'echo', 'showReuseMessage', 'close'] as const) {
            if (typeof presentation[key] === 'boolean') {
                settings[key] = presentation[key];
            }
        }
        task.presentationOptions = settings;
    }
    const customIcon = isObject(icon) && typeof icon.id === 'string' && icon.id
        ? { id: icon.id, color: typeof icon.color === 'string' ? icon.color : undefined } : undefined;
    return [task, { id, uri, line, definition: { type, icon: customIcon, hide: hide === true, view } }];
}

function getOptions(folder: vscode.WorkspaceFolder, layers: Record<string, unknown>[]): vscode.ProcessExecutionOptions {
    const options: vscode.ProcessExecutionOptions = { cwd: folder.uri.fsPath };
    for (const { options: raw } of layers) {
        if (raw === undefined) { continue; }
        if (!isObject(raw) || Object.keys(raw).some(key => key !== 'cwd' && key !== 'env')) {
            throw new Error('Additional files support only options.cwd and options.env.');
        }
        if (raw.cwd !== undefined) {
            if (typeof raw.cwd !== 'string') { throw new Error('Expected a string for options.cwd.'); }
            options.cwd = raw.cwd;
        }
        if (raw.env !== undefined) {
            if (!isObject(raw.env) || Object.values(raw.env).some(value => typeof value !== 'string')) {
                throw new Error('Expected string values in options.env.');
            }
            options.env = { ...options.env, ...raw.env as Record<string, string> };
        }
    }
    return options;
}

/** Discovers opt-in, folder-relative task files without changing workspace settings. */
export class AdditionalTasks implements vscode.Disposable {
    private readonly diagnostics = vscode.languages.createDiagnosticCollection();
    private readonly subscriptions: vscode.Disposable[];
    private readonly watchers: vscode.FileSystemWatcher[] = [];
    private readonly patterns = new Map<vscode.WorkspaceFolder, vscode.RelativePattern[]>();
    private info = new Map<string, AdditionalTaskInfo>();
    private generation = 0;

    constructor(private readonly onChange: () => void) {
        const reset = (): void => {
            this.watchFiles();
            this.onChange();
        };
        this.subscriptions = [
            vscode.workspace.onDidChangeWorkspaceFolders(reset),
            vscode.workspace.onDidGrantWorkspaceTrust(reset),
            vscode.workspace.onDidChangeConfiguration(event => {
                if (event.affectsConfiguration(SETTING)) { reset(); }
            }),
            this.diagnostics
        ];
        this.watchFiles();
    }

    dispose(): void {
        this.generation++;
        this.info.clear();
        this.patterns.clear();
        for (const item of [...this.watchers, ...this.subscriptions]) { item.dispose(); }
    }

    getInfo(task: vscode.Task): AdditionalTaskInfo | undefined {
        const { type, id } = task.definition;
        return type === 'fast-tasks' && typeof id === 'string' ? this.info.get(id) : undefined;
    }

    private watchFiles(): void {
        this.generation++;
        this.diagnostics.clear();
        this.patterns.clear();
        this.watchers.splice(0).forEach(watcher => watcher.dispose());
        if (!vscode.workspace.isTrusted) { return; }
        for (const folder of vscode.workspace.workspaceFolders ?? []) {
            const raw = vscode.workspace.getConfiguration(undefined, folder.uri).get<unknown>(SETTING);
            if (!Array.isArray(raw)) { continue; }
            const patterns: vscode.RelativePattern[] = [];
            for (const value of new Set<unknown>(raw)) {
                if (typeof value !== 'string' || !value.trim() || /^(?:[\\/]|[a-z]:)/i.test(value) || value.split(/[\\/]/).includes('..')) {
                    continue;
                }
                try {
                    const pattern = new vscode.RelativePattern(folder, value);
                    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
                    watcher.onDidCreate(this.onChange);
                    watcher.onDidChange(this.onChange);
                    watcher.onDidDelete(this.onChange);
                    this.watchers.push(watcher);
                    patterns.push(pattern);
                } catch (error) {
                    console.error(`Cannot watch additional task files matching ${value}:`, error);
                }
            }
            if (patterns.length) { this.patterns.set(folder, patterns); }
        }
    }

    async load(): Promise<vscode.Task[]> {
        const generation = ++this.generation;
        const tasks: vscode.Task[] = [];
        const info = new Map<string, AdditionalTaskInfo>();
        const seen = new Set<string>();
        const diagnostics: [vscode.Uri, vscode.Diagnostic[]][] = [];
        for (const [folder, patterns] of this.patterns) {
            const standard = ['tasks.json', '.vscode/tasks.json'].map(path => vscode.Uri.joinPath(folder.uri, path).toString());
            for (const pattern of patterns) {
                let files: vscode.Uri[];
                try {
                    files = await vscode.workspace.findFiles(pattern, null);
                } catch (error) {
                    console.error(`Cannot find additional task files matching ${pattern.pattern}:`, error);
                    continue;
                }
                for (const uri of files.sort((a, b) => a.path.localeCompare(b.path))) {
                    if (generation !== this.generation) { return []; }
                    const key = uri.toString();
                    if (seen.has(key) || standard.includes(key) ||
                        vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== folder.uri.toString()) { continue; }
                    seen.add(key);
                    const problems: vscode.Diagnostic[] = [];
                    try {
                        const content = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
                        this.readTasks(content, folder, uri, tasks, info, problems);
                    } catch (error) {
                        console.error(`Cannot read additional task file ${key}:`, error);
                    }
                    if (problems.length) { diagnostics.push([uri, problems]); }
                }
            }
        }
        if (generation !== this.generation) { return []; }
        this.info = info;
        this.diagnostics.clear();
        this.diagnostics.set(diagnostics);
        return tasks;
    }

    private readTasks(
        content: string, folder: vscode.WorkspaceFolder, uri: vscode.Uri, tasks: vscode.Task[],
        info: Map<string, AdditionalTaskInfo>, problems: vscode.Diagnostic[]
    ): void {
        // JSONC nodes arrive in source order. Count each line break only once.
        let lastOffset = 0;
        let lineNumber = 0;
        const lineAt = (offset: number): number => {
            lineNumber += content.slice(lastOffset, offset).split(/\r\n|\r|\n/).length - 1;
            lastOffset = offset;
            return lineNumber;
        };
        const warn = (line: number, message: string): void => {
            const diagnostic = new vscode.Diagnostic(new vscode.Range(line, 0, line, 1), message, vscode.DiagnosticSeverity.Warning);
            diagnostic.source = 'Fast Tasks';
            problems.push(diagnostic);
        };
        const errors: JSONC.ParseError[] = [];
        const root = JSONC.parseTree(content, errors, { allowTrailingComma: true });
        const array = root && JSONC.findNodeAtLocation(root, ['tasks']);
        if (!root || errors.length || array?.type !== 'array') {
            warn(lineAt(errors[0]?.offset ?? 0), 'Expected valid JSONC with a tasks array.');
            return;
        }
        // findNodeAtLocation uses the first occurrence, while getNodeValue uses the last.
        const duplicates = root.children?.filter(property => property.children?.[0].value === 'tasks');
        if (duplicates && duplicates.length > 1) {
            warn(lineAt(duplicates[1].offset), 'Expected a single tasks array.');
            return;
        }
        const { tasks: values, ...defaults }: { tasks: unknown[]; [key: string]: unknown } = JSONC.getNodeValue(root);
        const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'osx' : 'linux';
        const entries = (array.children ?? []).map((node, index) => {
            const raw = values[index];
            const layers = [defaults, defaults[platform], raw, isObject(raw) && raw[platform]].filter(isObject);
            const definition = layers.reduce((base, layer) => ({ ...base, ...layer }), {});
            const label = isObject(raw) && raw.label;
            const line = lineAt(JSONC.findNodeAtLocation(node, ['label'])?.offset ?? node.offset);
            return { label, line, definition, layers };
        });
        const counts = new Map<unknown, number>();
        for (const { label } of entries) { counts.set(label, (counts.get(label) ?? 0) + 1); }
        for (const { label, line, definition, layers } of entries) {
            if (typeof label !== 'string' || !label.trim() || counts.get(label) !== 1) {
                warn(line, 'Each additional task needs a unique, non-empty label within this file.');
                continue;
            }
            try {
                const [task, metadata] = createTask(folder, uri, line, label, definition, getOptions(folder, layers));
                info.set(metadata.id, metadata);
                tasks.push(task);
            } catch (error) {
                warn(line, error instanceof Error ? error.message : String(error));
            }
        }
    }
}

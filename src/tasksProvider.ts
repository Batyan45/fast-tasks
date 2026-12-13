import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as JSONC from 'jsonc-parser';
import { buildTaskView } from './taskView';
import { AdditionalTasks } from './additionalTasks';

interface TaskStatus {
    isActive: boolean;
    status?: string;
    execution?: vscode.TaskExecution;
    stopRequested?: boolean;
}

interface CustomIcon {
    id: string;
    color?: string;
}

interface TaskConfigDefinition {
    label?: string;
    taskName?: string;
    icon?: { id?: string; color?: string };
    hide?: boolean;
    view?: unknown;
}

/**
 * Extracts the array of task definitions from a "tasks" configuration value,
 * which may be either an object ({ version, tasks: [...] }) or a legacy array.
 */
export function extractTaskDefinitions(value: unknown): TaskConfigDefinition[] {
    if (!value) {
        return [];
    }
    if (Array.isArray(value)) {
        return value.filter((t): t is TaskConfigDefinition => typeof t === 'object' && t !== null);
    }
    if (typeof value === 'object') {
        const tasks = (value as { tasks?: unknown }).tasks;
        if (Array.isArray(tasks)) {
            return tasks.filter((t): t is TaskConfigDefinition => typeof t === 'object' && t !== null);
        }
    }
    return [];
}

const TASK_ICONS = {
    debug: 'bug',
    build: 'package',
    test: 'beaker',
    launch: 'rocket',
    terminal: 'terminal',
    watch: 'eye',
    clean: 'trash',
    deploy: 'cloud-upload',
    start: 'play',
    stop: 'stop',
    publish: 'cloud',
    run: 'run',
    default: 'gear'
} as const;

const TASK_COLORS = {
    npm: 'charts.red',
    shell: 'charts.blue',
    typescript: 'charts.purple',
    gulp: 'charts.orange',
    grunt: 'charts.yellow',
    default: 'charts.yellow'
} as const;

// Improved type safety with literal types
type TaskIconType = keyof typeof TASK_ICONS;
type TaskColorType = keyof typeof TASK_COLORS;

// Cache timeout in milliseconds
const CACHE_TIMEOUT = 5000;

export class TasksProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
    private readonly _onDidChangeTreeData = new vscode.EventEmitter<vscode.TreeItem | undefined | null | void>();
    readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

    private readonly subscriptions: vscode.Disposable[] = [];
    private readonly additionalTasks = new AdditionalTasks(() => this.refresh(false, false, true));
    private readonly taskStatusMap = new Map<string, TaskStatus>();
    private selectedTasks: string[] = [];
    private taskCache: { tasks: Promise<vscode.Task[]>; timestamp: number } | null = null;
    private taskIconMap: Map<string, CustomIcon> = new Map();
    private readonly taskLocationMap = new Map<string, { uri: vscode.Uri; line: number }>();
    private hiddenTaskSet: Set<string> = new Set();
    private readonly taskViews = new Map<string | vscode.TaskScope, Map<string, unknown>>();
    private readonly viewChildren = new WeakMap<vscode.TreeItem, vscode.TreeItem[]>();

    constructor(
        private readonly workspaceState: vscode.Memento,
        private readonly globalStorageUri?: vscode.Uri
    ) {
        this.selectedTasks = this.workspaceState.get('selectedTasks', []);
        this.initializeTaskListeners();
        this.loadCustomIcons();
    }

    dispose(): void {
        this.additionalTasks.dispose();
        this._onDidChangeTreeData.dispose();
        for (const listener of this.subscriptions) { listener.dispose(); }
    }

    private initializeTaskListeners(): void {
        try {
            this.subscriptions.push(
                vscode.tasks.onDidStartTaskProcess(({ execution }) => {
                    this.taskStatusMap.set(this.getTaskKey(execution.task), { isActive: true, execution });
                    this.refresh();
                }),
                vscode.tasks.onDidEndTaskProcess(event => this.onTaskEnded(event))
            );
        } catch (error) {
            console.error('Failed to initialize task listeners:', error);
            void vscode.window.showErrorMessage('Failed to initialize task listeners');
        }
    }

    private onTaskEnded({ execution, exitCode }: vscode.TaskProcessEndEvent): void {
        const key = this.getTaskKey(execution.task);
        const active = this.taskStatusMap.get(key);
        // A previous run may finish after a replacement has started.
        if (active?.execution !== execution) {
            return;
        }
        const status = active.stopRequested || exitCode === undefined
            ? 'Stopped'
            : exitCode === 0 ? 'Success' : `Failed (${exitCode})`;
        this.taskStatusMap.set(key, { isActive: false, status });
        this.refresh();
    }

    private loadCustomIcons(): void {
        try {
            // Clear existing mappings
            this.taskIconMap.clear();
            this.taskLocationMap.clear();
            this.hiddenTaskSet.clear();
            this.taskViews.clear();

            // Icons and hide flags come from the configuration model: VS Code itself
            // resolves user tasks.json, the "tasks" section of settings.json and
            // .code-workspace files for any installation, profile or remote.
            const inspected = vscode.workspace.getConfiguration().inspect('tasks');
            this.processTaskDefinitions(inspected?.globalValue, vscode.TaskScope.Global);
            // In an ordinary folder VS Code reports .vscode/tasks.json as workspaceValue.
            const singleFolder = !vscode.workspace.workspaceFile && vscode.workspace.workspaceFolders?.length === 1
                ? vscode.workspace.workspaceFolders[0] : undefined;
            this.processTaskDefinitions(inspected?.workspaceValue, singleFolder ?? vscode.TaskScope.Workspace);

            // Locations (line numbers for the edit command) still require parsing files
            if (vscode.workspace.workspaceFolders) {
                for (const folder of vscode.workspace.workspaceFolders) {
                    const folderConfig = vscode.workspace.getConfiguration(undefined, folder.uri).inspect('tasks');
                    this.processTaskDefinitions(folderConfig?.workspaceFolderValue, folder);

                    // Check in .vscode folder
                    const vscodeFolderPath = path.join(folder.uri.fsPath, '.vscode', 'tasks.json');
                    // Check in root folder
                    const rootFolderPath = path.join(folder.uri.fsPath, 'tasks.json');

                    if (fs.existsSync(vscodeFolderPath)) {
                        this.loadLocationsFromTasksFile(vscodeFolderPath, folder.name);
                    }

                    if (fs.existsSync(rootFolderPath)) {
                        this.loadLocationsFromTasksFile(rootFolderPath, folder.name);
                    }
                }
            }

            // Check for .code-workspace file
            if (vscode.workspace.workspaceFile && vscode.workspace.workspaceFile.scheme === 'file') {
                const workspaceFilePath = vscode.workspace.workspaceFile.fsPath;
                if (workspaceFilePath.endsWith('.code-workspace') && fs.existsSync(workspaceFilePath)) {
                    this.loadLocationsFromWorkspaceFile(workspaceFilePath);
                }
            }
        } catch (error) {
            console.error('Error loading custom icons:', error);
        }
    }

    /**
     * The configuration model may not have finished loading when the provider was
     * constructed (user tasks.json can arrive late on slow startups and VS Code
     * forks), leaving every map empty. Retry on render while that is the case;
     * becomes a no-op as soon as anything has been loaded.
     */
    private ensureCustomIconsLoaded(): void {
        if (this.taskIconMap.size === 0 &&
            this.taskLocationMap.size === 0 &&
            this.hiddenTaskSet.size === 0) {
            this.loadCustomIcons();
        }
    }

    /** Read metadata in the same scope as its task, including tasks without a view. */
    private processTaskDefinitions(value: unknown, scope: vscode.WorkspaceFolder | vscode.TaskScope): void {
        const source = typeof scope === 'object' ? scope.uri.toString() : scope;
        const views = this.taskViews.get(source) ?? new Map<string, unknown>();
        this.taskViews.set(source, views);
        for (const taskDef of extractTaskDefinitions(value)) {
            const label = taskDef.label ?? taskDef.taskName;
            if (typeof label !== 'string' || !label) {
                continue;
            }

            const mapKey = typeof scope === 'object' ? `${scope.name}:${label}` : label;
            views.set(label, taskDef.view);

            if (taskDef.icon && typeof taskDef.icon === 'object' && typeof taskDef.icon.id === 'string') {
                const icon: CustomIcon = {
                    id: taskDef.icon.id,
                    color: typeof taskDef.icon.color === 'string' ? taskDef.icon.color : undefined
                };
                this.taskIconMap.set(mapKey, icon);
            }

            if (taskDef.hide === true) {
                this.hiddenTaskSet.add(mapKey);
            }
        }
    }

    private async findUserTask(name: string): Promise<{ uri: vscode.Uri; line: number } | undefined> {
        // globalStorageUri can point at the default profile even when a named profile is active.
        let userDir = this.globalStorageUri && vscode.Uri.joinPath(this.globalStorageUri, '..', '..');
        if (userDir?.scheme !== 'file' || vscode.env.remoteName || fs.existsSync(path.join(userDir.fsPath, 'profiles'))) {
            await vscode.commands.executeCommand('workbench.action.openSettingsJson');
            const settings = vscode.window.activeTextEditor?.document.uri;
            if (!settings?.path.endsWith('/settings.json')) {
                return undefined;
            }
            userDir = vscode.Uri.joinPath(settings, '..');
        }

        for (const file of ['tasks.json', 'settings.json']) {
            const uri = vscode.Uri.joinPath(userDir, file);
            try {
                const content = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
                const tree = JSONC.parseTree(content);
                const tasks = tree && JSONC.findNodeAtLocation(tree, ['tasks']);
                const list = tasks?.type === 'object' ? JSONC.findNodeAtLocation(tasks, ['tasks']) : tasks;
                for (const node of list?.children ?? []) {
                    const label = JSONC.findNodeAtLocation(node, ['label']) ?? JSONC.findNodeAtLocation(node, ['taskName']);
                    if (label?.value === name) {
                        return { uri, line: content.slice(0, label.offset).split(/\r?\n/).length - 1 };
                    }
                }
            } catch (error) {
                if (!(error instanceof vscode.FileSystemError && error.code === 'FileNotFound')) {
                    throw error;
                }
            }
        }
        return undefined;
    }

    private loadLocationsFromWorkspaceFile(filePath: string): void {
        try {
            const content = fs.readFileSync(filePath, 'utf8');
            const tree = JSONC.parseTree(content);
            if (!tree) { return; }

            // 1. Standard "tasks" property at root
            const tasksNode = JSONC.findNodeAtLocation(tree, ['tasks']);
            if (tasksNode) {
                // Check if it's the tasks object (version 2.0.0) or array (legacy)
                const tasksArray = JSONC.findNodeAtLocation(tasksNode, ['tasks']);
                if (tasksArray) {
                    this.processTasksNode(tasksArray, content, filePath, undefined);
                } else if (tasksNode.type === 'array') {
                    // Legacy support where "tasks" is directly an array
                    this.processTasksNode(tasksNode, content, filePath, undefined);
                }
            }

            // 2. "settings" -> "tasks" property (User specified case)
            const settingsTasksNode = JSONC.findNodeAtLocation(tree, ['settings', 'tasks']);
            if (settingsTasksNode) {
                // The structure inside settings.tasks might be { "tasks": [...] } or just the array/object directly?
                // Based on user example: "settings": { "tasks": { "version": "2.0.0", "tasks": [...] } }
                // So we need to look for "tasks" inside "settings.tasks"
                const innerTasksNode = JSONC.findNodeAtLocation(settingsTasksNode, ['tasks']);
                if (innerTasksNode) {
                    this.processTasksNode(innerTasksNode, content, filePath, undefined);
                }
            }

        } catch (error) {
            console.error(`Error loading task locations from workspace file ${filePath}:`, error);
        }
    }

    private processTasksNode(tasksArrayNode: JSONC.Node, content: string, filePath: string, workspaceName: string | undefined) {
        if (!tasksArrayNode.children) { return; }

        tasksArrayNode.children.forEach(taskNode => {
            const taskDef = JSONC.getNodeValue(taskNode);
            if (!taskDef) { return; }

            const label = taskDef.label ?? taskDef.taskName;
            if (!label) { return; }

            // Handle Location Mapping
            const labelNode = JSONC.findNodeAtLocation(taskNode, ['label']) ||
                JSONC.findNodeAtLocation(taskNode, ['taskName']);
            const offset = labelNode ? labelNode.offset : taskNode.offset;
            const line = content.slice(0, offset).split(/\r?\n/).length - 1;

            const mapKey = workspaceName ? `${workspaceName}:${label}` : label;
            this.taskLocationMap.set(mapKey, { uri: vscode.Uri.file(filePath), line });
        });
    }

    private loadLocationsFromTasksFile(filePath: string, workspaceName: string): void {
        try {
            const content = fs.readFileSync(filePath, 'utf8');
            const tree = JSONC.parseTree(content);
            const tasksArrayNode = tree ? JSONC.findNodeAtLocation(tree, ['tasks']) : undefined;

            if (tasksArrayNode) {
                this.processTasksNode(tasksArrayNode, content, filePath, workspaceName);
            }
        } catch (error) {
            console.error(`Error loading task locations from ${filePath}:`, error);
        }
    }

    private async fetchAvailableTasks(): Promise<vscode.Task[]> {
        try {
            const [tasks, additional] = await Promise.all([
                vscode.tasks.fetchTasks(),
                this.additionalTasks.load().catch(error => {
                    console.error('Failed to load additional tasks:', error);
                    return [];
                })
            ]);
            return tasks.filter(task =>
                task.source === 'Workspace' ||
                task.source === 'User' ||
                (task as any)._source?.kind === 2
            ).concat(additional);
        } catch (error) {
            console.error('Failed to fetch tasks:', error);
            return [];
        }
    }

    private async getAllAvailableTasks(): Promise<vscode.Task[]> {
        // Share in-flight reads. A watcher can invalidate them before the scan completes.
        if (!this.taskCache || Date.now() - this.taskCache.timestamp >= CACHE_TIMEOUT) {
            this.taskCache = { tasks: this.fetchAvailableTasks(), timestamp: Date.now() };
        }
        const current = this.taskCache;
        const tasks = await current.tasks;
        return current === this.taskCache ? tasks : this.getAllAvailableTasks();
    }

    private isSelected(task: vscode.Task): boolean {
        return this.selectedTasks.includes(this.getTaskKey(task)) ||
            (task.definition.type !== 'fast-tasks' && this.selectedTasks.includes(task.name));
    }

    async selectTasks(): Promise<void> {
        const ignoreHide = this.isIgnoreHideEnabled();
        const allTasksRaw = await this.getAllAvailableTasks();
        const allTasks = ignoreHide ? allTasksRaw : allTasksRaw.filter(t => !this.isTaskHidden(t));
        const hasMultipleWorkspaces = (vscode.workspace.workspaceFolders?.length || 0) > 1;
        const taskItems = allTasks.map(task => {
            let workspaceName = '';
            if (task.scope && typeof task.scope === 'object' && 'name' in task.scope) {
                workspaceName = (task.scope as vscode.WorkspaceFolder).name;
            }

            const taskKey = this.getTaskKey(task);
            const additional = this.additionalTasks.getInfo(task);

            return {
                label: task.name,
                description: additional ? vscode.workspace.asRelativePath(additional.uri, hasMultipleWorkspaces)
                    : hasMultipleWorkspaces && workspaceName ? workspaceName : undefined,
                picked: this.isSelected(task),
                taskKey
            } as vscode.QuickPickItem & { picked: boolean; taskKey: string };
        });

        const selected = await vscode.window.showQuickPick(taskItems, {
            canPickMany: true,
            title: 'Select Tasks to Display'
        });

        if (selected) {
            // Prefer unique keys; fall back to name for backward compatibility
            this.selectedTasks = selected.map(item => (item as any).taskKey ?? (item.description ? `${item.description}:${item.label}` : item.label));
            await this.workspaceState.update('selectedTasks', this.selectedTasks);
            this.refresh();
        }
    }

    refresh(clearStatuses = false, reloadIcons = false, invalidateCache = false): void {
        if (clearStatuses) {
            this.taskStatusMap.clear();
        }
        if (invalidateCache) {
            this.taskCache = null; // Invalidate the task cache
        }
        if (reloadIcons) {
            this.loadCustomIcons(); // Reload custom icons only when requested
        }
        this._onDidChangeTreeData.fire();
    }

    getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
        return element;
    }

    async getChildren(element?: vscode.TreeItem): Promise<vscode.TreeItem[]> {
        const folders = vscode.workspace.workspaceFolders;
        if (!folders) {
            return [];
        }

        if (element && !(element instanceof WorkspaceItem)) {
            return this.viewChildren.get(element) ?? [];
        }
        if (!element) {
            this.ensureCustomIconsLoaded();
        }

        const tasks = await this.getConfiguredTasks();
        if (folders.length <= 1 || this.isFlatListEnabled()) {
            return this.createTaskTree(tasks);
        }

        const inFolder = (task: vscode.Task, folder: vscode.WorkspaceFolder): boolean =>
            typeof task.scope === 'object' && task.scope.uri.toString() === folder.uri.toString();
        if (element instanceof WorkspaceItem) {
            return this.createTaskTree(tasks.filter(task => inFolder(task, element.folder)));
        }

        return [
            ...this.createTaskTree(tasks.filter(task => typeof task.scope !== 'object')),
            ...folders.filter(folder => tasks.some(task => inFolder(task, folder)))
                .map(folder => new WorkspaceItem(folder))
        ];
    }

    private createTaskTree(tasks: vscode.Task[]): vscode.TreeItem[] {
        return buildTaskView(tasks.map(task => {
            const item = this.createTaskItem(task);
            const label = task.name;
            const extra = this.additionalTasks.getInfo(task);
            if (extra) {
                return { item, label, source: extra.uri.toString(), view: extra.definition.view };
            }
            const source = this.getTaskSource(task);
            return { item, label, source, view: this.taskViews.get(source)?.get(label) };
        }), this.viewChildren);
    }

    private getTaskSource(task: vscode.Task): string | vscode.TaskScope {
        if (typeof task.scope === 'object') {
            return task.scope.uri.toString();
        }
        // Some VS Code versions report User tasks with Workspace scope.
        if (task.scope === vscode.TaskScope.Global || task.source === 'User' ||
            (!this.taskViews.get(vscode.TaskScope.Workspace)?.has(task.name) &&
                this.taskViews.get(vscode.TaskScope.Global)?.has(task.name))) {
            return vscode.TaskScope.Global;
        }
        return vscode.TaskScope.Workspace;
    }

    private isFlatListEnabled(): boolean {
        try {
            const config = vscode.workspace.getConfiguration('fast-tasks');
            return config.get<boolean>('flatList', false);
        } catch {
            return false;
        }
    }

    private isIgnoreHideEnabled(): boolean {
        try {
            const config = vscode.workspace.getConfiguration('fast-tasks');
            return config.get<boolean>('ignoreHide', false);
        } catch {
            return false;
        }
    }

    private async getConfiguredTasks(): Promise<vscode.Task[]> {
        const ignoreHide = this.isIgnoreHideEnabled();
        const tasksRaw = await this.getAllAvailableTasks();

        // Apply hide filtering unless ignored
        const tasks = ignoreHide ? tasksRaw : tasksRaw.filter(task => !this.isTaskHidden(task));

        return tasks.filter(task => {
            if (this.selectedTasks.length === 0) {
                return true;
            }
            return this.isSelected(task);
        });
    }

    private isTaskHidden(task: vscode.Task): boolean {
        return this.additionalTasks.getInfo(task)?.definition.hide ?? this.hiddenTaskSet.has(this.getTaskKey(task));
    }

    private createTaskItem(task: vscode.Task): TaskItem {
        const key = this.getTaskKey(task);
        const taskStatus = this.taskStatusMap.get(key);
        const workspaceName = typeof task.scope === 'object' ? task.scope.name : '';
        const additional = this.additionalTasks.getInfo(task);
        const customIcon = additional?.definition.icon ?? this.taskIconMap.get(key);

        // Display label with workspace prefix only in flat list mode
        const hasMultipleWorkspaces = (vscode.workspace.workspaceFolders?.length || 0) > 1;
        const displayLabel = this.isFlatListEnabled() && hasMultipleWorkspaces && workspaceName
            ? `${workspaceName} / ${task.name}`
            : task.name;

        const taskItem = new TaskItem(
            displayLabel,
            additional?.definition.type ?? task.definition.type,
            vscode.TreeItemCollapsibleState.None,
            {
                command: 'fast-tasks.runTask',
                title: '',
                arguments: [task]
            },
            task,
            customIcon
        );

        if (taskStatus?.isActive) {
            taskItem.description = 'Running...';
            taskItem.iconPath = new vscode.ThemeIcon('sync~spin');
            taskItem.contextValue = 'runningTask';
        } else if (taskStatus?.status) {
            taskItem.description = taskStatus.status;
        }

        if (additional) {
            const source = vscode.workspace.asRelativePath(additional.uri, false);
            taskItem.description = taskItem.description ? `${taskItem.description} · ${source}` : source;
        }

        if (taskStatus?.isActive || this.isSelected(task)) {
            const uriKey = encodeURIComponent(key);
            taskItem.resourceUri = vscode.Uri.parse(`task://${uriKey}`);
        }

        return taskItem;
    }

    async stopTask(item: TaskItem): Promise<void> {
        const key = item.task ? this.getTaskKey(item.task) : item.label;
        const active = this.taskStatusMap.get(key);
        if (active?.execution) {
            try {
                await this.requestStop(active);
            } catch (error) {
                console.error('Failed to terminate task execution:', error);
                void vscode.window.showErrorMessage('Failed to stop task');
            }
        }
    }

    private async requestStop(active: TaskStatus): Promise<void> {
        const execution = active.execution;
        if (!execution) {
            return;
        }

        // Even a process interrupted by Ctrl+C can report exit code 0.
        active.stopRequested = true;
        try {
            // Some VS Code versions expose terminal at runtime only.
            const term = (execution as vscode.TaskExecution & { terminal?: vscode.Terminal }).terminal;
            if (term) {
                term.sendText('\x03', false); // Ctrl+C without adding a newline
                return;
            }
        } catch (err) {
            console.error('Soft stop failed, falling back to terminate():', err);
        }

        // Fallback if no terminal is available or soft stop failed
        try {
            await execution.terminate();
        } catch (err) {
            active.stopRequested = false;
            throw err;
        }
    }

    // Execute a task; if already running, first attempt a soft stop (Ctrl+C) to keep the terminal open
    async runTask(task: vscode.Task): Promise<void> {
        try {
            const key = this.getTaskKey(task);
            const status = this.taskStatusMap.get(key);

            if (status?.execution) {
                await this.requestStop(status);
                // Wait briefly for the process to end to avoid VS Code's restart-kill prompt
                await new Promise<void>((resolve) => {
                    if (this.taskStatusMap.get(key) !== status) {
                        resolve();
                        return;
                    }
                    const timeout = setTimeout(() => {
                        endDisposable.dispose();
                        resolve();
                    }, 2000);

                    const endDisposable = vscode.tasks.onDidEndTaskProcess(e => {
                        if (e.execution === status.execution) {
                            clearTimeout(timeout);
                            endDisposable.dispose();
                            resolve();
                        }
                    });
                });
            }

            await vscode.tasks.executeTask(task);
        } catch (error) {
            console.error('Failed to execute task:', error);
            void vscode.window.showErrorMessage('Failed to execute task');
        }
    }

    async editTask(item: TaskItem): Promise<void> {
        try {
            const task = item.task;
            const extra = task && this.additionalTasks.getInfo(task);
            const userTask = task && !extra && this.getTaskSource(task) === vscode.TaskScope.Global;
            const location = extra ?? (userTask ? await this.findUserTask(task.name)
                : this.taskLocationMap.get(task ? this.getTaskKey(task) : item.label));
            if (!location) {
                if (userTask) {
                    await vscode.commands.executeCommand('workbench.action.tasks.openUserTasks');
                    return;
                }
                void vscode.window.showWarningMessage('Task definition not found');
                return;
            }
            const doc = await vscode.workspace.openTextDocument(location.uri);
            const editor = await vscode.window.showTextDocument(doc);
            const position = new vscode.Position(location.line, 0);
            editor.selection = new vscode.Selection(position, position);
            editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
        } catch (error) {
            console.error('Failed to edit task:', error);
            void vscode.window.showErrorMessage('Failed to open task definition');
        }
    }

    private getTaskKey(task: vscode.Task): string {
        if (task.definition.type === 'fast-tasks' && typeof task.definition.id === 'string') {
            return task.definition.id;
        }
        let workspaceName = '';
        if (task.scope && typeof task.scope === 'object' && 'name' in task.scope) {
            workspaceName = (task.scope as vscode.WorkspaceFolder).name;
        }
        return workspaceName ? `${workspaceName}:${task.name}` : task.name;
    }
}

export class TaskItem extends vscode.TreeItem {
    // Map for faster icon lookup
    private static readonly iconMap = new Map(
        Object.entries(TASK_ICONS).map(([key, value]) => [key, value])
    );

    // Map for faster color lookup
    private static readonly colorMap = new Map(
        Object.entries(TASK_COLORS).map(([key, value]) => [key, value])
    );

    constructor(
        public readonly label: string,
        public readonly taskType: string,
        public readonly collapsibleState: vscode.TreeItemCollapsibleState,
        public readonly command?: vscode.Command,
        public readonly task?: vscode.Task,
        private readonly customIcon?: CustomIcon
    ) {
        super(label, collapsibleState);

        this.label = label;
        this.tooltip = this.createTooltip();
        this.contextValue = 'task';

        // First try to use the directly passed custom icon (from tasks.json file)
        if (this.customIcon?.id) {
            const iconName = this.customIcon.id;
            const iconColorTheme = this.customIcon.color
                ? new vscode.ThemeColor(this.customIcon.color)
                : undefined;

            this.iconPath = new vscode.ThemeIcon(iconName, iconColorTheme);
            return;
        }

        // Fallback to task definition icon if available
        const taskDef = this.task?.definition as any || {};
        const rawIconDef = taskDef.icon;

        let customIconId: string | undefined = undefined;
        let customIconColor: string | undefined = undefined;

        if (typeof rawIconDef === 'object' && rawIconDef !== null) {
            customIconId = typeof rawIconDef.id === 'string' && rawIconDef.id.length > 0
                ? rawIconDef.id
                : undefined;

            customIconColor = typeof rawIconDef.color === 'string' && rawIconDef.color.length > 0
                ? rawIconDef.color
                : undefined;
        }

        let iconName: string;
        let iconColorTheme: vscode.ThemeColor | undefined;

        if (customIconId) {
            iconName = customIconId;
            if (customIconColor) {
                iconColorTheme = new vscode.ThemeColor(customIconColor);
            }
        } else {
            iconName = this.getIconNameFromLabel(label.toLowerCase());
            const autoColorId = this.getColorFromTaskType(taskType.toLowerCase());
            iconColorTheme = new vscode.ThemeColor(autoColorId);
        }

        this.iconPath = new vscode.ThemeIcon(iconName, iconColorTheme);
    }

    private createTooltip(): vscode.MarkdownString {
        try {
            const tooltip = new vscode.MarkdownString('', true);
            tooltip.isTrusted = true;
            tooltip.supportHtml = true;

            tooltip.appendMarkdown(`**Task:** ${this.label}\n\n`);
            tooltip.appendMarkdown(`**Type:** ${this.taskType}\n\n`);

            if (this.task?.detail) {
                tooltip.appendMarkdown(`**Detail:** ${this.task.detail}\n\n`);
            }

            if (this.task?.execution) {
                if ('commandLine' in this.task.execution) {
                    tooltip.appendMarkdown(`**Command:**\n\`\`\`shell\n${this.task.execution.commandLine}\n\`\`\`\n`);
                } else if ('args' in this.task.execution) {
                    tooltip.appendMarkdown(`**Arguments:** ${this.task.execution.args?.join(' ') || ''}\n\n`);
                }
            }

            return tooltip;
        } catch (error) {
            console.error('Failed to create tooltip:', error);
            return new vscode.MarkdownString(`Task: ${this.label}`);
        }
    }

    private getIconNameFromLabel(label: string): string {
        // Use Map for O(1) lookup instead of multiple if statements
        for (const [key, value] of TaskItem.iconMap) {
            if (label.includes(key)) {
                return value;
            }
        }
        return TASK_ICONS.default;
    }

    private getColorFromTaskType(taskType: string): string {
        // Use Map for O(1) lookup instead of multiple if statements
        for (const [key, value] of TaskItem.colorMap) {
            if (taskType.includes(key)) {
                return value;
            }
        }
        return TASK_COLORS.default;
    }
}

export class WorkspaceItem extends vscode.TreeItem {
    constructor(public readonly folder: vscode.WorkspaceFolder) {
        super(folder.name, vscode.TreeItemCollapsibleState.Expanded);
        this.contextValue = 'workspace';
    }
}

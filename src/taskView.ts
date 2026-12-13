import * as vscode from 'vscode';

interface ViewEntry {
    item: vscode.TreeItem;
    source: string | vscode.TaskScope;
    label: string;
    view?: unknown;
}

function readView(value: unknown): { identifier?: string; parentId?: string; parentLabel?: string } {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return {};
    }

    const text = (field: unknown): string | undefined =>
        typeof field === 'string' && field.trim() ? field : undefined;
    const raw = value as Record<string, unknown>;
    const identifier = text(raw.identifier);
    const parentId = text(raw.parentId);
    const parentLabel = text(raw.parentLabel);
    return parentId && parentLabel ? { identifier } : { identifier, parentId, parentLabel };
}

/** Build a tree from visible tasks. A task's local name is independent of its display label and selection key. */
export function buildTaskView(
    entries: ViewEntry[],
    children: WeakMap<vscode.TreeItem, vscode.TreeItem[]>
): vscode.TreeItem[] {
    if (!entries.some(entry => entry.view)) {
        return entries.map(entry => entry.item);
    }

    const roots: vscode.TreeItem[] = [];
    const names = new Map<string, vscode.TreeItem | null>();
    const groups = new Map<string, vscode.TreeItem>();
    const parents = new Map<vscode.TreeItem, vscode.TreeItem>();
    const key = (entry: ViewEntry, name: string): string => JSON.stringify([entry.source, name]);

    // Register all names first so forward references work. A collision makes that name ambiguous.
    const tasks = entries.map(entry => {
        const view = readView(entry.view);
        for (const name of [entry.label, view.identifier]) {
            if (!name) {
                continue;
            }
            const id = key(entry, name);
            const existing = names.get(id);
            names.set(id, existing === undefined || existing === entry.item ? entry.item : null);
        }
        return { ...entry, ...view };
    });

    for (const task of tasks) {
        if (task.parentId) {
            const parent = names.get(key(task, task.parentId));
            if (parent) {
                parents.set(task.item, parent);
            }
        }
    }

    // Drop every edge in each cycle. Children pointing into the cycle remain reachable.
    const checked = new Set<vscode.TreeItem>();
    for (const item of parents.keys()) {
        const path = new Set<vscode.TreeItem>();
        let current: vscode.TreeItem | undefined = item;
        while (current && !checked.has(current)) {
            path.add(current);
            checked.add(current);
            current = parents.get(current);
        }
        while (current && path.has(current)) {
            const next = parents.get(current);
            parents.delete(current);
            current = next;
        }
    }

    for (const task of tasks) {
        let parent = parents.get(task.item);
        if (task.parentLabel) {
            const id = key(task, task.parentLabel);
            parent = groups.get(id);
            if (!parent) {
                parent = new vscode.TreeItem(task.parentLabel, vscode.TreeItemCollapsibleState.Expanded);
                parent.contextValue = 'taskViewGroup';
                parent.iconPath = new vscode.ThemeIcon('folder');
                groups.set(id, parent);
                roots.push(parent);
            }
        }
        if (!parent) {
            roots.push(task.item);
        } else {
            const siblings = children.get(parent);
            if (siblings) {
                siblings.push(task.item);
            } else {
                children.set(parent, [task.item]);
                if (parent.collapsibleState === vscode.TreeItemCollapsibleState.None) {
                    parent.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
                }
            }
        }
    }
    return roots;
}

import type { Issue } from '../errors.js';
import { newProjectId, isValidName } from '../ids.js';
import { isPlainObject } from '../json.js';

export const PROJECT_FORMAT_VERSION = 1;

export interface ProjectConfig {
  /** Take a snapshot automatically whenever the clock reaches a multiple of this. 0 disables. */
  snapshotEvery: number;
}

/** The portable project definition (project.json). History lives beside it, not inside it. */
export interface Project<Def = unknown> {
  formatVersion: number;
  id: string;
  name: string;
  /** Execution model id, e.g. "ecs". */
  model: string;
  /** Definitions revision; incremented on every definitions change. Absent means 1. */
  revision?: number;
  definitions: Def;
  config: ProjectConfig;
}

export function revisionOf(p: Pick<Project, 'revision'>): number {
  return p.revision ?? 1;
}

export const DEFAULT_CONFIG: ProjectConfig = { snapshotEvery: 10 };

export function createProject<Def>(name: string, model: string, definitions: Def, config: Partial<ProjectConfig> = {}): Project<Def> {
  return {
    formatVersion: PROJECT_FORMAT_VERSION,
    id: newProjectId(),
    name,
    model,
    revision: 1,
    definitions,
    config: { ...DEFAULT_CONFIG, ...config },
  };
}

/** Structural checks shared by all models. Model-specific checks run separately. */
export function validateProjectShape(p: unknown): Issue[] {
  if (!isPlainObject(p)) return [{ path: '', message: 'project must be a JSON object' }];
  const issues: Issue[] = [];
  if (p.formatVersion !== PROJECT_FORMAT_VERSION) {
    issues.push({
      path: 'formatVersion',
      message: `unsupported format version ${String(p.formatVersion)} (this build reads ${PROJECT_FORMAT_VERSION}; migrations are not implemented yet)`,
    });
  }
  if (typeof p.id !== 'string' || p.id.length === 0) issues.push({ path: 'id', message: 'missing project id' });
  if (typeof p.name !== 'string' || p.name.trim().length === 0) issues.push({ path: 'name', message: 'project name must be a non-empty string' });
  if (typeof p.model !== 'string' || !isValidName(p.model)) issues.push({ path: 'model', message: 'missing or invalid execution model id' });
  if (p.revision !== undefined && (!Number.isSafeInteger(p.revision) || (p.revision as number) < 1)) {
    issues.push({ path: 'revision', message: 'must be a positive integer' });
  }
  if (!isPlainObject(p.definitions)) issues.push({ path: 'definitions', message: 'definitions must be an object' });
  if (!isPlainObject(p.config)) issues.push({ path: 'config', message: 'config must be an object' });
  else if (!Number.isSafeInteger(p.config.snapshotEvery) || (p.config.snapshotEvery as number) < 0) {
    issues.push({ path: 'config.snapshotEvery', message: 'must be a non-negative integer' });
  }
  return issues;
}

/** A single actionable problem found while validating definitions, state or input. */
export interface Issue {
  /** Dotted location of the problem, e.g. `components.Position.fields.x`. */
  path: string;
  message: string;
}

/** Base class so callers can distinguish platform errors from programming errors. */
export class SdeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** Definitions, project files or input values failed validation. Nothing was changed. */
export class ValidationError extends SdeError {
  constructor(public readonly issues: Issue[], summary = 'Validation failed') {
    super(`${summary}:\n${issues.map((i) => `  - ${i.path || '<root>'}: ${i.message}`).join('\n')}`);
  }
}

/** A system/handler failed while executing. The step was rolled back; no events were committed. */
export class ExecutionError extends SdeError {
  constructor(message: string, public readonly context: Record<string, unknown> = {}) {
    super(message);
  }
}

/** Persisted history is unreadable or inconsistent. Never silently skipped. */
export class CorruptHistoryError extends SdeError {
  constructor(message: string, public readonly location?: string) {
    super(location ? `${message} (${location})` : message);
  }
}

/** A requested history position, branch or entity does not exist. */
export class NotFoundError extends SdeError {}

/** An append raced with another writer or targeted the wrong sequence. */
export class ConflictError extends SdeError {}

export function assertNoIssues(issues: Issue[], summary?: string): void {
  if (issues.length > 0) throw new ValidationError(issues, summary);
}

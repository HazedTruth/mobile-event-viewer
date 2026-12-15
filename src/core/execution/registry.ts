import { NotFoundError } from '../errors.js';
import type { ExecutionModel } from './model.js';

/** Maps the `model` id stored in a project to its implementation. New paradigms register here. */
export class ModelRegistry {
  private models = new Map<string, ExecutionModel<any, any, any>>();
  register(model: ExecutionModel<any, any, any>): this {
    this.models.set(model.id, model);
    return this;
  }
  get(id: string): ExecutionModel<any, any, any> {
    const m = this.models.get(id);
    if (!m) throw new NotFoundError(`Unknown execution model "${id}" (available: ${[...this.models.keys()].join(', ') || 'none'})`);
    return m;
  }
  ids(): string[] {
    return [...this.models.keys()];
  }
}

import { ModelRegistry } from '../core/execution/registry.js';
import { ecsModel } from './ecs/model.js';

/** All execution models shipped with this build. Add new paradigms (state machines, ...) here. */
export function defaultRegistry(): ModelRegistry {
  return new ModelRegistry().register(ecsModel);
}

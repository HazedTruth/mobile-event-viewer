import { Engine } from '../../src/core/execution/engine.js';
import { createProject } from '../../src/core/project/project.js';
import { movementDefinitions, type EcsEngine } from '../../src/app/demo.js';
import { defaultRegistry } from '../../src/models/index.js';
import type { EcsDefinitions } from '../../src/models/ecs/types.js';
import { memoryStores } from '../../src/persistence/memory/index.js';
import type { ProjectStores } from '../../src/persistence/types.js';

export { movementDefinitions, runTicks } from '../../src/app/demo.js';

export async function newEngine(
  opts: { stores?: ProjectStores; defs?: EcsDefinitions; snapshotEvery?: number } = {},
): Promise<EcsEngine> {
  const project = createProject('test', 'ecs', structuredClone(opts.defs ?? movementDefinitions), { snapshotEvery: opts.snapshotEvery ?? 10 });
  return (await Engine.create(project, defaultRegistry(), opts.stores ?? memoryStores())) as EcsEngine;
}

/** Engine with one Player entity e1 at (0,0) moving (1,2) per tick. */
export async function playerEngine(opts: Parameters<typeof newEngine>[0] = {}): Promise<EcsEngine> {
  const e = await newEngine(opts);
  await e.dispatch('main', { kind: 'createEntity', components: { Position: { x: 0, y: 0 }, Velocity: { dx: 1, dy: 2 } } });
  return e;
}

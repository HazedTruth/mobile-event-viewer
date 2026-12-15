import { ValidationError } from '../errors.js';
import { isValidName, NAME_RULE } from '../ids.js';
export { checksum, deepClone } from '../json.js';

export function isValidNameOrThrow(name: string, what: string): void {
  if (!isValidName(name)) throw new ValidationError([{ path: what, message: `"${name}" ${NAME_RULE}` }], `Invalid ${what} name`);
}

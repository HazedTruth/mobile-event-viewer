import { randomUUID } from 'node:crypto';

/** Project ids are random once, at creation; everything inside a project is derived deterministically. */
export function newProjectId(): string {
  return randomUUID();
}

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

/** Names used as identifiers (components, fields, systems, branches). Safe for file names. */
export function isValidName(name: string): boolean {
  return NAME_RE.test(name);
}

export const NAME_RULE = 'must start with a letter or _, contain only letters, digits, _ or -, max 64 chars';

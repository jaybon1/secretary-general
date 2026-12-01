/**
 * The release's file list: `release-files.json` at the top of a general release, written by the release builder
 * (scripts/release-build/release-build.mjs build) with every file it ships and a hash of its content. The original has none.
 *
 * Who reads it:
 * - test/ps1-syntax.test.ts: a listed file is the secretary's own (its BOM or parse problem fails), any other is the
 *   user's (a warning). Without the list it falls back to features.json.
 * - scripts/update.mjs (release only): a file whose hash still matches the user's list was not changed by the user,
 *   even where the git tag of that version differs (it keeps its own copy of fileHash; a test compares them).
 * - the install check (setup/check-items.ts, item 'release-files'): listed files that are gone (a feature skill moved by
 *   turning its feature on or off is not gone).
 * - node bin/release-build.mjs check: the list matches the folder.
 *
 * The hash is SHA-256 of the content as an update compares it: a UTF-8 text without its BOM and with LF line ends
 * (editors and zip tools change those without changing the file); a binary file (one with a NUL byte) as it is.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonFile } from '../core/json-file.ts';
import { featureSkillPath, featureSkills } from './feature-skills.ts';

export const RELEASE_FILES = 'release-files.json';

export interface ReleaseFiles {
  about?: string;
  /** The release version (VERSION), e.g. v0.11.0 (scripts/update.mjs parseVersion). */
  version: string;
  /** The original's commit it was built from. */
  original?: string;
  /** Relative path (forward slashes) → fileHash of its content. */
  files: Record<string, string>;
}

export function fileHash(bytes: Buffer): string {
  const content = bytes.includes(0) ? bytes : Buffer.from(bytes.toString('utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n'), 'utf8');
  return crypto.createHash('sha256').update(content).digest('hex');
}

/** root's list; null when there is none (the original) or it does not read. */
export function readReleaseFiles(root: string): ReleaseFiles | null {
  const list = readJsonFile<ReleaseFiles>(path.join(root, RELEASE_FILES));
  return list && typeof list.files === 'object' && list.files ? list : null;
}

/**
 * Listed files not in root (the install check: a half-unpacked zip, a file removed by mistake). An optional feature's
 * skill file counts as there in either place (.agents/skills or .agents/skills-off, setup/feature-skills.ts): the list
 * gives the place the release shipped it in, and turning the feature on or off moves the folder (skill-links), as the
 * update lines them up too (scripts/update.mjs).
 */
export function missingReleaseFiles(root: string, list: ReleaseFiles): string[] {
  const skills = featureSkills(root);
  const has = (rel: string) => fs.existsSync(path.join(root, ...rel.split('/')));
  return Object.keys(list.files).filter((p) => {
    if (has(p)) return false;
    const at = featureSkillPath(p, skills);
    return !at || !(has(at.target) || has(at.other));
  });
}

/** Listed files whose content differs from the list's hash: the ones the user changed. */
export function changedReleaseFiles(root: string, list: ReleaseFiles): string[] {
  return Object.entries(list.files).filter(([p, hash]) => {
    const f = path.join(root, ...p.split('/'));
    return fs.existsSync(f) && fileHash(fs.readFileSync(f)) !== hash;
  }).map(([p]) => p);
}

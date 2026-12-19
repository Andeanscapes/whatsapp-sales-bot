import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { migrate } from '../db/migrate.js';
import { createRepositories, type Repositories } from '../db/repositories/index.js';
import { loadSkills, getSkills } from '../services/skill-loader.js';
import { selectFollowupImages, selectThemedImage } from '../services/contextual-media.js';
import { getActiveExperience, getGalleryImages, scopeGalleryToPlan } from '../services/product-registry.js';
import { followupGalleryMediaId } from '../services/media-service.js';
import { env } from '../config/env.js';

const PHONE = '573004447799';
let db: Database.Database;
let repos: Repositories;

beforeEach(() => {
  db = new Database(':memory:');
  migrate(db);
  repos = createRepositories(db);
  loadSkills();
  vi.spyOn(env, 'SEND_IMAGES_ENABLED', 'get').mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

describe('selectFollowupImages', () => {
  const experienceId = () => getActiveExperience(getSkills())!.id;

  it('returns one distinct photo per slot, in slot order, from the given site only', () => {
    const images = selectFollowupImages(getSkills(), repos, PHONE, ['mine', 'hotel', 'hotel', 'mine'], experienceId(), 'chivor');
    const available = (type: string) => getGalleryImages(getSkills(), experienceId())
      .filter(image => image.siteId === 'chivor' && image.type === type).length;
    const expected = ['mine', 'hotel', 'hotel', 'mine'].filter((type, index, all) =>
      all.slice(0, index + 1).filter(t => t === type).length <= available(type));
    expect(images.map(image => image.type)).toEqual(expected);
    expect(new Set(images.map(image => image.url)).size).toBe(images.length);
    expect(images.every(image => image.siteId === 'chivor')).toBe(true);
  });

  it('prefers photos the customer has not seen', () => {
    const pool = getGalleryImages(getSkills(), experienceId()).filter(image => image.siteId === 'chivor' && image.type === 'mine');
    if (pool.length < 2) return;
    for (const image of pool.slice(1)) repos.mediaSend.recordSend(PHONE, followupGalleryMediaId(image));
    const [picked] = selectFollowupImages(getSkills(), repos, PHONE, ['mine'], experienceId(), 'chivor');
    expect(picked.url).toBe(pool[0].url);
  });

  it('gives the consent ask a photo the persuasion did not just send', () => {
    const sent = selectFollowupImages(getSkills(), repos, PHONE, ['mine'], experienceId(), 'chivor');
    for (const image of sent) repos.mediaSend.recordSend(PHONE, followupGalleryMediaId(image));
    const ask = selectThemedImage(getSkills(), repos, PHONE, 'mine', experienceId(), 'chivor');
    expect(ask).not.toBeNull();
    expect(sent.map(image => image.url)).not.toContain(ask!.url);
  });

  it('never picks a photo without a destination on a multi-site experience', () => {
    expect(selectFollowupImages(getSkills(), repos, PHONE, ['mine'], experienceId(), undefined)).toEqual([]);
  });

  it('keeps plan-only photos away from other plans', () => {
    const skills = scopeGalleryToPlan(getSkills(), 'core_2d1n_coscuez');
    const images = selectFollowupImages(skills, repos, PHONE, ['furaytena'], experienceId(), 'coscuez');
    expect(images).toEqual([]);
    const prime = selectFollowupImages(scopeGalleryToPlan(getSkills(), 'prime_2d1n_coscuez'), repos, PHONE, ['furaytena'], experienceId(), 'coscuez');
    expect(prime.map(image => image.type)).toEqual(['furaytena']);
  });
});

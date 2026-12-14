import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createExternalPublicationGuard,
  recordExternalPublication,
  validateExternalPublicationBody,
} from '../external-publication.js';
import { draftContentHash } from '../../common/draft-revision.js';

const draft = {
  id: 148,
  status: 'scheduled',
  needs_review: false,
  slides: [{ no: 1, layout: 'editorial-cover', teks: '', data: { title: 'Fixture' } }],
  caption: 'Caption fixture\n\n#GapuraMedia',
  hashtags: ['#GapuraMedia'],
  content_format: 'carousel',
};
const revision = draftContentHash(draft);
const instagramPermalink = 'https://www.instagram.com/p/Dg7sOm7jm2s/';
const facebookPermalink = 'https://facebook.com/100088698976211/posts/pfbidFixture/';
const now = new Date('2026-12-14T14:45:00.000Z');

function guardRequest(guard, headers = {}) {
  const req = { get: (name) => headers[name] || '' };
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  let proceeded = false;
  guard(req, res, () => { proceeded = true; });
  return { proceeded, req, res };
}

function makePool({ draftOverride = {}, targets } = {}) {
  const state = {
    draft: { ...draft, ...draftOverride },
    targets: targets || [
      { id: 281, platform: 'instagram', account_id: 'ig-account', status: 'failed', remote_id: null, container_id: null, permalink: null, error_message: 'HTTP 500', attempts: 3, published_at: null, schedule_id: 119 },
      { id: 282, platform: 'facebook', account_id: 'fb-account', status: 'failed', remote_id: null, container_id: null, permalink: null, error_message: 'HTTP 401', attempts: 1, published_at: null, schedule_id: 119 },
    ],
    schedules: [{ id: 119, status: 'pending', published_at: null, error_message: null }],
    audits: [],
    queries: [],
  };
  const pool = {
    state,
    async connect() {
      return {
        release() {},
        async query(sql, params = []) {
          const q = sql.replace(/\s+/gu, ' ').trim();
          state.queries.push(q);
          if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK') return { rows: [], rowCount: 0 };
          if (q.startsWith('SELECT * FROM drafts')) return { rows: [{ ...state.draft }], rowCount: 1 };
          if (q.startsWith('SELECT id, platform, account_id, status')) {
            return { rows: state.targets.map((target) => ({ ...target })), rowCount: state.targets.length };
          }
          if (q.startsWith('UPDATE publication_targets')) {
            const target = state.targets.find((entry) => entry.id === params[0]);
            Object.assign(target, {
              status: 'published',
              permalink: params[1],
              error_message: null,
              published_at: params[2],
            });
            return { rows: [{ ...target }], rowCount: 1 };
          }
          if (q.startsWith("UPDATE drafts SET status = 'published'")) {
            state.draft.status = 'published';
            state.draft.needs_review = false;
            return { rows: [], rowCount: 1 };
          }
          if (q.startsWith('UPDATE scheduled_posts')) {
            for (const schedule of state.schedules) {
              if (schedule.status === 'pending') {
                schedule.status = 'success';
                schedule.published_at ||= params[1];
                schedule.error_message = null;
              }
            }
            return { rows: [], rowCount: 1 };
          }
          if (q.startsWith('INSERT INTO audit_log')) {
            state.audits.push(JSON.parse(params[1]));
            return { rows: [], rowCount: 1 };
          }
          throw new Error(`Unexpected SQL: ${q}`);
        },
      };
    },
  };
  return pool;
}

function body(targets) {
  return { expected_revision: revision, targets };
}

test('external publication guard fails closed and does not accept Origin as a substitute', () => {
  const unconfigured = guardRequest(createExternalPublicationGuard(), {
    'x-gapura-intake-token': 'anything',
  });
  assert.equal(unconfigured.proceeded, false);
  assert.equal(unconfigured.res.statusCode, 503);

  const guard = createExternalPublicationGuard({ token: 'test-intake-secret' });
  const originOnly = guardRequest(guard, { origin: 'https://gapura.avenia.my.id' });
  assert.equal(originOnly.proceeded, false);
  assert.equal(originOnly.res.statusCode, 401);

  const valid = guardRequest(guard, { 'x-gapura-intake-token': 'test-intake-secret' });
  assert.equal(valid.proceeded, true);
  assert.equal(valid.req.gapuraIntake, true);
});

test('external publication payload validation rejects unsafe or malformed permalinks', () => {
  const invalidBodies = [
    {},
    body({}),
    body({ instagram: { permalink: 'http://www.instagram.com/p/abc/' } }),
    body({ instagram: { permalink: 'https://example.com/p/abc/' } }),
    body({ facebook: { permalink: 'https://facebook.com.evil.example/1/posts/2/' } }),
    body({ threads: { permalink: 'https://www.threads.net/@gapura/post/abc?x=1' } }),
    body({ instagram: { permalink: instagramPermalink, remote_id: 'invented' } }),
    body({ instagram: { permalink: instagramPermalink, published_at: 'not-a-date' } }),
    { expected_revision: revision, targets: { instagram: { permalink: instagramPermalink } }, extra: true },
  ];
  for (const invalid of invalidBodies) {
    assert.match(validateExternalPublicationBody(invalid, { now }).error, /tidak valid/u);
  }
});

test('recordExternalPublication reconciles IG and FB, publishes the draft, and never calls Meta', async () => {
  const pool = makePool();
  const result = await recordExternalPublication({
    pool,
    draftId: 148,
    now,
    body: body({
      instagram: { permalink: instagramPermalink, published_at: '2026-12-14T14:41:10.000Z' },
      facebook: { permalink: facebookPermalink, published_at: '2026-12-14T14:42:12.000Z' },
    }),
  });

  assert.equal(result.httpStatus, 200);
  assert.equal(result.body.draft_status, 'published');
  assert.equal(result.body.idempotent, false);
  assert.deepEqual(pool.state.targets.map((target) => target.status), ['published', 'published']);
  assert.deepEqual(pool.state.targets.map((target) => target.permalink), [instagramPermalink, facebookPermalink]);
  assert.equal(pool.state.draft.status, 'published');
  assert.equal(pool.state.schedules[0].status, 'success');
  assert.equal(pool.state.audits.length, 1);
  assert.equal(pool.state.queries.some((q) => /INSERT INTO scheduled_posts|publish_attempted_at = NOW/u.test(q)), false);
});

test('identical external publication write-back is a no-op', async () => {
  const pool = makePool();
  const payload = body({
    instagram: { permalink: instagramPermalink },
    facebook: { permalink: facebookPermalink },
  });
  const first = await recordExternalPublication({ pool, draftId: 148, body: payload, now });
  const auditsAfterFirst = pool.state.audits.length;
  const second = await recordExternalPublication({ pool, draftId: 148, body: payload, now });

  assert.equal(first.httpStatus, 200);
  assert.equal(second.httpStatus, 200);
  assert.equal(second.body.idempotent, true);
  assert.equal(pool.state.audits.length, auditsAfterFirst);
});

test('conflicting permalink and stale revision are rejected without changes', async () => {
  const pool = makePool({
    targets: [
      { id: 281, platform: 'instagram', account_id: 'ig-account', status: 'published', remote_id: null, container_id: null, permalink: instagramPermalink, error_message: null, attempts: 3, published_at: now, schedule_id: 119 },
      { id: 282, platform: 'facebook', account_id: 'fb-account', status: 'failed', remote_id: null, container_id: null, permalink: null, error_message: 'HTTP 401', attempts: 1, published_at: null, schedule_id: 119 },
    ],
  });
  const conflict = await recordExternalPublication({
    pool,
    draftId: 148,
    now,
    body: body({
      instagram: { permalink: 'https://www.instagram.com/p/Different/' },
      facebook: { permalink: facebookPermalink },
    }),
  });
  assert.equal(conflict.httpStatus, 409);
  assert.equal(pool.state.targets[1].status, 'failed');
  assert.equal(pool.state.draft.status, 'scheduled');

  const stale = await recordExternalPublication({
    pool,
    draftId: 148,
    now,
    body: { expected_revision: '0'.repeat(64), targets: { facebook: { permalink: facebookPermalink } } },
  });
  assert.equal(stale.httpStatus, 409);
  assert.equal(pool.state.targets[1].status, 'failed');
});

test('partial external publication records one platform without publishing the draft', async () => {
  const pool = makePool();
  const result = await recordExternalPublication({
    pool,
    draftId: 148,
    now,
    body: body({ instagram: { permalink: instagramPermalink } }),
  });

  assert.equal(result.httpStatus, 200);
  assert.equal(result.body.draft_status, 'scheduled');
  assert.equal(pool.state.targets[0].status, 'published');
  assert.equal(pool.state.targets[1].status, 'failed');
  assert.equal(pool.state.schedules[0].status, 'pending');
});
